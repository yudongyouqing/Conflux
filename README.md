<div align="center">
  <img src="docs/assets/conflux-readme-banner.png" alt="Conflux — 多个 AI 编程会话汇入同一工作空间" width="100%">
</div>

<div align="center">
  <h1>Conflux</h1>
  <p><b>让每一个 AI 编程会话，汇入同一个工作空间。</b></p>
  <p>本地优先的多智能体桌面工作空间 · 统一观测、编排、互问与跨机联邦协作</p>
  <p>简体中文 ｜ <a href="./docs/README.en.md">English</a></p>
  <p><b>本地优先 · 多运行时发现 · MCP Peer Mesh · Mica 终端桥接 · LAN/Tailscale 联邦 · Tauri v2</b></p>
  <p><a href="#界面预览">界面预览</a> · <a href="#核心能力">核心能力</a> · <a href="#-快速开始">快速开始</a> · <a href="#-架构">架构</a> · <a href="#-mcp-与多运行时接入">MCP 接入</a> · <a href="#-开发与验证">开发命令</a></p>
  <p>
    <img src="https://img.shields.io/badge/Tauri-2-24C8D8?logo=tauri&logoColor=white" alt="Tauri">
    <img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white" alt="React">
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  </p>
</div>

---

AI 编程助手（Claude Code、Codex CLI、Antigravity 等）通常在彼此隔离的终端或窗口里运行：难以一眼看清谁在忙、改了什么、卡在哪一步，更难以让不同会话直接交换上下文与审查结果。

**Conflux 把这些会话汇入同一个本地优先工作空间**：自动发现本机多运行时会话、通过统一 MCP Peer Mesh 跨会话互问、对接 Mica 外部终端分屏与状态徽标、并通过 LAN / Tailscale 聚合多台机器上的会话——零外部数据库、零消息代理、零托管控制平面，数据默认存在本机 SQLite WAL 中。

> 公开项目名、CLI 入口和 npm package 名称均为 `Conflux`（`conflux` / `@conflux/shared`）。v0.3.0 起已移除旧 `muiltchat` CLI 与 `MUILTCHAT_*` 环境变量；数据目录默认沿用 `~/.muiltchat`（v2 数据库为 `conflux-v2.db`），见 [迁移指南](docs/MIGRATION.md)。

## 界面预览

<table>
<tr>
<td width="50%"><img src="docs/assets/screenshots/graph-light.png" alt="实时会话图谱——浅色" /><p align="center"><sub>按主机 → 目录 → 会话组织的实时网格图谱，状态与互问一目了然</sub></p></td>
<td width="50%"><img src="docs/assets/screenshots/messages-light.png" alt="工作区与协作流——浅色" /><p align="center"><sub>多智能体对话、Peer 呼叫卡片与审批收件箱集中呈现</sub></p></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/screenshots/detail-light.png" alt="右侧检查器与工作区工具" /><p align="center"><sub>Git Diff 行内批注、上下文记忆与会话交接（Handoff）</sub></p></td>
<td width="50%"><img src="docs/assets/screenshots/graph-dark.png" alt="深色主题" /><p align="center"><sub>语义设计令牌驱动的浅/深色主题与自定义色板</sub></p></td>
</tr>
</table>

## 核心能力

- **本地多运行时发现**：内置 Claude Code、Codex CLI 与 Antigravity（AGY）扫描器，增量按字节偏移解析 JSONL transcript，自动聚合 24 小时活跃会话并支持按需检索导入历史归档。
- **统一工作台与 Git 审阅**：支持受管线程（直开目录 / Git Worktree / PR Checkout）与外部观测线程；提供行内 Diff 批注一键发送给智能体、全局审批收件箱、房间编排（Rooms）与 DAG 工作流（Workflows）。
- **MCP Peer Mesh（stdio + Streamable HTTP）**：提供 `list_peers`、`ask_peer`、`check_inbox`、`reply_peer`、`register_peer`、`read_mica_snapshot` 六个核心工具，支持同步等待或异步唤醒、自动/人工审批呼叫模式与执行锁保护。
- **Mica 外部终端桥接**：通过无 shell 的 CLI 控制通道支持新建/附加/右侧分屏/聚焦/关闭与只读终端快照，双向同步线程状态到终端标签徽标，并在非零退出时提供一键回传快照给智能体排障。
- **LAN / Tailscale 点对点联邦**：内置 Tailscale 探测与可选 `tailscale serve`、受 SSRF 护栏保护的对等节点探测，以及按节点 SSE 聚合（`remote::<node>::<id>`），无需中心服务器即可跨机协作。

