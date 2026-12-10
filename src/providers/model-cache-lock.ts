import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { log } from "../log.js";

/**
 * Cross-process bookkeeping for the shared model cache. It lives in a hidden
 * directory beside the model directories fastembed creates:
 *
 *   <cache>/Qdrant_bge-small-en-v1.5-onnx-Q/            fastembed's weights
 *   <cache>/.locks/fast-bge-small-en-v1.5.lease.1       our download lease
 *   <cache>/.locks/fast-bge-small-en-v1.5.ready.json    the completion stamp
 */
const BOOKKEEPING_DIR = ".locks";
const STAMP_VERSION = 1;

export interface ModelLockOptions {
  /** How long to wait for a live holder before overriding the lease anyway. */
  waitMs?: number;
  /**
   * A lease from another host whose heartbeat stopped this long ago is treated
   * as abandoned. A dead pid on this host is detected without waiting.
   */
  staleMs?: number;
  pollMs?: number;
  heartbeatMs?: number;
  onWait?: (waitedMs: number) => void;
}

export interface ModelLock {
  /** Releases the lock; safe to call more than once. */
  release(): Promise<void>;
}

interface LockHolder {
  pid: number;
  host: string;
  startedAt: string;
  token: string;
}

interface ModelCacheStamp {
  version: number;
  fastembedKey: string;
  model: string;
  files: Record<string, number>;
  timestamp: string;
}

const DEFAULT_WAIT_MS = 30 * 60_000;
const DEFAULT_STALE_MS = 120_000;
const DEFAULT_POLL_MS = 250;
const DEFAULT_HEARTBEAT_MS = 30_000;
/** An empty lease is mid-handshake for this long before it counts as abandoned. */
const HANDSHAKE_MS = 5_000;
const UNWRITABLE_CACHE_CODES = new Set(["EACCES", "EPERM", "EROFS", "ENOTDIR"]);

function leasePrefix(fastembedKey: string): string {
  return `${fastembedKey.replace(/[^a-zA-Z0-9._-]/g, "_")}.lease.`;
}

export function modelCacheBookkeepingPaths(
  cacheDir: string,
  fastembedKey: string,
): { lockDir: string; leasePrefix: string; stampPath: string } {
  const dir = path.join(cacheDir, BOOKKEEPING_DIR);
  return {
    lockDir: dir,
    leasePrefix: leasePrefix(fastembedKey),
    stampPath: path.join(dir, `${leasePrefix(fastembedKey)}ready.json`),
  };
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Lease {
  epoch: number;
  filePath: string;
  mtimeMs: number;
  holder?: LockHolder;
}

/**
 * Whether a lease still belongs to a running download.
 *
 * On this machine the pid decides: a killed holder is abandoned the moment it
 * is gone, and a live one is respected however its heartbeat looks. On another
 * machine sharing the cache over NFS there is no pid to probe, so the heartbeat
 * is all there is. An empty lease is a writer that has created its file but not
 * yet filled it in; that is normal for a few milliseconds and abandoned after
 * `HANDSHAKE_MS`.
 */
function leaseIsLive(lease: Lease, staleMs: number, now: number): boolean {
  const age = now - lease.mtimeMs;
  const holder = lease.holder;
  if (!holder) return age < HANDSHAKE_MS;
  if (holder.host === os.hostname()) return pidAlive(holder.pid);
  return age < staleMs;
}

/**
 * How long the holder itself has held the lease. Tenure runs from when the lease
 * was claimed, not from its last heartbeat: a wedged download keeps a fresh
 * heartbeat while making no progress, and that is exactly the holder `waitMs`
 * exists to override. An unparseable start falls back to the file's mtime.
 */
function leaseTenure(lease: Lease, now: number): number {
  const startedAt = lease.holder ? Date.parse(lease.holder.startedAt) : Number.NaN;
  return now - (Number.isFinite(startedAt) ? startedAt : lease.mtimeMs);
}

/** Only a missing file means "no lease"; any other errno is a real failure. */
function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function readLease(filePath: string, epoch: number): Promise<Lease | undefined> {
  let stat;
  let holder: LockHolder | undefined;
  try {
    stat = await fsp.stat(filePath);
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    // The lease vanished between the stat and the read: it is genuinely gone.
    if (isMissing(err)) return undefined;
    // Any other read failure is inconclusive. Reporting no owner here would
    // let a live holder's lease age out of HANDSHAKE_MS and be outranked.
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as LockHolder;
    if (parsed && typeof parsed === "object" && typeof parsed.token === "string") holder = parsed;
  } catch {
    // Read successfully but empty or torn: a handshake in progress. Keep the
    // mtime only and let the caller decide by age.
  }
  return { epoch, filePath, mtimeMs: stat.mtimeMs, holder };
}

async function listLeases(dir: string, prefix: string): Promise<Lease[]> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    // A missing directory means no lease has ever been taken. Any other error
    // (EIO, ESTALE, EMFILE) must not read as "no leases": doing so makes a
    // waiter claim an epoch a live holder already occupies.
    if (isMissing(err)) return [];
    throw err;
  }
  const leases: Lease[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    if (!/^\d+$/.test(rest)) continue; // e.g. `<prefix>ready.json`
    const lease = await readLease(path.join(dir, name), Number(rest));
    if (lease) leases.push(lease);
  }
  return leases.sort((a, b) => a.epoch - b.epoch);
}

