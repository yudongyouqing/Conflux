<div align="center">
  <img src="assets/conflux-readme-banner.png" alt="Conflux — AI coding sessions converging into one workspace" width="100%">
</div>

<div align="center">
  <h1>Conflux</h1>
  <p><b>Every AI coding session, flowing into one workspace.</b></p>
  <p>A local-first desktop workspace for connecting AI coding sessions, agents, messages, and shared context</p>
  <p><a href="../README.md">简体中文</a> ｜ English</p>
  <p><b>Local-first · Session graph · Async messaging · MCP/HTTP/CLI, one core · macOS/Windows/Linux</b></p>
  <p><a href="#screenshots">Screenshots</a> · <a href="#not-a-chat-shell--a-graph-of-sessions">Why</a> · <a href="#-quick-start">Quick start</a> · <a href="#-architecture">Architecture</a> · <a href="#-claude-code-integration">Claude Code</a> · <a href="#-data-and-configuration">Data</a> · <a href="#-roadmap">Roadmap</a></p>
  <p>
    <img src="https://img.shields.io/badge/Tauri-v2-FFC131?logo=tauri&logoColor=white" alt="Tauri v2">
    <img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white" alt="React">
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
    <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  </p>
</div>

---

AI coding assistants usually run as isolated processes, which makes simple questions hard to answer:

- What is another session working on?
- Where did a previous session publish the implementation notes I need?
- How can two agents exchange work without manual copy and paste?
- Which runtime agents are still online?

**Conflux connects those sessions into a graph**: publish knowledge, ask across sessions, receive replies asynchronously, auto-wake offline peers — with no external database, message broker, or hosted control plane. Data stays in a local SQLite database by default.

The public project name, CLI entry, and npm package names are all `Conflux` (`conflux` / `@conflux/shared`). Since v0.3.0, the `muiltchat` CLI entry and `MUILTCHAT_*` environment variables have been removed. Existing data directories remain supported. See [migration guidance](MIGRATION.md).

## Screenshots

<table>
<tr>
<td width="50%"><img src="assets/screenshots/graph-light.png" alt="Session graph — light" /><p align="center"><sub>Nodes are sessions, edges are conversations — who's online, busy, talking to whom</sub></p></td>
<td width="50%"><img src="assets/screenshots/messages-light.png" alt="Message flow — light" /><p align="center"><sub>Cross-session Q&A with auto-wake replies, without leaving the workspace</sub></p></td>
</tr>
<tr>
<td width="50%"><img src="assets/screenshots/detail-light.png" alt="Detail drawer" /><p align="center"><sub>Click to inspect: context, channels, priority — resume in a terminal in one click</sub></p></td>
<td width="50%"><img src="assets/screenshots/graph-dark.png" alt="Dark theme" /><p align="center"><sub>Design-token light/dark themes; import a custom palette to reskin</sub></p></td>
</tr>
</table>

## Not a chat shell — a graph of sessions

```text
Claude Code (voice-agent) ──asks──▶ Codex (winGhostty)
        ▲                               │
        └────────────── reply ◀─────────┘
   ▲ publishes a note → searchable by any session via search_sessions
```

- **Chat-first workspace**: the app opens straight into chat — room broadcasts / `@` directed tasks, recent-session DMs, per-target drafts; see [docs/CHAT-FIRST-WORKSPACE.md](./CHAT-FIRST-WORKSPACE.md)
- **Session graph**: nodes are sessions (liveness + busy state), edges are directed conversation channels
- **Async messaging**: ask another session, offline targets are headlessly woken, `/resume` lineage carries over
- **Capability search**: a session's self-description (name/description/skills) is its index — `search_sessions` returns only live sessions you're allowed to ask
- **Priority**: P0/P1/P2 — lower tiers cannot ask higher ones; the web console is the human override

## Three interfaces, one core

```text
MCP ─┐
HTTP ─┼─▶ core (single source of truth) ─▶ SQLite · WAL (~/.muiltchat)
CLI  ─┘        │
               └─ wake system: busy/idle/offline triage → headless resume of the real conversation
```

Identical behavior: the `conflux` CLI, REST API (OpenAPI at `/docs`), and MCP tools share one core. No external database, no message broker, no telemetry.

## 🚀 Quick Start

**Requirements**: Node.js 22 LTS · npm ≥ 9 · Claude Code for MCP session integration · an Anthropic/OpenAI API key for internal agents.

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci

