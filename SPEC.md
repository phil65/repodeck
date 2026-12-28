# `.repodeck.toml` Specification (v1)

A lightweight, language-agnostic manifest placed in a repository root (`.repodeck.toml`) to declare:

1. **Upstream watchers (`[[watch]]`)** — external specs, protocols, reference repositories, OpenAPI/JSON schemas, packages, or manual review cadences that can drift behind upstream.
2. **Repeatable tasks (`[[tasks]]`)** — verification suites, check scripts, or agent-assisted sync playbooks.

Machine-readable JSON Schema: [`schema/repodeck.schema.json`](./schema/repodeck.schema.json) (generated from [`src/lib/manifest-schema.ts`](./src/lib/manifest-schema.ts)).

Add this header to `.repodeck.toml` for Taplo / editor autocomplete and validation:

```toml
#:schema https://raw.githubusercontent.com/phil65/repodeck/main/schema/repodeck.schema.json
schema_version = 1
```

---

## Top-Level Fields

| Field | Type | Required | Description |
|---|---|---|---|
| `schema_version` | `1` | no (default `1`) | Manifest schema version |
| `stacks` | `string[]` | no | Extra stack tags merged with RepoDeck's auto-detected dependency stacks |
| `watch` | `WatchItem[]` | no | Upstream specs/sources to monitor for drift |
| `tasks` | `TaskItem[]` | no | Repeatable local commands and/or agent sync briefs |
| `bump` | `Bump` | no | How RepoDeck updates dependencies and releases |

---

## Pin Resolvers (Zero Double-Bookkeeping)

Any `[[watch]]` item can resolve its current local pin via **one** of:

| Field | Format | Example |
|---|---|---|
| `pin` | Literal string | `pin = "v0.5.0"` |
| `pin_file` | Repo-relative path (reads trimmed file text, or hashes file for `http-schema`) | `pin_file = "schema/v1/VERSION"` |
| `pin_toml` | `path/to/file.toml#section.key` | `pin_toml = "schema/references.toml#typescript-sdk.commit"` |
| `pin_json` | `path/to/file.json#a.b.c` | `pin_json = "package.json#version"` |
| `pin_regex` | `{ file = "...", pattern = "..." }` (capture group 1) | `pin_regex = { file = "src/pkg/__init__.py", pattern = '__cli_version__ = "([^"]+)"' }` |

Read the pin from the code or a lock file where it has the version; `pin` is for what stands nowhere else, such as the last reviewed commit. A `## Specs` table in `AGENTS.md` then names the place instead of repeating the version.

---

## Watcher Types (`[[watch]]`)

Common optional fields on all watchers: `name` (required), `url`, `code` (`string[]`), `playbook`, `notes`, plus any pin resolver above.

### 1. `github-release`
Tracks the latest GitHub Release (optionally filtered by tag prefix).
```toml
[[watch]]
name = "ACP v1"
type = "github-release"
repo = "agentclientprotocol/agent-client-protocol"
prefix = "schema-v1."
include_prereleases = false
pin_file = "schema/v1/VERSION"
```

### 2. `github-tag`
Tracks the latest Git tag (optionally filtered by prefix) for repos that tag without creating Release objects.
```toml
[[watch]]
name = "ACP TCK"
type = "github-tag"
repo = "agentclientprotocol/acp-tck"
prefix = "v"
pin = "v0.5.0"
```

### 3. `github-commits`
Tracks commits on a branch since a pinned commit SHA, optionally filtered to specific `paths`.
```toml
[[watch]]
name = "ACP TypeScript SDK"
type = "github-commits"
repo = "agentclientprotocol/typescript-sdk"
branch = "main"
paths = ["src/mcp/core.ts", "src/mcp/mcp-server.ts"]
pin_toml = "schema/references.toml#typescript-sdk.commit"
```

### 4. `github-pr`
Tracks an upstream PR / draft RFD for state changes (`OPEN` / `MERGED` / `CLOSED`) and new commits.
```toml
[[watch]]
name = "ACP prompt delivery RFD"
type = "github-pr"
repo = "agentclientprotocol/agent-client-protocol"
number = 1261
```

### 5. `http-schema`
Fetches a remote OpenAPI, JSON Schema, JSON, or raw spec URL using `ETag` caching, optionally canonicalizes JSON key order (`normalize_json = true`), computes SHA-256, and (for `format = "openapi"`) extracts `info.version` and endpoint count.
```toml
[[watch]]
name = "Kernel OpenAPI"
type = "http-schema"
url = "https://api.onkernel.com/spec.json"
format = "openapi"
pin_sha256 = "73f4563fffeef9fe819bdd3850020bf2be98910c126"
```

### 6. `npm` / `pypi` / `crate`
Tracks the latest published version of a package in npm, PyPI, or crates.io.
```toml
[[watch]]
name = "Claude Agent TS SDK"
type = "npm"
package = "@anthropic-ai/claude-agent-sdk"
pin_regex = { file = "src/clawd_code_sdk/__init__.py", pattern = '__cli_version__ = "([^"]+)"' }
```

### 7. `manual`
For APIs without machine-readable specs: flags as `overdue` when `last_checked + cadence` is in the past.
```toml
[[watch]]
name = "Browserbase API"
type = "manual"
url = "https://docs.browserbase.com/reference/api/overview.md"
pin = "v1"
last_checked = "2026-12-12"
cadence = "30d"
```

---

## Tasks (`[[tasks]]`)

Runnable local shell checks (e.g. `kind = "check"` or `"verify"`) and agent sync tasks live under `[[tasks]]`.

```toml
[[tasks]]
id = "tck"                           # lowercase slug
name = "Run ACP TCK conformance"
kind = "verify"                      # "check" | "verify" | "sync" | "release"
cmd = "ACP_TCK=1 uv run pytest tests/test_acp_tck.py -v"
cadence = "14d"                      # optional staleness reminder
timeout = 300                        # optional timeout in seconds (default 300)

[[tasks]]
id = "sync-acp-v1"
name = "Update ACP v1 schema & models"
kind = "sync"
watch = "ACP v1"                     # links task to a [[watch]] entry
playbook = "README.md#staying-in-sync-with-upstream"
prompt = "Update aclientp to the latest ACP v1 schema release following the playbook and update AGENTS.md."
```

---

## Dependency Bumps (`[bump]`)

The Bump view updates dependencies in a fresh worktree of the default branch, and can commit, push and make a patch release. It works without this table; a repo can add:

```toml
[bump]
setup = "tools/vendor-ui.sh"         # what a fresh checkout needs before its dependencies can be updated
check = "uv run pytest -q"           # has to pass before the commit, next to the repo's git hooks
release = false                      # no patch releases from RepoDeck, e.g. when the repo has its own release script
```

`setup` and `check` run in a shell in the worktree. The update buttons of the Outdated view, which work in your checkout, run `setup` only if the update fails, and then try it once more. A dry-run never runs it.

---

## Zero-Config Built-Ins

Even without a `.repodeck.toml`, RepoDeck automatically surfaces:
- **Copier template drift** from `.copier-answers.yml` (`_commit` compared with the newest tag of the template in `_src_path`, if that is on GitHub).
- **Read-only Specs inventory** parsed from `## Specs` Markdown tables in `AGENTS.md`.
