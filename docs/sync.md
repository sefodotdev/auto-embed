# Syncing a collection

`sync` ingests inputs into one collection, then reconciles that collection against
a manifest of everything it has written. It is reconciliation, not retrieval: the
manifest records which rows belong to which source, so a deleted source can be
removed instead of lingering forever.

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

`sourcePath` is relative to the working directory (absolute only for sources
outside it), so a moved checkout keeps its identity. `chunkIds` is the only list a
prune may act on. Sources are sorted by path and written through a temp file plus
rename, so an interrupted sync leaves the previous manifest readable and an
unchanged reconciliation rewrites nothing.

## Statuses

Per source: **added** (no entry before), **updated** (entry existed, chunks or plan
changed), **unchanged** (hash, plan, model, dimensions and chunk IDs all match —
zero provider calls). Stale chunk IDs of a source that is still present are
deleted after its replacement upserts land, with or without `--prune`. A source in
the manifest that this run did not visit is **missing**: without `--prune` it is
reported and its vectors are kept.

## Prune

- Deletes exactly the chunk IDs listed in a missing entry, only after every upsert
  in this run has succeeded. An ID another retained entry also claims is never
  deleted, and neither is a row it cannot attribute to an entry.
- With no manifest at all it refuses to run (exit `1`) instead of treating the
  collection as empty. It also removes the pruned source's lockfile, so re-adding
  the file later re-embeds instead of trusting state whose rows were deleted.
- A run with no sources may only prune entries inside the directories it named: an
  emptied directory is legal, a mistyped path covering none of them is refused.

## Renames and model changes

A missing source whose content hash reappears at a new path is reported as a
likely rename. Nothing is merged or moved: the new path is ingested, the old
entry stays until a `--prune` removes it, and until then both copies are indexed.

Changing provider, model or dimensions for a populated collection is refused with
exit `5`; a forced run (`--force`) re-embeds every chunk at the new model and
rewrites the entries. A model with a different dimension needs a fresh collection.
A chunker-version bump behaves like a full model change: chunk IDs change, so the
first run re-embeds each source and deletes the superseded rows.

## Dry run

`--dry-run` chunks and hashes exactly as a real run would, reports added, updated,
unchanged, missing and would-be-deleted sources, and touches no provider, vector
database or manifest. It needs no API key. A failed upsert leaves the manifest
unchanged but may leave already-committed batches in the collection; re-running
resumes where it stopped.

## Refused instead of guessed

| Situation | Result |
|---|---|
| `--prune` with no manifest | exit `1`, hint to sync without `--prune` first |
| Zero-input prune covering none of the manifest | exit `1` |
| No collection name | exit `1`, hint to pass `--collection` |
| Explicit name illegal for the target DB | exit `1`, before any embedding |
| Manifest invalid or naming another collection | exit `5`, hint to delete and rebuild |
