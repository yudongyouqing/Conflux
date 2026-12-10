---
layout: home

hero:
  name: Conflux
  text: Local-First Multi-Agent Coding Workspace
  tagline: Every AI coding session — Claude Code, Codex CLI, Antigravity — flowing into one live topology and workbench. Zero external database, broker, or hosted control plane.
  image:
    src: /favicon.svg
    alt: Conflux
  actions:
    - theme: brand
      text: Quick Start
      link: /en/guide/getting-started
    - theme: alt
      text: Download Desktop
      link: https://github.com/yudongyouqing/Conflux/releases
    - theme: alt
      text: GitHub Repository
      link: https://github.com/yudongyouqing/Conflux

features:
  - title: Local Multi-Runtime Discovery
    details: Built-in Claude Code, Codex CLI, and Antigravity (AGY) scanners parse JSONL transcripts incrementally by byte offset, aggregate 24h-active sessions, and support on-demand archive import.
  - title: Unified Workbench & Git Review
    details: Manage direct, Git worktree, or PR-checkout threads alongside observed external sessions. Queue inline diff annotations back to agents, with global Approvals, Rooms, and DAG Workflows.
  - title: MCP Peer Mesh (stdio + HTTP)
    details: Six focused MCP tools enable peer registration, liveness discovery, sync/async cross-session Q&A, configurable incoming call policies, and read-only terminal snapshots.
  - title: Mica External Terminal Bridge
    details: Shell-free CLI control channel for open, attach, right-split, focus, close, and read-only snapshots. Mirrors live thread state onto tab badges with one-click failure recovery.
  - title: LAN / Tailscale Federation
    details: Real Tailscale status probing, opt-in tailscale serve, SSRF-guarded peer discovery, and per-node SSE aggregation — cross-machine collaboration without a central server.
  - title: Local-First SQLite WAL
    details: Tauri v2 desktop shell + Fastify local server bound to 127.0.0.1 by default. All session indexes and peer call archives stay in local SQLite WAL with secret-free bundle export/import.
---

<div class="cfx-showcase">
  <div class="cfx-pills">
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-claude"></span>Claude Code</span>
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-codex"></span>Codex CLI</span>
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-agy"></span>Antigravity (AGY)</span>
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-local"></span>Tauri v2 · SQLite WAL · MCP</span>
  </div>

  <div class="cfx-hero-frame">
    <img class="cfx-light-only" src="../assets/screenshots/workbench-light.png" alt="Conflux Multi-Agent Workbench (Light)" />
    <img class="cfx-dark-only" src="../assets/screenshots/workbench-dark.png" alt="Conflux Multi-Agent Workbench (Dark)" />
  </div>

  <div class="cfx-section-head">
    <h2>From Live Topology to Inline Code Review</h2>
    <p>Screenshots are rendered live by the repository's isolated capture rig and automatically follow your light or dark theme.</p>
  </div>

  <div class="cfx-gallery">
    <div class="cfx-shot-card">
      <img class="cfx-light-only" src="../assets/screenshots/graph-light.png" alt="Live Mesh Graph (Light)" />
      <img class="cfx-dark-only" src="../assets/screenshots/graph-dark.png" alt="Live Mesh Graph (Dark)" />
      <div class="cfx-shot-caption">
        <strong>Live Session Mesh Graph</strong>
        <span>Grouped by local and remote Tailscale/LAN hosts and directories, visualizing active peer-call edges in real time.</span>
      </div>
    </div>

    <div class="cfx-shot-card">
      <img class="cfx-light-only" src="../assets/screenshots/messages-light.png" alt="Peer Call History (Light)" />
      <img class="cfx-dark-only" src="../assets/screenshots/messages-dark.png" alt="Peer Call History (Dark)" />
      <div class="cfx-shot-caption">
        <strong>Auditable Peer Call Archive</strong>
        <span>Track cross-session questions, attached diff context, and replies with full Trace ID lineage.</span>
      </div>
    </div>
  </div>

  <div class="cfx-cta-band">
    <h2>Run Conflux Locally in One Minute</h2>
    <p>Requires Node.js 22 LTS; building or packaging the Tauri v2 desktop app requires the Rust toolchain.</p>
    <pre class="cfx-cta-code">git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci
npm run dev:desktop</pre>
  </div>
</div>
