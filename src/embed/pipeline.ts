import { Chunk, chunkSource, CHUNKER_VERSION } from "../chunker/index.js";
import { countTokensSync, primeTokenizer } from "../chunker/tokens.js";
import { Config } from "../config/index.js";
import { EmbeddingProviderName, VectorDbName } from "../config/schema.js";
import { AutoEmbedError, ExitCode } from "../errors.js";
import {
  checkpointJob,
  forgetCompletedChunks,
  JobSpec,
  loadOrCreateJob,
  removeJob,
} from "../job-state.js";
import { log, pc } from "../log.js";
import { parseSource } from "../parsers/index.js";
import { heuristicPlan } from "../plan/heuristic.js";
import { EmbedPlan, hashPlan, SplitterName } from "../plan/schema.js";
import { resolveProvider } from "../providers/index.js";
import { targetFingerprint } from "../vector-dbs/identity.js";
import { resolveVectorDb, VectorDB } from "../vector-dbs/index.js";
import {
  diffChunks,
  hashFile,
  Lockfile,
  lockfilePathFor,
  readLegacyLockfile,
  readLockfile,
  writeLockfile,
} from "../lockfile.js";
import { embedChunkStream, Embedded } from "./engine.js";
import { acquireRunLock, RunLock } from "./run-lock.js";

export interface PipelineInput {
  file: string;
  config: Config;
  env?: NodeJS.ProcessEnv;
  resolved: {
    provider: EmbeddingProviderName;
    model: string;
    apiKey: string;
    db: VectorDbName;
  };
  local?: boolean;
  /** Pre-resolved plan from CLI; when present the pipeline skips heuristic generation. */
  plan?: EmbedPlan;
  overrides?: {
    collection?: string;
    splitter?: SplitterName;
    chunkSize?: number;
    overlap?: number;
    metadata?: Record<string, string>;
    batchSize?: number;
    concurrency?: number;
  };
  force?: boolean;
  /** Receives vectors generated for this invocation before they are upserted. */
  captureVectors?: (rows: readonly Embedded[]) => Promise<void>;
  signal?: AbortSignal;
  /**
   * Count the tokens of retained chunks so the caller can price what an
   * incremental run avoided paying for. Off by default: `embed` never needs it.
   */
  measureTokens?: boolean;
}

export type PipelineOutcome =
  | {
      kind: "upToDate";
      file: string;
      lockfilePath: string;
      chunkCount: number;
      plan: EmbedPlan;
      dimensions: number;
      /** Tokens of chunks that were already present; 0 unless measureTokens. */
      tokensKept: number;
    }
  | {
      kind: "embedded";
      file: string;
      lockfilePath: string;
      plan: EmbedPlan;
      addedCount: number;
      removedCount: number;
      keptCount: number;
      /** Chunks that actually went to the provider this run. */
      embeddedCount: number;
      dimensions: number;
      /** Tokens of chunks that were already present; 0 unless measureTokens. */
      tokensKept: number;
      durationMs: number;
    };

interface PipelineChunk {
  id: string;
  meta: Record<string, unknown>;
  tokens?: number;
}

/**
 * One run per source. Two runs of the same source interleave their lockfile
 * writes and deletes through `pending`, and neither can see the other's plan —
 * run 1 can delete a row run 2 just wrote — so the source is leased for the
 * whole run rather than made safe per step. See `run-lock.ts`.
 */
export async function runPipeline(input: PipelineInput): Promise<PipelineOutcome> {
  const lock = await acquireRunLock(input.file, {
    signal: input.signal,
    onWait: (waitedMs) =>
      log.info(
        pc.dim(
          `${pathLabel(input.file)} is being embedded by another run; waiting for it (${Math.max(1, Math.round(waitedMs / 1000))}s so far)…`,
        ),
      ),
  });
  try {
    return await runPipelineLocked(input, lock);
  } finally {
    await lock.release();
  }
}

