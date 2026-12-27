# Quick Start

Conflux is a local-first multi-agent coding workspace that unifies local and remote Claude Code, Codex CLI, and Antigravity sessions in one live topology and workbench.

## Prerequisites

- **Node.js 22 LTS** and **npm ≥ 9**
- [Rust toolchain](https://www.rust-lang.org/tools/install) when building or packaging the Tauri v2 desktop app
- Zero external database, message broker, or hosted control plane — state lives in local SQLite WAL

::: tip Windows Path Note
If you plan to package the desktop installer locally on Windows, clone the repo into a path **without spaces** (such as `C:\dev\Conflux`) so `node-gyp` can rebuild native modules cleanly. See [New Machine Setup](/SETUP).
:::

## Install & Run

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci

# Launch the Tauri v2 desktop app (builds and starts/reuses the local server)
npm run dev:desktop
```

### Browser-Only Dev or Local Production

| Mode | Command | Description |
| --- | --- | --- |
| Tauri v2 Desktop (dev) | `npm run dev:desktop` | Launches native desktop window with local server |
| Web Stack (dev) | `npm run dev:web-stack` | Runs Fastify API (9527) and Vite frontend (5173) |
| Local Production | `npm start` | Builds and serves the web bundle directly from Fastify (9527) |

::: warning Do not run `dev:desktop` and `dev:web-stack` together
Both modes share ports `5173`/`9527` and the local SQLite data directory. Stop one before switching to the other.
:::

## Local Endpoints

| Endpoint | URL |
| --- | --- |
| Web workspace (dev) | `http://127.0.0.1:5173` |
| HTTP API server | `http://127.0.0.1:9527` |
| Health check | `http://127.0.0.1:9527/healthz` |
| OpenAPI / Swagger UI | `http://127.0.0.1:9527/docs` |
| Streamable HTTP MCP | `http://127.0.0.1:9527/mcp` |

## Data Directory & Environment Variables

Data directory precedence: `--data-dir` → `CONFLUX_HOME` → project `.muiltchat` (`--scope project` + `CLAUDE_PROJECT_DIR`) → `~/.muiltchat`. Database file: `conflux-v2.db` (SQLite WAL).

| Variable | Default | Description |
| --- | --- | --- |
| `CONFLUX_HOME` | `~/.muiltchat` | Data and SQLite directory |
| `CONFLUX_HOST` | `127.0.0.1` | HTTP bind host (set `0.0.0.0` for cross-machine access) |
| `CONFLUX_PORT` | `9527` | HTTP / SSE / `/mcp` port |
| `CONFLUX_NODE_BIN` | Auto-detected | Explicit Node.js ≥ 22 binary override for desktop startup (precedence: explicit override → bundled `resources/node/` → `PATH`) |
| `CONFLUX_BUNDLE_NODE` | `0` | Set to `1` (or pass `--bundle-node`) during `stage:server` to stage a portable Node binary under `resources/node/`, automatically wired into `npm run package:desktop` bundle config |

::: info Upgrading from legacy `muiltchat`?
Since v0.3.0, the legacy `muiltchat` CLI and `MUILTCHAT_*` variables have been removed, while `~/.muiltchat` remains the default data directory. See the [Migration Guide](/MIGRATION).
:::

## Desktop Auto-Updates

Tauri v2 desktop builds installed from [GitHub Releases](https://github.com/yudongyouqing/Conflux/releases) include Minisign-verified Stable channel auto-updates (`latest.json`):

- Performs a silent update check 5 seconds after startup and displays a dismissible update badge when a newer version is available.
- Open **Settings → Software Update** to view release notes, check manually, skip a version, or download and install (the app automatically stops its managed local server before replacing files to prevent Windows SQLite lock conflicts).

## Next Steps

- Explore [Core Capabilities & Architecture](/en/guide/architecture)
- Learn about [Plugins & Native SDK Parity](/en/guide/plugins-and-sdk)
- Connect agents via [MCP & CLI Integration](/en/guide/mcp-and-cli)
- Set up [Federation & Mica Bridge](/en/guide/federation-and-mica)
