import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireModelCacheLock,
  isModelCacheReady,
  modelCacheBookkeepingPaths,
  recordModelCacheReady,
} from "../src/providers/model-cache-lock.js";

let cacheDir: string;

beforeEach(async () => {
  cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-model-lock-"));
});

afterEach(async () => {
  await fsp.rm(cacheDir, { recursive: true, force: true });
});

const KEY = "fast-bge-small-en-v1.5";

function paths() {
  return modelCacheBookkeepingPaths(cacheDir, KEY);
}

async function readLock(): Promise<{ pid: number; host: string; token: string } | undefined> {
  try {
    return JSON.parse(await fsp.readFile(paths().lockPath, "utf8"));
  } catch {
    return undefined;
  }
}

describe("model cache lock", () => {
  it("creates a lock file beside the model directory and removes it on release", async () => {
    const lock = await acquireModelCacheLock(cacheDir, KEY);

    const holder = await readLock();
    expect(holder?.pid).toBe(process.pid);
    expect(holder?.host).toBe(os.hostname());
    expect(paths().lockPath).toBe(path.join(cacheDir, ".locks", `${KEY}.lock`));

    await lock.release();
    await expect(fsp.stat(paths().lockPath)).rejects.toThrow(/ENOENT/);
  });

  it("is safe to release twice and releases nothing when another process took over", async () => {
    const lock = await acquireModelCacheLock(cacheDir, KEY);
    await lock.release();
    await lock.release();
    await expect(fsp.stat(paths().lockPath)).rejects.toThrow(/ENOENT/);

    const second = await acquireModelCacheLock(cacheDir, KEY);
    await fsp.writeFile(paths().lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: "someone-else" }));
    await second.release();
    // A lock that changed hands is not ours to delete.
    expect(await readLock()).toMatchObject({ token: "someone-else" });
  });

  it("serialises two writers and reports that the second had to wait", async () => {
    const first = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5 });

    let secondAcquired = false;
    const secondPromise = acquireModelCacheLock(cacheDir, KEY, {
      pollMs: 5,
      onWait: () => {
        secondAcquired = true;
      },
    }).then((lock) => {
      secondAcquired = true;
      return lock;
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    // Still held: the second writer is parked, not through.
    expect(await readLock()).toMatchObject({ pid: process.pid });
    const second = await Promise.race([
      secondPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 20)),
    ]);
    expect(second).toBeNull();

    await first.release();
    const acquired = await secondPromise;
    expect(secondAcquired).toBe(true);
    await acquired.release();
  });

  it("clears a lock left by a killed process instead of waiting for the timeout", async () => {
    // A pid that cannot be running: the kernel hands out pids well below this.
    const deadPid = 4_000_000;
    await fsp.mkdir(path.dirname(paths().lockPath), { recursive: true });
    await fsp.writeFile(
      paths().lockPath,
      JSON.stringify({ pid: deadPid, host: os.hostname(), token: "dead", startedAt: new Date().toISOString() }),
    );

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 30_000 });
    expect(await readLock()).toMatchObject({ pid: process.pid });
    await lock.release();
  });

  it("leaves a live local holder alone however old its heartbeat looks", async () => {
    await fsp.mkdir(path.dirname(paths().lockPath), { recursive: true });
    await fsp.writeFile(
      paths().lockPath,
      JSON.stringify({ pid: process.pid, host: os.hostname(), token: "live", startedAt: new Date().toISOString() }),
    );
    const old = new Date(Date.now() - 10 * 60_000);
    await fsp.utimes(paths().lockPath, old, old);

    // Long enough to see the waiter park, short enough to finish the test with
    // the bounded-wait takeover once the heartbeat window alone would have
    // declared it stale (staleMs is 1s here).
    const pending = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, staleMs: 1_000, waitMs: 300 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await readLock()).toMatchObject({ token: "live" });

    const lock = await pending;
    expect(await readLock()).not.toMatchObject({ token: "live" });
    await lock.release();
  });

  it("takes over a lock from another host once its heartbeat goes quiet", async () => {
    await fsp.mkdir(path.dirname(paths().lockPath), { recursive: true });
    await fsp.writeFile(
      paths().lockPath,
      JSON.stringify({ pid: process.pid, host: "some-other-machine", token: "remote", startedAt: new Date().toISOString() }),
    );
    const old = new Date(Date.now() - 10 * 60_000);
    await fsp.utimes(paths().lockPath, old, old);

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, staleMs: 1_000, waitMs: 30_000 });
    expect(await readLock()).toMatchObject({ pid: process.pid });
    expect(await readLock()).not.toMatchObject({ token: "remote" });
    await lock.release();
  });

  it("does not evict a lock while another waiter holds the reclamation gate", async () => {
    await fsp.mkdir(path.dirname(paths().lockPath), { recursive: true });
    await fsp.writeFile(
      paths().lockPath,
      JSON.stringify({ pid: 4_000_000, host: os.hostname(), token: "dead", startedAt: new Date().toISOString() }),
    );
    // Another waiter is inside the gate, about to install its own lock.
    await fsp.writeFile(`${paths().lockPath}.reclaim`, JSON.stringify({ pid: process.pid, token: "other" }));

    const pending = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Parked on the gate: the dead lock is still there and untouched.
    expect(await readLock()).toMatchObject({ token: "dead" });

    await fsp.rm(`${paths().lockPath}.reclaim`, { force: true });
    const lock = await pending;
    expect(await readLock()).toMatchObject({ pid: process.pid });
    await lock.release();
  });

  it("clears a reclamation gate abandoned by a reclaimer that died inside it", async () => {
    await fsp.mkdir(path.dirname(paths().lockPath), { recursive: true });
    await fsp.writeFile(
      paths().lockPath,
      JSON.stringify({ pid: 4_000_000, host: os.hostname(), token: "dead", startedAt: new Date().toISOString() }),
    );
    const gate = `${paths().lockPath}.reclaim`;
    await fsp.writeFile(gate, JSON.stringify({ pid: 4_000_000, token: "dead-reclaimer" }));
    const old = new Date(Date.now() - 60 * 60_000);
    await fsp.utimes(gate, old, old);

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 5_000 });
    expect(await readLock()).toMatchObject({ pid: process.pid });
    await expect(fsp.stat(gate)).rejects.toThrow(/ENOENT/);
    await lock.release();
  });

  it("never lets two waiters through when several observe the same dead lock at once", async () => {
    await fsp.mkdir(path.dirname(paths().lockPath), { recursive: true });
    await fsp.writeFile(
      paths().lockPath,
      JSON.stringify({ pid: 4_000_000, host: os.hostname(), token: "dead", startedAt: new Date().toISOString() }),
    );

    let holders = 0;
    let peak = 0;
    const tasks = Array.from({ length: 8 }, () =>
      acquireModelCacheLock(cacheDir, KEY, { pollMs: 1, waitMs: 10_000 }).then(async (lock) => {
        holders += 1;
        peak = Math.max(peak, holders);
        await new Promise((resolve) => setTimeout(resolve, 15));
        holders -= 1;
        await lock.release();
      }),
    );

    await Promise.all(tasks);
    expect(peak).toBe(1);
    await expect(fsp.stat(paths().lockPath)).rejects.toThrow(/ENOENT/);
  });

  it("takes over a live lock once the bounded wait expires", async () => {
    await fsp.mkdir(path.dirname(paths().lockPath), { recursive: true });
    await fsp.writeFile(
      paths().lockPath,
      JSON.stringify({ pid: process.pid, host: os.hostname(), token: "stuck", startedAt: new Date().toISOString() }),
    );

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 30 });
    expect(await readLock()).not.toMatchObject({ token: "stuck" });
    await lock.release();
  });

  it("refreshes the lock while it is held so waiters do not treat it as abandoned", async () => {
    const lock = await acquireModelCacheLock(cacheDir, KEY, { heartbeatMs: 10 });
    const before = (await fsp.stat(paths().lockPath)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = (await fsp.stat(paths().lockPath)).mtimeMs;
    expect(after).toBeGreaterThan(before);
    await lock.release();
  });
});

