# 核心能力与架构

## 为什么做 Conflux

Claude Code、Codex CLI、Antigravity 等 AI 编程助手通常在彼此隔离的终端中运行，导致你很难看清：

- 哪些会话正在运行、分别位于哪台机器和哪个 Git Worktree；
- 谁正在修改哪段代码、有哪些待审批的工具调用；
- 如何让两个不同运行时的智能体直接交换上下文、Diff 与代码审查结论。

Conflux 以**本地优先**架构解决这些问题：单机 SQLite WAL + Fastify 核心服务 + Tauri v2 桌面工作台，所有业务规则收敛在单一核心层。

## 系统分层

```text
客户端
  ├── apps/desktop-tauri   Tauri v2 桌面壳（Rust）、托盘、外链安全边界与服务端资源打包
  └── apps/web             Vite + React 18 + Tailwind + React Flow 工作空间

服务端（apps/server · Fastify）
  ├── HTTP API + SSE + OpenAPI (/docs)
  ├── MCP Server (stdio & Streamable HTTP /mcp)
  ├── conflux CLI
  └── core/（业务规则唯一来源：threads / discovery / mica / federation / wake）
        └── SQLite WAL (~/.muiltchat/conflux-v2.db)

共享契约与工具
  ├── packages/shared      server 与 web 共享的 TypeScript 契约
  └── scripts/             设计令牌守卫、不变量检查、敏感信息扫描、截图与性能基准
```

## 五大核心能力

### 1. 本地多运行时发现

内置 Claude Code、Codex CLI 与 Antigravity（AGY）扫描器，按字节偏移增量解析 JSONL transcript，自动聚合 24 小时活跃会话，并支持按需检索导入历史归档会话。

### 2. 统一工作台与 Git 审阅

- 同屏管理**受管线程**（直开目录 / Git Worktree / PR Checkout）与**外部观测会话**；
- 内置右侧 Git 检查器，支持行内 Diff 批注并一键回传给智能体继续修改；
- 提供全局审批收件箱（Approvals）、多智能体房间编排（Rooms）与有向无环图工作流（DAG Workflows）。

### 3. MCP Peer Mesh（stdio + Streamable HTTP）

6 个聚焦工具实现会话登记、在线发现、同步/异步跨会话提问、自动或人工审批接听，以及只读终端快照。详见 [MCP 与 CLI 接入](/guide/mcp-and-cli)。

### 4. Mica 外部终端桥接

通过无 shell 的 CLI 控制通道支持 `open` / `attach` / `split` / `focus` / `close` 与只读快照，实时将线程状态同步到终端标签徽标，并在命令非零退出时一键将终端快照回传智能体排障。

### 5. LAN / Tailscale 点对点联邦

内置 Tailscale 状态探测、可选 `tailscale serve`、带 SSRF 护栏的对等节点探测，以及按节点 SSE 聚合（`remote::<node>::<id>`），无需中心服务器即可跨机协作。详见 [多机联邦与 Mica 桥接](/guide/federation-and-mica)。