## 🚀 快速开始

**环境要求**：Node.js 22 LTS · npm ≥ 9 · 构建 Tauri 桌面端需 Rust 工具链。

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci

# 启动桌面客户端（自动构建并复用/拉起本地 server，就绪后打开 Tauri v2 窗口）
npm run dev:desktop
```

开发端点：

| 端点         | 地址                         |
| ------------ | ---------------------------- |
| Web 工作空间 | <http://127.0.0.1:5173>      |
| API 服务器   | <http://127.0.0.1:9527>      |
| OpenAPI 文档 | <http://127.0.0.1:9527/docs> |
| Streamable HTTP MCP | <http://127.0.0.1:9527/mcp> |

> ⚠️ 不要同时运行 `npm run dev:web-stack` 与 `npm run dev:desktop`（两者共用端口与 SQLite 数据目录）。纯浏览器开发使用 `npm run dev:web-stack`；生产本地构建运行 `npm start`。跨机访问 HTTP / 联邦需显式传入 `-H 0.0.0.0`（默认仅绑定 `127.0.0.1`）。

## 🧭 架构

```mermaid
flowchart LR
    subgraph client["客户端"]
        desktop["Tauri v2 桌面壳<br/>apps/desktop-tauri"]
        web["React 工作空间<br/>apps/web · React Flow"]
    end
    subgraph server["apps/server · Fastify"]
        api["HTTP API + SSE + OpenAPI<br/>127.0.0.1:9527"]
        mcp["MCP (stdio & /mcp)"]
        cli["conflux CLI"]
        core["core（threads / discovery / mica / federation）"]
        db[("SQLite · WAL<br/>~/.muiltchat/conflux-v2.db")]
    end
    desktop --> web
    web --> api
    api --> core
    mcp --> core
    cli --> core
    core --> db
```

```text
apps/
  desktop-tauri/ Tauri v2 桌面壳（Rust）、托盘、外链边界与服务端打包
  server/        Fastify API、SQLite 核心、会话发现、Mica 桥接、联邦、MCP 与 CLI
  web/           Vite + React + Tailwind + React Flow 工作空间
packages/
  shared/        server 与 web 共用的 TypeScript 契约
scripts/         静态守卫（tokens / invariants / secrets）、E2E 与性能基准
```

## 🔌 MCP 与多运行时接入

### Claude Code（`.mcp.json`）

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

也可直接连接本地已运行服务的 Streamable HTTP 端点 `http://127.0.0.1:9527/mcp`（远端主机连接时通过 `X-Conflux-Mica-Pane-Id` 传递终端上下文，不会错误继承本机环境变量）。修改配置后请完全重启宿主。

### Codex CLI（`.codex/config.toml`）

```toml
[mcp_servers.conflux]
command = "npx"
args = ["tsx", "apps/server/src/index.ts", "mcp"]
startup_timeout_sec = 60
```

Windows 下如直接调用批处理可写 `command = "cmd"`、`args = ["/c", "npx", "tsx", "apps/server/src/index.ts", "mcp"]`。

### CLI 与 Hooks

```bash
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]   # 启动本地服务（自动开启本机发现）
npx tsx apps/server/src/index.ts status               # 查看服务与线程概览
npx tsx apps/server/src/index.ts hook install claude  # 安装原目录生命周期 hooks
npx tsx apps/server/src/index.ts hook check           # 核查 hooks 状态
npx tsx apps/server/src/index.ts project ls           # 列出已登记项目
npx tsx apps/server/src/index.ts thread ls            # 列出线程
npx tsx apps/server/src/index.ts workflow ls          # 管理多智能体 DAG 工作流
```

