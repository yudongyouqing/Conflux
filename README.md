<div align="center">
  <img src="apps/web/public/favicon.svg" alt="Conflux logo" width="68" height="68">
  <h1>Conflux</h1>
  <p><b>让每一个 AI 编程会话，汇入同一个本地优先工作空间。</b></p>
  <p>简体中文 ｜ <a href="./docs/README.en.md">English</a> ｜ <a href="https://yudongyouqing.github.io/Conflux/">官网与文档</a></p>
  <p>
    <a href="https://github.com/yudongyouqing/Conflux/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/yudongyouqing/Conflux/ci.yml?branch=dev&label=CI" alt="CI Status"></a>
    <img src="https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white" alt="Tauri v2">
    <img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white" alt="React 18">
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22+">
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/workbench-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/workbench-light.png">
    <img src="docs/assets/screenshots/workbench-dark.png" alt="Conflux 多智能体工作台——会话树、同伴呼叫、行内 Diff 与右侧 Git 检查器" width="100%">
  </picture>
</p>

## 为什么做 Conflux

Claude Code、Codex CLI、Antigravity 等 AI 编程助手通常在彼此隔离的终端中运行，导致你很难看清哪些会话在线、谁在修改哪段代码，也无法让不同智能体直接交换上下文与审查结论。

**Conflux 是一个本地优先的桌面工作空间**，把本机与跨机的 AI 编程会话统一纳入同一张拓扑图和工作台：自动发现本地多运行时会话、通过 MCP Peer Mesh 跨会话互问、与 Mica 外部终端分屏和标签徽标联动，并通过 LAN / Tailscale 进行点对点联邦协作——零外部数据库、零消息代理、零托管控制平面，数据默认保存在本机 SQLite WAL 中。

> [!NOTE]
> 公开项目名、CLI 命令与包名均为 `Conflux`（`conflux` / `@conflux/shared` / `@conflux/plugin-sdk`）。v0.3.0 起已移除旧版 `muiltchat` CLI 及 `MUILTCHAT_*` 环境变量；数据目录默认沿用 `~/.muiltchat`（数据库文件 `conflux-v2.db`），详见 [迁移指南](docs/MIGRATION.md)。

## 界面总览

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/graph-dark.png" alt="实时会话网格图谱（深色）" />
      <p align="center"><sub><b>实时会话网格图谱（深色）</b>：按本机 / Tailscale 远程节点与目录分层，实时展示跨机 Peer 呼叫链路</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/workbench-light.png" alt="多智能体工作台（浅色）" />
      <p align="center"><sub><b>多智能体工作台（浅色）</b>：同伴呼叫卡片、行内代码 Diff 与右侧 Git 分屏审阅</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screenshots/graph-light.png" alt="实时会话网格图谱（浅色）" />
      <p align="center"><sub><b>浅色主题拓扑</b>：语义设计令牌驱动的明暗双色体系，支持自定义色板</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/screenshots/messages-dark.png" alt="历史同伴通话归档" />
      <p align="center"><sub><b>历史通话归档</b>：可追踪的跨会话提问与回复记录，随时复盘多智能体协作</sub></p>
    </td>
  </tr>
</table>

## 核心能力

- **本地多运行时发现与原生 SDK 全能力对齐**：内置 Claude Code、Codex CLI 与 Antigravity（AGY，基于 `conversation_summaries.db` 精准区分 `AGY CLI` / `AGY App` / `AGY IDE` 并提供非 CLI 安全接管兜底）增量扫描器与受管协议适配器（Claude Agent SDK / Codex app-server / Antigravity `agy acp`），支持实时模型发现与调优、Codex 原生 `$skill` 补全与注入、后台任务与子智能体追踪、动态 MCP 与 OAuth、内置账号登录、Guardian 审查放行、原生会话操作、MCP Elicitation 卡片、账号与速率限制监控、Codex 原生代码审查及结构化输出；Tauri v2 桌面端采用 `esbuild` 单文件打包、`NODE_COMPILE_CACHE`、可选便携 Node 运行时解析与 Minisign 签名自动更新。
- **统一工作台、纯目录工作区与 Git / PR 审阅**：`+ 工作区` 严格聚焦纯目录管理，与 `+ 新建`（新建会话）和「导入会话」分离；工作区仅保留三类明确来源（受管、显式导入、MCP/Hook）并支持从活跃收件箱拖拽加入；同屏提供单行停靠审批条、4 行遮罩 Live Tail、只读探索步骤合并折叠（`已查阅 N 步`）、卡片式浮层概览、行内 Diff 批注、仓库 PR 浏览器与单页连续滚动设置中心。
- **MCP Peer Mesh 与多智能体委派（stdio + Streamable HTTP）**：内置 **9 个核心工具**（跨会话注册、发现、同步/异步互问、只读 Mica 快照，以及带防提交/防推送护栏与可选隔离 Worktree 的多智能体任务委派 `delegate_task` / `get_delegation_result` / `cancel_delegation`），并支持把 `ToolRegistry` 中已启用的插件工具动态暴露为 `conflux_tool__*`。
- **插件系统与统一工具网关（`@conflux/plugin-sdk`）**：支持 `builtin` / 全局 / 项目级（`.conflux/plugins/`，首次启用弹出完整权限/环境变量/工具风险/UI 脚本披露确认弹窗）插件发现、环境变量净化的独立 Node.js Extension Host（JSON-RPC 2.0）、CSS 主题插件、声明式与 Web Component 视图、插件 `/` 命令、只读事件钩子，以及 `ToolRegistry` 三级风险审批与审计日志（内置参考 `conflux.github` 插件）。
- **本地 Skill Manager 与原生 `/`、`$skill` 补全**：统一扫描、预览与跨运行时部署 `.agents/skills`、`.claude/skills`、`.codex/skills`、`.gemini/skills` 技能目录，并在对话输入框提供原生 `/` 与 Codex `$` 自动补全。
- **Mica 外部终端桥接与 1:1 LAN / Tailscale 联邦**：无 shell 的 Mica 控制通道（含分屏、标签徽标同步与远程 SSH peek），以及内置 SSRF 护栏与强制跨机写入 `federation_secret` 的 1:1 LAN / Tailscale 点对点联邦（`remote::<node>::<id>`），无需中心服务器即可跨机协作。

