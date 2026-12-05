<div align="center">
  <img src="assets/conflux-readme-banner.png" alt="Conflux — AI coding sessions converging into one workspace" width="100%">
</div>

<div align="center">
  <h1>Conflux</h1>
  <p><b>Every AI coding session, flowing into one workspace.</b></p>
  <p>A local-first desktop workspace for observing, orchestrating, and federating AI coding agents</p>
  <p><a href="../README.md">简体中文</a> ｜ English</p>
  <p><b>Local-first · Multi-runtime discovery · MCP Peer Mesh · Mica terminal bridge · LAN/Tailscale federation · Tauri v2</b></p>
  <p><a href="#screenshots">Screenshots</a> · <a href="#key-capabilities">Capabilities</a> · <a href="#-quick-start">Quick start</a> · <a href="#-architecture">Architecture</a> · <a href="#-mcp--multi-runtime-setup">MCP setup</a> · <a href="#-development--verification">Commands</a></p>
  <p>
    <img src="https://img.shields.io/badge/Tauri-v2-FFC131?logo=tauri&logoColor=white" alt="Tauri v2">
    <img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white" alt="React">
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
    <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  </p>
</div>

---

AI coding assistants (Claude Code, Codex CLI, Antigravity, etc.) typically run in isolated terminals or windows: it is hard to see who is busy, what changed, where an agent is blocked, or how to let two sessions exchange context and review findings directly.

**Conflux converges those sessions into one local-first workspace**: it discovers local multi-runtime sessions automatically, connects peers through a unified MCP Peer Mesh, integrates with external Mica terminal splits and tab badges, and federates across LAN / Tailscale peers — with no external database, message broker, or hosted control plane. Data stays in a local SQLite WAL database by default.

> The public project name, CLI entry, and npm package names are `Conflux` (`conflux` / `@conflux/shared`). Since v0.3.0, the legacy `muiltchat` CLI and `MUILTCHAT_*` environment variables have been removed; the default data directory remains `~/.muiltchat` (`conflux-v2.db`). See [migration guidance](MIGRATION.md).

## Screenshots

<table>
<tr>
<td width="50%"><img src="assets/screenshots/graph-light.png" alt="Live mesh graph — light" /><p align="center"><sub>Live mesh graph grouped by Host → Directory → Session with status and peer calls</sub></p></td>
<td width="50%"><img src="assets/screenshots/messages-light.png" alt="Workspace and collaboration stream — light" /><p align="center"><sub>Multi-agent threads, peer call cards, and centralized approval inbox</sub></p></td>
</tr>
<tr>
<td width="50%"><img src="assets/screenshots/detail-light.png" alt="Right inspector and workspace tools" /><p align="center"><sub>Inline Git diff review annotations, shared context memory, and thread handoffs</sub></p></td>
<td width="50%"><img src="assets/screenshots/graph-dark.png" alt="Dark theme" /><p align="center"><sub>Semantic design-token light/dark themes with custom palette support</sub></p></td>
</tr>
</table>

## Key Capabilities

- **Local multi-runtime discovery**: Built-in Claude Code, Codex CLI, and Antigravity (AGY) scanners with incremental byte-offset JSONL transcript streaming, 24h active session merging, and on-demand archive search/import.
- **Unified workbench & Git review**: Run managed threads (direct workspace, Git worktree, or PR checkout) alongside observed external sessions; queue inline diff annotations to send to agents in one click; manage approvals, Rooms, and DAG Workflows.
- **MCP Peer Mesh (stdio + Streamable HTTP)**: Six focused tools (`list_peers`, `ask_peer`, `check_inbox`, `reply_peer`, `register_peer`, `read_mica_snapshot`) with synchronous wait or async wake, configurable incoming call approval modes, and execution locks.
- **Mica external-terminal bridge**: Shell-free CLI control channel (`open` / `attach` / `split` / `focus` / `close` / read-only snapshots), live thread-state mirroring onto terminal tab badges, and one-click send-snapshot-to-agent recovery on non-zero pane exits.
- **LAN / Tailscale peer-to-peer federation**: Real Tailscale status probing, opt-in `tailscale serve`, SSRF-guarded peer probing, and per-node SSE aggregation (`remote::<node>::<id>`) with no central server required.

## 🚀 Quick Start

**Requirements**: Node.js 22 LTS · npm ≥ 9 · Rust toolchain for building the Tauri v2 desktop shell.

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci

# Start the desktop client (builds, reuses/launches the local server, opens the Tauri v2 window)
npm run dev:desktop
```

Development endpoints:

| Endpoint            | URL                          |
| ------------------- | ---------------------------- |
| Web workspace       | <http://127.0.0.1:5173>      |
| API server          | <http://127.0.0.1:9527>      |
| OpenAPI docs        | <http://127.0.0.1:9527/docs> |
| Streamable HTTP MCP | <http://127.0.0.1:9527/mcp>  |

> ⚠️ Do not run `npm run dev:web-stack` and `npm run dev:desktop` simultaneously (they share ports and the SQLite data directory). Use `npm run dev:web-stack` for browser-only development, or `npm start` for a local production build. Cross-machine HTTP or federation access requires `-H 0.0.0.0` (the default bind is loopback-only `127.0.0.1`).

## 🧭 Architecture

```mermaid
flowchart LR
    subgraph client["Clients"]
        desktop["Tauri v2 shell<br/>apps/desktop-tauri"]
        web["React workspace<br/>apps/web · React Flow"]
    end
    subgraph server["apps/server · Fastify"]
        api["HTTP API + SSE + OpenAPI<br/>127.0.0.1:9527"]
        mcp["MCP (stdio & /mcp)"]
        cli["conflux CLI"]
        core["core (threads / discovery / mica / federation)"]
        db[("SQLite · WAL<br/>~/.muiltchat/conflux-v2.db")]
    end
    desktop --> web
    web --> api
    api --> core
    mcp --> core
    cli --> core
    core --> db