## 💾 数据目录与环境变量

默认数据目录为 `~/.muiltchat`，v2 数据库文件为 `conflux-v2.db`（SQLite WAL 模式，与旧版 `data.db` 物理隔离）。优先级：`--data-dir` → `CONFLUX_HOME` → 项目级 `.muiltchat`（`--scope project` + `CLAUDE_PROJECT_DIR`）→ `~/.muiltchat`。

常用环境变量：`CONFLUX_HOME`、`CONFLUX_HOST`（默认 `127.0.0.1`）、`CONFLUX_PORT`（默认 `9527`）。真实 API key 仅保存在本机配置中，切勿提交到仓库。

## ⌨️ 开发与验证

```bash
npm run build                        # 构建 shared → server → web
npm run dev:desktop                  # Tauri v2 桌面开发模式
npm run dev:web-stack                # 纯浏览器开发栈（server + Vite）
npm run package:desktop              # 打包当前平台 Tauri v2 安装包
npm test -w apps/server              # 服务端测试套件
npm run test:process-e2e -w apps/server  # 进程级 E2E（需串行运行）
npm test -w apps/web                 # Web 单元测试
npm run test:desktop                 # Tauri 打包与 Rust 测试
npm run lint                         # ESLint（含分层、stdout、无 shell 与 404 守卫）
npm run check:tokens                 # 设计令牌静态守卫（11px 地板、禁裸灰阶/阴影）
npm run check:invariants             # 仓库不变量守卫（禁注释 issue 号、禁临时产物遗留）
npm run check:secrets                # 敏感信息扫描
npm run ci:test                      # 完整 CI 本地等价验证
```

## 📡 HTTP API

默认绑定 `127.0.0.1:9527`，OpenAPI / Swagger UI 位于 [`/docs`](http://127.0.0.1:9527/docs)。核心路由：

`/healthz` · `/workspace/tree` · `/graph` · `/projects` · `/threads` · `/rooms` · `/workflows` · `/mesh/*` · `/mica/*` · `/federation/*` · `/mcp` · `/events` · `/settings` · `/runtimes/probe`

## 🤝 贡献与致谢

欢迎 Issue 与 PR，提交前请阅读 [贡献指南](CONTRIBUTING.md) 并确保本地构建、静态守卫与测试全绿。

Conflux 的多智能体工作区、行内 Diff 批注与原生终端集成理念受到以下开源项目与标准的启发（独立设计实现，无隶属关系）：
- [Orca](https://github.com/stablyai/orca) — 并行 Worktree 工作区与行内 Diff 批注审阅
- [Ghostty](https://github.com/ghostty-org/ghostty) — 原生性能与克制桌面体验
- [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) — 跨进程与跨主机智能体工具互通标准

## 📚 文档

| 文档                                | 内容                         |
| ----------------------------------- | ---------------------------- |
| [新机环境搭建](docs/SETUP.md)       | 从零配置开发环境清单（双语） |
| [迁移指南](docs/MIGRATION.md)       | 新旧命名/目录兼容与迁移步骤  |
| [故障排查](docs/TROUBLESHOOTING.md) | 端口、数据库、MCP、数据恢复  |
| [性能基线](docs/PERFORMANCE.md)     | 服务端与浏览器性能测量方法   |
| [贡献指南](CONTRIBUTING.md)         | 开发规范与 PR 流程           |
| [更新日志](CHANGELOG.md)            | 版本历史                     |
| [English README](docs/README.en.md) | English documentation        |

---

<div align="center">

**让每一个 AI 编程会话，汇入同一个工作空间。**

Conflux 使用 [MIT License](./LICENSE) 发布 · 界面截图由 [capture rig](scripts/capture/capture.mjs) 自动生成

</div>
