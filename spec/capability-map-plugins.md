# Capability Map: Conflux Plugin & Tool System

Approved: 2026-12-14
Source intent: [docs/intent/plugin-tool-system.md](../docs/intent/plugin-tool-system.md)

| Module id | Issue | Responsibility | Depends on |
|---|---|---|---|
| `plugin-core-themes` | #461 | `conflux-plugin.json` manifest schema & validator, local discovery (`builtin` / `~/.muiltchat/plugins` / `<project>/.conflux/plugins`), SQLite `plugin_states` & `plugin_settings`, HTTP API (`/plugins/*`), `ActivityRail` Plugins Manager UI, `themes` contribution point (8-key semantic tokens + optional sanitized custom `styles.css` with live in-app editor & safe-mode reset), built-in sample UI theme plugin(s) | — |
| `tool-registry-gateway` | #462 | Unified `ToolDescriptor` / invocation contracts, `ToolRegistry` & execution pipeline (JSON Schema validation, timeout/output caps, `tool_invocations` SQLite audit table), 3-tier approval guard (`once` / `session` / `always-trust`), dynamic MCP Server exposure with per-tool toggle & namespacing | `plugin-core-themes` |
| `extension-host-github` | #463 | Isolated Node.js Extension Host child process (`fork`, `shell: false`, JSON-RPC 2.0, crash recovery, stdout protection), pre-bundled ESM loader (`dist/index.mjs`) with hot reload, workspace trust gate, masked secret storage, `@conflux/plugin-sdk`, reference GitHub plugin (`github.list_prs`, `github.comment_pr`) | `plugin-core-themes`, `tool-registry-gateway` |
| `plugin-commands-views` | #464 | `commands` contribution point (`slash-commands.ts` + `CommandPalette`), lightweight plugin UI panels (declarative primitives + Shadow DOM Web Components), Workflow DAG `tool` step kind, read-only `event-bus` `hooks` subscriptions | `extension-host-github` |

Build order: `plugin-core-themes` → `tool-registry-gateway` → `extension-host-github` → `plugin-commands-views`
