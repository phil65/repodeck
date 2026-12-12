# RepoDeck

Local-first multi-forge dashboard and workspace control plane for managing stacks of Python, Rust, and TypeScript repositories.

Built with **TanStack Start (Vite)**, **TanStack Router / Query / Table**, **`@xyflow/react`**, **Tailwind v4**, and **[`githarbor-rs`](https://github.com/phil65/githarbor-rs)** (`githarbor-napi`).

## Features

- **Multi-provider / multi-account sync** via `githarbor-rs`: GitHub & GitLab (GraphQL batching), Codeberg / Gitea / Forgejo, Gitly, and GitCafe (dirty-gate cached REST). Uses host-scoped CLI credentials (`gh`, `glab`, `tea`) and environment variables without writing tokens to disk.
- **Cross-language dependency graph**: Automatically scans `pyproject.toml`, `Cargo.toml`, and `package.json` (including workspaces) to group repos into product stacks, detect hybrid bindings (`py+rs`, `rs+ts`), filter by any package's upstream/downstream tree, and visualize the DAG in release order.
- **Releases, CI, PRs, Issues, and Local Git state**: Unified overview table + dedicated cross-repo feeds, workflow-level CI health (respecting allowed-to-fail matrix jobs), unreleased commit counts since latest tag, 1-click **Re-run failed**, and a topological **Pending Release Queue**.
- **Outdated Direct Dependencies**: Parses `uv.lock`, `Cargo.lock`, and `bun.lock` against PyPI, crates.io sparse index, and npm with own-stack drift highlighting, constraint/major-bump badges, **By Repo** / **By Package** views, and on-demand solver dry-runs (`uv lock --upgrade --dry-run`, `cargo update --dry-run`, `bun outdated`).
- **Formalized `.repodeck.toml` Watchers & Tasks** ([SPEC.md](./SPEC.md)): Track upstream GitHub releases/tags/watched-path commits/PRs, remote OpenAPI & JSON schemas (ETag + canonical SHA-256), npm/PyPI/crates.io versions, and manual review cadences—plus zero-config Copier template drift and `AGENTS.md ## Specs` inventory.

## Quick Start

```bash
bun install
bun run dev
```

Open `http://localhost:3000`.

### Configuration

- `REPODECK_ROOT`: Workspace directory containing local git checkouts (defaults to the parent directory of `repodeck`, or `~/dev/oss`).
- `REPODECK_OWNER`: Optional default forge owner login (otherwise auto-detected from `gh`).
- `REPODECK_CONFIG`: Optional path to a declarative `repodeck.config.toml` listing `[[accounts]]`; accounts can also be added/toggled directly in the UI (**Providers** button in the top bar).

## Formal Manifest Schema

Generate / refresh the `.repodeck.toml` JSON Schema (`schema/repodeck.schema.json`):

```bash
bun run gen:schema
```

See [SPEC.md](./SPEC.md) and [`examples/`](./examples/) for real-world `.repodeck.toml` manifests.
