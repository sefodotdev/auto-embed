import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRunLock } from "../src/embed/run-lock.js";
import { runLockPathFor } from "../src/lockfile.js";

let tmp: string;
let cwd: string;

beforeEach(async () => {
  // realpath so the directory has one spelling: leases are keyed from
  // process.cwd() exactly as lockfiles are.
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-runlock-")));
  cwd = process.cwd();
  process.chdir(tmp);
});

afterEach(async () => {
  process.chdir(cwd);
  await fsp.rm(tmp, { recursive: true, force: true });
});

/**
 * Write a lease by hand, as an earlier process would have left it. The epoch is
 * explicit because that is what makes a lease outrankable.
 */
async function writeLease(
  source: string,
  epoch: number,
  holder: Record<string, unknown> | string,
  ageMs = 0,
): Promise<string> {
  const base = runLockPathFor(source);
  const file = `${base}.${epoch}`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const raw = typeof holder === "string" ? holder : JSON.stringify(holder);
  await fsp.writeFile(file, raw);
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    await fsp.utimes(file, when, when);
  }
  return file;
}

/**
 * Lease files left behind. The epoch floor lives beside them and is bookkeeping,
 * not a lease: it is meant to persist.
 */
async function leaseFiles(): Promise<string[]> {
  const names = await fsp.readdir(path.join(tmp, ".auto-embed")).catch(() => [] as string[]);
  return names.filter((name) => name.includes(".run.lock.") && !name.endsWith(".floor"));
}

/** The numeric epoch of the single held lease, for comparing acquisitions. */
function heldEpoch(files: string[]): number {
  expect(files).toHaveLength(1);
  return Number(files[0]!.split(".run.lock.")[1]);
}

/** A pid that is certainly not running: the pid namespace is far below this on Linux and macOS. */
const DEAD_PID = 2 ** 22;