async function runPipelineLocked(input: PipelineInput, runLock: RunLock): Promise<PipelineOutcome> {
  const env = input.env ?? process.env;
  const start = Date.now();

  const source = await parseSource(input.file);
  const plan: EmbedPlan =
    input.plan ??
    heuristicPlan({
      sourcePath: input.file,
      embeddingModel: input.resolved.model,
      overrides: {
        splitter: input.overrides?.splitter,
        chunkSize: input.overrides?.chunkSize,
        overlap: input.overrides?.overlap,
        collection: input.overrides?.collection,
        metadata: input.overrides?.metadata,
      },
    });
  const planHash = hashPlan(plan);

  // `sync` reports what an unchanged source saved, which is a token count while
  // the chunk text is still available. Counted inline and kept as a number so a
  // streaming source still never holds its own text for the whole pass.
  const measureTokens = input.measureTokens === true;
  if (measureTokens) await primeTokenizer();
  const chunks: PipelineChunk[] = [];
  for await (const chunk of chunkSource(source, plan)) {
    chunks.push(
      measureTokens
        ? { id: chunk.id, meta: chunk.meta, tokens: countTokensSync(chunk.text) }
        : { id: chunk.id, meta: chunk.meta },
    );
  }
  const totalTokens = chunks.reduce((sum, chunk) => sum + (chunk.tokens ?? 0), 0);
  const sourceHash = await hashFile(input.file);

  const provider = await resolveProvider({
    provider: input.resolved.provider,
    apiKey: input.resolved.apiKey,
  });
  const dim = await provider.dimensions(plan.embeddingModel);

  // Resolved before the lockfile is read, because *which server* this run writes
  // to is part of whether a previous lockfile is about this run's target. The
  // adapter is constructed only: nothing connects or spawns until it is used.
  const db = await resolveVectorDb({
    db: input.resolved.db,
    config: input.config,
    env,
    local: input.local,
  });
  const target = targetFingerprint(db);

  const lock = await readLockfile(input.file);
  // A pre-upgrade install named its lockfile from the absolute path, so the
  // current name is a miss. Reading the legacy file makes its chunk IDs the
  // superseded set, so the upgrade deletes those vectors after the replacements
  // land instead of orphaning them.
  const legacyLock = lock ? null : await readLegacyLockfile(input.file);
  const previous = lock ?? legacyLock;
  const oldIds = previous?.chunks.map((c) => c.id) ?? [];
  const newIds = chunks.map((c) => c.id);
  const diff = diffChunks(oldIds, newIds);
  const lockedMeta = new Map((previous?.chunks ?? []).map((c) => [c.id, c.meta]));
  if (previous && !input.force) {
    const integrityIssue = lockfileIntegrityCheck(previous, input.resolved, plan, dim);
    if (integrityIssue) {
      throw new AutoEmbedError(integrityIssue.message, ExitCode.Integrity, integrityIssue.hint);
    }
    // Membership, not position: identical bytes must yield the same chunk set in
    // any order, and an unchanged file must cost zero API calls.
    if (
      !legacyLock &&
      !input.captureVectors &&
      // The plan names the collection but not the vector DB, so matching hashes
      // alone would call a run pointed at another DB up to date and write
      // nothing there. The lock's recorded DB is the target identity this run
      // has to match — `sameTarget` below compares the same thing.
      previous.vectorDb === input.resolved.db &&
      // The adapter name alone would call a run pointed at another server of the
      // same kind — same adapter, same collection name — up to date and write
      // nothing there. `target` is that server's fingerprint; a lockfile from
      // before it was recorded has none, and unknown never matches.
      previous.target === target &&
      previous.sourceHash === sourceHash &&
      previous.planHash === planHash &&
      previous.chunks.length === chunks.length &&
      diff.added.length === 0 &&
      diff.removed.length === 0 &&
      // A pending replacement means a row may be missing from the collection:
      // this run has to replace it, never report the source as unchanged.
      (previous.pending?.length ?? 0) === 0 &&
      // A pending refresh means a row's stored payload may already be the new
      // one while this lockfile still records the old: the run that wrote it did
      // not finish, so its intent has to be carried out, never blessed.
      (previous.pendingRefresh?.length ?? 0) === 0 &&
      // Metadata is part of what a run rewrites, so a changed payload is not
      // "up to date" even when every ID survived.
      chunks.every((c) => sameMeta(lockedMeta.get(c.id), c.meta))
    ) {
      await removeJob({
        sourcePath: input.file,
        sourceHash,
        planHash,
        embeddingProvider: provider.name,
        embeddingModel: plan.embeddingModel,
        dimensions: dim,
        collection: plan.collection,
        vectorDb: input.resolved.db,
        target,
        chunkerVersion: CHUNKER_VERSION,
        targetChunkIds: [],
        removedChunkIds: [],
      });
      return {
        kind: "upToDate",
        file: input.file,
        lockfilePath: lockfilePathFor(input.file),
        chunkCount: chunks.length,
        plan,
        dimensions: dim,
        tokensKept: totalTokens,
      };
    }
  }

  // A lockfile is keyed by source, not by target: one written for another
  // collection, vector DB or server describes rows this run will not touch.
  // Deriving a wholesale replacement from it would delete a row in the
  // collection this run targets because a *different* collection's payload lost
  // a key.
  const sameTarget =
    Boolean(previous) &&
    previous!.collection === plan.collection &&
    previous!.vectorDb === db.name &&
    previous!.target === target;
  // A version 1 lockfile names its adapter but not the server it wrote to, so
  // its `target` is undefined and it never satisfies `sameTarget`: this run
  // re-embeds every chunk rather than trusting a destination it cannot name.
  // Re-embedding is idempotent; a delete on the wrong server is not.
  // The summary line names the collection, which a DB change leaves alone, so a
  // retarget between vector DBs would otherwise look like an ordinary re-embed.
  if (previous && previous.vectorDb !== db.name) {
    log.info(
      pc.dim(`retargeting ${pathLabel(input.file)} from ${previous.vectorDb} to ${db.name}…`),
    );
  } else if (previous?.target && previous.target !== target) {
    log.info(
      pc.dim(`retargeting ${pathLabel(input.file)} to a different ${db.name} server…`),
    );
  }
  // A lock written for another target says nothing about this one: none of its
  // chunk rows exist in the collection this run writes, so every chunk is new
  // here and a "kept" chunk must be embedded rather than refreshed in place.
  const retargeted = Boolean(previous) && !sameTarget;

  // Membership, not position: a chunk is unchanged when its content-addressed
  // ID is anywhere in the previous lock, so reordering sections re-embeds nothing.
  const keptIds = new Set(diff.kept);
  // A retained chunk's text is identical but its position counters are not, so its
  // stored payload would go stale. Those rows are refreshed in place when the
  // adapter supports it; otherwise they are re-embedded, since a stale payload is
  // worse than paying for an embedding of unchanged text.
  const staleMeta =
    input.force || input.captureVectors || retargeted
      ? []
      : chunks.filter((c) => keptIds.has(c.id) && !sameMeta(lockedMeta.get(c.id), c.meta));
  // Chroma merges payload keys on upsert as well as on update (verified against
  // chromadb 3.4.3: upsert, update and explicit nulls all leave the old key), and
  // Qdrant's setPayload and Pinecone's update merge for the same reason. A key the
  // new plan no longer emits would survive there forever, leaving the database
  // disagreeing with the lockfile. Delete-then-upsert replaces a payload on every
  // adapter — including pgvector, which replaces the whole jsonb — so a chunk that
  // lost a key goes through that path regardless of what the adapter does.
  const droppedKeys = (c: PipelineChunk): boolean => {
    const locked = lockedMeta.get(c.id);
    return Boolean(locked) && Object.keys(locked!).some((key) => !(key in c.meta));
  };
  // --force and vector export re-send every chunk, so they must replace these
  // rows too: a fresh vector merged over the old payload keeps the stale key.
  //
  // A chunk whose row a previous run deleted but never replaced (the run died
  // between the delete and the upsert) is absent from the lockfile, so its
  // dropped keys cannot be observed from `lockedMeta`: it would look like a plain
  // addition, and a merging adapter would keep the stale payload key forever.
  // `pending` keeps that intent across runs.
  const newIdSet = new Set(newIds);
  const pendingFromLock = new Set(sameTarget ? previous?.pending ?? [] : []);
  // Retractions of unknown origin: a version 1 lockfile named no destination, so
  // its `pending` says a row was meant to go without saying *where*. They are
  // carried forward as a record only — never an input to a delete decision here
  // — so replacing the lockfile cannot erase the last trace of them.
  const legacyRetractions = new Set(previous?.legacyPending ?? []);
  // A refresh a previous run started and never confirmed. Its stored payload is
  // of unknown shape — it may already carry a key this plan no longer emits, and
  // a merging update (Chroma, Qdrant, Pinecone) would keep that key forever — so
  // recovery replaces the row (delete, then upsert) instead of merging the
  // current metadata over it. That costs one embedding, once, for the chunks an
  // interrupted run left behind; an ordinary refresh still runs in place.
  const refreshFromLock = sameTarget ? previous?.pendingRefresh ?? [] : [];
  const refreshFromLockIds = new Set(refreshFromLock);
  const retiresRecoveredRefresh = (id: string): boolean =>
    refreshFromLockIds.has(id) && newIdSet.has(id);
  const retiredMeta = sameTarget
    ? chunks.filter(
        (c) =>
          (lockedMeta.has(c.id) && droppedKeys(c)) ||
          pendingFromLock.has(c.id) ||
          retiresRecoveredRefresh(c.id),
      )
    : [];
  const retiredIds = new Set(retiredMeta.map((c) => c.id));
  const refreshQueue = new Map<string, PipelineChunk>();
  for (const chunk of staleMeta) {
    if (!retiredIds.has(chunk.id)) refreshQueue.set(chunk.id, chunk);
  }
  const metaOnly = [...refreshQueue.values()];
  const metaOnlyIds = new Set(metaOnly.map((c) => c.id));
  const canRefreshMetadata = typeof db.updateMetadata === "function";
  const toEmbed = input.force || input.captureVectors || retargeted
    ? chunks
    : chunks.filter(
        (c) =>
          !keptIds.has(c.id) ||
          retiredIds.has(c.id) ||
          (!canRefreshMetadata && metaOnlyIds.has(c.id)),
      );
  const embedIds = new Set(toEmbed.map((chunk) => chunk.id));
  const embeddedTokens = chunks.reduce(
    (sum, chunk) => sum + (embedIds.has(chunk.id) ? (chunk.tokens ?? 0) : 0),
    0,
  );

  const jobSpec: JobSpec = {
    sourcePath: input.file,
    sourceHash,
    planHash,
    embeddingProvider: provider.name,
    embeddingModel: plan.embeddingModel,
    dimensions: dim,
    collection: plan.collection,
    vectorDb: input.resolved.db,
    target,
    chunkerVersion: CHUNKER_VERSION,
    targetChunkIds: toEmbed.map((chunk) => chunk.id),
    removedChunkIds: diff.removed,
  };

  let pipelineError: unknown;
  try {
    await assertCollectionDim(db, plan.collection, dim);
    await db.ensureCollection(plan.collection, dim);

    let job = await loadOrCreateJob(jobSpec, {
      // The job key carries the destination, so a checkpoint written for another
      // server is a different job rather than a stale one. A retried retarget
      // keeps the batches it already wrote instead of paying for them again.
      reset: Boolean(input.force || input.captureVectors),
    });
    const completed = new Set(job.completedChunkIds);
    // A retired chunk is dropped and re-upserted, so a checkpoint from an earlier
    // attempt of this job must not skip it: it would be deleted and never come
    // back.
    const remaining = toEmbed.filter(
      (chunk) => !completed.has(chunk.id) || retiredIds.has(chunk.id),
    );
    const remainingIds = new Set(remaining.map((chunk) => chunk.id));
    if (completed.size > 0) {
      log.info(
        pc.dim(
          `resuming ${pathLabel(input.file)} after ${completed.size} committed chunk${completed.size === 1 ? "" : "s"}…`,
        ),
      );
    }
    if (remaining.length > 0) {
      log.info(pc.dim(`embedding ${remaining.length} new chunk${remaining.length === 1 ? "" : "s"} via ${provider.name}…`));
    }

    // A record that is about to be dropped leaves the lockfile's `chunks` before
    // the delete is sent, not after it returns: a dropped connection can hide a
    // delete the server already applied, and a lockfile that still vouches for
    // the row makes the next run skip it forever. `pending` carries the
    // replacement intent forward, so a run that dies here does not turn the
    // chunk into a plain addition whose upsert would merge the stale key back in.
    const stillPending = new Set([...pendingFromLock, ...retiredIds]);
    // A refresh rewrites a row in place, so an interrupted one leaves the
    // collection holding metadata no lockfile records. The intent is written
    // down before the call for the same reason `pending` is: the failure window
    // is inside `updateMetadata`, and only a record taken before it can describe
    // it afterwards. Cleared by the final write below, which only a completed
    // run reaches.
    const refreshPending = canRefreshMetadata ? metaOnly.map((chunk) => chunk.id) : [];
    // Carried forward, not overwritten: an ID a previous run retracted and this
    // plan no longer produces still needs its row deleted, and a refresh this run
    // does not queue (its chunk is not in this plan) is still owed by the
    // lockfile that names it.
    const carriedRefresh = [...new Set([...refreshPending, ...refreshFromLock])];
    if (lock && sameTarget && (stillPending.size > 0 || carriedRefresh.length > 0)) {
      await runLock.assertHeld();
      await writeLockfile({
        ...lock,
        chunks: lock.chunks.filter((chunk) => !stillPending.has(chunk.id)),
        pending: [...stillPending],
        pendingRefresh: carriedRefresh,
      });
    }

    // Rows whose payload must be replaced wholesale are deleted inside the batch
    // commit, directly before their upsert, so no provider call can fail between
    // the two.
    let commitTail: Promise<void> = Promise.resolve();
    const embedded = await embedChunkStream(
      selectChunks(chunkSource(source, plan), remainingIds),
      provider,
      {
      model: plan.embeddingModel,
      batchSize: input.overrides?.batchSize,
      concurrency: input.overrides?.concurrency,
      signal: input.signal,
      totalChunks: remaining.length,
      collect: Boolean(input.captureVectors),
      onBatch: (rows) => {
        const commit = commitTail.then(async () => {
          // Checked for every batch, not only for a delete: an ordinary upsert
          // overwrites another run's payload on pgvector, and no later check can
          // put it back. One directory read per batch is the price of never
          // mutating a collection the lease no longer speaks for.
          await runLock.assertHeld();
          // On a retarget the destination's payload is unknown, so every row is
          // replaced: a merging upsert over a row some earlier run left there
          // would keep keys this plan does not emit.
          const replace = rows.map((row) => row.id).filter((id) => retargeted || retiredIds.has(id));
          if (replace.length > 0) {
            // A merging adapter keeps keys of a payload it overwrites, so the old
            // row has to go before the replacement lands. The lockfile already
            // stopped vouching for these IDs above, so an interrupted commit
            // costs a re-embed and never a silently missing row.
            //
            // Forgetting first is what makes that true for a *retarget* too: a
            // job from an earlier plan still lists these IDs as written, and its
            // retry would otherwise skip a row this commit deleted and publish a
            // lockfile naming a vector that is gone.
            await forgetCompletedChunks(input.file, replace);
            await db.deleteByIds(plan.collection, replace);
          }
          // The deletes above and the upsert below are separate calls: ownership
          // is re-checked between them so a holder resumed after a takeover does
          // not dispatch another mutation.
          await runLock.assertHeld();
          await db.upsert(plan.collection, rows);
          // The batch may have been in flight when a successor reclaimed this
          // run's lease (a holder suspended past the remote expiry). The write
          // cannot be taken back, but it must not be recorded as committed work
          // for a run that no longer owns the source.
          await runLock.assertHeld();
          job = await checkpointJob(job, rows.map((row) => row.id));
        });
        commitTail = commit;
        return commit;
      },
      },
    );

    await input.captureVectors?.(embedded);
    if (metaOnly.length > 0 && canRefreshMetadata) {
      await runLock.assertHeld();
      await db.updateMetadata?.(
        plan.collection,
        metaOnly.map((c) => ({ id: c.id, meta: c.meta })),
      );
    }
    // Chunks a previous run retracted that the current plan no longer produces
    // are deleted: their rows may or may not still exist.
    const orphanedPending = [...pendingFromLock].filter((id) => !newIdSet.has(id));
    // Rows the previous lock retracted are only deleted where that lock is
    // evidence about *this* destination. A lock written for another collection,
    // server or adapter says the rows went somewhere else, and one written
    // before destinations were recorded cannot say at all — deleting on that
    // strength is how a repointed server loses a row this run never owned.
    // `--prune-orphans` still finds them, by source path.
    //
    // The pre-1.3 absolute-path lockfile is the exception: it is read only when
    // this source has no current-path lock, so it comes from an older build of
    // this same install, and its whole purpose is to name the rows an upgrade
    // replaces.
    const deletesJustified = sameTarget || Boolean(legacyLock);
    const superseded = deletesJustified ? diff.removed : [];
    if (!deletesJustified && diff.removed.length > 0) {
      log.info(
        pc.dim(
          `${pathLabel(input.file)}: the lockfile describes another destination, so ${diff.removed.length} superseded row${diff.removed.length === 1 ? "" : "s"} are left in place (--prune-orphans finds them).`,
        ),
      );
    }
    const toDelete = [...superseded, ...orphanedPending];
    if (toDelete.length > 0) {
      await runLock.assertHeld();
      await db.deleteByIds(plan.collection, toDelete);
      // A checkpoint that still lists a deleted row would let a later run with
      // this source resume and skip it, publishing a lockfile entry for a vector
      // that no longer exists.
      await forgetCompletedChunks(input.file, toDelete);
    }

    const newLock: Lockfile = {
      version: 2,
      sourcePath: input.file,
      sourceHash,
      chunkerVersion: CHUNKER_VERSION,
      embeddingProvider: provider.name,
      embeddingModel: plan.embeddingModel,
      dimensions: dim,
      collection: plan.collection,
      vectorDb: db.name,
      // What this run actually wrote to, so a repointed server is never mistaken
      // for the one the previous run used.
      target,
      planHash,
      // Every chunk's stored payload now matches its current metadata, whether it
      // was re-embedded or refreshed in place.
      chunks: chunks.map((c) => ({ id: c.id, meta: c.meta })),
      pending: [],
      // Carried whole. Writing this row on this destination says nothing about
      // the destination the retraction was recorded for, so no entry here is
      // ever proved complete by this run.
      legacyPending: [...legacyRetractions],
      // This run carried out every refresh it recorded above, so the intent no
      // longer describes an unfinished write.
      pendingRefresh: [],
      timestamp: new Date().toISOString(),
    };
    if ((newLock.legacyPending?.length ?? 0) > 0) {
      log.warn(
        `${pathLabel(input.file)}: the lockfile this run replaces recorded ${newLock.legacyPending!.length} retraction${newLock.legacyPending!.length === 1 ? "" : "s"} with no destination attached. They are kept as legacyPending and never delete anything here; run --prune-orphans to find any row they left behind.`,
      );
    }
    // Publishing is the one thing a run that lost its lease must not do: another
    // run may already have written a newer state for this source.
    await runLock.assertHeld();
    const lockfilePath = await writeLockfile(newLock);
    await removeJob(job);

    return {
      kind: "embedded",
      file: input.file,
      lockfilePath,
      plan,
      addedCount: diff.added.length || toEmbed.length,
      removedCount: diff.removed.length,
      keptCount: diff.kept.length,
      embeddedCount: toEmbed.length,
      dimensions: dim,
      tokensKept: totalTokens - embeddedTokens,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    pipelineError = err;
    throw err;
  } finally {
    try {
      await db.close?.();
    } catch (err) {
      if (pipelineError) {
        log.warn(`failed to close ${db.name}: ${(err as Error).message}`);
      } else {
        throw new AutoEmbedError(
          `Failed to close ${db.name}: ${(err as Error).message}`,
          ExitCode.VectorDb,
        );
      }
    }
  }
}

async function* selectChunks(
  chunks: AsyncIterable<Chunk>,
  selectedIds: ReadonlySet<string>,
): AsyncGenerator<Chunk> {
  if (selectedIds.size === 0) return;
  for await (const chunk of chunks) {
    if (selectedIds.has(chunk.id)) yield chunk;
  }
}

function sameMeta(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown>,
): boolean {
  if (!a) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false;
  }
  return true;
}

