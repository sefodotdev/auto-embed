import fsp from "node:fs/promises";
import path from "node:path";
import { chunkSource } from "../chunker/index.js";
import { countTokensSync, primeTokenizer } from "../chunker/tokens.js";
import { Config } from "../config/index.js";
import { EmbeddingProviderName, VectorDbName } from "../config/schema.js";
import { AutoEmbedError, ExitCode } from "../errors.js";
import { hashFile, lockfilePathFor, lockfileSourceKey, readLockfile } from "../lockfile.js";
import {
  CollectionManifest,
  ManifestSource,
  manifestPathFor,
  readManifest,
  writeManifest,
} from "../manifest.js";
import { parseSource } from "../parsers/index.js";
import { EmbedPlan, hashPlan } from "../plan/schema.js";
import { estimateCost } from "../util/cost.js";
import { resolveVectorDb, VectorDB } from "../vector-dbs/index.js";
import { runPipeline } from "./pipeline.js";

export interface SyncFileInput {
  file: string;
  /** The plan `embed` would derive for this file, with the collection forced. */
  plan: EmbedPlan;
}

export interface SyncInput {
  files: readonly SyncFileInput[];
  /** Validated collection name; every source in one sync lands in this one. */
  collection: string;
  config: Config;
  env?: NodeJS.ProcessEnv;
  resolved: {
    provider: EmbeddingProviderName;
    model: string;
    apiKey: string;
    db: VectorDbName;
  };
  local?: boolean;
  force?: boolean;
  /** Delete the vectors of sources that are in the manifest but not in this run. */
  prune?: boolean;
  dryRun?: boolean;
  overrides?: { batchSize?: number; concurrency?: number };
  signal?: AbortSignal;
  baseDir?: string;
  /**
   * Absolute paths of the inputs this run named (directories, files). A run with
   * no sources at all may only prune entries inside them: an empty directory is
   * a legal "everything here is gone", but a mistyped path must not be read as
   * "the whole collection is gone".
   */
  scopes?: readonly string[];
}

export type SyncSourceStatus = "added" | "updated" | "unchanged";

export interface SyncSourceResult {
  sourcePath: string;
  status: SyncSourceStatus;
  chunkCount: number;
  embeddedCount: number;
  /** Rows this source owned before this run and no longer claims. */
  vectorsDeleted: number;
  tokensReused: number;
}

export interface SyncMissingSource {
  sourcePath: string;
  /** Rows the manifest attributes to this source. */
  vectors: number;
}

export interface SyncReport {
  collection: string;
  vectorDb: VectorDbName;
  manifestPath: string;
  dryRun: boolean;
  sources: SyncSourceResult[];
  /** Manifest sources that this run did not visit, in path order. */
  missing: SyncMissingSource[];
  /** Missing sources whose vectors were (or, in a dry run, would be) deleted. */
  pruned: SyncMissingSource[];
  /**
   * Sources that reappeared at another path with identical bytes. Reported
   * only: the manifest keeps both entries until a --prune makes the removal
   * explicit, so no cross-source dedupe ever happens implicitly.
   */
  renames: { from: string; to: string }[];
  vectorsDeleted: number;
  vectorsWouldDelete: number;
  tokensReused: number;
  /** Estimated provider spend avoided by not re-embedding unchanged chunks. */
  usdSaved: number | null;
}

/**
 * Ingest exactly what `embed` would, then reconcile one collection against its
 * manifest.
 *
 * The order is deliberate: every upsert in this run must land before a single
 * vector is deleted, so an interrupted or failed ingest can never leave the
 * collection with a source removed but its replacement missing. A prune only
 * ever deletes IDs listed in a manifest entry, which is why a manifest that does
 * not exist is an error rather than an empty reconciliation.
 */
