import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AutoEmbedError, ExitCode } from "./errors.js";
import { LOCKFILE_DIR } from "./lockfile.js";

export const JOBS_DIR = "jobs";

const ChunkIdSchema = z.string().length(16);

export const JobManifestSchema = z.object({
  version: z.literal(1),
  jobKey: z.string().length(64),
  sourcePath: z.string(),
  sourceHash: z.string().length(64),
  planHash: z.string().length(64),
  embeddingProvider: z.string(),
  embeddingModel: z.string(),
  dimensions: z.number().int().positive(),
  collection: z.string(),
  vectorDb: z.string(),
  /** Destination fingerprint; absent when the adapter cannot name its server. */
  target: z.string().optional(),
  /** Chunker identity; a version bump must never resume another version's job. */
  chunkerVersion: z.string(),
  targetChunkIds: z.array(ChunkIdSchema),
  removedChunkIds: z.array(ChunkIdSchema),
  completedChunkIds: z.array(ChunkIdSchema),
  timestamp: z.string().datetime(),
});
export type JobManifest = z.infer<typeof JobManifestSchema>;

export interface JobSpec {
  sourcePath: string;
  sourceHash: string;
  planHash: string;
  embeddingProvider: string;
  embeddingModel: string;
  dimensions: number;
  collection: string;
  vectorDb: string;
  /**
   * The destination fingerprint (adapter plus server), absent when the adapter
   * cannot name its server. A retarget has to reach a job of its own: its
   * checkpoint vouches for rows on that server alone, and a retried retarget to
   * the same destination must be able to resume the batches it already wrote.
   */
  target?: string;
  chunkerVersion: string;
  targetChunkIds: readonly string[];
  removedChunkIds: readonly string[];
}

export interface JobStateOptions {
  baseDir?: string;
  reset?: boolean;
}

