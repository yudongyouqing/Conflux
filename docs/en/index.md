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
  - title: Multi-Runtime Discovery & Native SDK Parity
    details: Full native protocol parity across Claude Agent SDK, Codex app-server, and Antigravity ACP — live model discovery/switching, background tasks & subagents, dynamic MCP/OAuth, native session ops, and Codex code review.
  - title: Unified Workbench, Git & PR Review
    details: Pure-directory workspaces decoupled from session creation and import. Manage direct, Git worktree, or PR-checkout threads alongside external sessions with single-row approvals, masked Live Tail, read-only tool grouping, floating card overview, inline diff review, local Skills, and native / & $ autocomplete.
  - title: MCP Peer Mesh & Multi-Agent Delegation
    details: 9 built-in MCP tools (stdio + Streamable HTTP) for peer discovery, cross-session Q&A, Mica snapshots, and worktree-isolated delegation, plus dynamic conflux_tool__* exposure from ToolRegistry.
  - title: Plugin System & Unified Tool Gateway
    details: Author plugins with zero-dependency @conflux/plugin-sdk and an env-scrubbed Node.js Extension Host — CSS themes, declarative & Web Component views, plugin commands, disclosure-first Workspace Trust approval, and 3-tier risk gating.
  - title: Mica Terminal Bridge & LAN / Tailscale Federation
    details: Shell-free Mica splits, live tab badges, and remote SSH peek; SSRF-guarded LAN / Tailscale 1:1 peer-to-peer federation with mandatory federation_secret for sensitive cross-host writes and terminal execution.
  - title: Local-First SQLite WAL & Signed Auto-Updates
    details: Tauri v2 desktop shell (esbuild single-file server bundle, Minisign-verified auto-updates, optional portable Node resolution) + Fastify server bound to 127.0.0.1 by default. State stays in local SQLite WAL with AES-256-GCM encrypted plugin secrets.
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

  <DownloadBar locale="en" />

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
        <span>Track cross-session questions, attached diff context, and replies across local and federated peers.</span>
      </div>
    </div>
  </div>

  <div class="cfx-section-head">
    <h2>Frequently Asked Questions</h2>
    <p>Quick answers about local privacy, supported runtimes, and cross-machine collaboration.</p>
  </div>

  <div class="cfx-faq-list">
    <details class="cfx-faq-item">
      <summary>Does Conflux upload my code or transcripts to any cloud?</summary>
      <p>No. Conflux is strictly local-first: the server binds to <code>127.0.0.1</code> by default, stores all session indexes and call archives in local SQLite WAL (<code>~/.muiltchat/conflux-v2.db</code>), and ships with zero telemetry or hosted control plane.</p>
    </details>
    <details class="cfx-faq-item">
      <summary>Which AI coding agents are supported? Do I need manual API keys?</summary>
      <p>Conflux supports Claude Code (Claude Agent SDK), Codex CLI (app-server), and Antigravity (<code>agy acp</code>) for both local discovery and managed native sessions. Existing local CLI sign-ins work automatically without manual API keys. Adding Conflux to <code>.mcp.json</code> or <code>.codex/config.toml</code> unlocks all 9 built-in MCP collaboration and delegation tools.</p>
    </details>
    <details class="cfx-faq-item">
      <summary>How do plugins and custom tools work safely?</summary>
      <p>Build executable or CSS theme plugins using the zero-dependency <code>@conflux/plugin-sdk</code>. Workspace Trust is the real security boundary: project-local <code>.conflux/plugins/</code> open a full disclosure modal (network prefixes, <code>envFallback</code> names, tool risk levels, and Web Component scripts) before running in an env-scrubbed Node.js Extension Host child process, and every tool call passes through <code>ToolRegistry</code> 3-tier risk approval and audit logging.</p>
    </details>
    <details class="cfx-faq-item">
      <summary>Are Mica terminal or Tailscale required?</summary>
      <p>No. Both the Mica terminal bridge and LAN/Tailscale federation are optional integrations that degrade gracefully when absent — the local workbench, mesh graph, Git diff review, and MCP Peer Mesh work standalone.</p>
    </details>
    <details class="cfx-faq-item">
      <summary>How is cross-machine federation secured?</summary>
      <p>Cross-machine access requires explicitly binding <code>-H 0.0.0.0</code> (or <code>CONFLUX_HOST=0.0.0.0</code> on desktop). Peer probing enforces an SSRF guard (allowing only loopback, private LAN, and Tailscale addresses), and remote terminal execution or sensitive cross-host proxy writes require a non-empty shared <code>federation_secret</code>.</p>
    </details>
  </div>
</div>