## 快速开始

### 环境要求

- Node.js 22 LTS · npm >= 9
- 构建或打包 Tauri v2 桌面端需要 [Rust 工具链](https://www.rust-lang.org/tools/install)

### 安装与启动

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci

# 启动 Tauri v2 桌面端（自动构建并复用/拉起本地 server）
npm run dev:desktop
```

| 端点 | 地址 |
| --- | --- |
| Web 工作空间（开发） | `http://127.0.0.1:5173` |
| HTTP API 服务器 | `http://127.0.0.1:9527` |
| OpenAPI / Swagger UI | `http://127.0.0.1:9527/docs` |
| Streamable HTTP MCP | `http://127.0.0.1:9527/mcp` |

> [!WARNING]
> 不要同时运行 `npm run dev:desktop` 和 `npm run dev:web-stack`，两者共用端口与本机 SQLite 数据目录。纯浏览器开发请使用 `npm run dev:web-stack`；本地生产模式运行 `npm start`。

> [!TIP]
> 服务端与桌面端默认仅绑定 `127.0.0.1`。跨机接入 Streamable HTTP MCP 或 LAN / Tailscale 联邦时，请显式传入 `-H 0.0.0.0`（如 `npx tsx apps/server/src/index.ts serve -H 0.0.0.0`），桌面端则设置环境变量 `CONFLUX_HOST=0.0.0.0` 后启动。

## 架构

```mermaid
flowchart LR
    subgraph client["客户端"]
        desktop["Tauri v2 桌面壳<br/>apps/desktop-tauri"]
        web["React 工作空间<br/>apps/web · Graph-as-Swarm"]
    end
    subgraph server["apps/server · Fastify"]
        api["HTTP API + SSE + OpenAPI"]
        mcp["MCP (stdio & /mcp)"]
        cli["conflux CLI"]
        core["core（threads / SDK adapters / plugins / tools / discovery / mica / federation）"]
        exthost["Extension Host 子进程<br/>@conflux/plugin-sdk · JSON-RPC 2.0"]
        db[("SQLite · WAL<br/>~/.muiltchat/conflux-v2.db")]
    end
    desktop --> web
    web --> api
    api --> core
    mcp --> core
    cli --> core
    core <--> exthost
    core --> db
```

```text
apps/
  desktop-tauri/  Tauri v2 桌面壳（Rust）、托盘、外链安全边界与服务端资源打包
  server/         Fastify API、SQLite 核心、原生 SDK 适配器、插件与 Extension Host、ToolRegistry、Skill Manager、发现、Mica、联邦、MCP 与 CLI
  web/            Vite + React + Tailwind 工作空间（含 Workbench、Graph-as-Swarm、Plugins Manager、Skills、PR 浏览器）
packages/
  shared/         server 与 web 共享的 TypeScript 契约
  plugin-sdk/     零依赖可执行插件开发套件（@conflux/plugin-sdk）
scripts/          静态守卫（tokens / invariants / secrets）、截图脚本、E2E 与性能基准
```

## MCP 与 CLI 使用

### 接入 Claude Code（`.mcp.json`）

```json
{
  "mcpServers": {
    "conflux": {
      "command": "npx",
      "args": ["tsx", "<repo>/apps/server/src/index.ts", "mcp"]
    }
  }
}
```

也可直接指向本地服务的 Streamable HTTP 端点 `http://127.0.0.1:9527/mcp`（远端客户端通过 `X-Conflux-Mica-Pane-Id` 透传终端上下文，不会继承本机环境变量）。

### 接入 Codex CLI（`.codex/config.toml`）

```toml
[mcp_servers.conflux]
command = "npx"
args = ["tsx", "apps/server/src/index.ts", "mcp"]
startup_timeout_sec = 60
```

> [!NOTE]
> Windows 上若通过批处理调用 `npx`，可将 `command` 设为 `"cmd"`、`args` 设为 `["/c", "npx", "tsx", "apps/server/src/index.ts", "mcp"]`。修改 MCP 配置后请完全重启宿主。

### MCP 工具一览（9 个内置工具 + 动态插件工具）

| 工具 | 作用 |
| --- | --- |
| `list_peers` | 列出本机及联邦节点的在线会话（含 `mica_pane_id` 与存活状态） |
| `ask_peer` | 向其他在线会话发起提问，支持附带代码/Diff 与同步等待回复 |
| `check_inbox` | 拉取当前会话待处理的同伴提问 |
| `reply_peer` | 回复指定同伴提问并结束通话 |
| `register_peer` | 显式登记当前会话元数据（名称、工作目录、运行时、接听策略） |
| `read_mica_snapshot` | 只读拉取指定会话绑定 Mica 终端窗格的纯文本快照 |
| `delegate_task` | 向受管工作线程委派编码或只读审计任务（支持隔离 Git Worktree、增量返工与防 commit/push 护栏，最多 2 层嵌套，跨节点委派仅根会话可发起） |
| `get_delegation_result` | 查询委派任务的状态、最终消息、修改文件清单、Unified Diff 与只读违规检查 |
| `cancel_delegation` | 中止运行中的委派任务（不删除文件或回滚工作树，保留审阅所有权） |
| `conflux_tool__*` | 动态镜像 `ToolRegistry` 中已启用且允许暴露给 MCP 的内置/插件工具（如 `conflux_tool__github__list_prs`） |

### 常用 CLI 命令

```bash
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]         # 启动本地服务并开启本地会话发现
npx tsx apps/server/src/index.ts status                     # 查看本机 CLI 探测、项目与线程概览
npx tsx apps/server/src/index.ts hook install <claude|codex|agy>  # 安装原目录生命周期 hooks
npx tsx apps/server/src/index.ts hook check                 # 核查挂起的同伴来电并上报心跳
npx tsx apps/server/src/index.ts project ls                 # 列出已登记项目
npx tsx apps/server/src/index.ts thread ls                  # 列出线程
npx tsx apps/server/src/index.ts workflow ls                # 查看与运行多智能体 DAG 工作流
npx tsx apps/server/src/index.ts handoff <from> <to>        # 跨线程移交上下文与共享记忆
```

## 数据目录与配置

数据目录优先级：`--data-dir` → `CONFLUX_HOME` → 项目级 `.muiltchat`（`--scope project` + `CLAUDE_PROJECT_DIR`）→ `~/.muiltchat`。数据库文件为 `conflux-v2.db`（SQLite WAL 模式）。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CONFLUX_HOME` | `~/.muiltchat` | 数据与 SQLite 目录 |
| `CONFLUX_HOST` | `127.0.0.1` | HTTP 监听地址 |
| `CONFLUX_PORT` | `9527` | HTTP / SSE / `/mcp` 端口 |

## 开发与验证

```bash
npm run build                            # 构建 shared → plugin-sdk → server → web
npm run package:desktop                  # 打包当前平台 Tauri v2 安装包
npm run hooks:install                    # 每个克隆执行一次：合并到 dev/main 后自动刷新本地桌面包
npm test -w apps/server                  # 服务端测试套件
npm run test:process-e2e -w apps/server  # 进程级 E2E（需串行运行）
npm test -w apps/web                     # Web 单元测试
npm run test:desktop                     # Tauri 打包与 Rust 测试
npm run lint                             # ESLint（含分层、stdout、无 shell 与 404 守卫）
npm run check:tokens                     # 设计令牌守卫（11px 地板、禁裸灰阶/阴影）
npm run check:invariants                 # 仓库不变量守卫（禁注释 issue 号、禁临时产物遗留）
npm run check:secrets                    # 敏感信息扫描
npm run capture:screens                  # 重新生成隔离的 README 真实界面截图
```

## 文档

| 文档 | 说明 |
| --- | --- |
| [插件与原生 SDK 指南](docs/guide/plugins-and-sdk.md) | `@conflux/plugin-sdk`、ToolRegistry 与三大运行时原生能力矩阵 |
| [新机环境搭建](docs/SETUP.md) | 从零配置开发环境清单（双语） |
| [迁移指南](docs/MIGRATION.md) | 旧版目录与环境变量迁移步骤 |
| [故障排查](docs/TROUBLESHOOTING.md) | 端口、数据库、MCP 与数据恢复 |
| [性能基线](docs/PERFORMANCE.md) | 服务端与浏览器性能测量方法 |
| [贡献指南](CONTRIBUTING.md) | 开发规范、分支策略与 PR 流程 |
| [更新日志](CHANGELOG.md) | 版本历史 |
| [English README](docs/README.en.md) | English documentation |

## 致谢

Conflux 的并行 Worktree 工作区、行内 Diff 批注与原生终端集成理念受到 [Orca](https://github.com/stablyai/orca)、[Ghostty](https://github.com/ghostty-org/ghostty) 与 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) 的启发（独立设计实现，无隶属关系）。

---

<p align="center">
  <a href="./LICENSE">MIT License</a> · 界面截图由 <a href="./scripts/capture/capture.mjs">capture rig</a> 基于真实隔离环境自动生成
</p>
