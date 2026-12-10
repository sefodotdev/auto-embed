# Local embeddings (fastembed)

## Quick start

```bash
npx @seifkhaled/auto-embed embed ./docs/handbook.md --local
# equivalent to: --provider local --db chroma --collection <derived>
```

No API key. Embeddings run on-device via [`fastembed`](https://github.com/qdrant-labs/fastembed-js) (ONNX Runtime + a small BGE model).

## Models

| Model | Dimensions | Approx. download |
|---|---|---|
| `BAAI/bge-small-en-v1.5` | 384 | 65 MB |
| `BAAI/bge-base-en-v1.5` | 768 | 210 MB |
| `BAAI/bge-small-en` | 384 | 130 MB |
| `BAAI/bge-base-en` | 768 | 420 MB |
| `sentence-transformers/all-MiniLM-L6-v2` | 384 | 90 MB |
| `intfloat/multilingual-e5-large` | 1024 | 2.1 GB |

The weights are downloaded from the [Hugging Face hub](https://huggingface.co/Qdrant) on first use and cached in `./local_cache` (one directory per model). Subsequent runs reuse the cache, so the download is one-time per machine. Set `HF_ENDPOINT` to point fastembed at a mirror if `huggingface.co` is unreachable from your network.

## Config keys

| Path | Env var | Notes |
|---|---|---|
| `models.local` | `AUTO_EMBED_MODEL` | switch the local model with `--model` |

Only `BAAI/bge-small-en-v1.5` is registered in `MODEL_DIMENSIONS`, so it is the only local model the CLI can validate a collection dimension against today.

## Gotchas

- onnxruntime-node ships native binaries; if `bun install` / `npm install` warns about untrusted scripts, allow them (`bun pm trust --all`, or `npm install --ignore-scripts=false`). Without the postinstall, the model can't load.
- The first `--local` run pays a one-time model download (~65 MB for the default model). Subsequent runs reuse the cache.
- A failed download now raises an error naming the model and pointing at the network/mirror, instead of a raw `TAR_BAD_ARCHIVE` from the tarball era.
- Cold-start latency is ~1–2 seconds for ONNX session creation; the same process embeds subsequent batches at full speed.
