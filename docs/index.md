---
layout: home

hero:
  name: Conflux
  text: 本地优先的多智能体编程工作空间
  tagline: 让 Claude Code、Codex CLI、Antigravity 等 AI 编程会话汇入同一张拓扑图与工作台——零外部数据库、零消息代理、零托管控制平面。
  image:
    src: /favicon.svg
    alt: Conflux
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/getting-started
    - theme: alt
      text: 下载桌面端
      link: https://github.com/yudongyouqing/Conflux/releases
    - theme: alt
      text: GitHub 仓库
      link: https://github.com/yudongyouqing/Conflux

features:
  - title: 本地多运行时自动发现
    details: 内置 Claude Code、Codex CLI 与 Antigravity（AGY）扫描器，按字节偏移增量解析 JSONL transcript，自动聚合 24 小时活跃会话并支持历史归档按需检索导入。
  - title: 统一工作台与 Git 审阅
    details: 同屏管理直开目录、Git Worktree 或 PR Checkout 受管线程与外部观测会话；行内 Diff 批注一键回传智能体，配合审批收件箱、Rooms 与 DAG Workflows。
  - title: MCP Peer Mesh 跨会话互问
    details: 通过 stdio 与 Streamable HTTP（/mcp）提供 6 个核心工具，支持在线发现、同步/异步跨会话提问、自动或人工审批接听及只读终端快照。
  - title: Mica 外部终端原生桥接
    details: 无 shell 的 CLI 控制通道支持新建、附加、右侧分屏、聚焦与只读快照；线程状态实时同步到终端标签徽标，非零退出可一键回传快照给智能体排障。
  - title: LAN / Tailscale 点对点联邦
    details: 内置 Tailscale 状态探测、可选 tailscale serve、SSRF 护栏保护的对等节点探测与按节点 SSE 聚合，无需中心服务器即可跨机协作。
  - title: 隐私优先 · 单机 SQLite WAL
    details: Tauri v2 桌面壳 + Fastify 本地服务，默认仅监听 127.0.0.1，全部会话索引与通话归档落在本地 SQLite WAL，支持脱敏 Bundle 导入导出。
---

<div class="cfx-showcase">
  <div class="cfx-pills">
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-claude"></span>Claude Code</span>
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-codex"></span>Codex CLI</span>
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-agy"></span>Antigravity (AGY)</span>
    <span class="cfx-pill"><span class="cfx-pill-dot cfx-dot-local"></span>Tauri v2 · SQLite WAL · MCP</span>
  </div>

  <div class="cfx-hero-frame">
    <img class="cfx-light-only" src="./assets/screenshots/workbench-light.png" alt="Conflux 多智能体工作台（浅色）" />
    <img class="cfx-dark-only" src="./assets/screenshots/workbench-dark.png" alt="Conflux 多智能体工作台（深色）" />
  </div>

  <div class="cfx-section-head">
    <h2>从拓扑总览到逐行审阅</h2>
    <p>所有截图均由仓库内置 capture rig 在隔离环境中实时渲染生成，支持随主题自动切换明暗双色。</p>
  </div>

  <div class="cfx-gallery">
    <div class="cfx-shot-card">
      <img class="cfx-light-only" src="./assets/screenshots/graph-light.png" alt="实时会话网格图谱（浅色）" />
      <img class="cfx-dark-only" src="./assets/screenshots/graph-dark.png" alt="实时会话网格图谱（深色）" />
      <div class="cfx-shot-caption">
        <strong>实时会话网格图谱</strong>
        <span>按本机 / Tailscale 远程节点与项目目录分层，实时呈现跨会话 Peer 呼叫链路与在线状态。</span>
      </div>
    </div>

    <div class="cfx-shot-card">
      <img class="cfx-light-only" src="./assets/screenshots/messages-light.png" alt="历史同伴通话归档（浅色）" />
      <img class="cfx-dark-only" src="./assets/screenshots/messages-dark.png" alt="历史同伴通话归档（深色）" />
      <div class="cfx-shot-caption">
        <strong>可审计的同伴通话归档</strong>
        <span>完整记录跨会话提问、附带 Diff 上下文与回复轨迹，每条通话均带有 Trace ID 可追溯。</span>
      </div>
    </div>
  </div>

  <div class="cfx-cta-band">
    <h2>一分钟在本地跑起 Conflux</h2>
    <p>需要 Node.js 22 LTS；构建或打包 Tauri v2 桌面端需要 Rust 工具链。</p>
    <pre class="cfx-cta-code">git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci
npm run dev:desktop</pre>
  </div>
</div>