export async function runSync(input: SyncInput): Promise<SyncReport> {
  const baseDir = input.baseDir ?? process.cwd();
  const previous = await readManifest(input.collection, input.resolved.db, baseDir);
  if (input.prune && !previous) {
    throw new AutoEmbedError(
      `No manifest for ${input.resolved.db} collection "${input.collection}"; refusing to prune vectors it cannot attribute.`,
      ExitCode.UserConfig,
      `Run \`auto-embed sync <paths> --collection ${input.collection}\` once without --prune to record the collection's sources.`,
    );
  }

  const known = new Map<string, ManifestSource>();
  for (const source of previous?.sources ?? []) known.set(source.sourcePath, source);

  const visited = new Map<string, SyncFileInput>();
  for (const entry of input.files) {
    visited.set(lockfileSourceKey(entry.file, baseDir), entry);
  }

  const report: SyncReport = {
    collection: input.collection,
    vectorDb: input.resolved.db,
    manifestPath: manifestPathFor(input.collection, input.resolved.db, baseDir),
    dryRun: input.dryRun === true,
    sources: [],
    missing: [],
    pruned: [],
    renames: [],
    vectorsDeleted: 0,
    vectorsWouldDelete: 0,
    tokensReused: 0,
    usdSaved: 0,
  };

  const entries = new Map<string, ManifestSource>();
  let usdKnown = true;
  const record = (result: SyncSourceResult, model: string): void => {
    report.sources.push(result);
    report.tokensReused += result.tokensReused;
    if (input.dryRun) report.vectorsWouldDelete += result.vectorsDeleted;
    else report.vectorsDeleted += result.vectorsDeleted;
    const usd = estimateCost(result.tokensReused, model).usd;
    if (usd === null) usdKnown = false;
    else report.usdSaved = (report.usdSaved ?? 0) + usd;
  };

  for (const [sourcePath, { file, plan }] of visited) {
    if (input.dryRun) {
      record(
        await previewSource({ file, plan, sourcePath, known, force: input.force }),
        plan.embeddingModel,
      );
      continue;
    }
    const ingested = await ingestSource({ input, file, plan, sourcePath, known, baseDir });
    entries.set(sourcePath, ingested.entry);
    record(ingested.result, plan.embeddingModel);
  }
  report.usdSaved = usdKnown ? report.usdSaved : null;

  for (const [sourcePath, source] of known) {
    if (!visited.has(sourcePath)) {
      report.missing.push({ sourcePath, vectors: source.chunkIds.length });
    }
  }
  report.missing.sort((a, b) =>
    a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0,
  );

  if (input.prune && visited.size === 0 && report.missing.length > 0) {
    const outside = report.missing.filter((entry) => !coveredBy(input.scopes, entry.sourcePath, baseDir));
    if (outside.length > 0) {
      const preview = outside
        .slice(0, 3)
        .map((entry) => entry.sourcePath)
        .join(", ");
      throw new AutoEmbedError(
        `Refusing to prune ${outside.length} source${outside.length === 1 ? "" : "s"} outside this run's inputs (${preview}${outside.length > 3 ? ", …" : ""}).`,
        ExitCode.UserConfig,
        "Name the directory that held them, or re-run without --prune.",
      );
    }
  }

  // Track what is on disk so an unchanged reconciliation rewrites nothing.
  let persisted = JSON.stringify(previous?.sources ?? []);
  const persist = async (sources: ManifestSource[]): Promise<void> => {
    const ordered = [...sources].sort((a, b) =>
      a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0,
    );
    const serialized = JSON.stringify(ordered);
    if (serialized === persisted) return;
    const manifest: CollectionManifest = {
      version: 1,
      vectorDb: input.resolved.db,
      collection: input.collection,
      sources: ordered,
    };
    await writeManifest(manifest, baseDir);
    persisted = serialized;
  };

  const visitedEntries = [...entries.values()];
  const missingEntries = report.missing.map((entry) => known.get(entry.sourcePath)!);
  // A dry run touches the manifest not at all: it has no fresh lockfiles to
  // record, and writing would drop every source it did not classify.
  if (!input.dryRun) await persist([...visitedEntries, ...missingEntries]);

  if (input.prune && missingEntries.length > 0) {
    // Never delete a row another retained source still claims, even if a
    // hand-edited manifest listed the same ID twice.
    const retained = new Set(visitedEntries.flatMap((entry) => entry.chunkIds));
    const candidates = missingEntries.map((source) => ({
      source,
      ids: source.chunkIds.filter((id) => !retained.has(id)),
    }));
    report.vectorsWouldDelete += candidates.reduce((sum, c) => sum + c.ids.length, 0);

    if (input.dryRun) {
      report.pruned = candidates.map((candidate) => ({
        sourcePath: candidate.source.sourcePath,
        vectors: candidate.ids.length,
      }));
    } else {
      const pruned = new Set<string>();
      let db: VectorDB | null = null;
      try {
        for (const candidate of candidates) {
          if (candidate.ids.length > 0) {
            db ??= await resolveVectorDb({
              db: input.resolved.db,
              config: input.config,
              env: input.env ?? process.env,
              local: input.local,
            });
            await db.deleteByIds(input.collection, candidate.ids);
            report.vectorsDeleted += candidate.ids.length;
          }
          pruned.add(candidate.source.sourcePath);
          report.pruned.push({
            sourcePath: candidate.source.sourcePath,
            vectors: candidate.ids.length,
          });
          // Its vectors are gone, so the per-source lockfile no longer describes
          // the collection. Dropping it makes a later re-add re-embed instead of
          // trusting state whose rows were just deleted.
          await fsp.rm(lockfilePathFor(candidate.source.sourcePath, baseDir), { force: true });
          await persist(
            [...visitedEntries, ...missingEntries.filter((e) => !pruned.has(e.sourcePath))],
          );
        }
      } finally {
        await db?.close?.();
      }
    }
  }

  const prunedSet = new Set(report.pruned.map((entry) => entry.sourcePath));
  const visitedByHash = new Map<string, string>();
  for (const entry of visitedEntries) visitedByHash.set(entry.sourceHash, entry.sourcePath);
  for (const missing of report.missing) {
    if (prunedSet.has(missing.sourcePath)) continue;
    const entry = known.get(missing.sourcePath);
    const match = entry ? visitedByHash.get(entry.sourceHash) : undefined;
    if (match) report.renames.push({ from: missing.sourcePath, to: match });
  }

  return report;
}

