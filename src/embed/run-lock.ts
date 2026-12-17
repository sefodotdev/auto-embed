import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AutoEmbedError, ExitCode, interruptedError } from "../errors.js";
import { runLockPathFor } from "../lockfile.js";
import { log } from "../log.js";

/**
 * One pipeline run per source at a time.
 *
 * A lockfile records *intent* — `pending` names a row whose replacement is in
 * flight — but nothing stopped a second run from acting on that intent while
 * the first was still alive. Two runs over one source then interleave: run 2
 * replaces the pending row and publishes a clean lockfile, run 1 resumes and
 * deletes the row run 2 just wrote. Serialising the runs is the only place that
 * can be fixed at the root, because neither run can see the other's plan.
 *
 * The lease is exclusive-create (`wx`), numbered, and never reused:
 *
 *   .auto-embed/<source id>.run.lock.1      a holder's lease, written once
 *   .auto-embed/<source id>.run.lock.2      the next claim
 *
 * A lease file is immutable after it is written, so a waiter never has to decide
 * whether a file it is looking at is the one it read a moment ago, and no process
 * ever deletes a lease it cannot prove is abandoned: a lease counts as live while
 * its holder is alive, and a stale one is simply outranked by the next epoch.
 *
 * Liveness: on this machine the holder's pid decides, so a live run is respected
 * however long it takes and a killed one is reclaimable immediately. A lease
 * taken on another machine cannot be probed at all — there is no way to ask it
 * whether it is still alive — so it is respected for `REMOTE_LEASE_MS`, which is
 * longer than one source can plausibly take, and reclaimed after that. Nothing
 * is ever stuck permanently: a crashed holder costs at most that window, and a
 * waiter gives up (with the lease path) long before it.
 */
const DEFAULT_WAIT_MS = 10 * 60_000;
const DEFAULT_POLL_MS = 100;
/** An empty lease is a writer mid-handshake for this long before it counts as abandoned. */
const HANDSHAKE_MS = 5_000;
/**
 * How often a holder refreshes its lease's timestamp. A lease from another host
 * cannot be probed, so its freshness is the only evidence it is still working;
 * a run that lasts longer than the remote expiry would otherwise lose its lease
 * to a waiter while it is still writing.
 */
const HEARTBEAT_MS = 60_000;
/** How long a lease from another host is respected before it is reclaimed. */
const REMOTE_LEASE_MS = 2 * 60 * 60_000;

interface RunLeaseHolder {
  version: 1;
  pid: number;
  /** Provenance only: a lease from elsewhere is aged out, not probed. */
  host: string;
  startedAt: string;
  token: string;
}

export interface RunLockOptions {
  /** How long to wait for a live holder before giving up. */
  waitMs?: number;
  pollMs?: number;
  onWait?: (waitedMs: number) => void;
  /**
   * Aborting stops the wait, so Ctrl-C behind another run's lease exits at once
   * instead of after `waitMs`. Checked before each claim, so a signal that lands
   * between polls is still honoured before this run takes the lease.
   */
  signal?: AbortSignal;
}

export interface RunLock {
  /** Releases the lease; safe to call more than once, never removes another's. */
  release(): Promise<void>;
  /**
   * Throws unless this run still owns the lease. Called before publishing a
   * lockfile: a lease reclaimed as stale (a false positive only possible across
   * hosts) means another run may already have published a newer state, and this
   * run's view of the collection must not overwrite it.
   */
  assertHeld(): Promise<void>;
}

