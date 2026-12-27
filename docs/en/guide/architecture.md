# Core Capabilities & Architecture

## Why Conflux

AI coding assistants (Claude Code, Codex CLI, Antigravity, etc.) usually run in isolated terminals. It is hard to see:

- Which sessions are active across which machines and Git worktrees;
- Who is modifying which files and which tool approvals or MCP elicitations are pending;
- How to let agents from different runtimes exchange context, diffs, delegate bounded sub-tasks, and share custom tools safely.

Conflux solves this with a **local-first** architecture: local SQLite WAL + Fastify core server + per-plugin Node.js Extension Host worker + Tauri v2 desktop workbench, with all business rules centralized in one core layer.

## System Layers

```text
Clients
  ├── apps/desktop-tauri   Tauri v2 shell (Rust), tray, external-link boundary, server staging
  └── apps/web             Vite + React 18 + Tailwind workspace
                           (Workbench, Floating Card Overview, Plugins Manager, Skill Manager, PR browser, Graph-as-Swarm, Single-Page Settings)

Server (apps/server · Fastify)
  ├── HTTP API + SSE + OpenAPI (/docs)
  ├── MCP Server (stdio & Streamable HTTP /mcp — 9 built-in tools + dynamic ToolRegistry mirror)
  ├── conflux CLI
  └── core/ (single source of business rules)
        ├── managed-claude / managed-codex / managed-acp (native SDK protocol adapters)
        ├── plugins + extension-host (per-plugin Node.js worker over JSON-RPC 2.0 + trust disclosure + AES-256-GCM secrets)
        ├── tools (ToolRegistry gateway: 3-tier risk approval, audit log, MCP sync)
        ├── skills + slash-commands (local multi-runtime skill manager & native / and $ autocomplete)
        ├── threads / delegation / discovery / mica / federation
        └── SQLite WAL (~/.muiltchat/conflux-v2.db)

Shared Contracts, SDK & Guards
  ├── packages/shared      Shared TypeScript contracts for server and web
  ├── packages/plugin-sdk  Zero-dependency executable plugin SDK (@conflux/plugin-sdk)
  └── scripts/             Design token guards, invariant checks, secret scanner, capture rig & perf
```

## Seven Core Capabilities

### 1. Local Multi-Runtime Discovery & Full Native SDK Parity

Built-in Claude Code, Codex CLI, and Antigravity (AGY) scanners (classifying `AGY CLI`, `AGY App`, and `AGY IDE` from `conversation_summaries.db` with safe in-directory managed handoff for non-CLI sessions) pair with a unified `RuntimeAdapter` driving all three native protocols (Claude Agent SDK, Codex app-server, and Antigravity `agy acp`): live model discovery/switching, Codex native `$skill` autocomplete & injection, background tasks & subagents, dynamic MCP & OAuth, native session ops, MCP elicitation cards, account/rate-limit telemetry, and Codex native code review. See [Plugins & Native SDK Guide](/en/guide/plugins-and-sdk).

### 2. Unified Workbench, Pure-Directory Workspaces & Git / PR Review

- **Add Workspace** is strictly directory-first (detected directories from other agents + local directory import), decoupled from **New Session** and **Import Sessions**; workspace folders curate strictly from 3 explicit sources (managed, imported, or MCP/Hook sessions) plus drag-from-Inbox adoption;
- Manage **managed threads** (direct directory / Git worktree / PR checkout) alongside **observed external sessions**, with pre-first-turn runtime/worktree switching (`PATCH /threads/:id/setup`) and in-place local-to-worktree promotion (`POST /threads/:id/promote-worktree`);
- Single-row docked approval bar above the composer, 4-line masked Live Tail for running commands, auto-expanded failed commands, collapsed consecutive read-only exploration steps, floating card Overview popover, and split Git/PR diff review.

### 3. Plugin System, Extension Host & Unified Tool Gateway

- Multi-scope discovery (`builtin`, global `~/.muiltchat/plugins/`, and project `.conflux/plugins/` gated by a full-disclosure Workspace Trust modal) powered by `@conflux/plugin-sdk`;
- Executable plugins run in an env-scrubbed Node.js Extension Host child process, with all tools routed through `ToolRegistry` (`read` / `write` / `destructive` approval tiers, audit logging, and dynamic MCP mirroring);
- Supports declarative/CSS UI theme plugins, declarative & Web Component views (Shadow DOM isolates styling only; same-origin script boundary is disclosed explicitly during trust approval), plugin `/` commands, and read-only event hooks (includes the built-in reference `conflux.github` plugin). See [Plugins & Native SDK Guide](/en/guide/plugins-and-sdk).

### 4. Local Skill Manager & Native `/` Autocomplete

Discover, inspect, toggle, and deploy local skills across `.agents/skills`, `.claude/skills`, `.codex/skills`, and `.gemini/skills` (global and project scopes), surfaced alongside runtime commands and plugin commands in the composer's native `/` slash-command autocomplete.

### 5. MCP Peer Mesh & Multi-Agent Delegation

Exposes **9 built-in tools** over `stdio` and Streamable HTTP (`/mcp`) — peer registration, discovery, cross-session Q&A, read-only Mica snapshots, and guardrailed worker delegation (`delegate_task`, `get_delegation_result`, `cancel_delegation` with optional isolated Git worktrees) — plus dynamic `conflux_tool__*` mirroring of enabled `ToolRegistry` tools. See [MCP & CLI Integration](/en/guide/mcp-and-cli).

### 6. Mica External Terminal Bridge

Shell-free CLI control channel (`open` / `attach` / `split` / `focus` / `close` / read-only snapshots), live thread-state mirroring onto terminal tab badges, one-click failure recovery, and remote SSH peek.

### 7. LAN / Tailscale Peer-to-Peer Federation

Real Tailscale status probing, opt-in `tailscale serve`, SSRF-guarded peer discovery, and per-node SSE aggregation (`remote::<node>::<id>`) with no central server. See [Federation & Mica Bridge](/en/guide/federation-and-mica).
