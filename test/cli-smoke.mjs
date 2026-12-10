import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "index.js");
const tmp = await mkdtemp(path.join(os.tmpdir(), "auto-embed-cli-"));
const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

function run(args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: tmp,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  assert.ifError(result.error);
  assert.equal(
    result.status,
    expectedStatus,
    `auto-embed ${args.join(" ")} exited ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return { stdout: result.stdout, stderr: result.stderr };
}

try {
  await mkdir(path.join(tmp, "docs", "nested"), { recursive: true });
  await writeFile(path.join(tmp, "docs", "a.md"), "# Alpha\n\nFirst document.\n");
  await writeFile(path.join(tmp, "docs", "nested", "b.txt"), "Second document.\n");
  await writeFile(path.join(tmp, "docs", "nested", "c.notes"), "Unknown text extension.\n");

  assert.equal(run(["--version"]).stdout.trim(), packageJson.version);
  const rootHelp = run([]).stdout;
  assert.match(rootHelp, /Usage: auto-embed/);
  assert.match(rootHelp, /Zero-config CLI/);
  const help = run(["embed", "--help"]).stdout;
  for (const flag of [
    "--collection",
    "--provider",
    "--model",
    "--db",
    "--local",
    "--chunk-size",
    "--overlap",
    "--splitter",
    "--metadata",
    "--plan",
    "--plan-only",
    "--out",
    "--batch-size",
    "--concurrency",
    "--force",
    "--dry-run",
    "--show-chunks",
    "--out-vectors",
  ]) {
    assert.match(help, new RegExp(flag.replace("-", "\\-")));
  }

  const globDryRun = run([
    "embed",
    "docs/**/*.md",
    "--dry-run",
    "--provider",
    "openai",
    "--model",
    "text-embedding-3-small",
    "--db",
    "chroma",
    "--collection",
    "smoke",
    "--chunk-size",
    "64",
    "--overlap",
    "8",
    "--splitter",
    "recursive",
    "--metadata",
    "env=smoke",
    "--batch-size",
    "2",
    "--concurrency",
    "1",
    "--force",
    "--verbose",
  ]);
  assert.match(globDryRun.stdout, /plan for a\.md/);
  assert.match(globDryRun.stdout, /env.*smoke/);

  const directoryDryRun = run(["embed", "docs", "--dry-run", "--local"]);
  assert.match(directoryDryRun.stdout, /plan for a\.md/);
  assert.match(directoryDryRun.stdout, /plan for b\.txt/);
  assert.match(directoryDryRun.stderr, /falling back to text parsing/i);

  run(["embed", "docs/**/*.md", "--show-chunks", "--out", "preview.txt"]);
  assert.match(await readFile(path.join(tmp, "preview.txt"), "utf8"), /Exact chunk text|First document/);

  run(["embed", "docs/a.md", "--plan-only", "--out", "plan.json"]);
  const plan = JSON.parse(await readFile(path.join(tmp, "plan.json"), "utf8"));
  assert.equal(plan.version, 1);

  run(["plan", "docs/a.md", "--out", "alias-plan.json"]);
  const aliasPlan = JSON.parse(await readFile(path.join(tmp, "alias-plan.json"), "utf8"));
  assert.equal(aliasPlan.version, 1);

  const conflict = run(["embed", "docs/a.md", "--dry-run", "--show-chunks"], 1);
  assert.match(conflict.stderr, /choose only one/i);

  const exportConflict = run([
    "embed",
    "docs/a.md",
    "--dry-run",
    "--out-vectors",
    "vectors.jsonl",
  ], 1);
  assert.match(exportConflict.stderr, /cannot be combined/i);

  const unmatched = run(["embed", "docs/**/*.pdf", "--dry-run"], 1);
  assert.match(unmatched.stderr, /matched no files/i);

  const syncHelp = run(["sync", "--help"]).stdout;
  for (const flag of [
    "--collection",
    "--prune",
    "--prune-all",
    "--prune-orphans",
    "--dry-run",
    "--force",
    "--batch-size",
  ]) {
    assert.match(syncHelp, new RegExp(flag.replace("-", "\\-")));
  }

  // A sync preview reports the same sources embed would ingest and needs no
  // provider, no vector DB, and no credentials.
  const syncPreview = run([
    "sync",
    "docs",
    "--dry-run",
    "--collection",
    "smoke",
    "--db",
    "chroma",
    "--provider",
    "openai",
    "--model",
    "text-embedding-3-small",
    "--chunk-size",
    "64",
  ]);
  assert.match(syncPreview.stdout, /sync summary \(dry run\)/);
  assert.match(syncPreview.stdout, /3 added, 0 updated, 0 unchanged/);
  assert.match(syncPreview.stdout, /would add a\.md into smoke/);
  assert.match(syncPreview.stdout, /saved/);
  const manifests = await readdir(path.join(tmp, ".auto-embed", "manifests")).catch(() => []);
  assert.deepEqual(manifests, [], "a dry run must not write a manifest");

  const noCollection = run(["sync", "docs/a.md", "--dry-run", "--db", "chroma"], 1);
  assert.match(noCollection.stderr, /needs one collection name/i);

  const blindPrune = run(["sync", "docs", "--prune", "--dry-run", "--collection", "smoke"], 1);
  assert.match(blindPrune.stderr, /no manifest/i);
  assert.match(blindPrune.stderr, /without --prune/);

  // An existing empty directory is a legal sync source: that is how a collection
  // whose last document was deleted gets reconciled. `embed` still refuses it.
  await mkdir(path.join(tmp, "empty-docs"), { recursive: true });
  const emptySync = run([
    "sync",
    "empty-docs",
    "--dry-run",
    "--collection",
    "smoke",
    "--db",
    "chroma",
  ]);
  assert.match(emptySync.stdout, /sync summary \(dry run\): 0 added/);
  const emptyEmbed = run(["embed", "empty-docs", "--dry-run"], 1);
  assert.match(emptyEmbed.stderr, /matched no files/i);

  process.stdout.write("CLI smoke tests passed.\n");
} finally {
  await rm(tmp, { recursive: true, force: true });
}
