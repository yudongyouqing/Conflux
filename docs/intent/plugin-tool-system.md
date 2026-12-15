# Statement of Intent: Conflux Plugin System & Tool System

Confirmed: 2026-12-14

## Intent

- **Outcome**: Build a VS Code-style **Plugin System** and unified **Tool System** for Conflux across four incremental, independently testable modules:
  1. **Plugin Core & UI Theme Plugins (`plugin-core-themes`, `#461`)**: `conflux-plugin.json` manifest validator, local directory discovery (`builtin`, `~/.muiltchat/plugins`, `<project>/.conflux/plugins`), SQLite `plugin_states` & `plugin_settings` persistence, HTTP API (`/plugins/*`), `ActivityRail` Plugins Manager UI, and `themes` contribution point supporting semantic 8-key palettes + optional custom `styles.css` with live in-app editing, remote `url()` guard, and one-click safe-mode reset.
  2. **Unified Tool Registry & Execution Gateway (`tool-registry-gateway`, `#462`)**: Shared `ToolDescriptor` / invocation contracts, JSON Schema validation, `read`/`write`/`destructive` risk guard routed through Conflux Approval Inbox (`once` / `session` / `always-trust`), timeout & output caps, `tool_invocations` audit table, and dynamic MCP Server tool exposure (`sendToolListChanged`) with per-tool MCP toggle and namespacing.
  3. **Node.js Extension Host & Reference GitHub Plugin (`extension-host-github`, `#463`)**: Isolated Node.js Extension Host child process (`child_process.fork`, `shell: false`, JSON-RPC 2.0, crash recovery, stdout protection), pre-bundled ESM loader (`dist/index.mjs`) with hot reload, workspace trust gate for project-local executable plugins, masked secret storage, `@conflux/plugin-sdk`, and reference GitHub plugin (`github.list_prs`, `github.comment_pr`).
  4. **Plugin Commands, Lightweight Views & Workflow Tool Nodes (`plugin-commands-views`, `#464`)**: `commands` contribution point (`slash-commands.ts` + `CommandPalette`), lightweight plugin UI panels via **declarative view primitives + Shadow DOM Web Components** (no heavy multi-iframe Webviews), Workflow DAG `tool` step kind, and read-only `event-bus` `hooks` subscriptions.
- **User**: Developers operating multiple AI coding agents in Conflux who want maximum UI customization and pluggable external tools without hardcoding features into core.
- **Why now**: Local Skill Manager and `/` slash commands established local extension ergonomics, leaving pluggable UI customization and standardized external tool execution as the next architectural layer.
- **Success**: Phase 1 ships a complete, safe, live-editable UI theme plugin workflow inside Conflux; Phase 2–3 ship an isolated ESM GitHub tool plugin whose tools run through Conflux's approval/audit pipeline and dynamically appear in MCP for Claude/Codex/AGY.
- **Constraint**: Strictly local-first; preserve all Conflux invariants (`core` must not write to `stdout`, subprocesses must use `shell: false`, `core` must not import `http`/`cli`/`mcp` adapters, themes must support Frame-0 preload and instant safe-mode reset, no remote `url()` exfiltration in plugin CSS, no heavy multi-iframe Webviews).
- **Out of scope**: Remote plugin marketplace/store, cloud plugin sync, shipping a TypeScript compiler in the production desktop bundle, and multi-iframe Webview sandboxes (deferred to V2+ only if ever needed).

## Confirmed Design Decisions (Grill-Me)

1. **Theme customization depth**: **Semantic 8-key palette tokens + optional custom `styles.css`** mounted via `<style data-conflux-plugin-theme="...">`, backed by one-click Safe Mode reset to default theme and a static sanitizer rejecting external remote `url(http://...)` / `@import` rules.
2. **Executable plugin artifact**: **Standard pre-bundled ESM (`dist/index.mjs`)** loaded directly by the Node 22 Extension Host with hot reload on demand; no TypeScript transpiler bundled into production runtime.
3. **Tool approval & MCP exposure**: `read` tools auto-allow; `write`/`destructive` tools route to Conflux's Approval Inbox with 3-tier authorization (**once / this session / always trust**); every tool has an independent **Expose to MCP** toggle and uses a namespaced identifier to prevent collisions with external MCP servers.
4. **Plugin UI panel rendering**: **Declarative component primitives + Shadow DOM Web Components (`1 + 2`)** to avoid multi-iframe memory, focus, and shortcut-trapping overhead while keeping maximum UI freedom.
5. **Plugins Manager UX**: Local directory scanning & lifecycle management **plus in-app theme creation & live editing** (palette + `styles.css` hot preview + safe reset); executable plugin JS is authored in external editors and reloaded in Conflux.
