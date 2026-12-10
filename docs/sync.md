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
reported and its vectors are kept.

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

`--prune` reconciles the **whole collection** against this run's inputs. Syncing a
subset deletes every source in the collection that the subset does not cover:
`sync ./docs/api --collection handbook --prune` removes `docs/guides/*` too. Name
the complete set of inputs, or omit `--prune`.

- Deletes exactly the chunk IDs listed in a missing entry, only after every upsert
  in this run has succeeded. An ID another retained entry also claims is never
  deleted, and neither is a row it cannot attribute to an entry.
- With no manifest at all it refuses to run (exit `1`) instead of treating the
  collection as empty. It also removes the pruned source's lockfile, so re-adding
  the file later re-embeds instead of trusting state whose rows were deleted.
- A run with no sources may only prune entries inside the directories it named: if
  **any** missing source lies outside them, the run is refused (exit `1`) rather
  than deleting a collection a mistyped path does not account for. When every
  missing source is inside those directories, the prune proceeds.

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

Two limits. It does not predict the integrity refusal: the preview compares the
model recorded in the manifest, so a changed model shows as `updated` while the
real run exits `5`, and a provider- or dimension-only change is not compared at
all (it previews as `unchanged`). And a
failed upsert leaves the manifest unchanged but may keep already-committed batches
in the collection; re-running resumes only while the same sources stay in the run —
a source dropped from the input set before the retry leaves rows the manifest does
not list, and `--prune` cannot reach them.

Deleting a manifest does not delete vectors: the next sync records only that run's
sources, so the rest become unattributable and `--prune` can never reach them. Drop
the collection instead, or sync the full input set that first populated it.

## Refused instead of guessed

| Situation | Result |
|---|---|
| `--prune` with no manifest | exit `1`, hint to sync without `--prune` first |
| Zero-input prune where any missing source is outside the named inputs | exit `1` |
| No collection name | exit `1`, hint to pass `--collection` |
| Explicit name illegal for the target DB | exit `1`, before any embedding |
| Manifest invalid or naming another collection | exit `5`, hint to delete and rebuild |
