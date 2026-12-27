# 核心能力与架构

## 为什么做 Conflux

Claude Code、Codex CLI、Antigravity 等 AI 编程助手通常在彼此隔离的终端中运行，导致你很难看清：

- 哪些会话正在运行、分别位于哪台机器和哪个 Git Worktree；
- 谁正在修改哪段代码、有哪些待审批的工具调用或 MCP Elicitation 请求；
- 如何让两个不同运行时的智能体直接交换上下文、Diff、委派子任务并共享自定义工具。

Conflux 以**本地优先**架构解决这些问题：单机 SQLite WAL + Fastify 核心服务 + 独立 Node.js Extension Host 子进程 + Tauri v2 桌面工作台，所有业务规则收敛在单一核心层。

## 系统分层

```text
客户端
  ├── apps/desktop-tauri   Tauri v2 桌面壳（Rust）、托盘、外链安全边界与服务端资源打包
  └── apps/web             Vite + React 18 + Tailwind 工作空间
                           （Workbench、Floating Card Overview、Plugins Manager、Skill Manager、PR 浏览器、Graph-as-Swarm、Single-Page Settings）

服务端（apps/server · Fastify）
  ├── HTTP API + SSE + OpenAPI (/docs)
  ├── MCP Server (stdio & Streamable HTTP /mcp — 9 内置工具 + 动态 ToolRegistry 镜像)
  ├── conflux CLI
  └── core/（业务规则唯一来源）
        ├── managed-claude / managed-codex / managed-acp（三大原生 SDK 协议适配器）
        ├── plugins + extension-host（独立 Node.js 子进程 JSON-RPC 2.0 + 信任披露门禁 + AES-256-GCM 密钥）
        ├── tools（ToolRegistry 统一工具网关：三级审批、审计、MCP 动态同步）
        ├── skills + slash-commands（多运行时本地技能管理与原生 /、$ 补全）
        ├── threads / delegation / discovery / mica / federation
        └── SQLite WAL (~/.muiltchat/conflux-v2.db)

共享契约、SDK 与守卫
  ├── packages/shared      server 与 web 共享的 TypeScript 契约
  ├── packages/plugin-sdk  零依赖可执行插件开发套件（@conflux/plugin-sdk）
  └── scripts/             设计令牌守卫、不变量检查、敏感信息扫描、截图与性能基准
```

## 七大核心能力

### 1. 本地多运行时发现与原生 SDK 全能力对齐

内置 Claude Code、Codex CLI 与 Antigravity（AGY）增量扫描器（基于 `conversation_summaries.db` 精准区分 `AGY CLI` / `AGY App` / `AGY IDE`，并为非 CLI 会话提供原目录安全接管兜底），同时通过统一 `RuntimeAdapter` 驱动三大原生受管协议（Claude Agent SDK、Codex app-server、Antigravity `agy acp`）：支持实时模型发现与切换、Codex 原生 `$skill` 补全与注入、后台任务与子智能体追踪、动态 MCP 与 OAuth、原生会话操作、MCP Elicitation 卡片、账号与速率限制监控及 Codex 原生代码审查。详见 [插件与原生 SDK 指南](/guide/plugins-and-sdk)。

### 2. 统一工作台、纯目录工作区与 Git / PR 审阅

- 「添加工作区」严格聚焦目录管理（其他 Agent 已有目录 + 导入目录），与「新建会话」及「导入会话」清晰分离；工作区仅保留三类明确来源（受管、显式导入、MCP/Hook 外部会话），并支持从活跃收件箱拖拽加入；
- 同屏管理**受管线程**（直开目录 / Git Worktree / PR Checkout）与**外部观测会话**，支持首轮前原地切换运行时与本地/Worktree 模式，以及已有历史会话一键迁入独立 Worktree；
- 顶部单行停靠审批条、运行中 Live Tail 实时输出、失败自动展开与连续只读探索步骤折叠（`已查阅 N 步`）；右上角卡片式浮层概览与分屏 Git / PR 审阅、行内 Diff 批注回传智能体。

### 3. 插件系统、Extension Host 与统一工具网关

- 基于 `@conflux/plugin-sdk` 支持 `builtin`、全局（`~/.muiltchat/plugins/`）与项目级（`.conflux/plugins/`，含权限披露确认弹窗）多作用域插件；
- 可执行插件运行在环境变量已净化的独立 Node.js Extension Host 子进程，通过 `ToolRegistry` 进行 `read` / `write` / `destructive` 三级风险审批、审计并动态同步到 MCP Server；
- 支持声明式/CSS 主题插件、声明式与 Web Component 视图（Shadow DOM 仅隔离样式，脚本同源边界在信任确认中显式披露）、插件 `/` 命令及只读事件钩子（内置参考 `conflux.github` 插件）。详见 [插件与原生 SDK 指南](/guide/plugins-and-sdk)。

### 4. 本地 Skill Manager 与原生 `/` 命令补全

统一发现、查看与跨运行时部署 `.agents/skills`、`.claude/skills`、`.codex/skills` 与 `.gemini/skills`（全局与项目级），并在工作台输入框提供原生 `/` 斜杠命令自动补全（融合运行时内置命令、本地技能与插件命令）。

### 5. MCP Peer Mesh 与多智能体任务委派

通过 `stdio` 与 Streamable HTTP（`/mcp`）提供 **9 个内置工具**（会话登记、在线发现、跨会话互问、只读 Mica 快照，以及带防 commit/push 护栏与可选隔离 Git Worktree 的 `delegate_task` / `get_delegation_result` / `cancel_delegation`），并动态镜像 `ToolRegistry` 中启用暴露的工具（`conflux_tool__*`）。详见 [MCP 与 CLI 接入](/guide/mcp-and-cli)。

### 6. Mica 外部终端桥接

通过无 shell 的 CLI 控制通道支持 `open` / `attach` / `split` / `focus` / `close` 与只读快照，实时将线程状态同步到终端标签徽标，支持命令非零退出一键排障与远程线程 SSH peek。

### 7. LAN / Tailscale 点对点联邦

内置 Tailscale 状态探测、可选 `tailscale serve`、带 SSRF 护栏的对等节点探测，以及按节点 SSE 聚合（`remote::<node>::<id>`），无需中心服务器即可跨机协作。详见 [多机联邦与 Mica 桥接](/guide/federation-and-mica)。
