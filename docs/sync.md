# Syncing a collection

`sync` ingests inputs into one collection, then reconciles it against a manifest of
everything it has written. Reconciliation, not retrieval: the manifest records which
rows belong to which source, so a deleted source can be removed instead of lingering.

```bash
auto-embed sync ./docs --collection handbook
auto-embed sync ./docs --collection handbook --prune --dry-run
auto-embed sync ./docs --collection handbook --prune
```

`--collection` (or a saved default from `auto-embed init`) is required: a manifest
describes exactly one collection in one vector DB.

## The manifest

One file per collection and vector DB, at
`.auto-embed/manifests/<vector-db>-<sha256(vector-db, collection)[:16]>.manifest.json`:

```json
{
  "version": 1, "vectorDb": "chroma", "collection": "handbook",
  "sources": [{
    "sourcePath": "docs/handbook.md", "sourceHash": "…", "planHash": "…",
    "embeddingProvider": "openai", "embeddingModel": "text-embedding-3-small",
    "dimensions": 1536, "chunkIds": ["6d4ca83b5d7a2906"], "ingestedAt": "…"
  }]
}
```

`sourcePath` is relative to the working directory (absolute only for sources outside
it), so a moved checkout keeps its identity. `chunkIds` is the only list a prune may
act on. Sources are sorted by path and written through a temp file plus rename, so an
interrupted sync leaves the previous manifest readable and an unchanged run rewrites
nothing.

## Statuses