export function jobKeyFor(spec: JobSpec): string {
  const canonical = JSON.stringify({
    sourcePath: path.resolve(spec.sourcePath),
    sourceHash: spec.sourceHash,
    planHash: spec.planHash,
    embeddingProvider: spec.embeddingProvider,
    embeddingModel: spec.embeddingModel,
    dimensions: spec.dimensions,
    collection: spec.collection,
    vectorDb: spec.vectorDb,
    target: spec.target ?? null,
    chunkerVersion: spec.chunkerVersion,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function jobManifestPathFor(
  spec: JobSpec,
  baseDir: string = process.cwd(),
): string {
  return path.join(baseDir, LOCKFILE_DIR, JOBS_DIR, `${jobKeyFor(spec)}.job.json`);
}

export async function loadOrCreateJob(
  spec: JobSpec,
  options: JobStateOptions = {},
): Promise<JobManifest> {
  const manifestPath = jobManifestPathFor(spec, options.baseDir);
  if (options.reset) await fsp.rm(manifestPath, { force: true });

  const existing = await readManifest(manifestPath);
  if (existing) {
    assertSameJobKey(existing, spec);
    // The key covers the source, the plan, the model and the target, but not the
    // chunk set: the same job reaches a different target set when the lockfile
    // moved under it (a retarget, a resolved `pending` ID). The checkpoint then
    // describes work this run will not do, and resuming from it would skip rows
    // the retarget has to write, so it is replaced rather than trusted.
    if (sameChunkSet(existing, spec)) return existing;
  }

  const manifest: JobManifest = {
    version: 1,
    jobKey: jobKeyFor(spec),
    sourcePath: path.resolve(spec.sourcePath),
    sourceHash: spec.sourceHash,
    planHash: spec.planHash,
    embeddingProvider: spec.embeddingProvider,
    embeddingModel: spec.embeddingModel,
    dimensions: spec.dimensions,
    collection: spec.collection,
    vectorDb: spec.vectorDb,
    target: spec.target,
    chunkerVersion: spec.chunkerVersion,
    targetChunkIds: [...spec.targetChunkIds],
    removedChunkIds: [...spec.removedChunkIds],
    completedChunkIds: [],
    timestamp: new Date().toISOString(),
  };
  await writeManifest(manifest, options.baseDir);
  return manifest;
}

export async function checkpointJob(
  manifest: JobManifest,
  completedIds: readonly string[],
  options: JobStateOptions = {},
): Promise<JobManifest> {
  const allowed = new Set(manifest.targetChunkIds);
  for (const id of completedIds) {
    if (!allowed.has(id)) {
      throw new AutoEmbedError(
        `Chunk ${id} is not part of job ${manifest.jobKey}.`,
        ExitCode.Integrity,
      );
    }
  }

  const completed = new Set([...manifest.completedChunkIds, ...completedIds]);
  const updated: JobManifest = {
    ...manifest,
    completedChunkIds: manifest.targetChunkIds.filter((id) => completed.has(id)),
    timestamp: new Date().toISOString(),
  };
  await writeManifest(updated, options.baseDir);
  return updated;
}

/**
 * Drop chunk IDs from every job manifest for this source. A checkpoint says a row
 * was written; once the row is deleted, that claim must not survive, or a later
 * run with the same source and plan resumes and skips a chunk that is gone.
 */
export async function forgetCompletedChunks(
  sourcePath: string,
  ids: readonly string[],
  options: JobStateOptions = {},
): Promise<void> {
  if (ids.length === 0) return;
  const base = path.resolve(options.baseDir ?? process.cwd());
  const jobsDir = path.join(base, LOCKFILE_DIR, JOBS_DIR);
  let entries: string[];
  try {
    entries = await fsp.readdir(jobsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const dropped = new Set(ids);
  const target = path.resolve(sourcePath);
  for (const entry of entries) {
    if (!entry.endsWith(".job.json")) continue;
    const manifestPath = path.join(jobsDir, entry);
    // Every manifest in the directory is a candidate, including ones this source
    // never wrote. A file this cleanup cannot read is not one this run is
    // responsible for, and failing the whole run on it would strand the rows the
    // caller has already deleted, so it is skipped rather than thrown.
    const manifest = await readManifest(manifestPath).catch(() => null);
    if (!manifest || path.resolve(manifest.sourcePath) !== target) continue;
    if (!manifest.completedChunkIds.some((id) => dropped.has(id))) continue;
    const updated: JobManifest = {
      ...manifest,
      completedChunkIds: manifest.completedChunkIds.filter((id) => !dropped.has(id)),
      timestamp: new Date().toISOString(),
    };
    // Written back where it was read: the file name is derived from the spec the
    // manifest was created with, not necessarily from its current fields.
    await writeManifestAt(updated, manifestPath);
  }
}

export async function removeJob(
  manifest: JobManifest | JobSpec,
  options: JobStateOptions = {},
): Promise<void> {
  await fsp.rm(jobManifestPathFor(manifest, options.baseDir), { force: true });
}

async function readManifest(manifestPath: string): Promise<JobManifest | null> {
  try {
    const raw = await fsp.readFile(manifestPath, "utf8");
    return JobManifestSchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (err instanceof z.ZodError || err instanceof SyntaxError) {
      throw new AutoEmbedError(
        `Job manifest at ${manifestPath} is invalid.`,
        ExitCode.Integrity,
        "Remove the invalid job file to restart this ingestion safely.",
      );
    }
    throw new AutoEmbedError(
      `Failed to read job manifest ${manifestPath}: ${(err as Error).message}`,
      ExitCode.Integrity,
    );
  }
}

async function writeManifest(manifest: JobManifest, baseDir?: string): Promise<void> {
  await writeManifestAt(manifest, jobManifestPathFor(manifest, baseDir));
}

async function writeManifestAt(manifest: JobManifest, manifestPath: string): Promise<void> {
  await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
  const tempPath = `${manifestPath}.${process.pid}.tmp`;
  try {
    await fsp.writeFile(tempPath, JSON.stringify(manifest, null, 2) + "\n");
    await fsp.rename(tempPath, manifestPath);
  } catch (err) {
    await fsp.rm(tempPath, { force: true });
    throw new AutoEmbedError(
      `Failed to write job manifest ${manifestPath}: ${(err as Error).message}`,
      ExitCode.Integrity,
    );
  }
}

/**
 * A manifest at this path whose key is not this spec's key is not a file this
 * job wrote: the name is derived from the spec, so a mismatch means the
 * directory was hand-edited or two runs disagree about the key function.
 */
function assertSameJobKey(manifest: JobManifest, spec: JobSpec): void {
  if (manifest.jobKey !== jobKeyFor(spec)) {
    throw new AutoEmbedError(
      `Job manifest key mismatch for ${spec.sourcePath}.`,
      ExitCode.Integrity,
      "Remove the invalid job file to restart this ingestion safely.",
    );
  }
}

/**
 * Whether a stored manifest describes the same work as this spec. Anything it
 * retained beyond that — the checkpoint — is dropped by the caller.
 */
function sameChunkSet(manifest: JobManifest, spec: JobSpec): boolean {
  return (
    JSON.stringify(manifest.targetChunkIds) === JSON.stringify(spec.targetChunkIds) &&
    JSON.stringify(manifest.removedChunkIds) === JSON.stringify(spec.removedChunkIds)
  );
}
