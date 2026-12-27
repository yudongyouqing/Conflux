<div align="center">
  <img src="../apps/web/public/favicon.svg" alt="Conflux logo" width="68" height="68">
  <h1>Conflux</h1>
  <p><b>Every AI coding session, flowing into one local-first workspace.</b></p>
  <p><a href="../README.md">简体中文</a> ｜ English ｜ <a href="https://yudongyouqing.github.io/Conflux/en/">Website &amp; Docs</a></p>
  <p>
    <a href="https://github.com/yudongyouqing/Conflux/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/yudongyouqing/Conflux/ci.yml?branch=dev&label=CI" alt="CI Status"></a>
    <img src="https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white" alt="Tauri v2">
    <img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white" alt="React 18">
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22+">
    <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/workbench-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/workbench-light.png">
    <img src="assets/screenshots/workbench-dark.png" alt="Conflux multi-agent workbench — session tree, peer calls, inline diff, and Git inspector" width="100%">
  </picture>
</p>

## Why Conflux

AI coding assistants (Claude Code, Codex CLI, Antigravity, etc.) usually run in isolated terminals. It is hard to see which sessions are active, what files they are modifying, or how to let two agents exchange context and review findings directly.

**Conflux is a local-first desktop workspace** that brings local and remote AI coding sessions into one live topology and workbench. It discovers local multi-runtime sessions automatically, connects peers through a unified MCP Peer Mesh, integrates with external Mica terminal splits and tab badges, and federates across LAN / Tailscale peers — with no external database, message broker, or hosted control plane. Data stays in a local SQLite WAL database by default.

> [!NOTE]
> The public project name, CLI entry, and package names are `Conflux` (`conflux` / `@conflux/shared` / `@conflux/plugin-sdk`). Since v0.3.0, the legacy `muiltchat` CLI and `MUILTCHAT_*` environment variables have been removed; the default data directory remains `~/.muiltchat` (`conflux-v2.db`). See [MIGRATION.md](MIGRATION.md).

## Visual Tour

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/graph-dark.png" alt="Live mesh graph (dark theme)" />
      <p align="center"><sub><b>Live Mesh Graph (Dark)</b>: grouped by local and remote Tailscale/LAN hosts with active peer-call edges</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/workbench-light.png" alt="Multi-agent workbench (light theme)" />
      <p align="center"><sub><b>Multi-Agent Workbench (Light)</b>: peer call cards, inline edit diffs, and split Git &amp; PR review</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/graph-light.png" alt="Live mesh graph (light theme)" />
      <p align="center"><sub><b>Light Topology</b>: semantic design-token dark and light themes with custom palette support</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/messages-dark.png" alt="Peer call history archive" />
      <p align="center"><sub><b>Peer Call History</b>: auditable cross-session questions and replies across local and remote peers</sub></p>
    </td>
  </tr>
</table>

## Key Features

- **Local discovery & Full Native SDK Parity**: Built-in Claude Code, Codex CLI, and Antigravity (AGY — classifying `AGY CLI`, `AGY App`, and `AGY IDE` from `conversation_summaries.db` with safe non-CLI handoff) scanners plus native managed protocol adapters (Claude Agent SDK, Codex app-server, Antigravity `agy acp`) with live model discovery & tuning, Codex native `$skill` autocomplete & injection, background tasks & subagents, dynamic MCP & OAuth, built-in auth login/logout, Guardian review approval, native session ops, MCP elicitation cards, account/rate-limit monitoring, Codex native code review, and structured JSON Schema output; Tauri v2 desktop ships with esbuild single-file server bundling, `NODE_COMPILE_CACHE`, optional portable Node resolution, and Minisign-verified auto-updates.
- **Unified workbench, pure-directory workspaces & Git / PR review**: Pure-directory `+ Workspace` decoupled from `+ New` (New Session) and Import Sessions; strict 3-source workspace curation (managed, imported, MCP/Hook) with drag-from-Inbox adoption; single-row docked approvals, 4-line masked Live Tail, collapsed consecutive read-only exploration steps, floating card Overview popover, inline diff annotations, repository PR browser, and scrollable single-page Settings.
- **MCP Peer Mesh & Multi-Agent Delegation (stdio + Streamable HTTP)**: **9 built-in tools** covering peer registration, liveness discovery, sync/async cross-session Q&A, read-only Mica snapshots, and guardrailed worker delegation (`delegate_task`, `get_delegation_result`, `cancel_delegation` with optional isolated Git worktrees), plus dynamic `conflux_tool__*` mirroring of enabled `ToolRegistry` plugin tools.
- **Plugin System & Unified Tool Gateway (`@conflux/plugin-sdk`)**: Multi-scope plugin discovery (`builtin`, global, project `.conflux/plugins/` gated by a full-disclosure Workspace Trust modal listing permissions, `envFallback` names, tool risks, and UI scripts), env-scrubbed Node.js Extension Host (JSON-RPC 2.0), CSS theme plugins, declarative & Web Component views, plugin `/` slash commands, read-only event hooks, and `ToolRegistry` 3-tier risk approval & audit log (ships with built-in reference `conflux.github` plugin).
- **Local Skill Manager & native `/` & `$skill` autocomplete**: Inspect and deploy skills across `.agents/skills`, `.claude/skills`, `.codex/skills`, and `.gemini/skills` (global and project scopes) with native `/` and Codex `$` autocomplete in the composer.
- **Mica external-terminal bridge & 1:1 LAN / Tailscale federation**: Shell-free Mica control channel (splits, live tab badges, remote SSH peek) and SSRF-guarded 1:1 LAN / Tailscale peer-to-peer federation (`remote::<node>::<id>`) with mandatory `federation_secret` for sensitive cross-host writes and remote terminal execution.

