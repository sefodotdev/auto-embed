# Security Policy

## Supported versions

`auto-embed` is moving to the `2.x` line. On the `2.x` line only the minor holding
the `latest` release receives security fixes.

| Version line | Supported |
|---|---|
| the `2.x` minor that holds the `latest` release | Yes, from that release onwards |
| `1.2.x` | Yes, until a `2.x` release carries the `latest` dist-tag |
| `< 1.2` | No |

The trigger for both transitions is a registry event, not whatever an install
happens to pick: **a `2.x` release carrying the `latest` dist-tag**. Before that
event `1.2.x` stays supported; from the moment a `2.x` release holds `latest`,
`1.2.x` is end-of-life and the minor holding that release is the supported line,
which means an earlier `2.x` minor stops receiving fixes as soon as a later one
takes `latest`.

One rule covers every artifact, however it was installed. A `2.x` release is
supported only once it carries `latest`, and then only while it is the newest such
release. A `2.x` published under a pre-release or staging tag, or pinned by exact
version before promotion, is **not** covered: it gets no fixes of its own, and
installing it early is not a support promise. If you need a fix before the `2.x`
promotion, the supported line is still `1.2.x`.

Read from the registry if you are unsure which line you are on:

```bash
npm view @seifkhaled/auto-embed dist-tags  # what `latest` points at
auto-embed --version                      # what you have installed on PATH
npx @seifkhaled/auto-embed --version      # what npx would run
```

An install that is engine-constrained can resolve to an older version than
`latest` (this package needs Node 22 or newer from 2.0.0 on), so check the running
command rather than assuming a bare `npm i` gave you the newest release — and use
the `npx` form if that is how you invoke the CLI, since an older global copy on
your `PATH` would otherwise report its own version.

Until that promotion the supported line is `1.2.x`, and that is the only line
receiving fixes. A report against `1.2.5` — the version npm currently serves — is
fixed on a `release/1.2` branch cut from the `v1.2.5` tag and published as `1.2.6`;
`main` is not the source of that patch, and `1.2.6` is not cut from `main`. No
such branch exists today because no `1.2.x` report is open; it is created from the
tag when one arrives.

Building from `main` is supported on Node 22 or newer, and a fix that lands there
ships in the next published `2.x` release. A build from `main` is not itself a
released artifact, so it gets no separate backport and no version of its own to
patch.

## Reporting a vulnerability

Public issues and pull requests are welcome for normal bugs, documentation fixes, and feature work.

For suspected security vulnerabilities, please email first instead of opening a public issue or PR that includes exploit details. This gives the project time to investigate and prepare a fix before the vulnerability is public.

Email **seif.kh021@gmail.com** with:

- A short description of the issue and its impact.
- Steps to reproduce (a minimal file / command / config snippet if possible).
- The version of `auto-embed` you observed it on (`auto-embed --version`).
- Your Node.js version and OS.

You should expect:

- An acknowledgement within **3 business days**.
- A fix or written triage plan within **14 days** for confirmed issues.
- Credit in the release notes (unless you ask to remain anonymous).

If the issue is in a third-party dependency, I'll forward it upstream and track the patch.

## Threat model & what counts

`auto-embed` is a **developer CLI**. It:

- Reads input files from the local working directory.
- Reads API keys from `~/.auto-embed/config.json` or environment variables.
- Makes outbound HTTPS calls to the configured embedding provider and vector DB.
- Writes a per-file lockfile to `./.auto-embed/`.

In-scope concerns:

| Category | Examples |
|---|---|
| Secret handling | API keys leaking into logs, generated files, or error messages. `~/.auto-embed/config.json` permissions weakening. |
| Path traversal | A file argument or `--out-vectors` argument escaping the intended directory. |
| Supply chain | A vulnerable transitive dependency that becomes reachable via `auto-embed`. |
| Lockfile tampering | A malicious lockfile that causes the tool to skip embedding it should perform, or delete chunks it shouldn't. |

Out of scope:

- Reports that boil down to "if a malicious user runs my CLI with a malicious file, bad things happen." Treat input files as content you trust enough to feed to a parser.
- Vulnerabilities in third-party embedding providers or vector DBs themselves. (Please report those to the provider.)
- Anything that requires write access to `~/.auto-embed/` or the local source tree by an attacker who already has shell access.

## Safe-handling guidelines (for users)

- Prefer **environment variables** (`OPENAI_API_KEY`, `GOOGLE_API_KEY`, `VOYAGE_API_KEY`, `COHERE_API_KEY`, `PINECONE_API_KEY`, `QDRANT_API_KEY`, `DATABASE_URL`, `CHROMA_URL`) in CI; the config file is a developer-machine convenience.
- The config file is created with mode `0600`. If you copy it across machines, preserve that mode (`chmod 600 ~/.auto-embed/config.json`).
- Never commit `~/.auto-embed/config.json` or any `.env*` file to source control.
- Lockfiles in `./.auto-embed/` contain no secrets and are safe to commit. Treat them like `package-lock.json`.

## Hardening notes

- API keys are **never** included in generated files or in `console.log` output. They are masked (`sk-…abcd`) in `config list` / `config get` and in all error output.
- File writes are atomic where possible (write-to-temp + `rename`).
- Embedding-provider responses are validated before write; malformed JSON or unexpected shapes trigger exit code `3` with no partial writes.
- The dimension-mismatch guard refuses to write vectors into a collection whose existing dimension differs from the configured model.

## Public security disclosures

None yet. This section will be updated when the first one lands.
