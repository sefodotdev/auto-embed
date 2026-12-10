import { Command } from "commander";
import { SyncWorkflowOptions, runSyncWorkflow } from "../workflows/sync.js";

export function buildSyncCommand(): Command {
  return new Command("sync")
    .description("Ingest inputs into one collection, then reconcile it against its manifest")
    .argument("<inputs...>", "files, globs, or directories the collection should hold")
    .option("--collection <name>", "collection / index / table to sync")
    .option("--prune", "delete vectors of sources this run covers but no longer finds")
    .option(
      "--prune-all",
      "with --prune, also delete sources this run's inputs do not name (reconcile the whole collection)",
    )
    .option(
      "--prune-orphans",
      "delete rows the manifest does not claim, found by scanning the collection",
    )
    .option("--dry-run", "report what would change; embed and delete nothing")
    .option("--provider <name>", "openai | google | voyage | cohere | local")
    .option("--model <id>", "embedding model override")
    .option("--db <name>", "pgvector | pinecone | qdrant | chroma")
    .option("--local", "shortcut: provider=local + db=chroma at ./chroma")
    .option("--chunk-size <n>", "target chunk size in tokens", parseInteger)
    .option("--overlap <n>", "token overlap between chunks", parseInteger)
    .option("--splitter <type>", "recursive | markdown | pdf | html | code | jsonl | csv")
    .option("--metadata <kv>", "static metadata k=v,k=v attached to every chunk")
    .option("--batch-size <n>", "embedding batch size", parseInteger)
    .option("--concurrency <n>", "parallel embedding requests", parseInteger)
    .option("--force", "re-embed every chunk even when its vector is current")
    .action((inputArgs: string[], opts: SyncWorkflowOptions) =>
      runSyncWorkflow(inputArgs, opts),
    );
}

function parseInteger(value: string): number {
  return parseInt(value, 10);
}