## Quick Start

### Prerequisites

- Node.js 22 LTS · npm >= 9
- [Rust toolchain](https://www.rust-lang.org/tools/install) for building or packaging the Tauri v2 desktop app

### Install & Run

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci

# Launch the Tauri v2 desktop app (builds and starts/reuses the local server)
npm run dev:desktop
```

| Endpoint | URL |
| --- | --- |
| Web workspace (dev) | `http://127.0.0.1:5173` |
| HTTP API server | `http://127.0.0.1:9527` |
| OpenAPI / Swagger UI | `http://127.0.0.1:9527/docs` |
| Streamable HTTP MCP | `http://127.0.0.1:9527/mcp` |

> [!WARNING]
> Do not run `npm run dev:desktop` and `npm run dev:web-stack` at the same time — both share ports and the local SQLite data directory. Use `npm run dev:web-stack` for browser-only development, or `npm start` for a local production build.

> [!TIP]
> The server and desktop app bind to `127.0.0.1` by default. For cross-machine Streamable HTTP MCP or LAN / Tailscale federation, pass `-H 0.0.0.0` explicitly (`npx tsx apps/server/src/index.ts serve -H 0.0.0.0`), or launch the desktop app with `CONFLUX_HOST=0.0.0.0` set.

## Architecture

```mermaid
flowchart LR
    subgraph client["Clients"]
        desktop["Tauri v2 shell<br/>apps/desktop-tauri"]
        web["React workspace<br/>apps/web · Graph-as-Swarm"]
    end
    subgraph server["apps/server · Fastify"]
        api["HTTP API + SSE + OpenAPI"]
        mcp["MCP (stdio & /mcp)"]
        cli["conflux CLI"]
        core["core (threads / SDK adapters / plugins / tools / discovery / mica / federation)"]
        exthost["Extension Host worker<br/>@conflux/plugin-sdk · JSON-RPC 2.0"]
        db[("SQLite · WAL<br/>~/.muiltchat/conflux-v2.db")]
    end
    desktop --> web
    web --> api
    api --> core
    mcp --> core
    cli --> core
    core <--> exthost
    core --> db
```

```text
apps/
  desktop-tauri/  Tauri v2 desktop shell (Rust), tray, external-link boundary, and server staging
  server/         Fastify API, SQLite core, native SDK adapters, Plugins & Extension Host, ToolRegistry, Skill Manager, discovery, Mica, federation, MCP, and CLI
  web/            Vite + React + Tailwind workspace (with Workbench, Graph-as-Swarm, Plugins Manager, Skills, PR browser)
packages/
  shared/         Shared TypeScript contracts for server and web
  plugin-sdk/     Zero-dependency executable plugin authoring SDK (@conflux/plugin-sdk)
scripts/          Static guards (tokens / invariants / secrets), screenshot capture rig, E2E, and perf
```

## MCP & CLI Usage

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "conflux": {
      "command": "npx",
      "args": ["tsx", "<repo>/apps/server/src/index.ts", "mcp"]
    }
  }
}
```

You can also connect over Streamable HTTP at `http://127.0.0.1:9527/mcp` (remote clients pass `X-Conflux-Mica-Pane-Id` explicitly and never inherit local env vars).

### Codex CLI (`.codex/config.toml`)

```toml
[mcp_servers.conflux]
command = "npx"
args = ["tsx", "apps/server/src/index.ts", "mcp"]
startup_timeout_sec = 60
```

> [!NOTE]
> On Windows, use `command = "cmd"` and `args = ["/c", "npx", "tsx", "apps/server/src/index.ts", "mcp"]` when invoking `npx.cmd`. Fully restart the MCP host after editing config.