async function ingestSource(args: {
  input: SyncInput;
  file: string;
  plan: EmbedPlan;
  sourcePath: string;
  known: Map<string, ManifestSource>;
  baseDir: string;
}): Promise<{ result: SyncSourceResult; entry: ManifestSource }> {
  const { input, file, plan, sourcePath, known, baseDir } = args;
  const prior = known.get(sourcePath);
  // A lockfile is keyed by source, not by collection: vectors the same file put
  // into another collection must not make this collection look up to date.
  const before = await readLockfile(file, baseDir);
  const retarget = Boolean(
    before && (before.collection !== input.collection || before.vectorDb !== input.resolved.db),
  );

  const outcome = await runPipeline({
    file,
    config: input.config,
    env: input.env,
    resolved: input.resolved,
    local: input.local,
    force: Boolean(input.force || retarget),
    plan,
    overrides: { batchSize: input.overrides?.batchSize, concurrency: input.overrides?.concurrency },
    signal: input.signal,
    measureTokens: true,
  });

  const lock = await readLockfile(file, baseDir);
  if (!lock) {
    throw new AutoEmbedError(
      `No lockfile was written for ${sourcePath}; cannot record it in the collection manifest.`,
      ExitCode.Integrity,
      "Re-run the sync; if it repeats, check for a conflicting process writing .auto-embed/.",
    );
  }
  const chunkIds = lock.chunks.map((chunk) => chunk.id);
  // Reconcile against what this collection's manifest says the source owns, not
  // against the lockfile: a lockfile is keyed by source, so it may describe rows
  // written into a different collection. Whatever this entry claimed and the new
  // chunk set no longer does is stale in *this* collection.
  const staleIds = staleVectorIds(prior, chunkIds, known);
  if (staleIds.length > 0) {
    const db = await resolveVectorDb({
      db: input.resolved.db,
      config: input.config,
      env: input.env ?? process.env,
      local: input.local,
    });
    try {
      await db.deleteByIds(input.collection, staleIds);
    } finally {
      await db.close?.();
    }
  }
  const status: SyncSourceStatus =
    outcome.kind === "upToDate" ? "unchanged" : prior ? "updated" : "added";
  const unchanged =
    prior !== undefined &&
    prior.sourceHash === lock.sourceHash &&
    prior.planHash === lock.planHash &&
    prior.embeddingModel === lock.embeddingModel &&
    prior.dimensions === lock.dimensions &&
    sameIds(prior.chunkIds, chunkIds);

  const entry: ManifestSource = {
    sourcePath,
    sourceHash: lock.sourceHash,
    planHash: lock.planHash,
    embeddingProvider: lock.embeddingProvider,
    embeddingModel: lock.embeddingModel,
    dimensions: lock.dimensions,
    chunkIds,
    ingestedAt: unchanged ? prior.ingestedAt : new Date().toISOString(),
  };
  return {
    entry,
    result: {
      sourcePath,
      status,
      chunkCount: chunkIds.length,
      embeddedCount: outcome.kind === "upToDate" ? 0 : outcome.embeddedCount,
      vectorsDeleted: staleIds.length,
      tokensReused: outcome.tokensKept,
    },
  };
}