function leasePath(dir: string, prefix: string, epoch: number): string {
  return path.join(dir, `${prefix}${epoch}`);
}

/**
 * Claim `epoch` by creating its file exclusively; at most one process can win a
 * given epoch, and a process that loses simply re-reads the directory.
 */
async function claimEpoch(dir: string, prefix: string, epoch: number, holder: LockHolder): Promise<boolean> {
  await fsp.mkdir(dir, { recursive: true });
  let handle;
  try {
    handle = await fsp.open(leasePath(dir, prefix, epoch), "wx");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    throw err;
  }
  // Tenure starts when the lease is taken, not when this process started looking:
  // a waiter that finally claims after queueing is a fresh holder, and the next
  // waiter must judge its tenure from here rather than inherit our whole wait.
  holder.startedAt = new Date().toISOString();
  try {
    await handle.writeFile(JSON.stringify(holder));
  } catch (err) {
    await handle.close().catch(() => {});
    await removeOwnLease(dir, prefix, epoch, holder);
    throw err;
  }
  try {
    await handle.close();
  } catch (err) {
    // The content landed but the close failed: the lease is unusable to us and
    // still names our live pid, so it would block our own retries for waitMs.
    await removeOwnLease(dir, prefix, epoch, holder);
    throw err;
  }
  return true;
}

const OWNERSHIP_READ_ATTEMPTS = 3;
const OWNERSHIP_READ_BACKOFF_MS = 20;
/** Bounded so an unreadable lease cannot make the removal path spin. */
const OWNERSHIP_REMOVAL_ATTEMPTS = 2;
/** Bounds the last-resort cleanup: ~5 s of retries once the caller has moved on. */
const LATE_CLEANUP_INTERVAL_MS = 250;
const LATE_CLEANUP_ATTEMPTS = 20;

type LeaseRemoval = "removed" | "absent" | "not-ours" | "unknown";

/** One cleanup per lease-and-holder, however often the removal path runs. */
const lateCleanups = new Set<string>();

/**
 * Retry dropping our own lease after the foreground attempts could not identify
 * it. The lease stays under its live name meanwhile — which is what keeps the
 * number excluding other waiters — and this only makes sure it is gone once the
 * reads recover. Unreferenced and bounded, so it never holds the process open and
 * `release()` never waits on a recovery that may never come.
 */
function scheduleOwnLeaseRemoval(
  dir: string,
  prefix: string,
  epoch: number,
  holder: LockHolder,
): void {
  const key = `${leasePath(dir, prefix, epoch)}::${holder.token}`;
  if (lateCleanups.has(key)) return;
  lateCleanups.add(key);
  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    void (async () => {
      const outcome = await removeOwnLease(dir, prefix, epoch, holder, false);
      if (outcome !== "unknown" || attempts >= LATE_CLEANUP_ATTEMPTS) {
        clearInterval(timer);
        lateCleanups.delete(key);
      }
    })();
  }, LATE_CLEANUP_INTERVAL_MS);
  timer.unref();
}

