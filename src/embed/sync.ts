import fsp from "node:fs/promises";
import path from "node:path";
import { chunkSource } from "../chunker/index.js";
import { countTokensSync, primeTokenizer } from "../chunker/tokens.js";
import { Config } from "../config/index.js";
import { EmbeddingProviderName, MODEL_DIMENSIONS, VectorDbName } from "../config/schema.js";
import { AutoEmbedError, ExitCode } from "../errors.js";
import { forgetCompletedChunks } from "../job-state.js";
import { log } from "../log.js";
import {
  hashFile,
  lockfilePathFor,
  lockfileSourceKey,
  readLegacyLockfile,
  readLockfile,
  writeLockfile,
} from "../lockfile.js";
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
import { targetFingerprint } from "../vector-dbs/identity.js";
import { resolveVectorDb, VectorDB } from "../vector-dbs/index.js";
import { lockfileIntegrityCheck, runPipeline } from "./pipeline.js";
import { acquireRunLock } from "./run-lock.js";

/**
 * How long a prune waits for a source another run is working on. It is short on
 * purpose: the reap is not urgent, and leaving the source for the next run is
 * always consistent, while deleting rows without the lease is not.
 */
const LEASE_WAIT = { waitMs: 2_000, pollMs: 25 };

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
  /**
   * Delete the vectors of sources that are in the manifest but not in this run.
   * Only sources inside this run's `scopes` are ever pruned unless `pruneAll`
   * is set: a subset run must not delete a sibling the operator never named.
   */
  prune?: boolean;
  /**
   * Explicit opt-in to reconcile the **whole collection** against this run, even
   * the sources its inputs do not name (`--prune-all`). Implies `prune`.
   */
  pruneAll?: boolean;
  /**
   * Delete rows the manifest does not claim, discovered by scanning the
   * collection itself (`--prune-orphans`). This is how rows left after a lost or
   * rebuilt manifest become reachable again, since no id list on disk names them.
   */
  pruneOrphans?: boolean;
  dryRun?: boolean;
  overrides?: { batchSize?: number; concurrency?: number };
  signal?: AbortSignal;
  baseDir?: string;
  /**
   * Absolute paths of the inputs this run named (directories, files). A prune
   * may only delete a missing source inside one of them: an empty directory is a
   * legal "everything here is gone", but a mistyped or partial path must not be
   * read as "the whole collection is gone".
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
   * Rows in the collection that no manifest entry claims, found by scanning the
   * collection (`--prune-orphans`). `sourcePath` is what the row's own metadata
   * names, or null when it carries none.
   */
  orphans: { sourcePath: string | null; vectors: number }[];
  /** Rows `--prune-orphans` found (deleted, or would delete in a dry run). */
  orphanVectors: number;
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
  const prune = Boolean(input.prune || input.pruneAll);
  const previous = await readManifest(input.collection, input.resolved.db, baseDir);
  if (prune && !previous) {
    throw new AutoEmbedError(
      `No manifest for ${input.resolved.db} collection "${input.collection}"; refusing to prune vectors it cannot attribute.`,
      ExitCode.UserConfig,
      `Run \`auto-embed sync <paths> --collection ${input.collection}\` once without --prune to record the collection's sources, or pass --prune-orphans to delete every row the collection cannot attribute.`,
    );
  }

  const known = new Map<string, ManifestSource>();
  for (const source of previous?.sources ?? []) known.set(source.sourcePath, source);

  const visited = new Map<string, SyncFileInput>();
  for (const entry of input.files) {
    visited.set(lockfileSourceKey(entry.file, baseDir), entry);
  }

  // Missing sources are known before anything is embedded, so a prune the
  // operator did not account for is refused before it can spend a cent.
  const missingPaths = [...known.keys()].filter((sourcePath) => !visited.has(sourcePath)).sort();
  if (prune && !input.pruneAll) {
    const uncovered = missingPaths.filter(
      (sourcePath) => !coveredBy(input.scopes, sourcePath, baseDir),
    );
    if (uncovered.length > 0) {
      throw new AutoEmbedError(
        `Refusing to prune ${uncovered.length} source${uncovered.length === 1 ? "" : "s"} outside this run's inputs (${previewPaths(uncovered)}).`,
        ExitCode.UserConfig,
        `Name the directories that hold them, or pass --prune-all to reconcile the whole collection against this run.`,
      );
    }
  }

  const report: SyncReport = {
    collection: input.collection,
    vectorDb: input.resolved.db,
    manifestPath: manifestPathFor(input.collection, input.resolved.db, baseDir),
    dryRun: input.dryRun === true,
    sources: [],
    missing: [],
    pruned: [],
    orphans: [],
    orphanVectors: 0,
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

  // Destination fingerprint for the dry run's previews, resolved once. A preview
  // may not need a database at all (a source with no lockfile is an add), and a
  // dry run is documented to work without touching one, so an adapter that
  // cannot be constructed — no API key, no connection URL — leaves the identity
  // unknown instead of failing the report: the real run decides then.
  const runTarget = await destinationFingerprint(input);

  // Chunk ids a dry run's preview produced, which is what its manifest would
  // claim if it were written.
  const previewedIds = new Map<string, string[]>();
  for (const [sourcePath, { file, plan }] of visited) {
    if (input.dryRun) {
      const preview = await previewSource({
        file,
        plan,
        sourcePath,
        known,
        resolved: input.resolved,
        target: runTarget,
        baseDir,
        force: input.force,
      });
      previewedIds.set(sourcePath, preview.chunkIds);
      record(preview.result, plan.embeddingModel);
      continue;
    }
    const ingested = await ingestSource({ input, file, plan, sourcePath, known, baseDir });
    entries.set(sourcePath, ingested.entry);
    record(ingested.result, plan.embeddingModel);
  }
  report.usdSaved = usdKnown ? report.usdSaved : null;

  for (const sourcePath of missingPaths) {
    report.missing.push({ sourcePath, vectors: known.get(sourcePath)!.chunkIds.length });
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

  if (prune && missingEntries.length > 0) {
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
      // Every lockfile is read before the first row goes. A lockfile this build
      // cannot parse or understand must refuse *here*, not after the delete: a
      // refusal that lands afterwards leaves the collection reconciled and the
      // manifest still claiming those rows, which the next writer trusts.
      const dropLocks = new Map<string, boolean>();
      for (const candidate of candidates) {
        const lock = await readLockfile(candidate.source.sourcePath, baseDir);
        dropLocks.set(
          candidate.source.sourcePath,
          lock !== null && lockBelongsTo(lock, input, runTarget),
        );
      }
      const pruned = new Set<string>();
      let db: VectorDB | null = null;
      try {
        for (const candidate of candidates) {
          // The lease comes first, and covers the delete, the checkpoint cleanup
          // and the unlink. A prune that deleted rows but then lost the lease
          // could not invalidate a clean lockfile, and that lockfile would vouch
          // for rows this run removed. Taking it first means a source another
          // run is working on is left alone entirely.
          // A lease it cannot take leaves both the rows and the record alone.
          // The lease is taken at the *resolved* path, which is the one the
          // publisher leases: a stored key is relative to the base directory,
          // and leasing it relative to the working directory would take a
          // different lock and delete rows under the publisher.
          const lease = await acquireRunLock(path.resolve(baseDir, candidate.source.sourcePath), {
            ...LEASE_WAIT,
            signal: input.signal,
          }).catch(() => null);
          if (!lease) {
            log.warn(
              `${candidate.source.sourcePath}: another run holds its lease; leaving its rows and lockfile in place for this prune.`,
            );
            continue;
          }
          try {
            input.signal?.throwIfAborted();
            // Ownership, not just cancellation: a lease reclaimed as stale (a
            // false positive only possible across hosts) means another run may
            // already hold this source, and its delete must not be ours to send.
            await lease.assertHeld();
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
            // Its vectors are gone from *this* destination, so a lockfile that
            // describes it no longer does. It is dropped, or emptied when it
            // names another destination or carries a retraction record, so a
            // later re-add re-embeds instead of trusting state whose rows were
            // just deleted.
            //
            // The decision is taken here, under the lease, and not from the
            // preflight: a source that was missing then can have been restored
            // and published since, and a lockfile that survives this delete
            // would vouch for rows that are gone. The preflight keeps its own
            // job — refusing an unreadable lockfile before anything is deleted.
            await retireLockfile(
              candidate.source.sourcePath,
              input,
              runTarget,
              baseDir,
              candidate.ids.length,
            );
            if (candidate.ids.length > 0) {
              // A checkpoint that still lists a deleted row makes a later run
              // skip it: the row was written, then removed here, and the resume
              // would neither embed it again nor notice it is gone. It runs
              // after the unlink so a cleanup failure cannot leave a clean
              // lockfile vouching for those rows.
              await forgetCompletedChunks(
                path.resolve(baseDir, candidate.source.sourcePath),
                candidate.ids,
                { baseDir },
              );
            }
            await persist(
              [...visitedEntries, ...missingEntries.filter((e) => !pruned.has(e.sourcePath))],
            );
          } finally {
            await lease.release();
          }
        }
      } finally {
        await db?.close?.();
      }
    }
  }

  if (input.pruneOrphans) {
    // The manifest only knows the sources it recorded. Rows a rebuilt or
    // half-failed sync left behind are named by no entry, so the collection
    // itself is the only place that can attest to them.
    //
    // Claims are the manifest this run leaves behind, so a dry run has to model
    // the one it would write: the previewed chunk ids for every source it
    // visits, plus the entries it keeps. Rows already scheduled for pruning are
    // excluded from the scan — the real run deletes them as pruned sources, not
    // as orphans, and reporting them twice would overstate the damage.
    const prunedPaths = new Set(report.pruned.map((entry) => entry.sourcePath));
    const claimed = new Set<string>();
    for (const entry of visitedEntries) for (const id of entry.chunkIds) claimed.add(id);
    for (const ids of previewedIds.values()) for (const id of ids) claimed.add(id);
    for (const entry of input.dryRun ? previous?.sources ?? [] : missingEntries) {
      if (prunedPaths.has(entry.sourcePath)) continue;
      for (const id of entry.chunkIds) claimed.add(id);
    }
    const prunedIds = new Set<string>();
    for (const entry of input.dryRun ? previous?.sources ?? [] : missingEntries) {
      if (!prunedPaths.has(entry.sourcePath)) continue;
      for (const id of entry.chunkIds) prunedIds.add(id);
    }
    const orphans = await scanOrphans(input, claimed, prunedIds);
    const previousClaimed = new Set<string>();
    for (const source of previous?.sources ?? []) {
      for (const id of source.chunkIds) previousClaimed.add(id);
    }
    const sweptGroups: Array<{ sourcePath: string | null; vectors: number }> = [];
    let sweptVectors = 0;
    report.orphans = orphans.groups.map(({ sourcePath, vectors }) => ({ sourcePath, vectors }));
    report.orphanVectors = orphans.ids.length + orphans.nativeIds.length;
    const orphanCount = report.orphanVectors;
    if (!input.dryRun && orphanCount > 0) {
      const db = await resolveVectorDb({
        db: input.resolved.db,
        config: input.config,
        env: input.env ?? process.env,
        local: input.local,
      });
      const orphanTarget = targetFingerprint(db);
      try {
        // One source at a time, under that source's lease: the delete, the
        // checkpoint cleanup and the unlink have to be one decision, or a
        // lockfile that survives can vouch for rows that are gone. A source
        // whose lease cannot be taken is skipped whole — its rows stay, and so
        // does its record.
        for (const group of orphans.groups) {
          const lease =
            group.sourcePath === null
              ? null
              : await acquireRunLock(path.resolve(baseDir, group.sourcePath), {
                  ...LEASE_WAIT,
                  signal: input.signal,
                }).catch(() => null);
          if (group.sourcePath !== null && !lease) {
            log.warn(
              `${group.sourcePath}: another run holds its lease; leaving its rows and lockfile in place for this sweep.`,
            );
            continue;
          }
          try {
            input.signal?.throwIfAborted();
            await lease?.assertHeld();
            // The scan predates the lease: a run that finished while this one
            // waited may have published a manifest claiming these rows, and the
            // lease makes that claim current rather than the scan.
            if (group.sourcePath !== null && (await claimsAnyRow(input, baseDir, previousClaimed, group))) {
              log.warn(
                `${group.sourcePath}: its manifest now claims these rows; leaving them in place for this sweep.`,
              );
              continue;
            }
            if (group.sourcePath !== null && group.ids.length > 0) {
              // Forgetting first is the safe direction: a checkpoint that
              // outlives its row makes a resume skip a chunk that is gone,
              // while one cleared too early only costs an embedding.
              await forgetCompletedChunks(path.resolve(baseDir, group.sourcePath), group.ids, {
                baseDir,
              });
            }
            if (group.ids.length > 0) await db.deleteByIds(input.collection, group.ids);
            if (group.nativeIds.length > 0) {
              if (typeof db.deleteNativeIds !== "function") {
                throw new AutoEmbedError(
                  `Cannot delete ${group.nativeIds.length} ${input.resolved.db} row${group.nativeIds.length === 1 ? "" : "s"} stored under the adapter's own ids.`,
                  ExitCode.VectorDb,
                  "Drop and re-sync the collection instead of pruning orphans.",
                );
              }
              await db.deleteNativeIds(input.collection, group.nativeIds);
            }
            sweptGroups.push({ sourcePath: group.sourcePath, vectors: group.vectors });
            if (group.ids.length > 0 || group.nativeIds.length > 0) {
              sweptVectors += group.ids.length + group.nativeIds.length;
            }
            if (group.sourcePath === null) continue;
            // The lockfile goes before the checkpoint cleanup: a cleanup that
            // fails must not leave a clean lockfile vouching for these rows,
            // because a later sweep cannot rediscover them.
            const lock = await readLockfile(path.resolve(baseDir, group.sourcePath), baseDir);
            const swept = new Set(group.ids);
            // Only a lockfile whose every chunk this sweep just deleted is
            // invalidated: one that also records a row left in place still
            // describes live rows, and may carry a refresh intent for them.
            if (lock && lock.chunks.length > 0 && lock.chunks.every((chunk) => swept.has(chunk.id))) {
              // Every row this lockfile records is gone from here, so it must not
              // keep vouching for them — including when it names another
              // destination, since two names can reach one collection.
              await retireLockfile(group.sourcePath, input, orphanTarget, baseDir, group.ids.length);
            }

          } finally {
            await lease?.release();
          }
        }
      } finally {
        await db.close?.();
      }
      // The report says what was deleted, not what was found: a group skipped
      // for its lease is still there, and counting it would print a removal that
      // did not happen.
      report.orphans = sweptGroups;
      report.orphanVectors = sweptVectors;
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
 * The destination fingerprint this run compares its lockfiles against. A dry run
 * must not require a database that it does not write to, so an adapter that
 * cannot be constructed (no API key, no URL) leaves the identity unknown and the
 * preview predicts what it can — the real run is authoritative.
 */
async function destinationFingerprint(input: SyncInput): Promise<string | undefined> {
  try {
    const db = await resolveVectorDb({
      db: input.resolved.db,
      config: input.config,
      env: input.env ?? process.env,
      local: input.local,
    });
    return targetFingerprint(db);
  } catch (err) {
    log.debug(
      `cannot fingerprint the ${input.resolved.db} destination (${(err as Error).message}); comparing without it`,
    );
    return undefined;
  }
}

/**
 * Whether the manifest now claims any row the scan classed as an orphan. The scan
 * runs before this source's lease is taken, so a run that finished in between can
 * have recorded the source — and whatever it recorded must survive.
 */
async function claimsAnyRow(
  input: SyncInput,
  baseDir: string,
  previousClaimed: ReadonlySet<string>,
  group: { ids: string[]; nativeIds: Array<string | number> },
): Promise<boolean> {
  try {
    const manifest = await readManifest(input.collection, input.resolved.db, baseDir);
    if (!manifest) return false;
    const now = new Set<string>();
    for (const source of manifest.sources) for (const id of source.chunkIds) now.add(id);
    // Only a claim that appeared since this run started counts: the manifest on
    // disk is still the one this run was built from, so its own entries are the
    // rows it already decided about.
    for (const id of group.ids) {
      if (now.has(id) && !previousClaimed.has(id)) return true;
    }
    return false;
  } catch {
    // A manifest this run cannot read is not evidence that the rows are
    // unclaimed; keeping them is the recoverable direction.
    return true;
  }
}

/**
 * Retire the lockfile of a source whose rows this run just deleted.
 *
 * Two limits shape it. A lockfile is keyed by source, not by destination, so one
 * that names another destination may be that destination's only record of an
 * interrupted refresh: it is not this run's to delete. And `legacyPending` is the
 * only ID-level record of an unfinished delete on a destination this build cannot
 * see, so nothing here may erase it.
 *
 * Neither limit is a licence to leave a lockfile vouching for rows that are gone.
 * Two endpoint names can reach one collection under different fingerprints — the
 * manifest names the adapter and the collection, not the destination — so a prune
 * that ran under one name can delete rows another name's lockfile still records,
 * and that file would report the source up to date on the next run back. So a
 * lockfile this run cannot remove is emptied of its chunk set instead: the
 * up-to-date check compares the recorded set against the plan's, and a lock that
 * records no chunks can only re-embed. Its destination, its pending replacement
 * and its refresh intent all survive.
 *
 * Call it while holding the source's lease: that is the lease `runPipeline` holds
 * while it publishes, so no other destination can replace the file between the
 * read and the write. Without it the window is the gap between two syscalls.
 */
async function retireLockfile(
  sourcePath: string,
  input: SyncInput,
  target: string | undefined,
  baseDir: string,
  /** Rows this run deleted for the source. Zero means nothing it records went. */
  deletedRows: number,
): Promise<void> {
  const current = await readLockfile(sourcePath, baseDir);
  if (current === null) return;
  const owned = lockBelongsTo(current, input, target);
  const carried = current.legacyPending ?? [];
  // A lockfile that names another destination and lost no row here is still
  // accurate about its own server, so it is left exactly as it is.
  if (!owned && deletedRows === 0) return;
  // Nothing in it is worth keeping and nothing in it may outlive the rows: the
  // file goes, so the next run re-embeds from scratch.
  if (owned && carried.length === 0) {
    await fsp.rm(lockfilePathFor(sourcePath, baseDir), { force: true });
    return;
  }
  await writeLockfile({ ...current, chunks: [] }, baseDir);
  if (!owned) {
    log.warn(
      `${sourcePath}: rows were deleted here, but its lockfile names another destination (${current.target ?? "unknown"}); its chunk set is cleared so no later run can report the source up to date on rows that are gone. Its destination and any recorded refresh or retraction are kept — re-ingest with --force if that name is this server.`,
    );
  } else {
    log.warn(
      `${sourcePath}: its rows were deleted here; the lockfile is cleared of chunks but kept, because it records ${carried.length} legacy retraction${carried.length === 1 ? "" : "s"} no run here can prove complete.`,
    );
  }
}

function lockBelongsTo(
  lock: { vectorDb: string; collection: string; target?: string },
  input: SyncInput,
  target: string | undefined,
): boolean {
  if (lock.vectorDb !== input.resolved.db || lock.collection !== input.collection) return false;
  // A lockfile with no fingerprint came from schema version 1 and names no
  // destination at all, so a prune keeps the pre-fingerprint behaviour: it is
  // this run's to drop.
  if (lock.target === undefined) return true;
  // A named destination only matches one this run can name. When the run cannot
  // fingerprint its own destination — no credentials for the adapter — nothing
  // proves the lockfile is its, and deleting it would destroy a refresh intent
  // this run never touched.
  return target !== undefined && lock.target === target;
}

/**
 * Dry run: chunk and hash exactly as a real run would, then predict the same
 * classification — including the integrity refusals `runPipeline` would raise —
 * without touching a provider, a vector DB, or the manifest.
 *
 * The refusals are decided from the *lockfile*, exactly like the real run: a
 * preview keyed off the manifest alone would call a changed model `updated`
 * while the real run exits `5`, and would not compare provider or dimensions
 * at all.
 */
async function previewSource(args: {
  file: string;
  plan: EmbedPlan;
  sourcePath: string;
  known: Map<string, ManifestSource>;
  resolved: SyncInput["resolved"];
  /** From `previewDestination`; undefined when the adapter could not be built. */
  target?: string;
  baseDir: string;
  force?: boolean;
}): Promise<{ result: SyncSourceResult; chunkIds: string[] }> {
  const { file, plan, sourcePath, known, resolved, target, baseDir, force } = args;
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

  // The pipeline reads the lockfile first and re-targets when it names another
  // collection, so the preview must see the same starting state or it reports
  // "unchanged" for a run that would embed every chunk.
  const lock = await readLockfile(file, baseDir);
  const legacyLock = lock ? null : await readLegacyLockfile(file, baseDir);
  const previous = lock ?? legacyLock;
  // The real run resolves its adapter before reading the lockfile, because the
  // destination's fingerprint is part of what makes a lockfile describe this
  // run's target. An unknown fingerprint (the adapter could not be built) cannot
  // make a lockfile look retargeted; every other mismatch can.
  const targetMoved = target !== undefined && previous?.target !== target;
  const retarget = Boolean(
    previous &&
      (previous.collection !== plan.collection ||
        previous.vectorDb !== resolved.db ||
        targetMoved),
  );
  const forced = Boolean(force || retarget);

  // The real run reaches `lockfileIntegrityCheck` whenever it is not forced, and
  // `ingestSource` only forces on a collection or DB mismatch — not on a moved
  // destination. Skipping the check here for a moved destination would let the
  // preview report `updated` where the real run exits 5.
  const integrityApplies = Boolean(
    previous &&
      !force &&
      previous.collection === plan.collection &&
      previous.vectorDb === resolved.db,
  );
  if (previous && integrityApplies) {
    const dim = MODEL_DIMENSIONS[plan.embeddingModel] ?? previous.dimensions;
    const issue = lockfileIntegrityCheck(previous, resolved, plan, dim);
    if (issue) {
      throw new AutoEmbedError(
        `Would refuse: ${issue.message}`,
        ExitCode.Integrity,
        issue.hint,
      );
    }
  }

  if (!previous) {
    // No lockfile to reuse: the real run embeds every chunk even when a stale
    // manifest still lists this source as current.
    return {
      chunkIds: ids,
      result: {
        sourcePath,
        status: prior ? "updated" : "added",
        chunkCount: ids.length,
        embeddedCount: ids.length,
        vectorsDeleted: staleVectorIds(prior, ids, known).length,
        tokensReused: 0,
      },
    };
  }

  if (forced) {
    // A forced run re-embeds every chunk, so a preview must not claim any
    // savings it would not deliver.
    return {
      chunkIds: ids,
      result: {
        sourcePath,
        status: prior ? "updated" : "added",
        chunkCount: ids.length,
        embeddedCount: ids.length,
        // A forced run still deletes the chunks the new text no longer produces.
        vectorsDeleted: staleVectorIds(prior, ids, known).length,
        tokensReused: 0,
      },
    };
  }

  // What the real run's pipeline compares: the lockfile's chunk set, not the
  // manifest's, is what makes a run a zero-call no-op.
  const lockedIds = new Set(previous.chunks.map((chunk) => chunk.id));
  // A refresh an earlier run left unfinished is replaced and re-embedded, not
  // kept, so the preview must not claim its tokens back.
  const recoveredRefresh = new Set(previous.pendingRefresh ?? []);
  let kept = 0;
  let reused = 0;
  ids.forEach((id, index) => {
    if (!lockedIds.has(id) || recoveredRefresh.has(id)) return;
    kept += 1;
    reused += tokens[index] ?? 0;
  });
  const unchanged =
    previous.sourceHash === sourceHash &&
    previous.planHash === planHash &&
    kept === ids.length &&
    kept === previous.chunks.length &&
    // The real run refuses its up-to-date path while either intent is recorded:
    // a replacement may be missing a row and a refresh may already have landed.
    (previous.pending?.length ?? 0) === 0 &&
    (previous.pendingRefresh?.length ?? 0) === 0;
  if (unchanged) reused = tokens.reduce((sum, count) => sum + count, 0);
  return {
    chunkIds: ids,
    result: {
      sourcePath,
      status: unchanged ? "unchanged" : prior ? "updated" : "added",
      chunkCount: ids.length,
      embeddedCount: unchanged ? 0 : ids.length - kept,
      // The real run deletes exactly these; a preview has to count them too.
      vectorsDeleted: unchanged ? 0 : staleVectorIds(prior, ids, known).length,
      tokensReused: reused,
    },
  };
}

/**
 * Rows in the collection that no manifest entry claims. The collection's own
 * `sourcePath` metadata is the only record of them once their manifest is gone,
 * so grouping by it is what lets the summary say which sources are affected.
 */
async function scanOrphans(
  input: SyncInput,
  claimed: ReadonlySet<string>,
  excluded: ReadonlySet<string> = new Set(),
): Promise<{
  ids: string[];
  /** Rows the adapter stored under its own id; deleted by that id, not a chunk id. */
  nativeIds: Array<string | number>;
  groups: {
    sourcePath: string | null;
    vectors: number;
    ids: string[];
    nativeIds: Array<string | number>;
  }[];
}> {
  const db = await resolveVectorDb({
    db: input.resolved.db,
    config: input.config,
    env: input.env ?? process.env,
    local: input.local,
  });
  try {
    if (typeof db.scan !== "function") {
      throw new AutoEmbedError(
        `Cannot enumerate rows in a ${input.resolved.db} collection; --prune-orphans cannot find what to delete.`,
        ExitCode.UserConfig,
        "Drop and re-sync the collection, or use a vector DB whose adapter can list rows.",
      );
    }
    const rows = await db.scan(input.collection);
    const ids: string[] = [];
    const nativeIds: Array<string | number> = [];
    const bySource = new Map<string | null, { ids: string[]; nativeIds: Array<string | number> }>();
    for (const row of rows) {
      if (claimed.has(row.id) || excluded.has(row.id)) continue;
      const key = row.sourcePath ?? null;
      const group = bySource.get(key) ?? { ids: [], nativeIds: [] };
      // A row the adapter stores under its own id is deleted by that id, never by
      // the string this build would have chosen for it: Qdrant remaps a string
      // into a different native id, so passing it to `deleteByIds` would target a
      // row that does not exist while the real one stays.
      if (row.nativeId !== undefined) {
        nativeIds.push(row.nativeId);
        group.nativeIds.push(row.nativeId);
      } else {
        ids.push(row.id);
        group.ids.push(row.id);
      }
      bySource.set(key, group);
    }
    const groups = [...bySource.entries()].map(([sourcePath, group]) => ({
      sourcePath,
      vectors: group.ids.length + group.nativeIds.length,
      ids: group.ids,
      nativeIds: group.nativeIds,
    }))
      .sort((a, b) => (a.sourcePath ?? "\uffff").localeCompare(b.sourcePath ?? "\uffff"));
    return { ids, nativeIds, groups };
  } finally {
    await db.close?.();
  }
}

/** A few source paths plus a count, for a refusal that must stay readable. */
function previewPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? `${shown}, … (${paths.length} total)` : shown;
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
