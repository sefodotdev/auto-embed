# Local embeddings (fastembed)

## Quick start

```bash
npx @seifkhaled/auto-embed embed ./docs/handbook.md --local
# equivalent to: --provider local --db chroma --collection <derived>
```

No API key. Embeddings run on-device via [`fastembed`](https://github.com/qdrant-labs/fastembed-js) (ONNX Runtime + a small BGE model).

## Models

| Model | Dimensions | Download |
|---|---|---|
| `BAAI/bge-small-en-v1.5` (default) | 384 | ~65 MB |
| `BAAI/bge-base-en-v1.5` | 768 | ~218 MB |
| `BAAI/bge-small-en` | 384 | ~134 MB |
| `BAAI/bge-base-en` | 768 | ~436 MB |
| `sentence-transformers/all-MiniLM-L6-v2` | 384 | ~91 MB |
| `intfloat/multilingual-e5-large` | 1024 | ~2.1 GB |

All six models are registered in `MODEL_DIMENSIONS` and can be selected with
`--model`. The dimensions above mirror fastembed's own
`FlagEmbedding.listSupportedModels()` metadata; an unregistered model fails fast
with `Unknown dimensions for fastembed model "…"` rather than writing vectors of
the wrong width.

Download sizes are the model files fastembed fetches from the Hugging Face hub
(plus tokenizer files), measured from the `Qdrant/*` repositories on 2026-12-10.

## Model cache

The weights are downloaded on first use into one user-level cache shared by every
working directory:

- `$XDG_CACHE_HOME/auto-embed` when `XDG_CACHE_HOME` is set, otherwise
  `~/.cache/auto-embed`.
- `$HF_HOME/auto-embed` when you already manage Hugging Face models through
  `HF_HOME`.
- `AUTO_EMBED_CACHE_DIR` overrides both and is the escape hatch for pinning a
  directory per project. A relative value resolves against the working directory,
  so `AUTO_EMBED_CACHE_DIR=.cache/models` keeps the cache beside the project.

fastembed stores each model in its own subdirectory, so the six models coexist in
one cache. A second run from a different directory reuses the downloaded weights
instead of downloading again. Set `HF_ENDPOINT` to point fastembed at a mirror if
`huggingface.co` is unreachable from your network.

Because the cache is shared, two first-use runs started at the same moment (two
projects, or a script that launches several ingests in parallel) used to download
the same model into the same directory at once. fastembed writes each file as
`<name>.part` and renames it into place, so the loser of that race failed with a
bare `ENOENT`. The download is now serialised with a lock file in
`<cache>/.locks/`: the first process downloads while the others wait, then every
process initialises from the completed cache. A process that finds the model
already cached takes no lock and makes no network request.

That fast path is guarded by a stamp naming every cached file and its size, so it
only holds while the whole cache is still there. The stamp is written only after
a complete scan of the cache: if a directory vanishes mid-scan, or the scan
returns no files at all, nothing is recorded and the next run takes the lease.

A lease left behind by a killed process does not block later runs. Leases are
numbered, and the holder is the highest-numbered one whose owner is still
running, so a waiting process takes the next number and simply outranks an
abandoned lease instead of deleting a file another process might have just
created. A holder killed on this machine is outranked as soon as its pid is
gone, so the CLI never waits on a download that is no longer running.

A live holder is replaced only when two conditions hold: the waiting process has
itself waited out the ceiling (30 minutes), and the holder has held the lease for
longer than that ceiling. A waiter that arrives when the holder is already 29
minutes old therefore waits nearly 30 minutes more, and a wedged download can
hold the lease for close to an hour. Both conditions are deliberate — judged by
the waiter's patience alone, a queue of waiters would each reach its own deadline
in turn, so one wedged download would be replaced repeatedly and a healthy
replacement could be replaced again the moment it started. As it stands one
wedged download is replaced once, and the replacement is not replaced until it
has itself run past the ceiling.

Replacing a holder does not stop it. The lease is a file on disk and there is no
way to fence another process's writes, so a download that genuinely runs past the
ceiling may still be writing while its replacement begins. Delete the cache
directory only while no process is initialising from it: deleting `.locks/` under
a running download removes its lease and lets the next process download the same
files beside it.

The lock coordinates processes on one machine. A lease taken on another machine
is not waited for and does not wait for us — see the next section.

## Sharing the cache between machines

The lock is a directory of files, so it can sit on a directory shared over the
network, but it does not serialise processes on different machines and does not
claim to:

- Its exclusion rests on `open(…, "wx")`. The Linux `open(2)` manual documents
  that as atomic across a share only on NFSv3 or later: "In NFS environments
  where O_EXCL support is not provided, programs that rely on it for performing
  locking tasks will contain a race condition." On such a mount both machines can
  win the same number and the lease provides no exclusion at all.
- fastembed writes each file to a fixed `<name>.part` and then renames it into
  place. Two machines downloading the same model at the same moment truncate and
  write the *same* temporary file, the first rename publishes the mixture as the
  model file, and the loser's rename then fails with `ENOENT`. Because
  fastembed skips files that already exist, the corrupt weights are reused on
  every later run until the cache is deleted.

Two machines share a cache when they resolve the same directory, which is
`AUTO_EMBED_CACHE_DIR` if set, else `$HF_HOME/auto-embed`, else
`$XDG_CACHE_HOME/auto-embed` (or `~/.cache/auto-embed`). Different `$HOME`s
usually mean different caches that never meet, but that is a consequence of the
variables and not a guarantee: point `AUTO_EMBED_CACHE_DIR`, `HF_HOME` or
`XDG_CACHE_HOME` at one shared path — an NFS mount, a synced folder — and both
machines download into the same cache. Whenever two machines resolve the same
cache path by any of those routes, run the downloads one machine at a time.

## Config keys

## Config keys

| Path | Env var | Notes |
|---|---|---|
| `models.local` | `AUTO_EMBED_MODEL` | switch the local model with `--model` |
| — | `AUTO_EMBED_CACHE_DIR` | pin the model cache directory (defaults to the user-level XDG cache) |
| — | `HF_HOME` | used as the cache root when set |
| — | `HF_ENDPOINT` | download mirror for the Hugging Face hub |

## Gotchas

- onnxruntime-node ships native binaries; if `bun install` / `npm install` warns about untrusted scripts, allow them (`bun pm trust --all`, or `npm install --ignore-scripts=false`). Without the postinstall, the model can't load.
- The first `--local` run pays a one-time model download (~65 MB for the default model). Subsequent runs reuse the cache; loading the cached model into an ONNX session and embedding one small batch took 1.3 s on the development machine.
- A failed download raises an error naming the model and pointing at the network or mirror, instead of a raw `TAR_BAD_ARCHIVE` from fastembed 2's tarball era.
