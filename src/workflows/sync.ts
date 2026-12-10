import fs from "node:fs";
import path from "node:path";
import { expandInputArgs } from "../commands/inputs.js";
import {
  EmbeddingProviderName,
  loadConfig,
  resolveRuntime,
  VectorDbName,
} from "../config/index.js";
import { runSync, SyncReport } from "../embed/sync.js";
import { AutoEmbedError, ExitCode } from "../errors.js";
import { log, pc } from "../log.js";
import { heuristicPlan } from "../plan/heuristic.js";
import { SplitterName } from "../plan/schema.js";
import { formatUsd } from "../util/cost.js";
import { assertCollectionName } from "../vector-dbs/naming.js";
import {
  applyLocalShortcut,
  parseMetadata,
  resolveDbName,
  resolveModelFromConfig,
  withInterruptSignal,
} from "./embed.js";

export interface SyncWorkflowOptions {
  collection?: string;
  provider?: EmbeddingProviderName;
  model?: string;
  db?: VectorDbName;
  local?: boolean;
  splitter?: SplitterName;
  chunkSize?: number;
  overlap?: number;
  metadata?: string;
  metadataValues?: Record<string, string>;
  batchSize?: number;
  concurrency?: number;
  force?: boolean;
  /** Delete the vectors of sources that are in the manifest but not in this run. */
  prune?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

export async function runSyncWorkflow(
  inputArgs: readonly string[],
  rawOpts: SyncWorkflowOptions,
): Promise<void> {
  await withInterruptSignal(async (signal) => {
    const opts = applyLocalShortcut(rawOpts);
    const files = await expandInputArgs(inputArgs, process.cwd(), {
      allowEmptyDirectory: true,
    });
    const cfg = await loadConfig();
    const db = resolveDbName(opts, cfg);
    const { provider, model } = resolveModelFromConfig(opts, cfg);
    const collection = resolveSyncCollection(opts, cfg, db);
    // One collection for the whole run: a per-file heuristic name would split
    // the inputs across collections, and the manifest is one collection's record.
    const metadata =
      opts.metadataValues ?? (opts.metadata ? parseMetadata(opts.metadata) : undefined);
    const plans = files.map((file) => ({
      file,
      plan: heuristicPlan({
        sourcePath: file,
        embeddingModel: model,
        db,
        overrides: {
          splitter: opts.splitter,
          chunkSize: opts.chunkSize,
          overlap: opts.overlap,
          collection,
          metadata,
        },
      }),
    }));

    // A dry run never reaches a provider, so it must not demand a key it would
    // not use: `sync --dry-run` has to work on a machine with no credentials.
    let apiKey = "";
    if (provider !== "local" && !opts.dryRun) {
      apiKey = resolveRuntime(cfg, { provider, model, db }, process.env).apiKey;
    }

    const report = await runSync({
      files: plans,
      collection,
      config: cfg,
      env: process.env,
      resolved: { provider, model, apiKey, db },
      local: opts.local,
      force: opts.force,
      prune: opts.prune,
      dryRun: opts.dryRun,
      overrides: { batchSize: opts.batchSize, concurrency: opts.concurrency },
      signal,
      scopes: inputArgs.map((arg) => path.resolve(process.cwd(), arg)),
    });
    printSyncReport(report);
  });
}

function resolveSyncCollection(
  opts: SyncWorkflowOptions,
  cfg: Awaited<ReturnType<typeof loadConfig>>,
  db: VectorDbName,
): string {
  const collection =
    opts.collection ??
    cfg.defaults?.collection ??
    (db === "pinecone" ? cfg.dbs?.pinecone?.indexName : undefined);
  if (!collection) {
    throw new AutoEmbedError(
      "sync needs one collection name to reconcile.",
      ExitCode.UserConfig,
      "Pass --collection <name>, or save a default with `auto-embed init`.",
    );
  }
  assertCollectionName(collection, db);
  return collection;
}

function printSyncReport(report: SyncReport): void {
  for (const source of report.sources) {
    const base = path.basename(source.sourcePath);
    if (source.status === "unchanged") {
      process.stdout.write(
        `${pc.green("✓")} ${pc.bold(base)} up to date (${chunks(source.chunkCount)}, no API calls).\n`,
      );
      continue;
    }
    const embedded =
      source.embeddedCount === source.chunkCount
        ? chunks(source.embeddedCount)
        : `${source.embeddedCount} of ${chunks(source.chunkCount)}`;
    const verb = report.dryRun
      ? `would ${source.status === "added" ? "add" : "update"}`
      : source.status;
    const stale =
      source.vectorsDeleted > 0
        ? `, ${source.vectorsDeleted} stale vector${source.vectorsDeleted === 1 ? "" : "s"} ${report.dryRun ? "would be " : ""}deleted`
        : "";
    process.stdout.write(
      `${pc.green("✓")} ${verb} ${pc.bold(base)} into ${report.collection} (${embedded}${report.dryRun ? "" : " embedded"}${stale}).\n`,
    );
  }

  const prunedPaths = new Set(report.pruned.map((entry) => entry.sourcePath));
  for (const missing of report.missing) {
    if (prunedPaths.has(missing.sourcePath)) continue;
    log.warn(
      `${missing.sourcePath} is in the manifest but was not part of this run; keeping ${chunks(missing.vectors)}.`,
    );
    log.hint(
      fs.existsSync(path.resolve(missing.sourcePath))
        ? "It is still on disk: add it to this run's inputs, or pass --prune to drop it."
        : "Pass --prune to delete its vectors.",
    );
  }
  for (const entry of report.pruned) {
    process.stdout.write(
      `${pc.green("✓")} ${report.dryRun ? "would remove" : "removed"} ${pc.bold(entry.sourcePath)} ` +
        `(${entry.vectors} vector${entry.vectors === 1 ? "" : "s"}${report.dryRun ? "" : " deleted"}).\n`,
    );
  }
  for (const rename of report.renames) {
    log.warn(
      `likely rename: ${rename.from} → ${rename.to} (identical content; the old entry stays until you prune).`,
    );
  }

  const added = report.sources.filter((source) => source.status === "added").length;
  const updated = report.sources.filter((source) => source.status === "updated").length;
  const unchanged = report.sources.filter((source) => source.status === "unchanged").length;
  const vectors = report.dryRun
    ? `${report.vectorsWouldDelete} vectors would be deleted`
    : `${report.vectorsDeleted} vectors deleted`;
  process.stdout.write(
    `${report.dryRun ? "sync summary (dry run)" : "sync summary"}: ` +
      `${added} added, ${updated} updated, ${unchanged} unchanged, ` +
      `${report.pruned.length} removed, ${vectors}, ~${formatUsd(report.usdSaved)} saved\n`,
  );
}

function chunks(n: number): string {
  return `${n} chunk${n === 1 ? "" : "s"}`;
}
