import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { log } from "../log.js";

/**
 * Cross-process bookkeeping for the shared model cache. It lives in a hidden
 * directory beside the model directories fastembed creates:
 *
 *   <cache>/Qdrant_bge-small-en-v1.5-onnx-Q/     fastembed's weights
 *   <cache>/.locks/fast-bge-small-en-v1.5.lock   our download lock
 *   <cache>/.locks/fast-bge-small-en-v1.5.ready.json
 */
const BOOKKEEPING_DIR = ".locks";
const STAMP_VERSION = 1;

export interface ModelLockOptions {
  /** How long to wait for a live holder before taking the lock over anyway. */
  waitMs?: number;
  /**
   * A lock from another host whose heartbeat stopped this long ago is treated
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
/** A reclamation gate older than this was left by a reclaimer that died inside it. */
const RECLAIM_GATE_MS = 10_000;
const UNWRITABLE_CACHE_CODES = new Set(["EACCES", "EPERM", "EROFS", "ENOTDIR"]);

export function modelCacheBookkeepingPaths(
  cacheDir: string,
  fastembedKey: string,
): { lockPath: string; stampPath: string } {
  const slug = fastembedKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dir = path.join(cacheDir, BOOKKEEPING_DIR);
  return {
    lockPath: path.join(dir, `${slug}.lock`),
    stampPath: path.join(dir, `${slug}.ready.json`),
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

async function readHolder(lockPath: string): Promise<LockHolder | undefined> {
  try {
    const parsed = JSON.parse(await fsp.readFile(lockPath, "utf8")) as LockHolder;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function lockIsStale(lockPath: string, staleMs: number): Promise<boolean> {
  let stat;
  try {
    stat = await fsp.stat(lockPath);
  } catch {
    return true; // gone already
  }
  const holder = await readHolder(lockPath);
  if (!holder) {
    // A lock created but not yet written is mid-handshake, not stale; one that
    // stayed empty past the stale window was left behind by a crash in between.
    return Date.now() - stat.mtimeMs > staleMs;
  }
  // Same machine: the pid is authoritative, so a killed holder is cleared at
  // once and a live one is left alone however old its heartbeat looks.
  if (holder.host === os.hostname()) return !pidAlive(holder.pid);
  // Another machine sharing the cache over NFS: no pid to probe, so go by the
  // heartbeat.
  return Date.now() - stat.mtimeMs > staleMs;
}

/**
 * Single-writer gate for lock reclamation. Reclaiming has to happen somewhere,
 * and a bare "is it stale? then delete it" is not atomic: a waiter that judged
 * the lock stale before the previous reclaimer installed a fresh one would move
 * and delete that fresh lock, putting two processes back into fastembed's
 * `.part` files together. So only the holder of `<lock>.reclaim` may inspect and
 * delete the lock, and it re-checks staleness itself while holding it.
 */
async function tryClaimReclaimGate(lockPath: string, token: string): Promise<boolean> {
  const gatePath = `${lockPath}.reclaim`;
  let handle;
  try {
    handle = await fsp.open(gatePath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    // A reclaimer killed inside the gate would block reclamation forever. The
    // critical section is a handful of syscalls, so an old gate is abandoned.
    try {
      const stat = await fsp.stat(gatePath);
      if (Date.now() - stat.mtimeMs > RECLAIM_GATE_MS) await fsp.rm(gatePath, { force: true });
    } catch {
      // vanished; just retry on the next poll
    }
    return false;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
  } finally {
    await handle.close();
  }
  return true;
}

async function releaseReclaimGate(lockPath: string): Promise<void> {
  await fsp.rm(`${lockPath}.reclaim`, { force: true });
}

/**
 * Take over a lock that has been judged stale. The staleness verdict is redone
 * under the gate, so a lock that was replaced between the caller's check and
 * this call is left alone. With `onlyToken`, the lock is replaced only if it is
 * still the exact one the caller saw, which is how the bounded-wait takeover
 * avoids evicting a different, healthy holder.
 */
async function reclaimLock(
  lockPath: string,
  token: string,
  opts: { staleMs: number; onlyToken?: string },
): Promise<boolean> {
  if (!(await tryClaimReclaimGate(lockPath, token))) return false;
  try {
    const holder = await readHolder(lockPath);
    if (!holder) {
      // Created but not yet written, or removed under us. Leave it to its owner.
      return false;
    }
    if (opts.onlyToken !== undefined && holder.token !== opts.onlyToken) return false;
    if (opts.onlyToken === undefined && !(await lockIsStale(lockPath, opts.staleMs))) return false;
    await fsp.rm(lockPath, { force: true });
    return true;
  } finally {
    await releaseReclaimGate(lockPath);
  }
}

async function tryCreateLock(lockPath: string, token: string): Promise<boolean> {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  let handle;
  try {
    handle = await fsp.open(lockPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    const holder: LockHolder = {
      pid: process.pid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      token,
    };
    await handle.writeFile(JSON.stringify(holder));
  } finally {
    await handle.close();
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const NO_LOCK: ModelLock = { async release() {} };

/**
 * Serialise model initialisation across processes that share one cache
 * directory. fastembed writes a fixed `<file>.part` before renaming it into
 * place, so two first-use processes downloading the same model into the same
 * directory race: whichever renames first wins and the other fails with ENOENT.
 *
 * The lock file is refreshed by a heartbeat while held. A waiter clears a lock
 * whose holder is a dead process on this host at once, a lock from another
 * machine sharing the cache once its heartbeat has been silent for `staleMs`,
 * and any lock still held after `waitMs` as a last resort. No holder, however
 * it died or however stuck it became, can wedge the CLI forever.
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
  const { lockPath } = modelCacheBookkeepingPaths(cacheDir, fastembedKey);
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  const token = randomUUID();
  const startedAt = Date.now();
  let deadline = startedAt + waitMs;
  let announced = false;
  let reclaimed = false;

  for (;;) {
    try {
      if (await tryCreateLock(lockPath, token)) break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (!UNWRITABLE_CACHE_CODES.has(code)) throw err;
      log.debug(`model cache ${cacheDir} is not writable (${code}); continuing without the lock`);
      return NO_LOCK;
    }

    if (await lockIsStale(lockPath, staleMs)) {
      if (await reclaimLock(lockPath, token, { staleMs })) reclaimed = true;
      else await sleep(pollMs); // another waiter holds the gate or the lock moved on
      continue; // either way, try to create it again
    }

    if (!announced) {
      announced = true;
      opts.onWait?.(Date.now() - startedAt);
    }

    if (Date.now() >= deadline) {
      const holder = await readHolder(lockPath);
      log.warn(
        `model download lock ${lockPath} has been held for over ${Math.round(waitMs / 1000)}s ` +
          `(pid ${holder?.pid ?? "unknown"}); taking it over`,
      );
      await reclaimLock(lockPath, token, { staleMs, onlyToken: holder?.token });
      deadline = Date.now() + waitMs;
      continue;
    }

    await sleep(pollMs);
  }

  if (reclaimed) log.debug(`cleared a stale model lock at ${lockPath}`);

  const heartbeat = setInterval(() => {
    const now = new Date();
    void fsp.utimes(lockPath, now, now).catch(() => {});
  }, heartbeatMs);
  heartbeat.unref();

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      const holder = await readHolder(lockPath);
      if (holder && holder.token !== token) return; // taken over; not ours to delete
      await fsp.rm(lockPath, { force: true });
    },
  };
}

async function listCacheFiles(cacheDir: string): Promise<Record<string, number>> {
  const files: Record<string, number> = {};
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === BOOKKEEPING_DIR) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile() && !entry.name.endsWith(".part")) {
        try {
          files[path.relative(cacheDir, abs).split(path.sep).join("/")] = (await fsp.stat(abs)).size;
        } catch {
          // vanished between readdir and stat; leave it out of the stamp
        }
      }
    }
  };
  await walk(cacheDir);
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
  const stamp: ModelCacheStamp = {
    version: STAMP_VERSION,
    fastembedKey,
    model,
    files: await listCacheFiles(cacheDir),
    timestamp: new Date().toISOString(),
  };
  const tmp = `${stampPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fsp.mkdir(path.dirname(stampPath), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(stamp));
    await fsp.rename(tmp, stampPath);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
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
    typeof stamp.files !== "object"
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
