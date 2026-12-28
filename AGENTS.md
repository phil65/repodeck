# AGENTS.md

Local-first dashboard over a workspace of git repos: forge and CI state, dependencies, upstream
watchers, agent dispatch. TanStack Start app plus an MCP server. Features: `README.md`; direction:
`ROADMAP.md`; the `.repodeck.toml` format: `SPEC.md`.

## Commands

```bash
bun install
bun run dev              # http://localhost:3000
bun run check-types      # bun check, on src/ + scripts/ and on tests/ (tsconfig.test.json)
bun run lint             # bun lint --no-script (lint:fix); warnings fail
bun run format           # bun fmt --no-script (format:check)
bun run test             # bun test --parallel=4, 30 s per test (the eval tests start processes)
bun run build            # also regenerates src/routeTree.gen.ts
bun run gen:schema       # after changing src/lib/manifest-schema.ts or eval-schema.ts
bun run eval ...         # MCP server evals, docs/evals.md; `run` costs model quota, `--dry-run` doesn't
```

CI (`.github/workflows/ci.yml`) runs the format check, lint, type check, tests and build. `lint` allows
the 47 `any` that were there when it began (`--max-warnings`): lower the number when you remove some,
never raise it. To try the app without
touching the real cache, set `REPODECK_CACHE_DIR` to a temp folder.

## Layout

- `src/server/`: the work. `collector.ts` builds the dashboard snapshot; `deps.ts`, `watchers.ts`,
  `agent-setup.ts`, `published-mcp.ts`, `activity.ts`, `local-activity.ts`, `quota.ts` and
  `budgets.ts` are one sensor each (`local-activity.ts`: Claude Code sessions, worktrees, eval jobs;
  local instance only, session files are read for metadata only, never message content;
  `budgets.ts`: provider balances, one entry per provider in `budget-providers.ts`);
  `forges.ts` talks to forges through `githarbor-rs`; `t3-*.ts` and `acp-*.ts` are the agent
  runners.
  `agy-usage.ts` is a stopgap: it reads `agy -p /usage` because Antigravity's ACP server has no
  `quota/status` yet. Delete it, its test and its call in `quota.ts` once agy reports quota over ACP.
- `src/server/bump.ts` runs dependency bumps (update, commit, push, patch release) as jobs in worktrees
  at `origin/<main>`; `bump-info.ts` reads what a bump starts from (on the remote, not the checkout);
  `lib/bump.ts` has the rules (what blocks a release, what needs a tick). Never let the MCP tools
  release: that is for the user. `blood.ts` + `lib/blood.ts` read Blood packages.
- `src/server/evals/`: runs MCP server evals (`scripts/eval.ts`): `plan.ts` reads the files, `agent.ts`
  holds the conversation, `check.ts` grades, `run.ts` decides what is still to do, `digest.ts` writes the digests runs are read
  from and compacts runs, `post-run.ts` runs a task's `post_run` commands (artifacts, served by
  `routes/api.eval-artifact.ts` by name from the digest's list), `overrides.ts` and
  `scripts/mcp-overrides.ts` change a server's tool texts, `delegation.ts` gives a task's agent
  subagents (served through `scripts/eval-delegate-relay.ts`), `judge.ts` has an ACP agent rank runs of a task
  (`lib/eval-judge.ts`: batches, the score fit and the points), `sync.ts` sends results to the
  server (`eval sync`, rsync over SSH). `eval-results.ts` and `eval-editor.ts` serve the Evals tab
  (`components/EvalsView.tsx`, `EvalEditors.tsx`, `EvalOverview.tsx` with `lib/eval-overview.ts`);
  on a server `eval-synced.ts` reads the synced copy instead, read-only.
- `src/server/mcp-server.ts`: the MCP tools, served by `scripts/mcp-stdio.ts` and `/api/mcp`.
- `src/functions/`: thin TanStack server functions (zod validation, then a call into `src/server/`).
- `src/lib/`: types and pure logic shared with the browser (`timeline.ts`: the Activity timeline's
  lanes, windows and zoom; `session-meta.ts`: session-file and worktree parsing). `src/components/`, `src/routes/`: the UI.

## Rules

- Components import from `src/server/` with `import type` only; calls go through `src/functions/`.
- **A failed check is never shown as "ok".** Report it (`unchecked` deps, watcher status `error`).
  Cached data may show known drift, but it can't vouch for "up to date".
- Changed the shape of a cached snapshot? Bump its cache key (`dashboard_snapshot_vN`, ...), or old
  cache files reach code that expects the new fields.
- JSON stores have several writers (web UI and stdio MCP server): go through `json-store.ts`.
- Every `fetch` gets an `AbortSignal.timeout`.
- Secrets stay on the server: no tokens, env values, headers or command arguments in what server
  functions and MCP tools return. Files are served from a list, never by a path from the client.
- Sensing is plain code without LLM calls; agents only get dispatched for reasoning and editing.
- `effect` is used for T3's native RPC only (`t3-native.ts`): T3 speaks Effect RPC. Its `rpc` module
  is marked unstable, hence the `~` version range.
- Tests set `REPODECK_CACHE_DIR` and `REPODECK_ROOT` to temp folders and restore them.

## Deployment

`scripts/deploy.sh` deploys `origin/main` to the tailnet server. Run it only when asked.