Per source: **added** (no entry before), **updated** (entry existed, chunks or plan
changed), **unchanged** (hash, plan, model, dimensions and chunk IDs all match —
zero provider calls). Stale chunk IDs of a source that is still present are
deleted after its replacement upserts land, with or without `--prune`. A source in
the manifest that this run did not visit is **missing**: without `--prune` it is
reported and its vectors are kept, and `--prune` only deletes it when this run's
inputs cover it (see [Prune](#prune)).

Chunk IDs are what make this reconciliation per chunk rather than per file. A
Markdown chunk's ID carries its header breadcrumb, a PDF chunk's its page, a JSON
chunk's its path, and a CSV row or JSONL line is identified by its text plus the
`ordinal` count of byte-identical records before it — never by its row or line
number, which is only where the record happens to sit today. Inserting a record
above others therefore leaves every other record's ID alone, and only a changed
record is re-embedded. The one ambiguous case is byte-identical records: they are
interchangeable, so deleting one of a copy-pair leaves the survivor wearing the
deleted record's ID; its vectors are identical, so nothing is re-embedded.

## Prune

`--prune` deletes the vectors of a source the manifest still records that this run
no longer finds — a document you deleted, or a directory that emptied. It is
bounded by what the run actually named: **a missing source outside this run's
inputs is never deleted**, because the run says nothing about it. So syncing a
subset is safe:

```bash
# Deletes only docs/api sources that vanished; docs/guides/* is untouched.
auto-embed sync ./docs/api --collection handbook --prune
```

A missing source counts as covered when its path lies inside a directory or a
glob's static prefix given on the command line. If **any** missing source is not
covered, the whole run is refused (exit `1`) before it embeds anything, naming up
to three uncovered paths — a partial path can no longer be mistaken for "the rest
of the collection is gone". Name the directories that hold them, add the missing
sources to the run, or pass `--prune-all`.

`--prune-all` is the explicit opt-in for the older, whole-collection meaning:
every source the manifest records but this run does not visit is reconciled,
whether the inputs cover it or not. It implies `--prune`. Use it when you mean
"the collection should hold exactly what this run passes", for example to retire
`docs/guides/*` by syncing only `./docs/api`:

```bash
auto-embed sync ./docs/api --collection handbook --prune --prune-all
```

- Deletes exactly the chunk IDs listed in a missing entry, only after every upsert
  in this run has succeeded. An ID another retained entry also claims is never
  deleted, and neither is a row it cannot attribute to an entry.
- With no manifest at all it refuses to run (exit `1`) instead of treating the
  collection as empty. It also removes the pruned source's lockfile, so re-adding
  the file later re-embeds instead of trusting state whose rows were deleted.

## Orphaned rows

The manifest is the only list of which rows belong to which source. If you delete
`.auto-embed/manifests/<…>.manifest.json`, the next sync records only the sources
it visits; every other row is still in the collection and named by nothing, so
`--prune` can never reach it. Those rows carry their own `sourcePath` metadata,
though, which is what `--prune-orphans` uses:

```bash
auto-embed sync ./docs/api --collection handbook --prune-orphans --dry-run
auto-embed sync ./docs/api --collection handbook --prune-orphans
```

It scans the collection, keeps every ID the manifest this run leaves behind claims,
and deletes the rest, reporting them grouped by the `sourcePath` their metadata
names. Rows without one are reported as `unattributed rows`. Run it with
`--dry-run` first: unlike the rest of a dry run, finding orphans reads the
collection, so this mode needs the vector DB to be reachable.

`--prune-orphans` never deletes a row a manifest entry claims, so it is safe
alongside `--prune` and needs no `--prune-all`. It reaches only rows the manifest
cannot attribute: if the collection is shared with another writer, that writer's
rows are orphans too — reconcile a collection you own.

When every row a source's lockfile names was deleted, that lockfile is removed
too, so re-adding the source later re-embeds instead of reporting it up to date
against rows that are gone. A source that still owns claimed rows keeps its
lockfile even if a stray row of its own was swept.

## Renames and model changes

A missing source whose content hash reappears at a new path is reported as a
likely rename. Nothing is merged or moved: the new path is ingested, the old
entry stays until a `--prune` removes it, and until then both copies are indexed.

Changing provider, model or dimensions for a populated collection is refused with
exit `5`; a forced run (`--force`) re-embeds every chunk at the new model and
rewrites the entries — but only for the sources in that run. A source left out of
the run keeps its old-model vectors and its manifest entry still names the old
model, so a model change needs the whole collection in the input set, or a fresh
`--collection`. A model with a different dimension needs a fresh collection either
way. A chunker-version bump behaves like a full model change: chunk IDs change, so
the first run over a source re-embeds it and deletes its superseded rows.

## Dry run

`--dry-run` chunks and hashes exactly as a real run would, reports added, updated,
unchanged, missing and would-be-deleted sources, and touches no provider, vector
database or manifest. It needs no API key.

The preview applies the same per-source checks the real run applies, so it exits
with the same code the real run would: a changed model, provider or dimensions is
reported as `Would refuse: …` and exits `5` instead of previewing an `updated`
source that cannot actually be written. A source whose lockfile is gone previews
as a re-embedding, because that is what the real run would do.

The one remaining gap is a failed upsert: it leaves the manifest unchanged but may
keep already-committed batches in the collection. Re-running resumes only while the
same sources stay in the run; a source dropped from the input set before the retry
leaves rows the manifest does not list. `--prune-orphans` finds and deletes those;
`--prune` alone cannot reach them.

Deleting a manifest does not delete vectors. The next sync records only that run's
sources, and the rest become unattributable to `--prune` — use `--prune-orphans`
to sweep them, or sync the full input set that first populated the collection.

## Refused instead of guessed

| Situation | Result |
|---|---|
| `--prune` with no manifest | exit `1`, hint to sync without `--prune` first |
| `--prune` whose inputs do not cover every missing source | exit `1`, names the uncovered paths, hints at `--prune-all` |
| `--prune-orphans` against a DB whose adapter cannot list rows | exit `1`, hint to drop and re-sync |
| `--dry-run` that would hit a model/provider/dimension change | exit `5`, same message as the real run |
| No collection name | exit `1`, hint to pass `--collection` |
| Explicit name illegal for the target DB | exit `1`, before any embedding |
| Manifest invalid or naming another collection | exit `5`, hint to delete and rebuild |
