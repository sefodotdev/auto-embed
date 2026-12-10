# Chroma

## Quick start (local, zero setup)

```bash
npx @seifkhaled/auto-embed embed ./docs/handbook.md --local
# spawns `chroma run --path ./chroma` in the background on first use,
# leaves it running so subsequent invocations reuse it.
```

## Quick start (remote server)

```bash
CHROMA_URL=https://chroma.internal:8000 \
  npx @seifkhaled/auto-embed embed ./docs/handbook.md --db chroma
```

## Config keys

| Path | Env var | Notes |
|---|---|---|
| `dbs.chroma.url` | `CHROMA_URL` | http(s) URL **or** a local filesystem path (`./chroma`) |

## Collection names

Chroma accepts 3 to 512 characters from `[a-zA-Z0-9._-]`, starting and ending
with an alphanumeric character, without `..` and not an IP address. A name derived
from a filename is normalised into that shape (`h.md` becomes `h-docs`, because
Chroma requires at least three characters); an explicit `--collection` that breaks
the rule exits `1` with the normalised form in the hint.

## Gotchas

- `--local` defaults the URL to `./chroma` and auto-spawns the Chroma server bundled in `node_modules/.bin/chroma`. The server keeps running after the CLI exits so the next run reuses it — stop it with `pkill -f "chroma run"`.
- Chroma rejects nested objects in metadata. Auto-embed flattens arrays to `/`-joined strings and serialises objects to JSON before upserting.
- Chroma **merges** payload keys on `upsert` and on `update` (verified against chromadb 3.4.3: a key the new payload omits survives). Auto-embed therefore deletes a row before re-upserting it when the plan dropped one of its keys — but that decision reads the previous lockfile, so it cannot fire where there is none, as in a fresh clone that carries no `.auto-embed/`. Do not rely on a re-embed to clear keys an external writer added.
- The collection's dimension is **not stored explicitly** in Chroma v3; the integrity guard relies on the lockfile + the embedding provider's declared dimension. If you upsert from outside auto-embed against the same collection, keep dimensions consistent yourself.
- For `--local` to work in CI, the runner needs the `chromadb` postinstall scripts allowed. With Bun: `bun pm trust --all`. With npm: nothing extra (npm runs postinstalls by default).