/**
 * IDs this source's manifest entry still owns but the current chunk set does
 * not. Rows another entry also claims are excluded: a hand-edited manifest must
 * not turn one source's reconciliation into another's data loss.
 */
function staleVectorIds(
  prior: ManifestSource | undefined,
  current: readonly string[],
  known: ReadonlyMap<string, ManifestSource>,
): string[] {
  if (!prior) return [];
  const keep = new Set(current);
  const claimedElsewhere = new Set<string>();
  for (const [sourcePath, entry] of known) {
    if (sourcePath === prior.sourcePath) continue;
    for (const id of entry.chunkIds) claimedElsewhere.add(id);
  }
  return prior.chunkIds.filter((id) => !keep.has(id) && !claimedElsewhere.has(id));
}

/**
 * Dry run: chunk and hash exactly as a real run would, then predict the same
 * classification without touching a provider, a vector DB, or the manifest.
 */
async function previewSource(args: {
  file: string;
  plan: EmbedPlan;
  sourcePath: string;
  known: Map<string, ManifestSource>;
  force?: boolean;
}): Promise<SyncSourceResult> {
  const { file, plan, sourcePath, known, force } = args;
  await primeTokenizer();
  const source = await parseSource(file);
  const ids: string[] = [];
  const tokens: number[] = [];
  for await (const chunk of chunkSource(source, plan)) {
    ids.push(chunk.id);
    tokens.push(countTokensSync(chunk.text));
  }
  const sourceHash = await hashFile(file);
  const planHash = hashPlan(plan);
  const prior = known.get(sourcePath);

  if (force) {
    // A forced run re-embeds every chunk, so a preview must not claim any
    // savings it would not deliver.
    return {
      sourcePath,
      status: prior ? "updated" : "added",
      chunkCount: ids.length,
      embeddedCount: ids.length,
      // A forced run still deletes the chunks the new text no longer produces.
      vectorsDeleted: staleVectorIds(prior, ids, known).length,
      tokensReused: 0,
    };
  }

  if (!prior) {
    return {
      sourcePath,
      status: "added",
      chunkCount: ids.length,
      embeddedCount: ids.length,
      vectorsDeleted: 0,
      tokensReused: 0,
    };
  }

  const priorIds = new Set(prior.chunkIds);
  let kept = 0;
  let reused = 0;
  ids.forEach((id, index) => {
    if (!priorIds.has(id)) return;
    kept += 1;
    reused += tokens[index] ?? 0;
  });
  const unchanged =
    prior.sourceHash === sourceHash &&
    prior.planHash === planHash &&
    prior.embeddingModel === plan.embeddingModel &&
    kept === ids.length &&
    kept === prior.chunkIds.length;
  if (unchanged) reused = tokens.reduce((sum, count) => sum + count, 0);
  return {
    sourcePath,
    status: unchanged ? "unchanged" : "updated",
    chunkCount: ids.length,
    embeddedCount: ids.length - kept,
    // The real run deletes exactly these; a preview has to count them too.
    vectorsDeleted: unchanged ? 0 : staleVectorIds(prior, ids, known).length,
    tokensReused: reused,
  };
}

function coveredBy(
  scopes: readonly string[] | undefined,
  sourcePath: string,
  baseDir: string,
): boolean {
  if (!scopes || scopes.length === 0) return false;
  const abs = path.resolve(baseDir, sourcePath);
  return scopes.some((scope) => {
    const rel = path.relative(scope, abs);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}
