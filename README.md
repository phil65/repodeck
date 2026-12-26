# RepoDeck

Local-first multi-forge dashboard and workspace control plane for managing stacks of Python, Rust, TypeScript, and Blood repositories.

Built with **TanStack Start (Vite)**, **TanStack Router / Query / Table**, **`@xyflow/react`**, **Tailwind v4**, and **[`githarbor-rs`](https://github.com/phil65/githarbor-rs)** (`githarbor-napi`).

## Features

- **Multi-provider / multi-account sync** via `githarbor-rs`: GitHub & GitLab (GraphQL batching), Codeberg / Gitea / Forgejo, Gitly, and GitCafe (dirty-gate cached REST). Uses host-scoped CLI credentials (`gh`, `glab`, `tea`) and environment variables without writing tokens to disk.
- **Cross-language dependency graph**: Automatically scans `pyproject.toml`, `Cargo.toml`, `package.json`, and `package.blood` (including workspaces) to group repos into product stacks, detect hybrid bindings (`py+rs`, `rs+ts`), filter by any package's upstream/downstream tree, and visualize the DAG in release order.
- **Releases, CI, PRs, Issues, and Local Git state**: Unified overview table + dedicated cross-repo feeds (PRs and issues by me / by others), workflow-level CI health (respecting allowed-to-fail matrix jobs), unreleased commit counts since latest tag, 1-click **Re-run failed**, and a topological **Pending Release Queue**.
- **Activity timeline**: The Activity tab shows the last 7 days as one lane per repo above the event list: bars for CI runs, agent runs, Claude Code sessions and eval jobs, dots for commits, releases, PRs and issues, a draggable 7-day overview, Ctrl+wheel zoom, branch / worktree sub-lanes and a "Running now" row. The list shows what the timeline's window shows. Sessions, worktrees and evals come from the local machine only (session files are read for metadata: time, folder, branch, id; never the conversation); a server mirror shows GitHub data only.
- **Outdated Direct Dependencies**: Parses `uv.lock`, `Cargo.lock`, and `bun.lock` against PyPI, crates.io sparse index, and npm, and Blood's compiler and Git packages against their releases, with own-stack drift highlighting, constraint/major-bump badges, **By Repo** / **By Package** views, solver dry-runs, and 1-click in-range / `--latest` updates (`uv`, `cargo`, `bun`, `blood`).
- **Bumps up to a patch release** (Deps tab, `Bump`): one table of all repos with outdated dependencies, unreleased commits, CI and the next version. Pick packages and how far to go: update only, commit, push, or patch release. It works on the default branch of the remote in a separate worktree, so uncommitted work is never touched, runs the repo's git hooks and checks, waits for green CI before the tag, releases libraries before the repos that depend on them, and stops at the first failure to go on from there. Features in a patch release give a warning, breaking changes and major updates need a tick. Agents can go up to the push (MCP tool `repodeck_bump`), releases are for the UI only. A repo can add a setup and a check command ([SPEC.md](./SPEC.md)).
- **Formalized `.repodeck.toml` Watchers & Tasks** ([SPEC.md](./SPEC.md)): Track upstream GitHub releases/tags/watched-path commits/PRs, remote OpenAPI & JSON schemas (ETag + canonical SHA-256), npm/PyPI/crates.io versions, and manual review cadences—plus zero-config Copier template drift and `AGENTS.md ## Specs` inventory.
- **MCP servers**: Marks and filters repos that provide an MCP server, by the MCP Registry's `server.json` in the repo root (published or not), and flags one whose version is behind the package.
- **Agent setup**: Shows each repo's `AGENTS.md`, skills (`.agents/skills`, `.claude/skills`, published `skills/`), `.mcp.json` servers and plan files (`PLAN.md`, `TODO.md`, roadmaps, ...), and flags repos where agents would see nothing or different things.
- **API provider budgets** (Quota tab, MCP tool `repodeck_budgets`): prepaid balances and spend from the providers' own APIs (OpenRouter, DeepSeek, Vercel AI Gateway, Tavily, Firecrawl, Black Forest Labs, Requesty, Deepgram and fal with a billing-scoped key; OpenAI, Anthropic and Exa with an admin key), plus balances you type in for providers without an API (Mistral, Upstage, ...). Totals per currency, a low-balance warning per provider, readings cached 30 minutes. Keys come from the local server's environment and never leave it; local RepoDeck only.
- **Hidden repos**: Leave repos out of every view, the MCP tools and the server mirror (`Hide` in the repo drawer, or the `Hidden` dialog for many at once). Nothing changes on the forge.
- **Pluggable Agent Dispatch (ACP + T3 Network)**: Dispatch drifted specs or repo tasks directly to ACP servers (`acp-web` live streaming drawer, permissions, steer/queue, detached `session/resume`) or paired T3 Code hubs (multi-machine routing via `environmentId`, isolated worktrees, 1-click local auto-pair & silent token renewal).
- **Built-in MCP Server (stdio + Streamable HTTP)**: Expose workspace health, upstream spec drift, outdated deps, dependency blast radius / release order, and task dispatch to any MCP-compatible agent.
- **MCP server evals** ([docs/evals.md](./docs/evals.md)): run real agents on a task with one MCP server, check the result with a script, and compare server versions, agents and models. The Evals tab opens on an overview (pass rate per task, agent and server, judge score, cost, last run); `bun run eval sync` sends results over SSH to the server's RepoDeck, which shows them read-only.

## Quick Start

```bash
bun install
bun run dev
```

Open `http://localhost:3000`.

### Configuration

- `REPODECK_ROOT`: Workspace directory containing local git checkouts (defaults to the parent directory of `repodeck`, or `~/dev/oss`).
- `REPODECK_OWNER`: Optional default forge owner login (otherwise auto-detected from `gh`).
- `REPODECK_CLAUDE_PROJECTS_DIR`: Where the Activity timeline looks for Claude Code sessions (default `~/.claude/projects`).
- `REPODECK_CONFIG`: Optional path to a declarative `repodeck.config.toml` listing `[[accounts]]`; accounts can also be added/toggled directly in the UI (**Providers** button in the top bar).

## Formal Manifest Schema

Generate / refresh the `.repodeck.toml` JSON Schema (`schema/repodeck.schema.json`):

```bash
bun run gen:schema
```

See [SPEC.md](./SPEC.md), [ROADMAP.md](./ROADMAP.md), and [`examples/`](./examples/) for real-world `.repodeck.toml` manifests.

## MCP Server

RepoDeck's MCP tools (`repodeck_overview`, `repodeck_repo_detail`, `repodeck_issues`, `repodeck_issue`, `repodeck_watchers`, `repodeck_outdated_deps`, `repodeck_update_deps`, `repodeck_bumps`, `repodeck_bump`, `repodeck_dep_graph`, `repodeck_run_task`, `repodeck_runs`, `repodeck_dispatch_t3`, `repodeck_queue`, `repodeck_quota`, `repodeck_budgets`) are served over both **stdio** and **Streamable HTTP**:

- **Stdio** (works even when the web UI isn't running, sharing `.repodeck-cache/`):
  ```json
  {
    "mcpServers": {
      "repodeck": {
        "command": "bun",
        "args": ["/path/to/repodeck/scripts/mcp-stdio.ts"]
      }
    }
  }
  ```
- **Streamable HTTP** (when `bun run dev` or production server is running):
  `POST http://localhost:3000/api/mcp`
