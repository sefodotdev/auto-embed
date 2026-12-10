import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AutoEmbedError, ExitCode } from "./errors.js";
import { LOCKFILE_DIR } from "./lockfile.js";

/** Collection manifests live beside the per-source lockfiles. */
export const MANIFEST_DIR = "manifests";

const ChunkIdSchema = z.string().length(16);
const Sha256Schema = z.string().length(64);

/**
 * One source's contribution to a collection: everything needed to decide, on a
 * later run, whether its vectors are still current and exactly which rows belong
 * to it. The lockfile already carries this per file; the manifest repeats the
 * subset the reconciler needs so one collection can be compared against its
 * whole history without scanning `.auto-embed/` for lockfiles.
 */
export const ManifestSourceSchema = z.object({
  sourcePath: z.string(),
  sourceHash: Sha256Schema,
  planHash: Sha256Schema,
  embeddingProvider: z.string(),
  embeddingModel: z.string(),
  dimensions: z.number().int().positive(),
  chunkIds: z.array(ChunkIdSchema),
  ingestedAt: z.string().datetime(),
});
export type ManifestSource = z.infer<typeof ManifestSourceSchema>;

export const CollectionManifestSchema = z.object({
  version: z.literal(1),
  vectorDb: z.string(),
  collection: z.string(),
  sources: z.array(ManifestSourceSchema),
});
export type CollectionManifest = z.infer<typeof CollectionManifestSchema>;

/**
 * Key a manifest is addressed by. A collection name is only unique within one
 * vector DB — and two names that differ only in case collide on a
 * case-insensitive filesystem, which chroma's rules allow — so the digest
 * covers both, and no collection name has to be a legal filename.
 */
export function manifestKeyFor(collection: string, vectorDb: string): string {
  return crypto
    .createHash("sha256")
    .update(`${vectorDb}\u0000${collection}`)
    .digest("hex")
    .slice(0, 16);
}

/** <baseDir>/.auto-embed/manifests/<vectorDb>-<sha256(vectorDb, collection)[:16]>.manifest.json */
export function manifestPathFor(
  collection: string,
  vectorDb: string,
  baseDir: string = process.cwd(),
): string {
  const file = `${vectorDb}-${manifestKeyFor(collection, vectorDb)}.manifest.json`;
  return path.join(baseDir, LOCKFILE_DIR, MANIFEST_DIR, file);
}

export async function readManifest(
  collection: string,
  vectorDb: string,
  baseDir: string = process.cwd(),
): Promise<CollectionManifest | null> {
  const manifestPath = manifestPathFor(collection, vectorDb, baseDir);
  let raw: string;
  try {
    raw = await fsp.readFile(manifestPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AutoEmbedError(
      `Failed to read manifest ${manifestPath}: ${(err as Error).message}`,
      ExitCode.Integrity,
    );
  }
  let manifest: CollectionManifest;
  try {
    manifest = CollectionManifestSchema.parse(JSON.parse(raw));
  } catch (err) {
    if (err instanceof z.ZodError) {
      const first = err.issues[0];
      const where = first?.path.length ? ` (at ${first.path.join(".")})` : "";
      throw new AutoEmbedError(
        `Manifest at ${manifestPath} is invalid: ${first?.message ?? "unknown"}${where}`,
        ExitCode.Integrity,
        "Delete the manifest to rebuild it on the next sync.",
      );
    }
    if (err instanceof SyntaxError) {
      throw new AutoEmbedError(
        `Manifest at ${manifestPath} is not valid JSON.`,
        ExitCode.Integrity,
        "Delete the manifest to rebuild it on the next sync.",
      );
    }
    throw err;
  }
  if (manifest.collection !== collection || manifest.vectorDb !== vectorDb) {
    throw new AutoEmbedError(
      `Manifest at ${manifestPath} describes ${manifest.vectorDb}:"${manifest.collection}", not ${vectorDb}:"${collection}".`,
      ExitCode.Integrity,
      "Delete the manifest to rebuild it on the next sync.",
    );
  }
  return manifest;
}

/**
 * Atomic write: the temp file lands whole before it becomes the manifest, so an
 * interrupted sync leaves the previous manifest readable instead of a fragment.
 * Sources are sorted by path so two runs over the same set produce identical
 * bytes and an unchanged reconciliation can skip the write entirely.
 */
export async function writeManifest(
  manifest: CollectionManifest,
  baseDir: string = process.cwd(),
): Promise<string> {
  const manifestPath = manifestPathFor(manifest.collection, manifest.vectorDb, baseDir);
  const sorted: CollectionManifest = {
    ...manifest,
    sources: [...manifest.sources].sort((a, b) =>
      a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0,
    ),
  };
  await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
  const tmp = `${manifestPath}.${process.pid}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(sorted, null, 2) + "\n");
    await fsp.rename(tmp, manifestPath);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw new AutoEmbedError(
      `Failed to write manifest ${manifestPath}: ${(err as Error).message}`,
      ExitCode.Integrity,
    );
  }
  return manifestPath;
}
