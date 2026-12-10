import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

async function leaseFiles(): Promise<string[]> {
  const names = await fsp.readdir(paths().lockDir).catch(() => [] as string[]);
  return names.filter((name) => /\.lease\.\d+$/.test(name)).sort();
}

async function readLeases(): Promise<Array<{ epoch: number; pid: number; host: string; token: string }>> {
  const out = [];
  for (const name of await leaseFiles()) {
    const epoch = Number(name.slice(name.lastIndexOf(".lease.") + ".lease.".length));
    const raw = await fsp.readFile(path.join(paths().lockDir, name), "utf8").catch(() => "");
    let parsed: { pid?: number; host?: string; token?: string } = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      // empty lease: handshake in progress
    }
    out.push({ epoch, pid: parsed.pid ?? 0, host: parsed.host ?? "", token: parsed.token ?? "" });
  }
  return out;
}

/** Write a lease the way another process would have. */
async function writeLease(epoch: number, holder: Record<string, unknown>): Promise<string> {
  await fsp.mkdir(paths().lockDir, { recursive: true });
  const file = path.join(paths().lockDir, `${paths().leasePrefix}${epoch}`);
  await fsp.writeFile(file, JSON.stringify({ startedAt: new Date().toISOString(), ...holder }));
  return file;
}

const DEAD_PID = 4_000_000;

