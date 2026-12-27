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
  - title: 多运行时发现与原生 SDK 对齐
    details: 全面打通 Claude Agent SDK、Codex app-server 与 Antigravity ACP：自动发现本地会话，支持实时模型切换、后台任务与子智能体、动态 MCP/OAuth、会话分叉回滚与原生代码审查。
  - title: 统一工作台、Git 与 PR 审阅
    details: 纯目录工作区与新建/导入会话清晰分离；同屏管理直开目录、Git Worktree 或 PR Checkout 受管线程与外部会话，支持单行审批条、Live Tail、只读探索步骤折叠、卡片式浮层概览、行内 Diff 批注、Skill Manager 与原生 /、$ 自动补全。
  - title: MCP Peer Mesh 与任务委派
    details: 通过 stdio 与 Streamable HTTP（/mcp）提供 9 个内置工具（同伴发现、互问、Mica 快照与隔离 Worktree 委派），并动态暴露 ToolRegistry 中已启用的插件工具。
  - title: 插件系统与统一工具网关
    details: 基于零依赖 @conflux/plugin-sdk 与独立 Node.js Extension Host，支持 CSS 主题、声明式与 Web Component 视图、插件命令、权限披露式 Workspace Trust 信任确认与三级风险审批审计。
  - title: Mica 终端桥与 LAN / Tailscale 联邦
    details: 无 shell 的 Mica 分屏与标签徽标同步（含远程 SSH peek）；内置 Tailscale 状态探测、SSRF 护栏与强制跨机写入 federation_secret 的 1:1 点对点联邦。
  - title: 隐私优先 · 单机 SQLite WAL · 签名自动更新
    details: Tauri v2 桌面壳（esbuild 单文件打包 + Minisign 签名自动更新 + 可选便携 Node 解析）+ Fastify 本地服务，默认仅监听 127.0.0.1；状态落在本地 SQLite WAL（conflux-v2.db），插件密钥采用 AES-256-GCM 加密。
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

  <DownloadBar locale="zh" />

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
        <span>完整记录跨会话提问、附带 Diff 上下文与回复轨迹，便于随时复盘多智能体协作过程。</span>
      </div>
    </div>
  </div>

  <div class="cfx-section-head">
    <h2>常见问题</h2>
    <p>关于本地隐私、多运行时支持与跨机协作的快速解答。</p>
  </div>

  <div class="cfx-faq-list">
    <details class="cfx-faq-item">
      <summary>Conflux 会把我的代码或对话上传到云端吗？</summary>
      <p>不会。Conflux 是严格的本地优先应用：默认仅监听 <code>127.0.0.1</code>，所有会话索引与通话归档都保存在本机 SQLite WAL（默认 <code>~/.muiltchat/conflux-v2.db</code>），零外部数据库、零遥测上报。</p>
    </details>
    <details class="cfx-faq-item">
      <summary>支持哪些 AI 编程助手？需要手动配置 API Key 吗？</summary>
      <p>开箱支持 Claude Code（Claude Agent SDK）、Codex CLI（app-server）与 Antigravity（<code>agy acp</code>）的本地发现与原生受管会话。已在本机 CLI 登录的账号可直接复用，无需额外填写 API Key；配置 <code>.mcp.json</code> 或 <code>.codex/config.toml</code> 后还可启用 9 个内置 MCP 协作与委派工具。</p>
    </details>
    <details class="cfx-faq-item">
      <summary>如何扩展插件与自定义工具？安全边界是什么？</summary>
      <p>使用零依赖的 <code>@conflux/plugin-sdk</code> 即可编写可执行插件或 CSS 主题插件。工作区信任是真正的安全边界：项目级 <code>.conflux/plugins/</code> 首次启用时会弹出权限披露弹窗（列出网络前缀、<code>envFallback</code>、工具风险与界面脚本），确认后才会在环境变量已净化的独立 Node.js Extension Host 子进程中运行，且工具调用经过 <code>ToolRegistry</code> 三级风险审批与审计。</p>
    </details>
    <details class="cfx-faq-item">
      <summary>没有安装 Mica 终端或 Tailscale 也能使用吗？</summary>
      <p>完全可以。Mica 终端桥接和 LAN / Tailscale 多机联邦都是可选增强能力，未安装时自动优雅降级，单机工作台、拓扑图、Git Diff 审阅与 MCP Peer Mesh 均不受任何影响。</p>
    </details>
    <details class="cfx-faq-item">
      <summary>开启跨机联邦时如何保证安全性？</summary>
      <p>跨机监听需显式传入 <code>-H 0.0.0.0</code>（桌面端设置 <code>CONFLUX_HOST=0.0.0.0</code>）；节点探测内置 SSRF 护栏（拒绝公网目标，仅允许本机、私网段与 Tailscale 地址），跨机远程终端与敏感代理写入强制要求在两端配置非空 <code>federation_secret</code> 共享密钥。</p>
    </details>
  </div>
</div>
