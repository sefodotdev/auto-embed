# auto-embed — docs

Short, per-target setup pages. Open the one for the provider or vector DB you're using.

Run `auto-embed` for the persistent guided interface. Its home screen exposes each primary action directly, with filesystem browsing, path and glob input, match previews, inline configuration, and an equivalent command for automation. All documented commands and flags remain available for CI and AI agents.

## Embedding providers

- [OpenAI](./providers/openai.md)
- [Google](./providers/google.md)
- [Voyage](./providers/voyage.md)
- [Cohere](./providers/cohere.md)
- [Local (fastembed)](./providers/local.md)

## Vector databases

- [Chroma](./vector-dbs/chroma.md)
- [pgvector](./vector-dbs/pgvector.md)
- [Pinecone](./vector-dbs/pinecone.md)
- [Qdrant](./vector-dbs/qdrant.md)

## Reference

- The README has the full flag list, collection-name rules and exit-code taxonomy.
- [Sync](./sync.md) — the collection manifest, prune semantics, renames, model changes, and the failures it refuses.