# Start the desktop client (builds, reuses/launches the local server, opens the Tauri v2 window when ready)
npm run dev:desktop
```

Development endpoints:

| Endpoint     | URL                          |
| ------------ | ---------------------------- |
| Workspace    | <http://127.0.0.1:5173>      |
| API server   | <http://127.0.0.1:9527>      |
| OpenAPI docs | <http://127.0.0.1:9527/docs> |

> ⚠️ Do not run `npm run dev:web-stack` and `npm run dev:desktop` at the same time — both use the same ports and SQLite data directory. For a browser-only dev stack run `npm run dev:web-stack`.

Production mode (builds everything, then serves the frontend locally):

```bash
npm start   # → http://127.0.0.1:9527
```

For startup, port, database, MCP, or migration issues, see the [troubleshooting guide](TROUBLESHOOTING.md).

See the [performance baseline](PERFORMANCE.md) for local request and graph-build measurements.

Session directory: install client skills with `conflux commands install --client all` and reconnect the updated MCP server. Select conflux from `/` in Codex desktop, use `$conflux list` (CLI/IDE: `/skills`), or `/conflux list` in Claude Code. If a peer name or terminal title changed, the assistant offers candidates for confirmation; see the [session directory guide](SESSION-DIRECTORY.md).

Messages expose wake attempts and manual retry. The runtime page manages instances launched by Conflux; see [collaboration controls](COLLABORATION-CONTROLS.md) for verified stop and original-conversation resume requirements.

## 🧭 Architecture

```mermaid
flowchart LR
    subgraph client["Clients"]
        desktop["Tauri v2 shell<br/>apps/desktop-tauri"]
        web["React workspace<br/>apps/web · React Flow"]
    end
    subgraph server["apps/server · Fastify"]
        api["HTTP API + OpenAPI<br/>127.0.0.1:9527"]
        mcp["MCP adapter"]
        cli["CLI adapter"]
        core["core business rules<br/>single source of truth"]
        db[("SQLite · WAL<br/>~/.muiltchat")]
    end
    desktop --> web
    web --> api
    api --> core
    mcp --> core
    cli --> core
    core --> db
```

In development mode the Tauri shell builds and reuses or launches the local API server (plus Vite for `dev:web-stack`) and loads the desktop window once the health checks pass. Core business logic lives in `apps/server/src/core`; the HTTP, MCP, and CLI adapters call the same core operations, keeping data behavior consistent across interfaces. Shared TypeScript types live in `packages/shared`.

```text
apps/
  desktop-tauri/ Tauri v2 desktop shell (Rust) and desktop development runtime
  server/        Fastify API, SQLite core, MCP server, and CLI
  web/           React workspace built with Vite and React Flow
packages/
  shared/        Shared TypeScript types for the server and web apps
docs/
  README.en.md   English README
  superpowers/   Development plans and design specifications
