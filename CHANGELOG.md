# Changelog

All notable changes to `@seifkhaled/auto-embed` are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 2.0.0 — 2026-12-10

A single release makes re-ingestion cheap and deterministic. Chunk identity stops
depending on a document's absolute path and chunk index, a new `sync` command
reconciles a collection against a manifest, and collection names are validated
per vector DB before anything is embedded. The new behaviour costs existing users
one re-embed (see Breaking).

### Added

- **`sync` command with `--prune` and `--dry-run`.** `auto-embed sync <inputs> --collection <name>`
  reconciles one collection against a durable manifest at
  `.auto-embed/manifests/<vector-db>-<hash>.manifest.json`. It reports each source
  as added, updated, unchanged or missing, and `--prune` deletes the vectors of a
  source that is in the manifest but no longer in the run. `--dry-run` counts what
  a real run would add, update, re-embed and delete without embedding, deleting or
  writing a manifest. A first `--prune` run without a manifest refuses instead of
  guessing, a run with no collection name refuses, and an existing empty directory
  is a legal sync source so the last deleted document can still be pruned. See
  [`docs/sync.md`](./docs/sync.md).
- **Per-vector-DB collection-name validation at plan time.** Chroma, pgvector,
  Pinecone and Qdrant each accept a different name grammar. An explicit
  `--collection` is now checked against the selected DB's real rule — length,
  charset, leading/trailing character, plus Chroma's `..`/IP-address and Qdrant's
  path-segment restrictions and pgvector's 63-byte PostgreSQL truncation — before
  the planner or any provider call runs, so an illegal name fails fast instead of
  at the adapter after spend.
- **`test/collection-name.test.ts`** covering derived-name normalisation and
  rejected explicit names for every supported DB.

### Changed

- **Chunk IDs are content-addressed, not positional.** A chunk's ID is now a hash
  of `CHUNKER_VERSION`, the source's cwd-relative path, a structural locator and
  the chunk text (plus an in-block ordinal when one structural unit splits into
  several chunks). The structural locator is the heading breadcrumb for
  markdown/html/docx, the page for PDF, the JSON path for structured documents and
  the row/line for CSV/JSONL; unstructured sources fall back to a single `block`
  locator. The absolute source path and the document-wide chunk index are gone
  from the hash. Inserting a markdown section re-embeds that section instead of
  everything after it, reordering sections costs zero provider calls, and the same
  bytes at a different checkout path produce the same IDs.
- **Lockfiles are keyed by the cwd-relative source path** and persist that relative
  path, so a moved checkout or a fresh clone with the same layout keeps its
  idempotency state. A lockfile written under the old absolute-path name is read
  on first access, its chunk IDs are retired after the replacements land, and the
  legacy file is removed. Sources outside the working directory still key on the
  absolute path.
- **Chunk diffing is set-based.** The pipeline chooses what to embed and takes the
  `up to date` shortcut by set membership rather than by position, so an unchanged
  chunk keeps its row regardless of where it moved in the document.
- **Retained rows get their shifted metadata refreshed in place.** The vector-DB
  interface gains an optional `updateMetadata`, implemented for pgvector, Chroma,
  Qdrant and Pinecone; a retained chunk whose position metadata moved is updated
  without paying for an embedding, and re-embedded on adapters that cannot.
- **`fastembed` moved from 2.1.x to `^3.0.0`.** fastembed 2.1.x downloaded model
  tarballs from `storage.googleapis.com/qdrant-fastembed`, which now returns 403
  AccessDenied; `--local` died with `TAR_BAD_ARCHIVE` on a fresh install. fastembed
  3.0.0 pulls the ONNX weights from the Hugging Face hub instead. A model-load
  failure is now an `AutoEmbedError` naming the model and pointing at the network,
  `HF_ENDPOINT` and the cache directory, instead of a raw archive error.
- **`--plan <file>` honours an explicit `--collection`.** A saved plan used to
  replace `--collection` silently; the CLI flag now wins, is validated like every
  other explicit name, and a value that only came from stored config defaults no
  longer overrides the loaded plan. The interactive flow follows the same rule.
- **CI runs on every push to `main` and every pull request.** The
  `endsWith(head_commit.message, '[trigger-cd]')` gate is gone, so the suite is no
  longer skipped on ordinary pushes. CI installs with `npm ci` from a committed
  `package-lock.json` and runs four legs (Ubuntu Node 22 and 24, macOS 22,
  Windows 22).
- **Documentation rewrite.** The README and `docs/` now describe what the tool
  actually does: per-DB collection-name rules, sync and prune semantics, the
  chunk-ID fields, the re-run and crash-recovery guarantees, exit codes, and the
  measured archive and cold-start figures with the commands that produced them. A
  new [`examples/sync-a-folder`](./examples/sync-a-folder/README.md) walkthrough
  reproduces the prune flow end to end.
- **`engines.node` is now `>=22`.** `unpdf` 1.8.1 declares `>=22`, so the old
  `>=20` floor advertised support the dependency graph never had. The build target
  moves to Node 22 to match.

### Fixed

- **PDF parsing on the CI matrix.** `unpdf` 1.9.x bundles a PDF.js build that uses
  ES Iterator helpers and throws `ReferenceError: Iterator is not defined` on
  Node 20; it is pinned to 1.8.1 with the reason recorded beside the import.
- **Windows path assertions.** Interactive tests normalise `path.relative` output
  to POSIX separators instead of assuming `/`, so the Windows leg tests behaviour
  rather than the host's separator.
- **Derived names legal on the target DB.** `deriveCollectionName` no longer emits names
  like `h.md` (too short for Chroma) or `my-doc` (illegal in pgvector); derived
  names are normalised per target before validation.

### Breaking

- **`CHUNKER_VERSION` 5 → 6 invalidates every existing lockfile.** The first run
  after upgrading re-embeds each file once and deletes the superseded rows after
  the replacements land; subsequent runs are incremental again. This is a one-time
  cost, not a permanent regression.
- **`--yes` / `-y` is removed** from `embed` and `sync`. It was parsed but never
  read — the CLI is already non-interactive in pipes and CI — so passing it is now
  an unknown-option error.
- **`engines.node` is `>=22`.** Node 20 is no longer supported in the engine field
  or in CI, because `unpdf` 1.8.1 requires it.