describe("model cache readiness stamp", () => {
  const modelDir = "Qdrant_bge-small-en-v1.5-onnx-Q";

  async function writeModel(files: Record<string, number>) {
    const dir = path.join(cacheDir, modelDir);
    await fsp.mkdir(dir, { recursive: true });
    for (const [name, size] of Object.entries(files)) {
      await fsp.writeFile(path.join(dir, name), Buffer.alloc(size, 1));
    }
  }

  it("reports a cache with no stamp as not ready", async () => {
    await writeModel({ "model_optimized.onnx": 16 });
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
  });

  it("reports a recorded, unchanged cache as ready", async () => {
    await writeModel({ "model_optimized.onnx": 16, "tokenizer.json": 8 });
    await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(true);
  });

  it("is not ready for a different model sharing the cache", async () => {
    await writeModel({ "model_optimized.onnx": 16 });
    await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");
    expect(await isModelCacheReady(cacheDir, "fast-bge-base-en-v1.5")).toBe(false);
  });

  it("stops being ready when a file is deleted or changed", async () => {
    await writeModel({ "model_optimized.onnx": 16, "tokenizer.json": 8 });
    await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");

    await fsp.rm(path.join(cacheDir, modelDir, "tokenizer.json"));
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);

    await fsp.writeFile(path.join(cacheDir, modelDir, "tokenizer.json"), Buffer.alloc(8, 1));
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(true);

    await fsp.writeFile(path.join(cacheDir, modelDir, "model_optimized.onnx"), Buffer.alloc(99, 1));
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
  });

  it("ignores partial downloads and its own bookkeeping", async () => {
    await writeModel({ "model_optimized.onnx": 16, "model_optimized.onnx.part": 4 });
    await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");

    await fsp.rm(path.join(cacheDir, modelDir, "model_optimized.onnx.part"));
    await fsp.rm(paths().lockPath, { force: true });
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(true);
  });

  it("treats an unreadable stamp as not ready", async () => {
    await writeModel({ "model_optimized.onnx": 16 });
    await fsp.mkdir(path.dirname(paths().stampPath), { recursive: true });
    await fsp.writeFile(paths().stampPath, "{not json");
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
  });
});