describe("acquireRunLock", () => {
  it("names its lease after the source's lockfile id", () => {
    const file = path.join(tmp, "docs", "guide.md");
    expect(path.basename(runLockPathFor(file))).toMatch(/^[0-9a-f]{16}\.run\.lock$/);
    expect(runLockPathFor(file)).toBe(
      path.join(tmp, ".auto-embed", path.basename(runLockPathFor(file))),
    );
  });

  it("is exclusive: a live holder blocks a second acquire until it is released", async () => {
    const source = path.join(tmp, "doc.md");
    const first = await acquireRunLock(source);

    await expect(acquireRunLock(source, { waitMs: 120, pollMs: 10 })).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringMatching(/another auto-embed run is working on/i),
    });

    await first.release();
    const second = await acquireRunLock(source, { waitMs: 120, pollMs: 10 });
    await second.release();
  });

  it("serialises waiters instead of letting them through in parallel", async () => {
    const source = path.join(tmp, "doc.md");
    const order: string[] = [];
    const gate = await acquireRunLock(source);
    const waiter = acquireRunLock(source, { pollMs: 5 }).then(async (lock) => {
      order.push("waiter");
      await lock.release();
    });
    // The waiter cannot proceed while the first lease is held.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(order).toEqual([]);
    order.push("holder");
    await gate.release();
    await waiter;
    expect(order).toEqual(["holder", "waiter"]);
  });

  it("treats a lease it cannot open because it is being deleted as gone", async () => {
    const source = path.join(tmp, "doc.md");
    const lease = await writeLease(source, 1, {
      version: 1,
      pid: DEAD_PID,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token: "dead-beef",
    });
    // Windows reports a lease in delete-pending state as EPERM, not ENOENT: the
    // holder is releasing it, and a waiter must neither crash nor read that as
    // "another run is working". The retry sees the file gone on the next attempt.
    const realRead = fsp.readFile.bind(fsp);
    let refused = 0;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation((async (
      file: Parameters<typeof fsp.readFile>[0],
      ...rest: unknown[]
    ) => {
      if (refused === 0 && String(file) === lease) {
        refused += 1;
        throw Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM" });
      }
      return (realRead as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fsp.readFile);

    try {
      const lock = await acquireRunLock(source, { waitMs: 400, pollMs: 5 });
      await lock.release();
    } finally {
      spy.mockRestore();
    }
    expect(refused).toBe(1);
  });

  it("keeps propagating a read error that does not mean the lease is gone", async () => {
    const source = path.join(tmp, "doc.md");
    const lease = await writeLease(source, 1, {
      version: 1,
      pid: DEAD_PID,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token: "dead-beef",
    });
    // A lease this run cannot read is not evidence that its holder is done:
    // treating I/O failure as "no owner" would let a live holder be outranked.
    const realRead = fsp.readFile.bind(fsp);
    const spy = vi.spyOn(fsp, "readFile").mockImplementation((async (
      file: Parameters<typeof fsp.readFile>[0],
      ...rest: unknown[]
    ) => {
      if (String(file) === lease) {
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      }
      return (realRead as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fsp.readFile);

    try {
      await expect(acquireRunLock(source, { waitMs: 400, pollMs: 5 })).rejects.toThrow(/EIO/);
    } finally {
      spy.mockRestore();
    }
  });

  it("reclaims the lease of a holder on this machine that is gone", async () => {
    const source = path.join(tmp, "doc.md");
    await writeLease(source, 1, {
      version: 1,
      pid: DEAD_PID,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token: "dead-beef",
    });

    const lock = await acquireRunLock(source, { waitMs: 200, pollMs: 5 });
    await lock.release();
  });

  it("reclaims an empty lease only after the handshake window", async () => {
    const source = path.join(tmp, "doc.md");
    await writeLease(source, 1, "");

    // Mid-handshake: a writer that created the file but has not filled it in.
    await expect(acquireRunLock(source, { waitMs: 100, pollMs: 5 })).rejects.toThrow(
      /another auto-embed run/i,
    );

    // Older than the window: abandoned.
    await writeLease(source, 1, "", 10_000);
    const lock = await acquireRunLock(source, { waitMs: 200, pollMs: 5 });
    await lock.release();
  });

  it("respects a lease from another host while it is young and reclaims it when it is not", async () => {
    const source = path.join(tmp, "doc.md");
    await writeLease(source, 1, {
      version: 1,
      pid: 1,
      host: "some-other-machine",
      startedAt: new Date().toISOString(),
      token: "elsewhere",
    });
    await expect(acquireRunLock(source, { waitMs: 100, pollMs: 5 })).rejects.toThrow(
      /another auto-embed run/i,
    );

    // Three hours later that lease is reclaimed: a foreign pid cannot be probed,
    // its holder has stopped refreshing the file, so nothing may be stuck
    // forever. The age is on the file too, which is the freshness a waiter sees.
    await writeLease(
      source,
      1,
      {
        version: 1,
        pid: 1,
        host: "some-other-machine",
        startedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
        token: "elsewhere",
      },
      3 * 60 * 60_000,
    );
    const lock = await acquireRunLock(source, { waitMs: 200, pollMs: 5 });
    await lock.release();
  });

  it("never deletes a lease it does not own", async () => {
    const source = path.join(tmp, "doc.md");
    const lease = await acquireRunLock(source);
    // Another run takes over after this one was (wrongly) judged stale.
    const other = await writeLease(source, 2, {
      version: 1,
      pid: process.pid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token: "someone-else",
    });

    await expect(lease.assertHeld()).rejects.toMatchObject({ exitCode: 5 });
    await lease.release();
    // The other run's lease survives our release.
    expect(await fsp.readFile(other, "utf8")).toContain("someone-else");
  });

  it("confirms ownership while it holds the lease and is safe to release twice", async () => {
    const source = path.join(tmp, "doc.md");
    const lease = await acquireRunLock(source);
    await expect(lease.assertHeld()).resolves.toBeUndefined();
    await lease.release();
    await lease.release();
    const names = (await leaseFiles());
    expect(names).toEqual([]);
  });

  it("keeps the directory to one lease per claim", async () => {
    const source = path.join(tmp, "doc.md");
    for (let i = 0; i < 3; i += 1) {
      const lock = await acquireRunLock(source);
      await lock.release();
    }
    // A released lease is removed rather than left to accumulate.
    expect(await leaseFiles()).toEqual([]);
  });

  it("blocks on a lease held by another process, then reclaims it once that process exits", async () => {
    const source = path.join(tmp, "doc.md");
    // A real second process: the pid check has to work across processes, not just
    // recognize this test's own pid.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: "ignore",
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
      await writeLease(source, 1, {
        version: 1,
        pid: child.pid!,
        host: os.hostname(),
        startedAt: new Date().toISOString(),
        token: "other-process",
      });
      await expect(acquireRunLock(source, { waitMs: 150, pollMs: 10 })).rejects.toThrow(
        /another auto-embed run/i,
      );
    } finally {
      child.kill();
      await exited;
    }
    const lock = await acquireRunLock(source, { waitMs: 2_000, pollMs: 10 });
    await lock.release();
  });

  it("never reuses an epoch, even after the directory empties", async () => {
    const source = path.join(tmp, "doc.md");
    // A stale lease at 5 lifts the floor past it.
    await writeLease(source, 5, {
      version: 1,
      pid: DEAD_PID,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token: "dead",
    });

    const first = await acquireRunLock(source);
    const firstEpoch = heldEpoch(await leaseFiles());
    await first.release();
    expect(await leaseFiles()).toEqual([]);

    const second = await acquireRunLock(source);
    // Empty directory, but the floor remembers: a paused predecessor can never
    // unlink this lease by number.
    const secondEpoch = heldEpoch(await leaseFiles());
    await second.assertHeld();
    await second.release();
    expect(await leaseFiles()).toEqual([]);

    expect(firstEpoch).toBeGreaterThan(5);
    expect(secondEpoch).toBeGreaterThan(firstEpoch);
  });

  it("numbers the very first acquisitions apart in a fresh directory", async () => {
    const source = path.join(tmp, "fresh.md");
    // No .auto-embed directory exists yet: the floor has to be created before the
    // claim creates the directory, or the second run reissues the first epoch.
    const first = await acquireRunLock(source);
    const firstEpoch = heldEpoch(await leaseFiles());
    await first.release();
    expect(await leaseFiles()).toEqual([]);

    const second = await acquireRunLock(source);
    const secondEpoch = heldEpoch(await leaseFiles());
    await second.release();

    expect(firstEpoch).toBe(1);
    expect(secondEpoch).toBeGreaterThan(firstEpoch);
  });

  it("keeps a remote lease alive while its holder refreshes it", async () => {
    const source = path.join(tmp, "long.md");
    // Started more than the remote expiry ago, but touched just now: the holder
    // is on another host, so its freshness is the only evidence it still works.
    await writeLease(source, 1, {
      version: 1,
      pid: DEAD_PID,
      host: "another-host",
      startedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
      token: "remote-runner",
    });

    await expect(acquireRunLock(source, { waitMs: 150, pollMs: 10 })).rejects.toThrow(
      /another auto-embed run/i,
    );
  });

  it("lets runs of different sources proceed in parallel", async () => {
    const a = await acquireRunLock(path.join(tmp, "a.md"));
    const b = await acquireRunLock(path.join(tmp, "b.md"));
    await a.release();
    await b.release();
  });
});