/**
 * The lease `<prefix><epoch>` is ours only if its content carries our token. A
 * read that fails is not the same answer as a read that says "someone else":
 * returning "no owner" would let a live holder age out of the handshake window
 * and be outranked, so a transient error is retried before it is believed.
 */
async function readOwnLeaseWithRetry(filePath: string, epoch: number): Promise<Lease | undefined> {
  let lastError: unknown;
  for (let attempt = 0; attempt < OWNERSHIP_READ_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await sleep(OWNERSHIP_READ_BACKOFF_MS * attempt);
    try {
      return await readLease(filePath, epoch);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/**
 * Remove `<prefix><epoch>` only while it still carries this holder's token. The
 * file can have been pruned and re-claimed by another process in the meantime,
 * and that lease is not ours to delete.
 *
 * A read-then-unlink would still race: the token check proves ownership only at
 * the instant of the read, and the number can be pruned and re-claimed before
 * the unlink lands. So the file is first moved to a name stitched from our own
 * token, which no other holder can be using, and the token is verified *there*.
 * Every unlink below is then on a path only this holder could have created.
 */
async function removeOwnLease(
  dir: string,
  prefix: string,
  epoch: number,
  holder: LockHolder,
  scheduleLate = true,
): Promise<LeaseRemoval> {
  const numbered = leasePath(dir, prefix, epoch);
  let outcome: LeaseRemoval = "unknown";

  // An inconclusive read must never take the lease out of exclusion: `listLeases`
  // ignores the `.releasing` name, so a lease parked there can no longer keep a
  // third process from taking the number while its owner is still initialising.
  // So a moved lease that cannot be identified is put back, and the whole
  // attempt is retried to find out whether it was ours after all.
  for (let attempt = 1; attempt <= OWNERSHIP_REMOVAL_ATTEMPTS; attempt += 1) {
    let current: Lease | undefined;
    try {
      current = await readOwnLeaseWithRetry(numbered, epoch);
    } catch {
      // Unreadable under its live name: touch nothing. Whatever it is, leaving it
      // there keeps the number excluding other waiters.
      outcome = "unknown";
      break;
    }
    // Empty or torn content cannot prove ownership either. Our own write is the
    // only way this file is empty, but a rival can prune and re-claim the number
    // between our open and this check, so an empty path is not proof.
    if (!current) {
      outcome = "absent";
      break;
    }
    if (!current.holder || current.holder.token !== holder.token) {
      outcome = "not-ours";
      break;
    }

    const claimed = `${numbered}.${holder.token}.releasing.${attempt}`;
    try {
      await fsp.rename(numbered, claimed);
    } catch (err) {
      outcome = isMissing(err) ? "absent" : "unknown";
      if (!isMissing(err)) {
        log.debug(`could not take the model download lease for removal: ${(err as Error).message}`);
      }
      break;
    }

    let moved: Lease | undefined;
    try {
      moved = await readOwnLeaseWithRetry(claimed, epoch);
    } catch {
      moved = undefined;
    }

    if (moved?.holder?.token === holder.token) {
      await fsp.rm(claimed, { force: true }).catch(() => {});
      outcome = "removed";
      break;
    }

    // Either a rival re-claimed the number between our read and the rename, or
    // the read was inconclusive. Both restore the file under the numbered name,
    // which `link()` refuses to do if that name is taken again — it fails rather
    // than overwriting whoever holds it now.
    try {
      await fsp.link(claimed, numbered);
    } catch (err) {
      // The number was claimed again while it was held aside. Our copy is the
      // only thing left that could still exclude its owner, so it stays; it just
      // cannot be seen under the numbered name until that lease goes away.
      log.warn(
        `could not restore the model download lease at ${numbered}; ` +
          `left it at ${claimed} (${(err as Error).message})`,
      );
      outcome = "unknown";
      break;
    }
    await fsp.rm(claimed, { force: true }).catch(() => {});

    if (moved?.holder) {
      outcome = "not-ours"; // a confirmed rival: restored, and not ours to touch
      break;
    }
    // Inconclusive: the file is back under its live name, so try to identify it
    // again rather than leaving our own released lease blocking the next run.
    outcome = "unknown";
  }

  // Still unidentifiable after the foreground attempts. The lease is under its
  // live name, which is what keeps the number excluding other waiters, so it is
  // safe to leave while reads fail — but something has to remove it once they
  // recover, or it blocks the next run for the whole `waitMs`.
  if (outcome === "unknown" && scheduleLate) scheduleOwnLeaseRemoval(dir, prefix, epoch, holder);
  return outcome;
}

/**
 * Drop leases below ours that nobody is using, so the directory does not grow
 * one file per download. A lease that is still live is never touched, even when
 * it is outranked: only its own owner deletes it.
 */
async function pruneOlderLeases(
  dir: string,
  prefix: string,
  epoch: number,
  staleMs: number,
): Promise<void> {
  const now = Date.now();
  let leases: Lease[];
  try {
    leases = await listLeases(dir, prefix);
  } catch (err) {
    // Best-effort tidying after we already own our lease: failing here would
    // throw away a lock we hold, so leave the dead leases for the next winner.
    log.debug(`could not prune old model download leases: ${(err as Error).message}`);
    return;
  }
  for (const lease of leases) {
    if (lease.epoch >= epoch) continue;
    if (leaseIsLive(lease, staleMs, now)) continue;
    await fsp.rm(lease.filePath, { force: true }).catch(() => {});
  }
}

const NO_LOCK: ModelLock = { async release() {} };

/**
 * Serialise model initialisation across processes that share one cache
 * directory. fastembed writes a fixed `<file>.part` and renames it into place,
 * so two first-use processes downloading the same model into the same directory
 * race: whichever renames first wins and the other fails with ENOENT.
 *
 * The lease is a numbered file `<prefix><epoch>`, claimed with `open(…, "wx")`.
 * The authoritative lease is the highest-numbered one whose owner is still
 * running, so no process ever removes another's lease to make progress: a dead
 * holder is simply outranked by the next epoch, and two waiters racing for that
 * epoch are separated by the exclusive create. That keeps reclamation free of
 * the check-then-delete race a "is it stale? then unlink it" scheme has.
 *
 * A holder heartbeats its lease while it works, and only while the token on disk
 * is still its own. A waiter takes the next epoch only when no lease above it is
 * live, so a holder that was killed, or one on another machine whose heartbeat
 * went quiet for `staleMs`, frees the queue without any timeout being reached.
 *
 * `waitMs` remains as the last resort for a holder that is alive but wedged. It
 * bounds the *holder's tenure*, not the waiter's patience: a waiter may replace
 * the current holder only once that holder has itself held the lease for longer
 * than `waitMs`. So one wedged download is replaced exactly once — the
 * replacement is a fresh holder and is not replaced in turn until it too has run
 * past the ceiling — and no holder can hang the CLI forever. The bound is
 * therefore "a download runs for at most `waitMs` before another process may
 * take over", measured from when each holder claimed.
 *
 * Returns a no-op lock when the cache directory is not writable: the model is
 * either already there (init downloads nothing) or init reports the real
 * permission error instead of a confusing lock failure.
 */
export async function acquireModelCacheLock(
  cacheDir: string,
  fastembedKey: string,
  opts: ModelLockOptions = {},
): Promise<ModelLock> {
  const { lockDir, leasePrefix: prefix } = modelCacheBookkeepingPaths(cacheDir, fastembedKey);
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  const holder: LockHolder = {
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    token: randomUUID(),
  };
  const startedAt = Date.now();
  let announced = false;
  let overrode = false;
  const myPath = () => leasePath(lockDir, prefix, myEpoch);
  let myEpoch = 0;

  for (;;) {
    let leases: Lease[];
    try {
      leases = await listLeases(lockDir, prefix);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (!UNWRITABLE_CACHE_CODES.has(code)) throw err;
      log.debug(`model cache ${cacheDir} is not readable (${code}); continuing without the lock`);
      return NO_LOCK;
    }

    const now = Date.now();
    const live = leases.filter((lease) => leaseIsLive(lease, staleMs, now));
    const epoch = (leases.at(-1)?.epoch ?? 0) + 1;

    if (live.length === 0) {
      const claim = async (): Promise<boolean> => claimEpoch(lockDir, prefix, epoch, holder);
      try {
        if (!(await claim())) {
          // Lost the race for that epoch: re-read, the winner is live in it now.
          await sleep(pollMs);
          continue;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (!UNWRITABLE_CACHE_CODES.has(code)) throw err;
        log.debug(`model cache ${cacheDir} is not writable (${code}); continuing without the lock`);
        return NO_LOCK;
      }

      // From here the epoch file is ours. Winning the exclusive create only
      // proves nobody else picked this number; the directory can change
      // between our listing and the create, so re-read before trusting it and
      // give the epoch back if another live lease is present. Every failure
      // below must drop the file we just made: it carries our own live pid, so
      // a stranded lease would block this process and every other for waitMs.
      let others: Lease[];
      try {
        const listed = await listLeases(lockDir, prefix);
        // Our write can land in an unlinked inode: if we stalled past the
        // handshake window another process can prune our empty epoch and take
        // the same number, and the lease on disk at `epoch` is then its. Only
        // our token there proves the epoch is ours.
        if (listed.find((lease) => lease.epoch === epoch)?.holder?.token !== holder.token) {
          await sleep(pollMs);
          continue;
        }
        others = listed.filter(
          (lease) => lease.epoch !== epoch && leaseIsLive(lease, staleMs, Date.now()),
        );
      } catch (err) {
        // The directory listing failed, but our own file may still be readable,
        // and it carries our pid: delete it only if the token proves it is ours.
        await removeOwnLease(lockDir, prefix, epoch, holder);
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (!UNWRITABLE_CACHE_CODES.has(code)) throw err;
        log.debug(`model cache ${cacheDir} is not readable (${code}); continuing without the lock`);
        return NO_LOCK;
      }
      if (others.length > 0) {
        await removeOwnLease(lockDir, prefix, epoch, holder);
        await sleep(pollMs);
        continue;
      }
      myEpoch = epoch;
      break;
    }

    if (!announced) {
      announced = true;
      opts.onWait?.(Date.now() - startedAt);
    }

    // The deadline is the current holder's tenure, not this waiter's patience.
    // Judged by patience, every waiter queued behind one wedged writer would
    // reach its own deadline in turn and claim a higher epoch each time, so a
    // healthy replacement that had only just started could be replaced again.
    // The holder is the highest live lease, so its tenure is what an override
    // has to justify.
    const head = live.at(-1)!;
    if (Date.now() >= startedAt + waitMs && leaseTenure(head, Date.now()) >= waitMs) {
      log.warn(
        `model download lease held for over ${Math.round(waitMs / 1000)}s ` +
          `(pid ${head.holder?.pid ?? "unknown"} on ${head.holder?.host ?? "unknown host"}); ` +
          "overriding it",
      );
      try {
        if (await claimEpoch(lockDir, prefix, epoch, holder)) {
          myEpoch = epoch;
          overrode = true;
          break;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (!UNWRITABLE_CACHE_CODES.has(code)) throw err;
        log.debug(`model cache ${cacheDir} is not writable (${code}); continuing without the lock`);
        return NO_LOCK;
      }
    }

    await sleep(pollMs);
  }

  await pruneOlderLeases(lockDir, prefix, myEpoch, staleMs);
  if (overrode) log.warn(`overrode the model download lease at ${myPath()}`);

  // Refresh the lease we hold, and only that: a number we were pruned out of is
  // someone else's lease now, and touching it would keep a dead successor looking
  // alive to waiters on another host. A lease that is no longer ours stops the
  // heartbeat instead.
  const heartbeat = setInterval(() => {
    void (async () => {
      const current = await readLease(myPath(), myEpoch).catch(() => undefined);
      if (!current || current.holder?.token !== holder.token) {
        clearInterval(heartbeat);
        return;
      }
      const now = new Date();
      await fsp.utimes(myPath(), now, now).catch(() => {});
    })();
  }, heartbeatMs);
  heartbeat.unref();

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      // Only ever our own lease, and only while it is still ours: an epoch we
      // were overridden on never carries our token any more, and the removal
      // itself must not race a rival that re-claimed the number.
      await removeOwnLease(lockDir, prefix, myEpoch, holder);
    },
  };
}

async function listCacheFiles(cacheDir: string): Promise<Record<string, number> | undefined> {
  const files: Record<string, number> = {};
  const walk = async (dir: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === BOOKKEEPING_DIR) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        // A link is not a file we can vouch for: the target lives outside this
        // walk, so a stamp recorded here would not notice the target going away.
        throw new Error(`symbolic link in the model cache: ${abs}`);
      }
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile() && !entry.name.endsWith(".part")) {
        files[path.relative(cacheDir, abs).split(path.sep).join("/")] = (await fsp.stat(abs)).size;
      }
    }
  };
  try {
    await walk(cacheDir);
  } catch (err) {
    // A directory that vanished mid-scan, or any readdir or stat failure, would
    // record too few files, so a later deletion of the ones it missed would
    // still read as ready. Refuse to publish the inventory.
    log.debug(`could not inventory the model cache for the readiness stamp: ${(err as Error).message}`);
    return undefined;
  }
  // An empty inventory would make isModelCacheReady() true for every later run,
  // including after the weights are deleted.
  if (Object.keys(files).length === 0) return undefined;
  return files;
}

