# Core Capabilities & Architecture

## Why Conflux

AI coding assistants (Claude Code, Codex CLI, Antigravity, etc.) usually run in isolated terminals. It is hard to see:

- Which sessions are active across which machines and Git worktrees;
- Who is modifying which files and which tool approvals are pending;
- How to let two agents from different runtimes exchange context, diffs, and code review findings directly.

Conflux solves this with a **local-first** architecture: local SQLite WAL + Fastify core server + Tauri v2 desktop workbench, with all business rules centralized in one core layer.

## System Layers

```text
Clients
  ├── apps/desktop-tauri   Tauri v2 shell (Rust), tray, external-link boundary, server staging
  └── apps/web             Vite + React 18 + Tailwind + React Flow workspace

Server (apps/server · Fastify)
  ├── HTTP API + SSE + OpenAPI (/docs)
  ├── MCP Server (stdio & Streamable HTTP /mcp)
  ├── conflux CLI
  └── core/ (single source of business rules: threads / discovery / mica / federation / wake)
        └── SQLite WAL (~/.muiltchat/conflux-v2.db)

Shared Contracts & Guards
  ├── packages/shared      Shared TypeScript contracts for server and web
  └── scripts/             Design token guards, invariant checks, secret scanner, capture rig & perf
```

## Five Core Capabilities

### 1. Local Multi-Runtime Discovery

Built-in Claude Code, Codex CLI, and Antigravity (AGY) scanners parse JSONL transcripts incrementally by byte offset, aggregate 24h-active sessions, and support on-demand archive search and import.

### 2. Unified Workbench & Git Review

- Manage **managed threads** (direct directory / Git worktree / PR checkout) alongside **observed external sessions**;
- Built-in right-hand Git inspector with inline diff annotations queued straight back to agents;
- Global Approvals inbox, multi-agent Rooms, and DAG Workflows.

### 3. MCP Peer Mesh (stdio + Streamable HTTP)

Six focused tools for peer registration, liveness discovery, sync/async cross-session Q&A, configurable incoming call policies, and read-only terminal snapshots. See [MCP & CLI Integration](/en/guide/mcp-and-cli).

### 4. Mica External Terminal Bridge

Shell-free CLI control channel (`open` / `attach` / `split` / `focus` / `close` / read-only snapshots), live thread-state mirroring onto terminal tab badges, and one-click send-snapshot-to-agent recovery on non-zero exits.

### 5. LAN / Tailscale Peer-to-Peer Federation

Real Tailscale status probing, opt-in `tailscale serve`, SSRF-guarded peer discovery, and per-node SSE aggregation (`remote::<node>::<id>`) with no central server. See [Federation & Mica Bridge](/en/guide/federation-and-mica).