function pathLabel(sourcePath: string): string {
  const parts = sourcePath.split(/[\\/]/);
  return parts[parts.length - 1] ?? sourcePath;
}

/**
 * The refusals a run over an existing lockfile would hit. Shared with the
 * `sync --dry-run` preview, which must predict exactly the same exit.
 */
export function lockfileIntegrityCheck(
  lock: Lockfile,
  resolved: Pick<PipelineInput["resolved"], "provider">,
  plan: EmbedPlan,
  dim: number,
): { message: string; hint: string } | null {
  if (lock.embeddingModel !== plan.embeddingModel) {
    return {
      message: `Embedding model changed (${lock.embeddingModel} → ${plan.embeddingModel}). Refusing to mix dimensions in collection "${lock.collection}".`,
      hint: "Re-run with --force, or pick a fresh --collection name.",
    };
  }
  if (lock.dimensions !== dim) {
    return {
      message: `Embedding dimensions changed (${lock.dimensions} → ${dim}). Refusing to corrupt collection "${lock.collection}".`,
      hint: "Re-run with --force, or pick a fresh --collection name.",
    };
  }
  if (lock.embeddingProvider !== resolved.provider) {
    return {
      message: `Embedding provider changed (${lock.embeddingProvider} → ${resolved.provider}).`,
      hint: "Re-run with --force if you want to replace existing vectors.",
    };
  }
  return null;
}

async function assertCollectionDim(db: VectorDB, collection: string, dim: number): Promise<void> {
  const info = await db.describeCollection(collection);
  if (!info) return;
  if (info.dim !== 0 && info.dim !== dim) {
    throw new AutoEmbedError(
      `Vector DB collection "${collection}" has dim ${info.dim}, but the chosen model produces dim ${dim}.`,
      ExitCode.Integrity,
      "Pick a different --collection or use a model with matching dimensions.",
    );
  }
}
