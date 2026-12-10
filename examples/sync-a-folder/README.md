# Example — keep a folder and a collection in sync

`embed` adds and updates vectors but never notices a document you deleted, so its
rows stay in the collection forever. `sync` records every source in a manifest and
reconciles the collection against it.

`sync` ships from `2.0.0` on. The flow below runs the build from this checkout,
which is the same code npm serves once that release is published:

```bash
git clone https://github.com/sefodotdev/auto-embed.git
cd auto-embed
npm ci
npm run build
cd examples/sync-a-folder
```

Then run the flow with the built CLI:

```bash
AE=../../dist/index.js

# 1. First sync: ingest both docs and record them in the collection manifest
node $AE sync ./docs --collection handbook --local

# 2. Predict the next run — what would re-embed, what would be pruned — for free
node $AE sync ./docs --collection handbook --local --prune --dry-run

# 3. Remove a document, then delete its vectors
rm docs/guides/setup.md
node $AE sync ./docs --collection handbook --local --prune
```

`--local` uses fastembed + a local Chroma server, so no API key is needed. Once
step 1 has written a manifest, step 2 needs no API key, no database connection and
makes no provider calls: it is safe to run anywhere.

## What you should see

Step 1 ends with a summary line such as:

```
sync summary: 2 added, 0 updated, 0 unchanged, 0 removed, 0 vectors deleted, ~$0.0000 saved
```

After step 3 the same line reports `1 removed` and the deleted vector count, and
`.auto-embed/manifests/` holds one manifest for the `handbook` collection. Without
`--prune`, the deleted document is reported as missing and its vectors are kept.

Renaming a file is not reconciled automatically: the new path is reported as a
likely rename, and the old entry stays until a `--prune` removes it.
