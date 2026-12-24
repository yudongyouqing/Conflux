# MCP 与 CLI 接入

Conflux 通过统一的 **MCP Peer Mesh**（同时支持 `stdio` 与 Streamable HTTP `/mcp`）让运行在不同终端或不同机器上的 AI 编程会话互相发现、提问、委派子任务，并共享 `ToolRegistry` 中动态暴露的插件工具。

## 接入 Claude Code（`.mcp.json`）

在仓库根目录或用户配置中添加：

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

也可以直接连接到本地服务的 Streamable HTTP 端点：

```text
http://127.0.0.1:9527/mcp
```

::: tip 远端与 Mica 窗格上下文
通过 Streamable HTTP 连接的远端客户端可通过请求头 `X-Conflux-Mica-Pane-Id` 显式透传终端窗格上下文，服务端不会继承本机环境变量，防止跨机冒用。
:::

## 接入 Codex CLI（`.codex/config.toml`）

```toml
[mcp_servers.conflux]
command = "npx"
args = ["tsx", "apps/server/src/index.ts", "mcp"]
startup_timeout_sec = 60
```

::: info Windows 批处理兼容
在 Windows 上如果宿主需要通过批处理调用 `npx`，可将 `command` 设为 `"cmd"`、`args` 设为 `["/c", "npx", "tsx", "apps/server/src/index.ts", "mcp"]`。修改 MCP 配置后请**完全重启** MCP 宿主。
:::

## MCP 核心工具一览（9 个内置工具 + 动态插件工具）

### 同伴协作与终端快照

| 工具 | 作用 |
| --- | --- |
| `list_peers` | 列出本机及联邦节点的在线会话（含 `mica_pane_id` 与存活状态） |
| `ask_peer` | 向其他在线会话发起提问，支持附带代码/Diff 与同步等待回复 |
| `check_inbox` | 拉取当前会话待处理的同伴提问 |
| `reply_peer` | 回复指定同伴提问并结束通话 |
| `register_peer` | 显式登记当前会话元数据（名称、工作目录、运行时、接听策略 `auto` / `ask` / `dnd`） |
| `read_mica_snapshot` | 只读拉取指定会话绑定 Mica 终端窗格的纯文本快照 |

### 多智能体任务委派

| 工具 | 作用 |
| --- | --- |
| `delegate_task` | 向受管工作线程（`claude` / `codex` / `antigravity` / `acp`）委派编码或 `read_only` 审计任务，可选开启隔离 Git Worktree（`use_worktree: true`）或复用 `thread_id` 增量返工，内置禁止 commit/push 护栏；委派最多嵌套 2 层（`remote_node_id` 跨节点委派仅根会话可发起），超限返回 429 |
| `get_delegation_result` | 查询委派任务的实时状态、最终回复、修改文件清单、Diff 统计、Unified Diff 及只读违规报告 |
| `cancel_delegation` | 中止正在执行的委派任务（绝不删除文件或回滚工作树，保留审阅所有权） |

### 动态 `ToolRegistry` 工具镜像（`conflux_tool__*`）

所有在统一工具网关 `ToolRegistry` 中**已启用**且开启 `expose_to_mcp` 的内置工具与可执行插件工具，都会自动以 `conflux_tool__<namespace>__<tool>`（如 `conflux_tool__github__list_prs`）镜像注册到 MCP Server；策略或插件变更时实时推送 MCP `sendToolListChanged` 通知，每次调用均受 `ToolRegistry` 三级风险审批与审计日志约束。详见 [插件与原生 SDK 指南](/guide/plugins-and-sdk)。

## 常用 CLI 命令

```bash
# 启动本地服务并开启本地会话发现（跨机访问请加 -H 0.0.0.0）
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]

# 查看本机 CLI 探测、项目与活跃线程概览
npx tsx apps/server/src/index.ts status

# 安装原目录生命周期 hooks（支持 claude | codex | agy）
npx tsx apps/server/src/index.ts hook install claude
npx tsx apps/server/src/index.ts hook install codex
npx tsx apps/server/src/index.ts hook install agy

# 上报心跳并检查挂起的同伴来电
npx tsx apps/server/src/index.ts hook check

# 项目、线程、上下文移交与多智能体工作流管理
npx tsx apps/server/src/index.ts project ls
npx tsx apps/server/src/index.ts project add <path> [-n <name>]
npx tsx apps/server/src/index.ts thread ls
npx tsx apps/server/src/index.ts handoff <fromThread> <toThread> [-p <prompt>]
npx tsx apps/server/src/index.ts workflow ls
npx tsx apps/server/src/index.ts workflow run <workflowId> [-i <input>]
```

## 常用本地验证命令

```bash
npm run build                            # 构建 packages/shared → packages/plugin-sdk → apps/server → apps/web
npm test -w apps/server                  # 服务端单元测试
npm run test:process-e2e -w apps/server  # 进程级 E2E（请串行运行）
npm test -w apps/web                     # Web 单元测试
npm run test:desktop                     # Tauri 打包与 Rust 测试
npm run lint                             # ESLint 静态守卫
npm run check:tokens                     # 设计令牌守卫
npm run check:invariants                 # 仓库不变量守卫
npm run check:secrets                    # 敏感信息扫描
```
