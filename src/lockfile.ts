import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AutoEmbedError, ExitCode } from "./errors.js";

export const LOCKFILE_DIR = ".auto-embed";

/** The lockfile version this build reads and writes. */
export const LOCKFILE_VERSION = 2;

/**
 * Version 1, kept only to read a lockfile an older build wrote. It has no
 * destination identity, no refresh intent, and no record of the run that owns a
 * `pending` replacement. A v1 build parses a v2 file into a ZodError (its
 * `version` is `z.literal(1)`), which `parseLockfileAt` turns into an integrity
 * refusal — that is what keeps a downgrade from silently dropping `pending`.
 */
const LockfileV1Schema = z.object({
  version: z.literal(1),
  sourcePath: z.string(),
  sourceHash: z.string().length(64),
  chunkerVersion: z.string(),
  embeddingProvider: z.string(),
  embeddingModel: z.string(),
  dimensions: z.number().int().positive(),
  collection: z.string(),
  vectorDb: z.string(),
  planHash: z.string().length(64),
  chunks: z.array(
    z.object({
      id: z.string().length(16),
      meta: z.record(z.unknown()),
    }),
  ),
  pending: z.array(z.string().length(16)).optional(),
  timestamp: z.string().datetime(),
});
type LockfileV1 = z.infer<typeof LockfileV1Schema>;

export const LockfileSchema = z.object({
  version: z.literal(2),
  sourcePath: z.string(),
  sourceHash: z.string().length(64),
  chunkerVersion: z.string(),
  embeddingProvider: z.string(),
  embeddingModel: z.string(),
  dimensions: z.number().int().positive(),
  collection: z.string(),
  vectorDb: z.string(),
  /**
   * Fingerprint of the *destination* these rows were written to, not just the
   * adapter name: two Chroma servers both holding a collection called `docs`
   * are otherwise indistinguishable, and a repointed `CHROMA_URL` would let
   * this lockfile's row set authorise deletes on the other one. See
   * `targetFingerprint` in `vector-dbs/identity.ts`.
   *
   * Absent only on a lockfile migrated from version 1, where the identity was
   * never recorded: absent means "unknown", which the pipeline never trusts for
   * a same-target decision.
   */
  target: z.string().length(16).optional(),
  planHash: z.string().length(64),
  chunks: z.array(
    z.object({
      id: z.string().length(16),
      meta: z.record(z.unknown()),
    }),
  ),
  // IDs whose stored payload must be replaced wholesale (delete, then upsert):
  // their row may already be gone, so the lockfile must not claim they are
  // current. Written before the delete and cleared by the run that replaces them.
  pending: z.array(z.string().length(16)).optional(),
  // IDs whose metadata is being rewritten in place (`db.updateMetadata`). Kept
  // apart from `pending` because the two recover differently: a replacement is
  // re-upserted (its row may be gone), while a refresh is re-applied to a row
  // that is still there and whose vector and text are untouched. Written before
  // the refresh and cleared by the run that completes, so a run that dies
  // mid-refresh cannot leave the up-to-date check blessing stale payloads.
  pendingRefresh: z.array(z.string().length(16)).optional(),
  // Retractions a version 1 lockfile recorded. Version 1 named no destination,
  // so its record says "this row was meant to go" without saying *where* — it is
  // carried forward as evidence and is never a delete authorization here. Absent
  // means none, which is every lockfile written by a 2.x build.
  legacyPending: z.array(z.string().length(16)).optional(),
  timestamp: z.string().datetime(),
});
export type Lockfile = z.infer<typeof LockfileSchema>;

/**
 * Identity a lockfile is keyed by: the source path relative to `baseDir`, so a
 * checkout that moves keeps its idempotency state (and a fresh CI clone with the
 * same layout reuses the committed lockfiles). A source outside `baseDir` has no
 * stable relative form — `../` would encode the absolute prefix right back — so
 * it deliberately falls back to the absolute path.
 */
export function lockfileSourceKey(sourcePath: string, baseDir: string = process.cwd()): string {
  const base = path.resolve(baseDir);
  const abs = path.resolve(base, sourcePath);
  const rel = path.relative(base, abs);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return abs;
  }
  return rel.split(path.sep).join("/");
}

/** Lockfile path: <baseDir>/.auto-embed/<sha256(sourceKey)[:16]>.lock.json. */
export function lockfilePathFor(sourcePath: string, baseDir: string = process.cwd()): string {
  const key = lockfileSourceKey(sourcePath, baseDir);
  const id = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  return path.join(baseDir, LOCKFILE_DIR, `${id}.lock.json`);
}

/**
 * Run-lock path for one source: <baseDir>/.auto-embed/<same id>.run.lock. It
 * carries the same source key as the lockfile, so two runs of one source
 * contend on one path while runs of different sources stay parallel.
 */
export function runLockPathFor(sourcePath: string, baseDir: string = process.cwd()): string {
  return lockfilePathFor(sourcePath, baseDir).replace(/\.lock\.json$/, ".run.lock");
}

/**
 * Pre-1.3 lockfiles were named from the absolute path. Their vectors are keyed
 * by bare chunk IDs and their chunk IDs come from the old hash, so an upgrade
 * must read them once to learn which rows to delete after the replacements land.
 */