interface Lease {
  epoch: number;
  filePath: string;
  mtimeMs: number;
  holder?: RunLeaseHolder;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * The codes a file raises while it is being removed underneath us, or while
 * another process holds it open exclusively.
 *
 * POSIX reports a vanished file as `ENOENT`. Windows reports a file in
 * delete-pending state as `EPERM` — another run's `removeOwnLease` or `fsp.rm`
 * has unlinked it and the directory entry is still settling — and a sharing
 * violation as `EBUSY`. Both mean the same thing here: the holder is going away,
 * not that this build has lost the ability to read a live lease. Anything else
 * (`EIO`, `ENOTDIR`, a permissions problem on the directory) stays inconclusive
 * and keeps propagating, because reporting "no owner" then would let a live
 * holder be outranked.
 */
function isVanishing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * How many times to re-attempt a read a sharing violation interrupted, and how
 * long to wait between attempts. Windows' delete-pending window is short, so a
 * few attempts settle it; a lease that keeps refusing the open is the case
 * `isVanishing` covers.
 */
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 20;

function leaseIsLive(lease: Lease, now: number): boolean {
  const holder = lease.holder;
  // A writer that created its lease but has not filled it in yet.
  if (!holder) return now - lease.mtimeMs < HANDSHAKE_MS;
  if (holder.host === os.hostname()) return pidAlive(holder.pid);
  // A holder that keeps refreshing its lease is alive however long it has been
  // running; one that stopped (a crashed machine) ages out from its last touch.
  const startedAt = Date.parse(holder.startedAt);
  const born = Number.isFinite(startedAt) ? startedAt : lease.mtimeMs;
  return now - Math.max(born, lease.mtimeMs) < REMOTE_LEASE_MS;
}

function leasePath(dir: string, prefix: string, epoch: number): string {
  return path.join(dir, `${prefix}${epoch}`);
}

/**
 * The highest epoch ever issued for this source. Epochs must never be reused:
 * a holder that paused between reading its lease and removing it would otherwise
 * unlink a successor's lease that happened to land on the same number once the
 * directory had emptied. The floor file keeps numbering monotonic across an
 * empty directory; losing it (a deleted `.auto-embed`) loses only the guarantee
 * that no in-flight run is holding one of its numbers.
 */
async function readEpochFloor(dir: string, prefix: string): Promise<number> {
  try {
    const raw = await fsp.readFile(path.join(dir, `${prefix}floor`), "utf8");
    const value = Number(raw.trim());
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function raiseEpochFloor(dir: string, prefix: string, epoch: number): Promise<void> {
  try {
    // Written before the claim, so a crash can only skip numbers, never reuse one.
    // The directory is created here: the claim creates it too, and a floor that
    // could not be written on the very first acquisition lets the second one
    // reuse epoch 1 in a directory that has just been emptied.
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, `${prefix}floor`), String(epoch));
  } catch (err) {
    // Failing to record the floor costs the reuse guarantee, not exclusivity:
    // `open(…, "wx")` still decides who owns this epoch.
    log.debug(`could not raise the run-lock epoch floor: ${(err as Error).message}`);
  }
}

/**
 * One filesystem step of `readLease`. A missing file is gone at once; a sharing
 * code is retried briefly, because Windows' delete-pending window closes in
 * milliseconds — and is then reported as gone too, since a lease that keeps
 * refusing the open belongs to a holder that is deleting it.
 *
 * Every other code throws: reporting "no owner" on a `EIO` would let a live
 * holder be outranked by a waiter that simply could not see it.
 */
async function attempt<T>(step: () => Promise<T>): Promise<T | undefined> {
  for (let attemptNo = 1; ; attemptNo++) {
    try {
      return await step();
    } catch (err) {
      if (isMissing(err)) return undefined;
      if (!isVanishing(err)) throw err;
      if (attemptNo >= READ_ATTEMPTS) return undefined;
      await sleep(READ_RETRY_MS);
    }
  }
}

async function readLease(filePath: string, epoch: number): Promise<Lease | undefined> {
  const stat = await attempt(() => fsp.stat(filePath));
  if (!stat) return undefined;
  // Vanished between stat and read: genuinely gone, and on Windows the same
  // moment reports `EPERM` instead of `ENOENT` — `attempt` handles both.
  const raw = await attempt(() => fsp.readFile(filePath, "utf8"));
  if (raw === undefined) return undefined;
  let holder: RunLeaseHolder | undefined;
  try {
    const parsed = JSON.parse(raw) as RunLeaseHolder;
    if (parsed && typeof parsed === "object" && typeof parsed.token === "string") holder = parsed;
  } catch {
    // Torn or empty: a handshake in progress. Age decides.
  }
  return { epoch, filePath, mtimeMs: stat.mtimeMs, holder };
}

async function listLeases(dir: string, prefix: string): Promise<Lease[]> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  const leases: Lease[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    if (!/^\d+$/.test(rest)) continue;
    const lease = await readLease(path.join(dir, name), Number(rest));
    if (lease) leases.push(lease);
  }
  return leases.sort((a, b) => a.epoch - b.epoch);
}

async function claim(
  dir: string,
  filePath: string,
  holder: RunLeaseHolder,
): Promise<boolean> {
  await fsp.mkdir(dir, { recursive: true });
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(filePath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    await handle.writeFile(JSON.stringify(holder));
  } catch (err) {
    // Created but not filled in: unlink it here rather than leave an empty lease
    // to age out, since the exclusive create proves it is ours.
    await handle.close().catch(() => {});
    await fsp.rm(filePath, { force: true }).catch(() => {});
    throw err;
  }
  await handle.close().catch(() => {});
  return true;
}