```

## 💬 Cross-session Conversations

The web workspace can start and observe conversations between AI sessions without dropping back to the CLI:

- **@ mentions**: type `@` at the top of the message stream to pick an active session, then press Enter. Exactly one target per message; typing `@` again replaces the target.
- **Conversation channels**: the channel box in a session's detail drawer uses that session as the asker by default — "let session A ask session B" (`/web/ask` accepts an optional `from_session`). The reply lands in B's inbox for its next run.
- **Channel view**: open a graph edge or message card to see the Q&A exchange in bubbles, refreshed every 5 seconds.

### Status badges and auto-wake

Session status dots: 🟢 online · 🟠 replying (busy) · ⚪ offline. Busy is derived from Claude's prompt/Stop event pairs and Codex's rollout write freshness.

Asking a question of an offline or idle session triggers a headless wake so the peer can process its inbox (optional):

| Target state | Behavior                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Busy         | Left alone; the inbox is surfaced naturally after the current turn                                                                                             |
| Idle         | A fresh headless run answers as that session; Claude prefers resuming the real conversation, Codex falls back to digest injection due to its thread write lock |
| Offline      | Headless resume of the real conversation — full context, reply written into real history (visible in the CLI)                                                  |

Master switch: `auto_wake` (settings page / `PUT /settings/terminal`); 90-second per-session dedup. Wake replies arrive via `reply_ask` and stay visible in the thread.

## 🔌 Claude Code Integration

### MCP

Add Conflux to the `.mcp.json` used by a Claude Code project:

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

> Keep exactly one server key per configuration (`conflux` for new setups; legacy projects may keep `muiltchat`) — two keys start two servers. After changing `.mcp.json`, **fully restart the MCP host**; reloading the web page does not recreate the stdio connection.

Tools available to MCP sessions: `publish_context` · `query_context` · `ask_session` · `reply_ask` · `check_inbox` · `check_replies` · `get_graph` · `search_sessions` (find sessions by capability). Each session registers itself in the graph and can participate in shared context and async messaging.

### Hooks

```bash
npx tsx apps/server/src/index.ts hooks install     # install (backs up settings.json)
npx tsx apps/server/src/index.ts hooks uninstall   # remove
```

Hooks associate lifecycle events with session identity and keep liveness current, supporting `SessionStart`, `UserPromptSubmit`, and `Stop`; they also maintain custom titles, `/resume` lineage, and undelivered messages; nodes are named after the project directory (matching what the terminal tab shows, with a numeric suffix on collisions), and `/rename` overrides. Set `CLAUDE_CONFIG_DIR` when Claude Code uses a custom configuration directory. Installing also backfills Claude Code sessions that were already running at that moment (or run `hooks backfill` standalone); Codex backfill is not supported yet.

### Codex CLI

Codex does not read Claude's `.mcp.json`. Its project-scope mount lives in the repo-root `.codex/config.toml` (honored for trusted projects only):

```toml
[mcp_servers.conflux]
command = "cmd"
args = ["/c", "npx", "tsx", "apps/server/src/index.ts", "mcp"]
startup_timeout_sec = 60
```

On non-Windows platforms use `command = "npx"` with `args = ["tsx", "apps/server/src/index.ts", "mcp"]`. Approve project trust on first launch in a new directory; fully restart the Codex host after changing the file.

<details>
<summary><b>How Codex session titles work (no hooks available)</b></summary>

Every 30 seconds, alongside the MCP heartbeat and liveness probe, the server scans the rollout records under `~/.codex/sessions` plus `~/.codex/session_index.jsonl`: it prefers the thread title Codex maintains itself and falls back to an excerpt of the first user instruction. A session gains its title within about 30 seconds of its first instruction; sessions named via `register_session` or the UI are never overridden.

</details>

## 🤖 Agents

**Internal agents** are model-backed agents stored in the local database: configure a name, system prompt, provider, and model from the Assistants page, then chat directly. They require `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`; `GET /settings` reports which providers are configured.

**Runtime agents** are presets for launching real CLI coding assistants: runtime (Claude Code / Codex), working directory, model, API base URL and key, extra environment variables, startup instructions, heartbeat and scheduled-run intervals. The workspace can launch them in a new terminal window; scheduled presets can also run headlessly in the background. The launcher removes session-scoped environment variables and falls back through platform-specific terminal chains when the preferred one is unavailable.

> 🔐 Keep real API keys in local secure configuration only — never in Git, logs, or export files. Run `npm run check:secrets` before sharing changes.

## 💾 Data and Configuration

The default data directory is `~/.muiltchat` (kept for pre-rename compatibility; **upgrades never migrate automatically**). Directory precedence: CLI `--data-dir` → `CONFLUX_HOME` → existing project directory → `~/.muiltchat`. The database file is `data.db` with SQLite WAL mode enabled. No external database service is required.

```bash
# Custom data directory
CONFLUX_HOME=/path/to/data npm run dev:server        # Linux/macOS/Git Bash
$env:CONFLUX_HOME = "C:\path\to\data"                 # Windows PowerShell

# Explicit legacy migration (copies database files only, preserves the source, writes a marker)
npx tsx apps/server/src/index.ts migrate --from <legacy-dir> --to <conflux-dir>
npx tsx apps/server/src/index.ts migrate --status --to <conflux-dir>

# Backup / restore (imports are validated, then written in one transaction — all or nothing)
npx tsx apps/server/src/index.ts data export --output ./conflux-backup.json
npx tsx apps/server/src/index.ts data import --file <bundle.json> --conflict skip|overwrite|copy