### MCP Tools (9 Built-in + Dynamic Plugin Tools)

| Tool | Purpose |
| --- | --- |
| `list_peers` | List online peers across local and federated machines (with `mica_pane_id` and liveness) |
| `ask_peer` | Ask another online peer a question with optional diff context and sync wait |
| `check_inbox` | Fetch pending peer questions addressed to the current session |
| `reply_peer` | Reply to an incoming peer call and close the exchange |
| `register_peer` | Explicitly register current session metadata (name, workdir, runtime, incoming-call mode) |
| `read_mica_snapshot` | Pull a read-only plain-text snapshot from a peer's bound Mica terminal pane |
| `delegate_task` | Delegate a bounded coding or read-only audit task to a managed worker (optional isolated Git worktree, delta rework, strict no-commit/no-push guardrails, nesting capped at 2 levels; cross-node dispatch is root-only) |
| `get_delegation_result` | Inspect a delegated run's status, final message, touched files, unified diff, and read-only violations |
| `cancel_delegation` | Abort an active delegated run without reverting or deleting files |
| `conflux_tool__*` | Dynamic mirror of enabled, MCP-exposed `ToolRegistry` tools (e.g., `conflux_tool__github__list_prs`) |

### Common CLI Commands

```bash
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]               # Start local server with local discovery enabled
npx tsx apps/server/src/index.ts status                           # Inspect probed CLIs, projects, and threads
npx tsx apps/server/src/index.ts hook install <claude|codex|agy>  # Install original-directory lifecycle hooks
npx tsx apps/server/src/index.ts hook check                       # Heartbeat session & check pending peer calls
npx tsx apps/server/src/index.ts project ls                       # List registered projects
npx tsx apps/server/src/index.ts thread ls                        # List threads
npx tsx apps/server/src/index.ts workflow ls                      # Inspect and run multi-agent DAG workflows
npx tsx apps/server/src/index.ts handoff <from> <to>              # Hand off thread context + shared memory
```

## Data & Configuration

Data directory precedence: `--data-dir` → `CONFLUX_HOME` → project-scoped `.muiltchat` (`--scope project` + `CLAUDE_PROJECT_DIR`) → `~/.muiltchat`. The database file is `conflux-v2.db` (SQLite WAL mode).

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `CONFLUX_HOME` | `~/.muiltchat` | Data and SQLite directory |
| `CONFLUX_HOST` | `127.0.0.1` | HTTP bind host |
| `CONFLUX_PORT` | `9527` | HTTP / SSE / `/mcp` port |

## Development & Verification

```bash
npm run build                            # Build shared → plugin-sdk → server → web
npm run package:desktop                  # Package Tauri v2 installers for current OS
npm run hooks:install                    # Run once per clone: auto-refresh desktop bundle after merges
npm test -w apps/server                  # Server test suite
npm run test:process-e2e -w apps/server  # Process-level E2E (run serially)
npm test -w apps/web                     # Web unit tests
npm run test:desktop                     # Tauri staging & Rust tests
npm run lint                             # ESLint (layer, stdout, shell-free, and 404 guards)
npm run check:tokens                     # Design-token static guard (11px floor, no raw grays/shadows)
npm run check:invariants                 # Repo invariants (no issue refs in comments, no stray artifacts)
npm run check:secrets                    # Secret scan
npm run capture:screens                  # Regenerate isolated README screenshots
```

## Documentation

| Document | Contents |
| --- | --- |
| [Plugins & Native SDK Guide](en/guide/plugins-and-sdk.md) | `@conflux/plugin-sdk`, `ToolRegistry`, and Native SDK parity matrix |
| [Machine setup](SETUP.md) | From-scratch dev environment checklist (bilingual) |
| [Migration guide](MIGRATION.md) | Legacy directory and environment variable migration |
| [Troubleshooting](TROUBLESHOOTING.md) | Ports, database, MCP, and data recovery |
| [Performance baseline](PERFORMANCE.md) | Server and browser benchmark methodology |
| [Contributing](../CONTRIBUTING.md) | Development standards, branching, and PR workflow |
| [Changelog](../CHANGELOG.md) | Release history |
| [简体中文](../README.md) | Chinese documentation |

## Acknowledgements

Conflux's parallel worktree workspaces, inline diff annotations, and native-terminal integration draw inspiration from [Orca](https://github.com/stablyai/orca), [Ghostty](https://github.com/ghostty-org/ghostty), and the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) (independently designed and implemented, with no affiliation).

---

<p align="center">
  <a href="../LICENSE">MIT License</a> · Screenshots generated automatically by the isolated <a href="../scripts/capture/capture.mjs">capture rig</a>
</p>
