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

Download sizes are the model files fastembed fetches from the Hugging Face hub
(plus tokenizer files), measured from the `Qdrant/*` repositories on 2026-12-10.

Only `BAAI/bge-small-en-v1.5` is registered in `MODEL_DIMENSIONS`, so it is the
only local model the CLI can use today: `--model` with any other local model exits
`1` with `Unknown dimensions for fastembed model "…"`. Registering another model
means adding it to `MODEL_DIMENSIONS` in `src/config/schema.ts`.

The weights are downloaded on first use and cached in `./local_cache` relative to
the working directory (one directory per model). Subsequent runs from the same
directory reuse it, but the cache is not shared between working directories: a run
from a fresh directory downloads again. Set `HF_ENDPOINT` to point fastembed at a
mirror if `huggingface.co` is unreachable from your network.

## Config keys

| Path | Env var | Notes |
|---|---|---|
| `models.local` | `AUTO_EMBED_MODEL` | switch the local model with `--model` |

## Gotchas

- onnxruntime-node ships native binaries; if `bun install` / `npm install` warns about untrusted scripts, allow them (`bun pm trust --all`, or `npm install --ignore-scripts=false`). Without the postinstall, the model can't load.
- The first `--local` run pays a one-time model download (~65 MB for the default model). Subsequent runs reuse the cache; loading the cached model into an ONNX session and embedding one small batch took 1.3 s on the development machine.
- A failed download raises an error naming the model and pointing at the network or mirror, instead of a raw `TAR_BAD_ARCHIVE` from fastembed 2's tarball era.