/** Remove a lease only if its token proves it is ours. */
async function removeOwnLease(filePath: string, holder: RunLeaseHolder): Promise<void> {
  try {
    const lease = await readLease(filePath, 0);
    if (lease?.holder?.token !== holder.token) return;
    await fsp.rm(filePath, { force: true });
  } catch {
    // A lease we cannot read is not one we can prove is ours; leave it to age.
  }
}

export async function acquireRunLock(
  sourcePath: string,
  opts: RunLockOptions = {},
): Promise<RunLock> {
  const base = runLockPathFor(sourcePath);
  const dir = path.dirname(base);
  const prefix = `${path.basename(base)}.`;
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const holder: RunLeaseHolder = {
    version: 1,
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    token: randomUUID(),
  };
  const startedAt = Date.now();
  let announced = false;
  let epoch = 0;

  for (;;) {
    if (opts.signal?.aborted) throw interruptedError();
    const leases = await listLeases(dir, prefix);
    // Epochs are monotonic across an emptied directory: see `readEpochFloor`.
    const next = Math.max(await readEpochFloor(dir, prefix), leases.at(-1)?.epoch ?? 0) + 1;
    const live = leases.filter((lease) => leaseIsLive(lease, Date.now()));
    const mine = leasePath(dir, prefix, next);

    if (live.length === 0) {
      await raiseEpochFloor(dir, prefix, next);
      if (!(await claim(dir, mine, holder))) {
        // Lost the race for that number; re-read, the winner is there now.
        await sleep(pollMs, opts.signal);
        continue;
      }
      // Winning the exclusive create only proves nobody picked this number: the
      // directory can change between our listing and the create, so re-read
      // before trusting it. Our own file can also land in an unlinked inode if
      // we stalled past the handshake window, so only our token proves the
      // lease is ours.
      const listed = await listLeases(dir, prefix);
      const ours = listed.find((lease) => lease.epoch === next)?.holder?.token === holder.token;
      const others = listed.filter(
        (lease) => lease.epoch !== next && leaseIsLive(lease, Date.now()),
      );
      if (!ours || others.length > 0) {
        await removeOwnLease(mine, holder);
        await sleep(pollMs, opts.signal);
        continue;
      }
      epoch = next;
      // Superseded leases are evidence of finished or abandoned runs; dropping
      // them keeps the directory from growing one file per run.
      for (const lease of listed) {
        if (lease.epoch < next) await fsp.rm(lease.filePath, { force: true }).catch(() => {});
      }
      const lock = makeLock({ sourcePath, dir, prefix, filePath: mine, holder, epoch });
      // Refreshed until release: this is what tells a waiter on another host
      // that the run it cannot probe is still working.
      const heartbeat = setInterval(() => {
        const now = new Date();
        void fsp.utimes(mine, now, now).catch(() => {});
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      const release = lock.release.bind(lock);
      lock.release = async () => {
        clearInterval(heartbeat);
        await release();
      };
      return lock;
    }

    if (!announced) {
      announced = true;
      opts.onWait?.(Date.now() - startedAt);
    }
    if (Date.now() - startedAt >= waitMs) {
      const running = live[0]!.holder;
      throw new AutoEmbedError(
        `Another auto-embed run is working on ${sourcePath}${
          running ? ` (pid ${running.pid} on ${running.host}, since ${running.startedAt})` : ""
        }.`,
        ExitCode.UserConfig,
        `Wait for it to finish and re-run. If it crashed, the lease at ${path.basename(live[0]!.filePath)} is reclaimed automatically once its holder is gone.`,
      );
    }
    await sleep(pollMs, opts.signal);
  }
}

function makeLock(args: {
  sourcePath: string;
  dir: string;
  prefix: string;
  filePath: string;
  holder: RunLeaseHolder;
  epoch: number;
}): RunLock {
  const { sourcePath, dir, prefix, filePath, holder, epoch } = args;
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await removeOwnLease(filePath, holder);
      log.debug(`released the run lock for ${sourcePath} (epoch ${epoch})`);
    },
    async assertHeld() {
      const leases = await listLeases(dir, prefix);
      const ours = leases.find((lease) => lease.epoch === epoch);
      const takenOver =
        ours?.holder?.token !== holder.token ||
        leases.some((lease) => lease.epoch > epoch && leaseIsLive(lease, Date.now()));
      if (takenOver) {
        throw new AutoEmbedError(
          `${sourcePath} is being written by another run (the lock at ${filePath} was taken over), so this run will not publish its lockfile.`,
          ExitCode.Integrity,
          "Re-run once the other run finishes: its work is already recorded.",
        );
      }
    },
  };
}
