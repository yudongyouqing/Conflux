# Spec: Node.js Extension Host, `@conflux/plugin-sdk` & Reference GitHub Plugin (`extension-host-github`) — V1

- **Module id**: `extension-host-github`
- **Tracked Issue**: #463
- **Capability Map**: [spec/capability-map-plugins.md](./capability-map-plugins.md)
- **Source Intent**: [docs/intent/plugin-tool-system.md](../docs/intent/plugin-tool-system.md)
- **Depends on**: `plugin-core-themes` (#461), `tool-registry-gateway` (#462)
- **Status**: Approved for Phase 3 Implementation

## Objective

Enable **executable Conflux plugins** (pre-bundled standard ESM `dist/index.mjs`) to run safely inside an isolated **Node.js Extension Host child process** over JSON-RPC 2.0, enforce project-level workspace trust and masked secret storage, publish the lightweight `@conflux/plugin-sdk` workspace package, and ship a real end-to-end **reference GitHub plugin** (`github.list_prs` [read] + `github.comment_pr` [write]) wired into `ToolRegistry` and MCP.

## Tech Stack

- SDK workspace package: `packages/plugin-sdk/` (`@conflux/plugin-sdk`, zero runtime dependencies, ESM + `.d.ts`)
- Shared contracts: `packages/shared/src/index.ts` (manifest `permissions`, `contributes.settings`, `contributes.tools`, trust/reload/settings DTOs)
- Extension Host & worker: `apps/server/src/core/extension-host.ts` & `apps/server/src/core/extension-host-worker.ts` (spawned via `child_process.fork` with `shell: false`, `stdio: ["ignore", "pipe", "pipe", "ipc"]`)
- Secrets & settings store: `apps/server/src/core/plugin-secrets.ts` (AES-256-GCM at-rest encryption using a local key file in dataDir; never exposes plaintext secrets over HTTP or logs)
- Reference GitHub plugin: `apps/server/src/core/builtin-plugins/github/` (compiled/bundled ESM `index.mjs` loaded through the real Extension Host)
- HTTP routes: extend `apps/server/src/http/routes/plugins.ts` (`POST /plugins/:id/trust`, `POST /plugins/:id/reload`, `GET /plugins/:id/settings`, `PUT /plugins/:id/settings`)
- Web UI: extend `apps/web/src/components/PluginsView.tsx`, `api.ts`, `hooks.ts` for workspace trust approval, hot reload, and masked secret/settings editor

## Commands

- Build all: `npm run build` (must include `packages/plugin-sdk` before `apps/server`)
- Server extension-host tests: `node --import ./node_modules/tsx/dist/loader.mjs --test apps/server/src/test/extension-host.test.ts`
- Full server tests: `npm test -w apps/server`
- Web tests: `npm test -w apps/web`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Interface Contracts

### Extension Host IPC Protocol (JSON-RPC 2.0)

- **Host → Worker**:
  - `host.ping` → `{ ok: true, pid: number }`
  - `plugin.activate` `{ pluginId, entryPath, cacheBuster, manifest }` → `{ registeredTools: string[] }`
  - `plugin.deactivate` `{ pluginId }` → `{ ok: true }`
  - `tool.invoke` `{ pluginId, toolName, input, context }` → `{ output?, textSummary?, error? }`
- **Worker → Host**:
  - `sdk.secrets.get` `{ pluginId, key }` → `{ value: string | null }` (checks encrypted `plugin_settings` first, then manifest `envFallback`)
  - `sdk.settings.get` `{ pluginId, key }` → `{ value: unknown }`
  - `sdk.workspace.getGitRemoteRepo` `{ workdir }` → `{ repo: string | null }` (shell-free `execFile("git", ["remote", "get-url", "origin"])`, parses `owner/repo`)
  - `sdk.http.fetch` `{ pluginId, url, method?, headers?, body? }` → enforces manifest `permissions` (`network:<origin-prefix>`) before performing fetch; returns `{ status, ok, headers, bodyText }`
  - `sdk.log` `{ pluginId, level, message }` → routed to host `pino` stderr logger (never stdout)

### Workspace Trust & Secrets Rules

- Project-local `executable` plugins (`scope === "project" && kind === "executable"`) start with `trusted = false` and are NOT activated until the user calls `POST /plugins/:id/trust` (`{ trusted: true }`).
- `GET /plugins/:id/settings` returns setting definitions and current values for non-secret keys, and `{ configured: boolean, source: "stored" | "env" | "none" }` for `type: "secret"` keys — NEVER plaintext secrets.
- `PUT /plugins/:id/settings` encrypts `type: "secret"` values with AES-256-GCM before storing in `plugin_settings`.
- Disabling or reloading an executable plugin deactivates it in the Extension Host and unregisters its tools from `ToolRegistry` (triggering MCP `sendToolListChanged()`).
- Server shutdown cleanly terminates the Extension Host child process (`dispose()`).

### Reference GitHub Plugin (`conflux.github`)

- Manifest declares:
  - `kind: "executable"`, `permissions: ["network:https://api.github.com", "secrets:read", "workspace:git-remote"]`
  - `contributes.settings`: `token` (`type: "secret"`, `envFallback: "GITHUB_TOKEN"`), `defaultOwnerRepo` (`type: "string"`), `apiBaseUrl` (`type: "string"`, default `"https://api.github.com"`, for self-hosted GitHub Enterprise or test mock servers)
  - `contributes.tools`:
    - `github.list_prs` (`riskLevel: "read"`, `exposeToMcp: true`)
    - `github.comment_pr` (`riskLevel: "write"`, `exposeToMcp: true`)
- Runs inside the Extension Host using `@conflux/plugin-sdk` (`definePlugin`).

## Testing Strategy

- **Server (`apps/server/src/test/extension-host.test.ts`)**:
  - Real child process spawn (`fork`), `host.ping`, ESM plugin activation & tool registration into `ToolRegistry`, hot reload (`?v=` cache busting), crash recovery after killing worker process, clean `dispose()`.
  - Project-local executable plugin blocked until trusted (`POST /plugins/:id/trust`).
  - Secret encryption round-trip & `GET /plugins/:id/settings` never leaking plaintext secret.
  - Network permission guard rejecting unauthorized origins in `sdk.http.fetch`.
  - End-to-end **GitHub plugin** test against a local mock HTTP server: `github.list_prs` auto-executes (`read`), `github.comment_pr` pauses for 3-tier approval (`write`) and succeeds once approved, and both appear in MCP tool list when enabled.
- **Web (`apps/web/test/plugins-ui.test.ts`)**:
  - Project executable plugin trust gate button, hot reload button, and masked secret settings form.

## Boundaries

- **Always**: Use `child_process.fork` with `shell: false` and `stdio: ["ignore", "pipe", "pipe", "ipc"]`; never write to `process.stdout` in `core/`; never log or return plaintext secrets; keep `eslint` + `check:tokens` + `check:invariants` + `check:secrets` green; clean up spawned child processes in `after()` hooks in tests.
- **Never**: Bundle a TypeScript transpiler into production Extension Host; mention issue numbers in source code comments; touch the developer's real `~`.