export function legacyLockfilePathFor(
  sourcePath: string,
  baseDir: string = process.cwd(),
): string {
  const abs = path.resolve(path.resolve(baseDir), sourcePath);
  const id = crypto.createHash("sha256").update(abs).digest("hex").slice(0, 16);
  return path.join(baseDir, LOCKFILE_DIR, `${id}.lock.json`);
}

function invalidLockfile(lockPath: string, reason: string): AutoEmbedError {
  return new AutoEmbedError(
    `Lockfile at ${lockPath} is invalid: ${reason}`,
    ExitCode.Integrity,
    "Delete the lockfile to re-embed from scratch.",
  );
}

/**
 * Read a version 1 lockfile as version 2. What it did not record is assumed
 * unknown, never guessed: no destination identity (so a run may not treat its
 * row set as evidence about the server it is pointed at), and no refresh intent
 * (a v1 build never wrote one). `pending` keeps exactly its v1 meaning — an ID
 * withdrawn from `chunks` before its delete — and needs no owner, because the
 * per-source run lock (`embed/run-lock.ts`) is what guarantees no other run is
 * mid-replacement on this source while this one reads it.
 */
function upgradeLockfileV1(lock: LockfileV1): Lockfile {
  // A version 1 `pending` is a retraction with no destination attached, so it
  // moves to `legacyPending`: `pending` means "this destination's unfinished
  // delete", and only a record that came from this destination may authorize
  // one.
  return {
    ...lock,
    version: 2,
    target: undefined,
    pending: [],
    legacyPending: lock.pending ?? [],
    pendingRefresh: [],
  };
}

async function parseLockfileAt(lockPath: string): Promise<Lockfile | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AutoEmbedError(
      `Lockfile at ${lockPath} is not valid JSON.`,
      ExitCode.Integrity,
      "Delete the lockfile to re-embed from scratch.",
    );
  }
  const version = (parsed as { version?: unknown } | null)?.version;
  try {
    if (version === 1) return upgradeLockfileV1(LockfileV1Schema.parse(parsed));
    if (version !== LOCKFILE_VERSION) {
      // An unrecognised version is refused rather than migrated: a newer build
      // may have added intent this one cannot preserve, and silently rewriting
      // the file would destroy it (the exact failure a shared v1 schema had).
      throw new AutoEmbedError(
        `Lockfile at ${lockPath} has schema version ${String(version)}, but this build of auto-embed understands version ${LOCKFILE_VERSION}.`,
        ExitCode.Integrity,
        "Upgrade auto-embed if the lockfile came from a newer release, or delete the lockfile to re-embed from scratch.",
      );
    }
    return LockfileSchema.parse(parsed);
  } catch (err) {
    if (err instanceof z.ZodError) {
      const first = err.issues[0];
      const where = first?.path.length ? ` (at ${first.path.join(".")})` : "";
      throw invalidLockfile(lockPath, `${first?.message ?? "unknown"}${where}`);
    }
    throw err;
  }
}

/**
 * One-shot upgrade path: the pre-1.3 absolute-path lockfile name. Its chunk IDs
 * come from the old hash, so the pipeline reads it only to learn which stale
 * vectors to delete once the replacement upserts have landed.
 */
export async function readLegacyLockfile(
  sourcePath: string,
  baseDir?: string,
): Promise<Lockfile | null> {
  return parseLockfileAt(legacyLockfilePathFor(sourcePath, baseDir));
}

export async function hashFile(sourcePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  try {
    for await (const chunk of fs.createReadStream(sourcePath)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AutoEmbedError(`File not found: ${sourcePath}`, ExitCode.UserConfig);
    }
    throw new AutoEmbedError(
      `Failed to hash ${sourcePath}: ${(err as Error).message}`,
      ExitCode.Integrity,
    );
  }
}

export async function readLockfile(sourcePath: string, baseDir?: string): Promise<Lockfile | null> {
  return parseLockfileAt(lockfilePathFor(sourcePath, baseDir));
}

export async function writeLockfile(lock: Lockfile, baseDir?: string): Promise<string> {
  const base = path.resolve(baseDir ?? process.cwd());
  const stored: Lockfile = { ...lock, sourcePath: lockfileSourceKey(lock.sourcePath, base) };
  const lockPath = lockfilePathFor(stored.sourcePath, base);
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const tmp = `${lockPath}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(stored, null, 2) + "\n");
  await fsp.rename(tmp, lockPath);
  const legacyPath = legacyLockfilePathFor(stored.sourcePath, base);
  if (legacyPath !== lockPath) await fsp.rm(legacyPath, { force: true });
  return lockPath;
}

export function lockfileExists(sourcePath: string, baseDir?: string): boolean {
  return fs.existsSync(lockfilePathFor(sourcePath, baseDir));
}

export interface ChunkDiff {
  added: string[];
  removed: string[];
  kept: string[];
}

export function diffChunks(oldIds: string[], newIds: string[]): ChunkDiff {
  const oldSet = new Set(oldIds);
  const newSet = new Set(newIds);
  const added: string[] = [];
  const removed: string[] = [];
  const kept: string[] = [];
  for (const id of newIds) {
    if (oldSet.has(id)) kept.push(id);
    else added.push(id);
  }
  for (const id of oldIds) {
    if (!newSet.has(id)) removed.push(id);
  }
  return { added, removed, kept };
}
