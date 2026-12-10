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
  /**
   * A holder is overridable once it has itself held the lease this long: the
   * bound on one download, not on a waiter's patience.
   */
  waitMs?: number;
  pollMs?: number;
  onWait?: (waitedMs: number) => void;
}

export interface ModelLock {
  /** Releases the lock; safe to call more than once. */
  release(): Promise<void>;
}

interface LockHolder {
  pid: number;
  /** Written for provenance only: a lease from elsewhere is not coordinated with. */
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
const DEFAULT_POLL_MS = 250;
/** An empty lease is mid-handshake for this long before it counts as abandoned. */
const HANDSHAKE_MS = 5_000;
const UNWRITABLE_CACHE_CODES = new Set(["EACCES", "EPERM", "EROFS", "ENOTDIR"]);
/**
 * How many times a refused lease read is retried before it is reported as a real
 * failure. Such a refusal is not a read-only cache: the lease directory is
 * churned by every waiter, and on Windows a name another holder has just
 * unlinked stays delete-pending while a handle on it is still open, so
 * `readdir` still lists it while every open of it fails with EACCES for a few
 * milliseconds.
 */
const UNWRITABLE_RETRY_ATTEMPTS = 4;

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
 * The pid decides, and only a pid on this machine can be probed: a killed holder
 * is abandoned the moment it is gone, and a live one is respected however long it
 * has been running. A lease taken on another machine is not coordinated with at
 * all — see the module comment — because there is no way to ask it whether it is
 * still alive. An empty lease is a writer that created its file but has not yet
 * filled it in; that is normal for a few milliseconds and abandoned after
 * `HANDSHAKE_MS`.
 */
function leaseIsLive(lease: Lease, now: number): boolean {
  const holder = lease.holder;
  if (!holder) return now - lease.mtimeMs < HANDSHAKE_MS;
  if (holder.host !== os.hostname()) return false;
  return pidAlive(holder.pid);
}

/**
 * How long the holder itself has held the lease. Tenure runs from when the lease
 * was claimed, so a waiter that has only just taken over counts as a fresh
 * holder; that is what stops several waiters replacing each other in turn.
 */

function leaseTenure(lease: Lease, now: number): number {
  const startedAt = lease.holder ? Date.parse(lease.holder.startedAt) : Number.NaN;
  return now - (Number.isFinite(startedAt) ? startedAt : lease.mtimeMs);
}

/** Only a missing file means "no lease"; any other errno is a real failure. */
function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

/**
 * Whether a throwaway name can be created in the bookkeeping directory. A lease
 * that cannot be read is not the same answer as a cache that cannot be written:
 * on Windows a name another holder has just unlinked stays delete-pending while
 * a handle on it is still open, so `readdir` lists it while every open of it is
 * refused with EACCES, and the directory itself is perfectly writable. Only a
 * cache that refuses this probe may be entered without the lock.
 */
async function cacheIsWritable(dir: string): Promise<boolean> {
  const probe = path.join(dir, `.probe-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    await fsp.mkdir(dir, { recursive: true });
    const handle = await fsp.open(probe, "wx");
    await handle.close();
    return true;
  } catch {
    return false;
  } finally {
    await fsp.rm(probe, { force: true }).catch(() => {});
  }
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
 * Remove `<prefix><epoch>` only while it still carries this holder's token. A
 * watcher may have pruned an abandoned number and a new holder claimed it, and
 * that lease is not ours to delete. On one machine that cannot happen while this
 * process is alive — pruning skips any lease naming a live pid — so the check is
 * a guard, not a protocol: it is what stops an overridden holder from deleting
 * the successor that replaced it.
 *
 * Returns whether the number is provably free of this holder: true when the lease
 * is gone or carries somebody else's token (so the next read waits on them, not
 * on us), false when the file could not be read or is still an empty handshake —
 * that may be this process's own failed claim, which would be waited on as the
 * live holder.
 */
async function removeOwnLease(
  dir: string,
  prefix: string,
  epoch: number,
  holder: LockHolder,
): Promise<boolean> {
  const leasePathForUs = leasePath(dir, prefix, epoch);
  let current: Lease | undefined;
  try {
    current = await readOwnLeaseWithRetry(leasePathForUs, epoch);
  } catch {
    // Unreadable after the retries, so ownership cannot be proven and the file is
    // left alone. It stays visible to other waiters, which is what keeps the
    // number excluding them; deleting on a guess would be worse.
    return false;
  }
  if (!current) return true;
  if (current.holder && current.holder.token !== holder.token) return true;
  if (!current.holder) return false;
  try {
    await fsp.rm(leasePathForUs, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop leases below ours that nobody is using, so the directory does not grow
 * one file per download. A lease that is still live is never touched, even when
 * it is outranked: only its own owner deletes it.
 */
async function pruneOlderLeases(dir: string, prefix: string, epoch: number): Promise<void> {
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
    if (leaseIsLive(lease, now)) continue;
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
 * A waiter takes the next epoch only when no lease above it is live, so a holder
 * that was killed frees the queue the moment its pid is gone — no timeout has to
 * be reached. Liveness is a pid probe, which is why this coordinates processes on
 * one machine only: a lease taken elsewhere is never waited for and never waits
 * for us, because there is no way to ask it whether it is still running.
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
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;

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
  /** Refusals that happened before this process held anything. */
  let claimRefusals = 0;
  /** Refusals that happened while verifying a lease it has just claimed. */
  let verifyRefusals = 0;

  /**
   * What an errno from the bookkeeping means: wait and look again, give up on the
   * lock for this run, or report it. Anything that is not a writability code is a
   * real failure, and is rethrown rather than read as "nobody else is here".
   *
   * A cache that refuses the write probe is genuinely unusable, and going on
   * without the lock cannot admit a second download because no holder could be
   * downloading into it either. A cache that takes the probe has only refused one
   * lease, which on Windows is what a name the last holder unlinked and has not
   * finished deleting does: that is retried, and then reported — never turned
   * into a grant beside a holder that may still be live.
   */
  const bookkeepingFailure = async (
    err: unknown,
    phase: "claim" | "verify",
  ): Promise<"retry" | "unusable"> => {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (!UNWRITABLE_CACHE_CODES.has(code)) throw err;
    if (!(await cacheIsWritable(lockDir))) {
      log.debug(`model cache ${cacheDir} is not writable (${code}); continuing without the lock`);
      return "unusable";
    }
    // Each phase keeps its own budget. A claim that lands must not forgive a
    // verification that keeps being refused: sharing one counter let a refused
    // post-claim listing retry for ever, because the next claim cleared it.
    const refusals = phase === "claim" ? (claimRefusals += 1) : (verifyRefusals += 1);
    if (refusals < UNWRITABLE_RETRY_ATTEMPTS) {
      await sleep(pollMs);
      return "retry";
    }
    throw err;
  };

  for (;;) {
    let leases: Lease[];
    try {
      leases = await listLeases(lockDir, prefix);
    } catch (err) {
      if ((await bookkeepingFailure(err, "claim")) === "retry") continue;
      return NO_LOCK;
    }

    const now = Date.now();
    const live = leases.filter((lease) => leaseIsLive(lease, now));
    const epoch = (leases.at(-1)?.epoch ?? 0) + 1;

    if (live.length === 0) {
      const claim = async (): Promise<boolean> => claimEpoch(lockDir, prefix, epoch, holder);
      try {
        if (!(await claim())) {
          // Lost the race for that epoch: re-read, the winner is live in it now.
          await sleep(pollMs);
          continue;
        }
        // A claim that lands clears the slate: only failures that keep the
        // bookkeeping unusable from one attempt to the next add up.
        claimRefusals = 0;
      } catch (err) {
        if ((await bookkeepingFailure(err, "claim")) !== "retry") return NO_LOCK;
        // A claim can fail once its lease file exists, and its own rollback can
        // fail to read that file back. Retrying from there would list this
        // process's own lease as a live holder and queue behind it until waitMs,
        // so the cleanup is tried again here and a lease that still will not go
        // is reported instead of waited on.
        if (await removeOwnLease(lockDir, prefix, epoch, holder)) continue;
        throw err;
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
        verifyRefusals = 0;
        // Our write can land in an unlinked inode: if we stalled past the
        // handshake window another process can prune our empty epoch and take
        // the same number, and the lease on disk at `epoch` is then its. Only
        // our token there proves the epoch is ours.
        //
        // The listing itself can be the unreliable one, missing the file we just
        // wrote. A read of that one path settles it and cannot be wrong: it
        // deletes a lease carrying our token, which a stale listing would
        // otherwise strand on disk naming our own live pid and hold this process
        // and every other for the whole waitMs, and it leaves a rival's alone.
        if (listed.find((lease) => lease.epoch === epoch)?.holder?.token !== holder.token) {
          await removeOwnLease(lockDir, prefix, epoch, holder);
          await sleep(pollMs);
          continue;
        }
        others = listed.filter(
          (lease) => lease.epoch !== epoch && leaseIsLive(lease, Date.now()),
        );
      } catch (err) {
        // The directory listing failed, but our own file may still be readable,
        // and it carries our pid: delete it only if the token proves it is ours.
        const cleared = await removeOwnLease(lockDir, prefix, epoch, holder);
        if ((await bookkeepingFailure(err, "verify")) !== "retry") return NO_LOCK;
        if (cleared) continue;
        throw err;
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
      // The claim and its verification have different failure rules, and the
      // claim's handler must not swallow a verification that gave up: the lease
      // is already back on disk by then, and starting init beside the holder we
      // meant to replace is the double grant this lock exists to prevent.
      let claimed = false;
      try {
        claimed = await claimEpoch(lockDir, prefix, epoch, holder);
      } catch (err) {
        if ((await bookkeepingFailure(err, "claim")) !== "retry") return NO_LOCK;
        if (await removeOwnLease(lockDir, prefix, epoch, holder)) continue;
        throw err;
      }
      if (claimed) {
        // Deciding to override and taking the number are two steps, and the
        // holder can release in between: a fresh initializer then claims a
        // lower number in the emptied directory, and we would enter behind a
        // holder whose tenure was never judged. Keeping the epoch needs the
        // lease we decided against to still be the only other live one.
        let listed: Lease[];
        try {
          listed = await listLeases(lockDir, prefix);
          verifyRefusals = 0;
        } catch (err) {
          const cleared = await removeOwnLease(lockDir, prefix, epoch, holder);
          if ((await bookkeepingFailure(err, "verify")) !== "retry") return NO_LOCK;
          if (cleared) continue;
          throw err;
        }
        // Our write can land in an unlinked inode here too, so only our token
        // at `epoch` proves the file there is ours; one a rival owns stays.
        if (listed.find((lease) => lease.epoch === epoch)?.holder?.token !== holder.token) {
          await sleep(pollMs);
          continue;
        }
        const newcomer = listed.some(
          (lease) =>
            lease.epoch !== epoch &&
            leaseIsLive(lease, Date.now()) &&
            lease.holder?.token !== head.holder?.token,
        );
        if (!newcomer) {
          myEpoch = epoch;
          overrode = true;
          break;
        }
        await removeOwnLease(lockDir, prefix, epoch, holder);
        await sleep(pollMs);
        continue;
      }
    }

    await sleep(pollMs);
  }

  await pruneOlderLeases(lockDir, prefix, myEpoch);
  if (overrode) log.warn(`overrode the model download lease at ${myPath()}`);

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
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
