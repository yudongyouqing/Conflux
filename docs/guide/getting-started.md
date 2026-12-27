# 快速开始

Conflux 是一个本地优先的多智能体编程工作空间，将本机与跨机的 Claude Code、Codex CLI、Antigravity 等会话统一纳入同一张拓扑图和工作台。

## 环境要求

- **Node.js 22 LTS** 与 **npm ≥ 9**
- 构建或打包 Tauri v2 桌面端需要 [Rust 工具链](https://www.rust-lang.org/tools/install)
- 无需外部数据库、消息代理或云端控制平面，默认数据持久化在本地 SQLite WAL 中

::: tip Windows 路径提示
如果需要在本地打包桌面安装包，建议将仓库克隆到**不含空格**的路径（例如 `C:\dev\Conflux`），避免 `node-gyp` 重编原生模块时受空格影响。详见 [新机环境搭建](/SETUP)。
:::

## 安装与启动

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci

# 启动 Tauri v2 桌面端（自动构建并复用/拉起本地 server）
npm run dev:desktop
```

### 纯浏览器开发或本地生产模式

| 模式 | 启动命令 | 说明 |
| --- | --- | --- |
| Tauri v2 桌面端（开发） | `npm run dev:desktop` | 拉起原生桌面窗口与本地 server |
| 纯浏览器开发栈 | `npm run dev:web-stack` | 同时启动 Fastify API（9527）与 Vite 前端（5173） |
| 本地生产模式 | `npm start` | 构建并由 Fastify 直接托管 Web 产物（9527） |

::: warning 不要同时运行桌面端开发模式与浏览器开发栈
`npm run dev:desktop` 与 `npm run dev:web-stack` 共用 `5173`/`9527` 端口与本机 SQLite 数据目录，切换前请先停止另一进程。
:::

## 本地服务端点

| 端点 | 地址 |
| --- | --- |
| Web 工作空间（开发） | `http://127.0.0.1:5173` |
| HTTP API 服务器 | `http://127.0.0.1:9527` |
| 健康检查 | `http://127.0.0.1:9527/healthz` |
| OpenAPI / Swagger UI | `http://127.0.0.1:9527/docs` |
| Streamable HTTP MCP | `http://127.0.0.1:9527/mcp` |

## 数据目录与环境变量

数据目录解析优先级：`--data-dir` → `CONFLUX_HOME` → 项目级 `.muiltchat`（`--scope project` + `CLAUDE_PROJECT_DIR`）→ `~/.muiltchat`。数据库文件为 `conflux-v2.db`（SQLite WAL 模式）。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CONFLUX_HOME` | `~/.muiltchat` | 数据与 SQLite 目录 |
| `CONFLUX_HOST` | `127.0.0.1` | HTTP 监听地址（跨机接入需设为 `0.0.0.0`） |
| `CONFLUX_PORT` | `9527` | HTTP / SSE / `/mcp` 端口 |
| `CONFLUX_NODE_BIN` | 自动探测 | 显式指定桌面端启动后端的 Node.js ≥ 22 可执行路径（优先级：显式指定 → 内嵌便携 `resources/node/` → `PATH`） |
| `CONFLUX_BUNDLE_NODE` | `0` | 设为 `1`（或传 `--bundle-node`）在 `stage:server` 时将当前 Node 二进制打入 `resources/node/`，执行 `npm run package:desktop` 时自动并入 Tauri 安装包配置 |

::: info 从旧版 `muiltchat` 升级？
v0.3.0 起已移除旧版 `muiltchat` CLI 与 `MUILTCHAT_*` 环境变量，但默认数据目录仍兼容 `~/.muiltchat`。完整迁移步骤请参见 [迁移指南](/MIGRATION)。
:::

## 桌面端自动更新

从 [GitHub Releases](https://github.com/yudongyouqing/Conflux/releases) 安装的 Tauri v2 桌面端内置基于 Minisign 签名的稳定版自动更新（`latest.json`）：

- 启动 5 秒后自动静默检查新版本，有更新时在侧边栏展示可关闭的角标提示；
- 前往 **设置 → 软件更新** 可查看当前版本与更新说明、手动检查更新、跳过指定版本，或一键下载并在自动停止本地后台服务后重启安装。

## 下一步

- 了解 [核心能力与架构](/guide/architecture)
- 探索 [插件系统与原生 SDK 能力](/guide/plugins-and-sdk)
- 配置 [MCP 与 CLI 接入](/guide/mcp-and-cli) 让智能体之间互相呼叫与委派任务
- 启用 [多机联邦与 Mica 桥接](/guide/federation-and-mica)