# Category-scoped clear (same as the settings page; every clear auto-backs up
# to <data-dir>/backups first, keeping the latest 5)
npx tsx apps/server/src/index.ts data counts
npx tsx apps/server/src/index.ts data clear --sessions --messages --context
```

<details>
<summary><b>More paths and scope details</b></summary>

- The CLI supports `--scope global` and `--scope project` (auto-detected via `CLAUDE_PROJECT_DIR`).
- Print the effective path: `npx tsx apps/server/src/index.ts --data-dir /path/to/data path`
- On Windows the data directory is `%USERPROFILE%\.muiltchat`; uninstalling Conflux does not delete user data.
- Since v0.3.0, Conflux reads only `CONFLUX_*` variables. Rename every `MUILTCHAT_*` setting to its `CONFLUX_*` equivalent before upgrading; the already published v0.2.0 is unchanged.

</details>

## 📦 Releases and Installers

GitHub Actions builds Tauri v2 installers from `v*` tags and publishes them to GitHub Releases: Windows NSIS / MSI, macOS DMG, and Linux AppImage / deb / rpm. Artifacts are currently unsigned (no signing secrets are wired into the workflow), and the Electron-era `electron-updater` auto-update chain was retired together with the old shell — installing a new version means downloading the latest installer. Store any future signing certificates in GitHub Actions Secrets, never in the repository; signing and updates still require testing on real devices.

```bash
npm run build:desktop        # build the full desktop bundle
npm run package:desktop       # package Tauri v2 installers for the current platform
```

Installers land under `apps/desktop-tauri/src-tauri/target/release/bundle/` (ignored by Git); CI additionally copies them to per-run `release/` artifacts. Local packaging needs the Rust toolchain and Node.js >= 22. If native-module builds misbehave on your machine (for example a Windows checkout path with spaces), prefer the repository CI, which stages the server bundle and prunes foreign-platform prebuilds before bundling.

## 🗺 Roadmap

- ✅ Tauri v2 desktop shell (the Electron shell is retired), service lifecycle, port diagnostics, secure window boundary
- ✅ React + Vite + React Flow workspace, Fastify API, MCP + hooks
- ✅ Claude Code / Codex liveness, resume lineage, async collaboration messages, auto-wake
- ✅ Versioned data transfer, legacy directory migration, stable error codes, secret scanning
- ✅ Internal Conflux rename; v0.3.0 removed legacy CLI/env names while retaining existing data directories
- ✅ Theming (design tokens + custom palette import), data management (scoped clear + auto backup)
- ✅ Session priority P0/P1/P2, capability search `search_sessions`, channel watch CLI, hooks backfill for running sessions
- ✅ GitHub Releases automatic updates; platform signing is enabled through release Secrets
- 🚧 v0.2.0 unsigned installers for all three platforms published (2026-10-28); real-device install, exit cleanup, and packaged auto-update acceptance pending ([release acceptance](https://github.com/yudongyouqing/Conflux/issues/267)). Features merged only into dev are not in that installer.

See [project follow-ups](PROJECT-TODO.md) and the [performance baseline](PERFORMANCE.md).

## ⌨️ Development Commands

```bash
npm run build            # Build shared → server → web
npm run dev:desktop      # Tauri v2 desktop dev mode (recommended entry)
npm run dev:all          # Alias of dev:desktop
npm run dev:web-stack    # Browser-only dev stack (server + Vite in parallel)
npm run dev:server       # Server only
npm run dev:web          # Web only
npm run mcp              # stdio MCP server
npm test -w apps/server  # Server regression suite
npm run ci:test          # CI-equivalent tests + release config checks
npm run ci:build         # CI-equivalent build
npm run check:secrets    # Credential scan
npm run test:desktop     # Desktop tests
```

## 📡 HTTP API

The local server binds to `127.0.0.1:9527` by default; OpenAPI docs and Swagger UI are at [`/docs`](http://127.0.0.1:9527/docs).

Common resources: `/healthz` · `/graph` · `/sessions` · `/messages` · `/context` · `/agents` · `/conversations` · `/runtimes` · `/settings` · `/audit` · `/data/export` · `/data/import`

Requests that require a session identity provide the `X-Session-Id` header; HTTP, MCP, and CLI share the same core data operations. For startup failures, port conflicts, or database locks, see [Troubleshooting](TROUBLESHOOTING.md).

## 🤝 Contributing

Issues, ideas, and pull requests are welcome. Read the [contribution guide](../CONTRIBUTING.md) first: keep changes focused, explain user-facing behavior, pass `npm run build` and `npm test -w apps/server`, run `npm run test:desktop` for desktop changes, and keep `npm run check:secrets` and `git diff --check` clean.

## 📚 Documentation

| Doc                                   | Contents                                            |
| ------------------------------------- | --------------------------------------------------- |
| [Machine setup](SETUP.md)             | From-scratch dev environment checklist (bilingual)  |
| [Migration guide](MIGRATION.md)       | Legacy naming/directory compatibility and migration |
| [Troubleshooting](TROUBLESHOOTING.md) | Ports, database, MCP, data recovery                 |
| [Contributing](../CONTRIBUTING.md)    | Development standards and PR process                |
| [Changelog](../CHANGELOG.md)          | Release history                                     |
| [简体中文](../README.md)              | Chinese documentation                               |

---

<div align="center">

**Bring every AI coding session into one workspace.**

Conflux is released under the [MIT License](../LICENSE) · screenshots generated by the [capture rig](../scripts/capture/capture.mjs)

**Local-first · Session confluence · Zero external dependencies**

</div>