/**
 * Record that this model finished initialising, together with the size of every
 * file in the cache at that moment. The next run reuses the model without taking
 * the lock only while each recorded file is still present and unchanged, so a
 * deleted or half-removed cache falls back to the serialised path.
 *
 * The snapshot covers the whole cache rather than one model's directory, which
 * fastembed names internally. Recording more than necessary only makes a later
 * run take the lock it would otherwise skip — it never allows an unguarded
 * download when a file has gone missing.
 */
export async function recordModelCacheReady(
  cacheDir: string,
  fastembedKey: string,
  model: string,
): Promise<void> {
  const { stampPath } = modelCacheBookkeepingPaths(cacheDir, fastembedKey);
  const files = await listCacheFiles(cacheDir);
  if (!files) return;
  const stamp: ModelCacheStamp = {
    version: STAMP_VERSION,
    fastembedKey,
    model,
    files,
    timestamp: new Date().toISOString(),
  };
  const tmp = `${stampPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fsp.mkdir(path.dirname(stampPath), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(stamp));
    await fsp.rename(tmp, stampPath);
  } catch (err) {
    // Unreadable bookkeeping must not reject an initialization that succeeded.
    await fsp.rm(tmp, { force: true }).catch(() => {});
    log.debug(`could not record model cache readiness: ${(err as Error).message}`);
  }
}

export async function isModelCacheReady(cacheDir: string, fastembedKey: string): Promise<boolean> {
  const { stampPath } = modelCacheBookkeepingPaths(cacheDir, fastembedKey);
  let stamp: ModelCacheStamp;
  try {
    stamp = JSON.parse(await fsp.readFile(stampPath, "utf8")) as ModelCacheStamp;
  } catch {
    return false;
  }
  if (
    !stamp ||
    stamp.version !== STAMP_VERSION ||
    stamp.fastembedKey !== fastembedKey ||
    !stamp.files ||
    typeof stamp.files !== "object" ||
    // A stamp with no files would vouch for a cache whose weights may be gone.
    Object.keys(stamp.files).length === 0
  ) {
    return false;
  }
  for (const [rel, size] of Object.entries(stamp.files)) {
    let stat;
    try {
      stat = await fsp.stat(path.join(cacheDir, rel));
    } catch {
      return false;
    }
    if (!stat.isFile() || stat.size !== size) return false;
  }
  return true;
}