describe("model cache lock", () => {
  it("claims a lease beside the model directory and removes it on release", async () => {
    const lock = await acquireModelCacheLock(cacheDir, KEY);

    const leases = await readLeases();
    expect(leases).toHaveLength(1);
    expect(leases[0]).toMatchObject({ epoch: 1, pid: process.pid, host: os.hostname() });

    await lock.release();
    expect(await leaseFiles()).toEqual([]);
  });

  it("is safe to release twice", async () => {
    const lock = await acquireModelCacheLock(cacheDir, KEY);
    await lock.release();
    await lock.release();
    expect(await leaseFiles()).toEqual([]);
  });

  it("serialises two writers and reports that the second had to wait", async () => {
    const first = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5 });

    let secondReportedWait = false;
    let secondDone = false;
    const secondPromise = acquireModelCacheLock(cacheDir, KEY, {
      pollMs: 5,
      onWait: () => {
        secondReportedWait = true;
      },
    }).then((lock) => {
      secondDone = true;
      return lock;
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(secondDone).toBe(false);
    // The second writer has not taken a lease of its own while it waits.
    expect(await leaseFiles()).toEqual([`${paths().leasePrefix}1`]);

    await first.release();
    const second = await secondPromise;
    expect(secondReportedWait).toBe(true);
    expect((await readLeases())[0]).toMatchObject({ pid: process.pid });
    await second.release();
  });

  it("outranks a lease left by a killed process without deleting it", async () => {
    // The faster path: a dead pid is enough, no timeout needed.
    const stalePath = await writeLease(1, { pid: DEAD_PID, host: os.hostname(), token: "dead" });

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 30_000 });

    expect(await readLeases()).toContainEqual(expect.objectContaining({ epoch: 2, pid: process.pid }));
    // The dead lease is cleaned up by the winner, never by a waiter.
    await expect(fsp.stat(stalePath)).rejects.toThrow(/ENOENT/);
    await lock.release();
  });

  it("takes over an empty lease left by a writer that died mid-handshake", async () => {
    // A crash between creating the lease file and writing its holder leaves a
    // zero-byte file behind. It must not wedge every later run.
    await fsp.mkdir(paths().lockDir, { recursive: true });
    const emptyPath = path.join(paths().lockDir, `${paths().leasePrefix}1`);
    await fsp.writeFile(emptyPath, "");
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(emptyPath, old, old);

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 5_000 });
    expect(await readLeases()).toContainEqual(expect.objectContaining({ epoch: 2, pid: process.pid }));
    await lock.release();
  });

  it("treats a just-created empty lease as a live handshake, not as abandoned", async () => {
    await fsp.mkdir(paths().lockDir, { recursive: true });
    await fsp.writeFile(path.join(paths().lockDir, `${paths().leasePrefix}1`), "");

    let done = false;
    const pending = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 60_000 }).then((lock) => {
      done = true;
      return lock;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(done).toBe(false);

    // Once the writer fills it in with a live pid, the waiter still waits.
    await writeLease(1, { pid: process.pid, host: os.hostname(), token: "other" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(done).toBe(false);

    await fsp.rm(path.join(paths().lockDir, `${paths().leasePrefix}1`), { force: true });
    const lock = await pending;
    await lock.release();
  });

  it("leaves a live local holder alone however old its heartbeat looks", async () => {
    const livePath = await writeLease(1, { pid: process.pid, host: os.hostname(), token: "live" });
    const old = new Date(Date.now() - 10 * 60_000);
    await fsp.utimes(livePath, old, old);

    let done = false;
    const pending = acquireModelCacheLock(cacheDir, KEY, {
      pollMs: 5,
      staleMs: 1_000,
      waitMs: 30_000,
    }).then((lock) => {
      done = true;
      return lock;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(done).toBe(false);
    expect(await readLeases()).toContainEqual(expect.objectContaining({ epoch: 1, token: "live" }));

    await fsp.rm(livePath, { force: true }); // the holder finishes
    const lock = await pending;
    expect(await readLeases()).toEqual([expect.objectContaining({ pid: process.pid })]);
    await lock.release();
  });

  it("outranks a lease from another host once its heartbeat goes quiet", async () => {
    const remotePath = await writeLease(1, { pid: process.pid, host: "some-other-machine", token: "remote" });
    const old = new Date(Date.now() - 10 * 60_000);
    await fsp.utimes(remotePath, old, old);

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, staleMs: 1_000, waitMs: 30_000 });
    expect(await readLeases()).toContainEqual(expect.objectContaining({ epoch: 2, pid: process.pid }));
    await lock.release();
  });

  it("outranks a live lease once the bounded wait expires, and says so", async () => {
    await writeLease(1, { pid: process.pid, host: os.hostname(), token: "stuck" });

    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 30 });
    const leases = await readLeases();
    expect(leases.at(-1)).toMatchObject({ epoch: 2, pid: process.pid });
    // The stuck holder's lease is left in place: only its owner may remove it.
    expect(leases[0]).toMatchObject({ epoch: 1, token: "stuck" });
    await lock.release();
  });

  it("refreshes its lease while held so waiters on other hosts do not outrank it", async () => {
    const lock = await acquireModelCacheLock(cacheDir, KEY, { heartbeatMs: 10 });
    const myPath = path.join(paths().lockDir, `${paths().leasePrefix}1`);
    const before = (await fsp.stat(myPath)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const after = (await fsp.stat(myPath)).mtimeMs;
    expect(after).toBeGreaterThan(before);
    await lock.release();
  });

  it("never lets two waiters through when several race for a dead lock at once", async () => {
    await writeLease(1, { pid: DEAD_PID, host: os.hostname(), token: "dead" });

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
    expect(await leaseFiles()).toEqual([]);
  });

  it("keeps a waiter from deleting a lease that replaced the one it saw", async () => {
    // The regression this guards: a waiter that judged lease 1 stale must not
    // remove the fresh lease 2 another winner installs in the meantime.
    await writeLease(1, { pid: DEAD_PID, host: os.hostname(), token: "dead" });
    const freshPath = await writeLease(
      2,
      { pid: process.pid, host: os.hostname(), token: "fresh" },
    );

    let done = false;
    const pending = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 60_000 }).then((lock) => {
      done = true;
      return lock;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(done).toBe(false);
    expect(await readLeases()).toContainEqual(expect.objectContaining({ epoch: 2, token: "fresh" }));
    await expect(fsp.stat(freshPath)).resolves.toBeDefined();

    await fsp.rm(freshPath, { force: true });
    const lock = await pending;
    await lock.release();
  });

  it("fails loudly instead of admitting a second writer when listing the leases breaks", async () => {
    // A transient readdir or stat failure on a shared cache must never read as
    // "no leases": that would let a waiter claim an epoch a live holder owns.
    await writeLease(1, { pid: process.pid, host: os.hostname(), token: "holder" });

    const failure = Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    const realReaddir = fsp.readdir;
    const spy = vi.spyOn(fsp, "readdir").mockRejectedValueOnce(failure);
    try {
      await expect(
        acquireModelCacheLock(cacheDir, KEY, { pollMs: 1, waitMs: 5_000 }),
      ).rejects.toThrow(/EIO/);
    } finally {
      spy.mockRestore();
      expect(fsp.readdir).toBe(realReaddir);
    }
    // The holder's lease is untouched, so the queue is still ordered.
    expect(await readLeases()).toEqual([expect.objectContaining({ epoch: 1, token: "holder" })]);
  });

  it("refuses to outrank a live lease whose contents it could not read", async () => {
    // A stat that succeeds followed by a read that fails is inconclusive. If we
    // reported "no owner" the live holder's lease would age out of the
    // handshake window and be outranked while it is still downloading.
    await writeLease(1, { pid: process.pid, host: os.hostname(), token: "live" });
    const leasePath = path.join(paths().lockDir, `${paths().leasePrefix}1`);
    const sixSecondsAgo = new Date(Date.now() - 6_000);
    await fsp.utimes(leasePath, sixSecondsAgo, sixSecondsAgo);

    const realReadFile = fsp.readFile;
    let failed = 0;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes(paths().leasePrefix) && failed === 0) {
        failed += 1;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReadFile as any)(...args);
    });
    try {
      await expect(
        acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 5_000 }),
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      spy.mockRestore();
    }
    expect(await readLeases()).toEqual([expect.objectContaining({ epoch: 1, token: "live" })]);
  });

  it("gives an epoch back when another lease went live while it was claiming", async () => {
    // A stale epoch: we list (abandoned lease 1) and select epoch 2, but another
    // process takes the directory in the gap before our exclusive create. Our
    // create still succeeds, so the claim alone proves nothing.
    await writeLease(1, { pid: 4_000_000, host: os.hostname(), token: "dead" });
    const realOpen = fsp.open;
    let injected = false;
    const spy = vi.spyOn(fsp, "open").mockImplementation(async (...args: any[]) => {
      if (!injected && args[1] === "wx" && String(args[0]).endsWith(`${paths().leasePrefix}2`)) {
        injected = true;
        const p2 = path.join(paths().lockDir, `${paths().leasePrefix}2`);
        // B claims 2, prunes the dead 1, fails, releases 2; C then claims 1.
        await fsp.writeFile(p2, JSON.stringify({ pid: 999999, host: os.hostname(), token: "B" }));
        await fsp.rm(path.join(paths().lockDir, `${paths().leasePrefix}1`), { force: true });
        await fsp.rm(p2, { force: true });
        await fsp.writeFile(
          path.join(paths().lockDir, `${paths().leasePrefix}1`),
          JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: "c", token: "C" }),
        );
      }
      return (realOpen as any)(...args);
    });

    let acquired = false;
    const pending = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 60_000 }).then((l) => {
      acquired = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 250));
    const gotItEarly = acquired;
    // C finishes; the waiter may now proceed.
    await fsp.rm(path.join(paths().lockDir, `${paths().leasePrefix}1`), { force: true });
    const lock = await pending;
    spy.mockRestore();
    // The injected holder was still live for the whole of that window, so the
    // waiter must not have entered init behind it.
    expect(gotItEarly).toBe(false);
    await lock.release();
  });

  it("removes the lease when writing or closing it fails", async () => {
    // The lease names our own live pid, so leaving it behind blocks this
    // process's retries for the whole waitMs.
    const realOpen = fsp.open;
    const spy = vi.spyOn(fsp, "open").mockImplementation(async (...args: any[]) => {
      const handle = await (realOpen as any)(...args);
      if (args[1] === "wx") {
        return {
          writeFile: handle.writeFile.bind(handle),
          close: async () => {
            await handle.close().catch(() => {});
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          },
        };
      }
      return handle;
    });
    try {
      await expect(
        acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 300 }),
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      spy.mockRestore();
    }
    expect(await leaseFiles()).toEqual([]);
  });

  it("does not admit itself through a rival that reused its epoch number", async () => {
    // A stall past the handshake window lets another process prune our empty
    // epoch and take the same number. Our write then lands in an unlinked
    // inode while the file on disk belongs to the rival.
    await writeLease(1, { pid: DEAD_PID, host: os.hostname(), token: "dead" });
    const rivalPath = path.join(paths().lockDir, `${paths().leasePrefix}2`);
    const realOpen = fsp.open;
    let injected = false;
    const spy = vi.spyOn(fsp, "open").mockImplementation(async (...args: any[]) => {
      const handle = await (realOpen as any)(...args);
      if (!injected && args[1] === "wx" && String(args[0]).endsWith(`${paths().leasePrefix}2`)) {
        injected = true;
        await fsp.rm(rivalPath, { force: true });
        await fsp.writeFile(
          rivalPath,
          JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: "r", token: "RIVAL" }),
        );
      }
      return handle;
    });

    let entered = false;
    const pending = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 60_000 }).then((l) => {
      entered = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 300));
    const enteredWhileRivalLive = entered;
    await fsp.rm(rivalPath, { force: true });
    const lock = await pending;
    spy.mockRestore();
    expect(enteredWhileRivalLive).toBe(false);
    await lock.release();
  });

  it("does not unlink a rival's lease when its own claim failed", async () => {
    // Our write fails, leaving an empty epoch 2; a rival then prunes it and
    // writes its own valid lease at the same number. Our rollback must not
    // delete that file: it can only prove ownership of its own token.
    await writeLease(1, { pid: DEAD_PID, host: os.hostname(), token: "dead" });
    const epoch2 = path.join(paths().lockDir, `${paths().leasePrefix}2`);
    const rivalBody = JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: "r", token: "RIVAL" });

    const realOpen = fsp.open;
    const realReadFile = fsp.readFile;
    let injectedOpen = false;
    let injectedRead = false;
    const openSpy = vi.spyOn(fsp, "open").mockImplementation(async (...args: any[]) => {
      const handle = await (realOpen as any)(...args);
      if (!injectedOpen && args[1] === "wx" && String(args[0]).endsWith(`${paths().leasePrefix}2`)) {
        injectedOpen = true;
        return {
          writeFile: async () => {
            throw Object.assign(new Error("EIO"), { code: "EIO" });
          },
          close: async () => {
            await handle.close().catch(() => {});
          },
        };
      }
      return handle;
    });
    const readSpy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args: any[]) => {
      if (!injectedRead && String(args[0]) === epoch2) {
        injectedRead = true;
        await (realReadFile as any)(args[0], args[1]).catch(() => {});
        // The rival takes the number while our rollback is deciding.
        await fsp.rm(epoch2, { force: true });
        await fsp.writeFile(epoch2, rivalBody);
        return "";
      }
      return (realReadFile as any)(...args);
    });

    try {
      await expect(
        acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 120 }),
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      openSpy.mockRestore();
      readSpy.mockRestore();
    }

    const raw = await fsp.readFile(epoch2, "utf8").catch(() => null);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!).token).toBe("RIVAL");
  });

  it("retries an ownership read that fails before leaving the lease behind", async () => {
    // A single EIO during cleanup must not abandon a lease naming our own live
    // pid: every later acquirer on this host would wait out the full waitMs.
    await writeLease(1, { pid: DEAD_PID, host: os.hostname(), token: "dead" });
    const realReaddir = fsp.readdir;
    let calls = 0;
    const spy = vi.spyOn(fsp, "readdir").mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes(".locks")) {
        calls += 1;
        if (calls === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReaddir as any)(...args);
    });
    const realReadFile = fsp.readFile;
    let readFailures = 0;
    const readSpy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes(`${paths().leasePrefix}2`) && readFailures === 0) {
        readFailures += 1;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReadFile as any)(...args);
    });
    try {
      await expect(
        acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 120 }),
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      spy.mockRestore();
      readSpy.mockRestore();
    }
    expect(readFailures).toBe(1);
    expect(await readLeases()).toEqual([expect.objectContaining({ epoch: 1, token: "dead" })]);
  });

  it("does not unlink a lease a rival claimed while it was releasing", async () => {
    // Release must not be a read-then-unlink: the number can be pruned and
    // re-claimed between the token check and the unlink, and the file that lands
    // under the unlink is then the rival's live lease.
    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 1_000 });
    const ourPath = path.join(paths().lockDir, `${paths().leasePrefix}1`);
    const rivalBody = JSON.stringify({
      pid: process.pid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token: "RIVAL",
    });

    const realReadFile = fsp.readFile;
    let swapped = false;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args: any[]) => {
      const out = await (realReadFile as any)(...args);
      if (!swapped && String(args[0]) === ourPath) {
        swapped = true;
        await fsp.writeFile(ourPath, rivalBody);
      }
      return out;
    });
    try {
      await lock.release();
    } finally {
      spy.mockRestore();
    }

    const raw = await fsp.readFile(ourPath, "utf8").catch(() => null);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!).token).toBe("RIVAL");
  });

  it("retries the read after moving the lease aside instead of restoring it", async () => {
    // One EIO on the post-rename read must not be read as "a rival owns this":
    // restoring our own lease on a guess puts a lease naming our pid back under
    // the live number, and release() has already stopped the heartbeat.
    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 1_000 });

    const realReadFile = fsp.readFile;
    let failures = 0;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes(".releasing") && failures === 0) {
        failures += 1;
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReadFile as any)(...args);
    });
    try {
      await lock.release();
    } finally {
      spy.mockRestore();
    }

    expect(failures).toBe(1);
    expect(await leaseFiles()).toEqual([]);
    const names = await fsp.readdir(paths().lockDir).catch(() => [] as string[]);
    expect(names.filter((name) => name.includes(".releasing"))).toEqual([]);
  });

  it("removes an unidentifiable lease once reads recover, without blocking release", async () => {
    // The foreground attempts are bounded, so something has to finish the job
    // afterwards: left alone, the lease blocks the next run for the whole waitMs.
    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 1_000 });

    const realReadFile = fsp.readFile;
    let failing = true;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args: any[]) => {
      if (failing && String(args[0]).includes(".releasing")) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReadFile as any)(...args);
    });
    try {
      const startedAt = Date.now();
      await lock.release();
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      // While the reads fail the lease stays visible, so exclusion holds.
      expect(await leaseFiles()).toEqual([`${paths().leasePrefix}1`]);

      failing = false;
      await vi.waitFor(
        async () => expect(await leaseFiles()).toEqual([]),
        { timeout: 4_000, interval: 50 },
      );
    } finally {
      spy.mockRestore();
    }
    const names = await fsp.readdir(paths().lockDir).catch(() => [] as string[]);
    expect(names.filter((name) => name.includes(".releasing"))).toEqual([]);
  });

  it("stops the heartbeat once the number has been re-claimed", async () => {
    // Refreshing a number we no longer hold keeps a dead successor looking alive
    // to waiters on another host.
    const lock = await acquireModelCacheLock(cacheDir, KEY, {
      pollMs: 5,
      waitMs: 1_000,
      heartbeatMs: 20,
    });
    const ourPath = path.join(paths().lockDir, `${paths().leasePrefix}1`);
    const old = new Date(Date.now() - 120_000);
    await fsp.writeFile(
      ourPath,
      JSON.stringify({
        pid: process.pid,
        host: os.hostname(),
        startedAt: new Date().toISOString(),
        token: "RIVAL",
      }),
    );
    await fsp.utimes(ourPath, old, old);

    await new Promise((resolve) => setTimeout(resolve, 250));
    const stat = await fsp.stat(ourPath);
    expect(stat.mtimeMs).toBeLessThan(old.getTime() + 5_000);
    await lock.release();
  });

  it("does not let a second waiter override a replacement that has only just started", async () => {
    // One wedged holder past the ceiling, then waiters whose patience expires at
    // different times. The first replaces it; the second must not replace the
    // healthy replacement just because its own deadline also passed.
    await writeLease(1, {
      pid: process.pid,
      host: os.hostname(),
      token: "wedged",
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    });

    let settled = 0;
    const first = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 400 }).then((lock) => {
      settled += 1;
      return lock;
    });
    const second = acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 600 }).then((lock) => {
      settled += 1;
      return lock;
    });

    // The replacement starts at ~400 ms. The second waiter's own patience is over
    // by 600 ms, but the replacement is only 200 ms old there, so it must not be
    // replaced in turn. Its own ceiling lands at ~1000 ms.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(settled).toBe(1);

    await (await first).release();
    const secondLock = await second;
    await secondLock.release();
    expect(settled).toBe(2);
  });

  it("keeps an unidentifiable lease under its live name so it still excludes", async () => {
    // A lease parked under the `.releasing` name is invisible to listLeases, so
    // it can no longer stop a third process taking the number while its owner is
    // still initialising. Unreadable means unknown, not "nobody holds it".
    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 1_000 });
    const ourPath = path.join(paths().lockDir, `${paths().leasePrefix}1`);

    const realReadFile = fsp.readFile;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes(".releasing")) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReadFile as any)(...args);
    });
    try {
      await lock.release();
    } finally {
      spy.mockRestore();
    }

    const names = await fsp.readdir(paths().lockDir).catch(() => [] as string[]);
    expect(names.filter((name) => name.includes(".releasing"))).toEqual([]);
    const raw = await fsp.readFile(ourPath, "utf8").catch(() => null);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!).pid).toBe(process.pid);
  });

  it("does not strand the lease it just claimed when the re-read fails", async () => {
    // The claim creates <lease.N> carrying our own pid, which stays live for as
    // long as this process runs. If the post-claim re-read throws without
    // cleaning up, every later attempt in this process waits the full waitMs.
    const realReaddir = fsp.readdir;
    let calls = 0;
    const spy = vi.spyOn(fsp, "readdir").mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes(".locks")) {
        calls += 1;
        if (calls === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReaddir as any)(...args);
    });
    try {
      await expect(
        acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 1_000 }),
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      spy.mockRestore();
    }
    expect(await leaseFiles()).toEqual([]);
  });

  it("still takes the lock when the lease directory does not exist yet", async () => {
    await fsp.rm(paths().lockDir, { recursive: true, force: true });
    const lock = await acquireModelCacheLock(cacheDir, KEY, { pollMs: 5, waitMs: 5_000 });
    expect((await readLeases())[0]).toMatchObject({ pid: process.pid });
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
    await fsp.rm(path.join(paths().lockDir, `${paths().leasePrefix}1`), { force: true });
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(true);
  });

  it("does not publish readiness from an empty inventory", async () => {
    // An empty file map makes isModelCacheReady() true forever, including after
    // the weights are deleted.
    await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
    await expect(fsp.stat(paths().stampPath)).rejects.toThrow(/ENOENT/);
  });

  it("does not publish readiness when the inventory scan fails", async () => {
    await writeModel({ "model_optimized.onnx": 16 });
    const realReaddir = fsp.readdir;
    const spy = vi.spyOn(fsp, "readdir").mockImplementation(async (...args: any[]) => {
      if (String(args[0]).startsWith(cacheDir)) {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }
      return (realReaddir as any)(...args);
    });
    try {
      await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");
    } finally {
      spy.mockRestore();
    }
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
  });

  it("does not publish readiness when a directory vanishes mid-scan", async () => {
    // A second model already in the shared cache keeps the inventory non-empty,
    // so a skipped model directory would leave a stamp that vouches for files
    // it never saw.
    await writeModel({ "model_optimized.onnx": 16 });
    const otherDir = path.join(cacheDir, "Qdrant_bge-base-en-v1.5-onnx-Q");
    await fsp.mkdir(otherDir, { recursive: true });
    await fsp.writeFile(path.join(otherDir, "model_optimized.onnx"), Buffer.alloc(48, 2));

    const realReaddir = fsp.readdir;
    const spy = vi.spyOn(fsp, "readdir").mockImplementation(async (...args: any[]) => {
      if (String(args[0]) === path.join(cacheDir, modelDir)) {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }
      return (realReaddir as any)(...args);
    });
    try {
      await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");
    } finally {
      spy.mockRestore();
    }
    await expect(fsp.stat(paths().stampPath)).rejects.toThrow(/ENOENT/);
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
  });

  it("does not treat a stamp with no files as ready", async () => {
    await fsp.mkdir(path.dirname(paths().stampPath), { recursive: true });
    await fsp.writeFile(
      paths().stampPath,
      JSON.stringify({
        version: 1,
        fastembedKey: KEY,
        model: "BAAI/bge-small-en-v1.5",
        files: {},
        timestamp: new Date().toISOString(),
      }),
    );
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "does not publish readiness when the cache holds a symbolic link",
    async () => {
    // The walk cannot see through a link, so a stamp recorded over one would not
    // notice its target being deleted. A second, regular model keeps the
    // inventory non-empty, which is the case that would otherwise be published.
    const target = await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-link-target-"));
    try {
      await fsp.writeFile(path.join(target, "model_optimized.onnx"), Buffer.alloc(24, 4));
      await fsp.symlink(target, path.join(cacheDir, modelDir));
      const otherDir = path.join(cacheDir, "Qdrant_bge-base-en-v1.5-onnx-Q");
      await fsp.mkdir(otherDir, { recursive: true });
      await fsp.writeFile(path.join(otherDir, "model_optimized.onnx"), Buffer.alloc(48, 2));

      await recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5");
      await expect(fsp.stat(paths().stampPath)).rejects.toThrow(/ENOENT/);
      expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
    } finally {
      await fsp.rm(target, { recursive: true, force: true });
    }
    },
  );

  it("does not let an unreadable bookkeeping directory reject a successful init", async () => {
    await fsp.mkdir(paths().lockDir, { recursive: true });
    await fsp.chmod(paths().lockDir, 0o000);
    try {
      await expect(recordModelCacheReady(cacheDir, KEY, "BAAI/bge-small-en-v1.5")).resolves.toBeUndefined();
    } finally {
      await fsp.chmod(paths().lockDir, 0o755);
    }
  });

  it("treats an unreadable stamp as not ready", async () => {
    await writeModel({ "model_optimized.onnx": 16 });
    await fsp.mkdir(path.dirname(paths().stampPath), { recursive: true });
    await fsp.writeFile(paths().stampPath, "{not json");
    expect(await isModelCacheReady(cacheDir, KEY)).toBe(false);
  });
});