```

```text
apps/
  desktop-tauri/ Tauri v2 desktop shell (Rust), tray, external-link boundary, and server staging
  server/        Fastify API, SQLite core, session discovery, Mica bridge, federation, MCP, and CLI
  web/           Vite + React + Tailwind + React Flow workspace
packages/
  shared/        Shared TypeScript contracts for server and web
scripts/         Static guards (tokens / invariants / secrets), E2E smoke, and perf benchmarks
```

## 🔌 MCP & Multi-Runtime Setup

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

You can also connect over Streamable HTTP at `http://127.0.0.1:9527/mcp` (remote clients pass `X-Conflux-Mica-Pane-Id` explicitly and never inherit local env vars). Fully restart the MCP host after editing config.

### Codex CLI (`.codex/config.toml`)

```toml
[mcp_servers.conflux]
command = "npx"
args = ["tsx", "apps/server/src/index.ts", "mcp"]
startup_timeout_sec = 60
```

On Windows, use `command = "cmd"` with `args = ["/c", "npx", "tsx", "apps/server/src/index.ts", "mcp"]` when invoking `npx.cmd`.

### CLI & Hooks

```bash
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]   # Start local server (with local discovery enabled)
npx tsx apps/server/src/index.ts status               # Inspect server and thread summary
npx tsx apps/server/src/index.ts hook install claude  # Install original-directory lifecycle hooks
npx tsx apps/server/src/index.ts hook check           # Verify hook installation
npx tsx apps/server/src/index.ts project ls           # List registered projects
npx tsx apps/server/src/index.ts thread ls            # List threads
npx tsx apps/server/src/index.ts workflow ls          # Manage multi-agent DAG workflows
```

## 💾 Data Directory & Environment

The default data directory is `~/.muiltchat` with SQLite WAL database `conflux-v2.db` (physically isolated from legacy `data.db`). Precedence: `--data-dir` → `CONFLUX_HOME` → project-scoped `.muiltchat` (`--scope project` + `CLAUDE_PROJECT_DIR`) → `~/.muiltchat`.

Key environment variables: `CONFLUX_HOME`, `CONFLUX_HOST` (default `127.0.0.1`), `CONFLUX_PORT` (default `9527`). Keep real API keys in local config only — never commit credentials.

## ⌨️ Development & Verification

```bash
npm run build                            # Build shared → server → web
npm run dev:desktop                      # Tauri v2 desktop dev mode
npm run dev:web-stack                    # Browser-only dev stack (server + Vite)
npm run package:desktop                  # Package Tauri v2 installers for current OS
npm test -w apps/server                  # Server test suite
npm run test:process-e2e -w apps/server  # Process-level E2E (run serially)
npm test -w apps/web                     # Web unit tests
npm run test:desktop                     # Tauri staging & Rust tests
npm run lint                             # ESLint (layer, stdout, shell-free, and 404 guards)
npm run check:tokens                     # Design-token static guard (11px floor, no raw grays/shadows)
npm run check:invariants                 # Repo invariants (no issue refs in comments, no stray artifacts)
npm run check:secrets                    # Secret scan
npm run ci:test                          # Full local CI-equivalent test & guard run
```

## 📡 HTTP API

The local server binds to `127.0.0.1:9527` by default, with OpenAPI / Swagger UI at [`/docs`](http://127.0.0.1:9527/docs). Core endpoints:

`/healthz` · `/workspace/tree` · `/graph` · `/projects` · `/threads` · `/rooms` · `/workflows` · `/mesh/*` · `/mica/*` · `/federation/*` · `/mcp` · `/events` · `/settings` · `/runtimes/probe`

## 🤝 Contributing & Acknowledgements

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](../CONTRIBUTING.md) and ensure builds, static guards, and affected tests pass before opening a PR.

Conflux's parallel workspace, inline diff annotations, and native-terminal integration take inspiration from these open-source projects and standards (independently designed and implemented, with no affiliation):
- [Orca](https://github.com/stablyai/orca) — parallel worktree workspaces and inline diff review annotations
- [Ghostty](https://github.com/ghostty-org/ghostty) — native performance and restrained desktop craft
- [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) — cross-process and cross-host agent tool interoperability

## 📚 Documentation

| Doc                                   | Contents                                            |
| ------------------------------------- | --------------------------------------------------- |
| [Machine setup](SETUP.md)             | From-scratch dev environment checklist (bilingual)  |
| [Migration guide](MIGRATION.md)       | Legacy naming/directory compatibility and migration |
| [Troubleshooting](TROUBLESHOOTING.md) | Ports, database, MCP, and data recovery             |
| [Performance baseline](PERFORMANCE.md) | Server and browser benchmark methodology           |
| [Contributing](../CONTRIBUTING.md)    | Development standards and PR workflow               |
| [Changelog](../CHANGELOG.md)          | Release history                                     |
| [简体中文](../README.md)              | Chinese documentation                               |

---

<div align="center">

**Bring every AI coding session into one workspace.**

Conflux is released under the [MIT License](../LICENSE) · screenshots generated by the [capture rig](../scripts/capture/capture.mjs)

</div>
