# RepoDeck Architecture & Roadmap

RepoDeck is evolving from a multi-forge workspace dashboard into a **personal software factory control plane** — combining **deterministic, machine-readable sensing** with **multi-agent execution** across ACP (`acp-web` / `agentpool`) and T3 Code Network (`/mcp`).

---

## Core Architectural Principle: 3 Layers

> **Deterministic code for sensing and verification; LLMs only for reasoning and editing.**

Unlike pure natural-language factory specs (such as Warp's [Open Factory Spec `v0.1`](https://github.com/warpdotdev/open-factory-spec), where periodic checks are cron-triggered LLM prompts), RepoDeck keeps sensing strictly deterministic, fast, and zero-token, while borrowing the best orchestration primitives (`workers`, `stages`, `gates`) for multi-step execution.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Layer 1 — Deterministic Sensors & Repo Contracts (machine-readable)     │
│   • .repodeck.toml ([[watch]] pins, OpenAPI hashes, npm/PyPI/crates,    │
│     GitHub releases/commits/PRs, [[tasks]] shell cmds + prompts)        │
│   • githarbor-rs (batched GraphQL/REST across GitHub/GitLab/Gitea/...)  │
│   • Direct dependency freshness + solver dry-runs (uv / cargo / bun)    │
│   • Local git status, Copier template drift, internal dep DAG           │
│                                                                         │
│   ⇒ Produces structured, zero-token signals (pinned → latest, diffUrl,  │
│     changed files, failing workflow logs, outdated deps).               │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ structured payload
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Layer 2 — Pipelines / Blueprints (OFS-inspired, workspace-level)        │
│   • Single-shot dispatch (built today) OR multi-stage Blueprint         │
│   • Workers (workers/<name>/worker.md: role, model, harness, skills)    │
│   • Hybrid stages: LLM stages + deterministic shell check stages        │
│   • Human approval gates (approve / revise before push or release)      │
│   • Example: implement (Claude, worktree) → verify (pytest/cargo)       │
│              → review (Gemini, diff) → gate (human) → push + sync_main  │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ dispatches turns / threads
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Layer 3 — Execution Runtimes (pluggable, local or remote)               │
│   • ACP v2/v1 via acp-web (agentpool on phil65.cloud or local,          │
│     claude-agent-acp, codex-acp, agy acp) — live streaming + approvals  │
│   • T3 Code Network via /mcp (multi-machine routing via environmentId,  │
│     isolated worktrees, desktop/mobile UI deep-links)                   │
│   • exxec sandboxes (local, Docker, E2B, Modal, Daytona, Sprites)       │
└─────────────────────────────────────────────────────────────────────────┘
```

### How this compares to Open Factory Spec (OFS)

| Concern | Open Factory Spec (`v0.1`) | RepoDeck Approach |
| --- | --- | --- |
| Upstream drift detection | Cron + natural-language automation prompt | **`.repodeck.toml` watchers** (deterministic, zero-token, structured diffs) |
| Worker & skill definitions | `workers/<name>/worker.md` + `SKILL.md` | **Compatible** — reuse `SKILL.md` and adopt OFS `worker.md` shape when adding blueprints |
| Multi-stage workflows | `factory.yaml` → `blueprint` (stages + gates + LLM-evaluated transitions) | **Adopt stages + human gates**, extend with deterministic shell/check transitions so routine verification doesn't need a Foreman LLM |
| Execution sandboxes | `runners/<name>.yaml` (cloud sandboxes) | **ACP runners + T3 Network environments + `exxec`** |
| Evaluation | `scorers/` & `benchmarks/` | Optional later phase: replay historical spec-sync commits across models/harnesses |

---

## Current Status (Implemented)

- **Multi-forge dashboard** powered by `githarbor-rs@^0.9.0` (batched GraphQL on GitHub/GitLab, dirty-gated REST on Codeberg/Gitea/Forgejo/Gitly/GitCafe) + Accounts manager.
- **Interactive dependency graph** (`@xyflow/react`), stack/tech/attention filters, and Repo Inspector drawer.
- **Outdated direct deps + solver dry-runs** (`uv`, `cargo`, `bun`, `blood`).
- **Dependency bumps** up to a patch release (Deps tab, `Bump`), for agents up to the push.
- **Formalized `.repodeck.toml` spec** ([SPEC.md](./SPEC.md), JSON Schema) adopted across 8 flagship repos (`agentpool`, `aclientp`, `clawd-code-sdk`, `codexed`, `exxec`, `formcad`, `browze-rs`, `githarbor-rs`).
- **Pluggable single-agent task dispatch**:
  - **ACP runners** (`acp-web` + `/api/acp-proxy` for server-side auth/CORS + live `RunDrawer` with streaming, thoughts, tool diffs, inline permissions, and steer/queue).
  - **T3 Network hubs** (`/mcp` OAuth 2.1 PKCE pairing, live linked-machine discovery via `t3_environment_links`, machine load, auto-matched projects, isolated worktrees, activity polling, and **Open in T3** deep-links).

---

## Next Steps (Recommended Order)

### Phase 1 — Dogfood & Harden Single-Agent Dispatch (Next)
Run 2–3 real upstream syncs end-to-end from RepoDeck (e.g. `codexed` or `aclientp` ACP drift) against live T3 and `agentpool` servers to surface real friction:
1. **ACP detached session resume:** wire `session/resume` in `RunDrawer` using persisted `acpSessionId` so reloading the page reconnects cleanly to running `agentpool` sessions.
2. **T3 auto-clone / project registration:** when targeting a remote T3 machine (e.g. `phil65.cloud`) that doesn't have the repo registered yet, offer a 1-click **"Clone & register on machine"** action via `t3_project_clone` + `t3_project_create`.
3. **Loopback auto-detection:** detect local T3 (`127.0.0.1:3773`) or `acp-web bridge` (`127.0.0.1:4174`) in the Runners modal to reduce setup friction.
4. **Live status pills on watcher rows:** show when a drifted watcher already has an active or completed agent run so you don't accidentally dispatch it twice.

### Ready to release (idea, 2026-12-29)
"Which repos need a release?" takes git by hand today, though `repodeck_overview` with `attention: "unreleased"` gives most of it. What is missing:
1. **Code or docs:** count unreleased commits by their Conventional Commits type (`3 code, 5 docs`). On 2026-12-29 the filter named 37 repos, several with a single docs commit.
2. **Tags, not only GitHub releases:** demoreel has the tag `v1.3.0`, the overview says `v1.0.0` and 72 commits. A repo with two release lines (contexter: `v*` and `desktop-v*`) needs a pattern for its tags.
3. **A version raised but never published:** the manifest's version is above the last tag (exxec, shlens, oxmodel, mkconvert that day).
4. **Filter "ready to release":** code changes and green CI; and `pushedAt` in the overview, for "touched today".

### Phase 2 — Multi-Stage Blueprints (OFS-Inspired)
Once single-agent dispatch feels solid, layer workspace-level blueprints (`factory.yaml` + `workers/*.md` + `stages/*.md`) on top of the existing Runner abstraction:
1. **Blueprint loader & schema:** read `factory.yaml` (OFS `blueprint` + `workers` + `gates`, plus deterministic `cmd` stage type).
2. **First flagship blueprint — `upstream-sync`:**
   - `implement`: Claude worker in isolated worktree (ACP or T3)
   - `verify`: deterministic repo check (`uv run pytest` / `cargo test` / `bun run build`)
   - `review`: cross-model Gemini worker reviewing the commit diff
   - `settle`: builder addresses valid findings
   - `gate`: human approval card in RepoDeck (`Approve & Push`, `Revise`, `Abort`)
   - `land`: push + `sync_main.py` + refresh watcher status
3. **Stage pipeline UI in `RunDrawer`:** visual step bar per blueprint run, clickable per-stage transcripts/diffs, and inline human gate controls.

### Phase 3 — Always-On Control Plane (`phil65.cloud`)
1. Roll out `.repodeck.toml` across remaining active workspace repos.
2. Optional tailnet-only deployment of RepoDeck on `phil65.cloud` (`tailscale serve`) alongside `agentpool` / T3 server so drift checks, scheduled runs, and mobile approvals work even when the laptop is closed.
3. Optional historical replay benchmarks (`benchmarks/`) using real past spec-sync commits to evaluate model/prompt changes.
