# MCP 与 CLI 接入

Conflux 通过统一的 **MCP Peer Mesh**（同时支持 `stdio` 与 Streamable HTTP `/mcp`）让运行在不同终端或不同机器上的 AI 编程会话互相发现、提问与回复。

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

## MCP 核心工具一览

| 工具 | 作用 |
| --- | --- |
| `list_peers` | 列出本机及联邦节点的在线会话（含 `mica_pane_id` 与存活状态） |
| `ask_peer` | 向其他在线会话发起提问，支持附带代码/Diff 与同步等待回复 |
| `check_inbox` | 拉取当前会话待处理的同伴提问 |
| `reply_peer` | 回复指定同伴提问并结束通话 |
| `register_peer` | 显式登记当前会话元数据（名称、工作目录、运行时） |
| `read_mica_snapshot` | 只读拉取指定会话绑定 Mica 终端窗格的纯文本快照 |

## 常用 CLI 命令

```bash
# 启动本地服务并开启本地会话发现（跨机访问请加 -H 0.0.0.0）
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]

# 查看服务、节点与线程概览
npx tsx apps/server/src/index.ts status

# 安装并检查 Claude Code 原目录生命周期 hooks
npx tsx apps/server/src/index.ts hook install claude
npx tsx apps/server/src/index.ts hook check

# 项目、线程与多智能体工作流管理
npx tsx apps/server/src/index.ts project ls
npx tsx apps/server/src/index.ts thread ls
npx tsx apps/server/src/index.ts workflow ls

# 查看当前解析到的数据目录
npx tsx apps/server/src/index.ts path
```

## 常用本地验证命令

```bash
npm run build                            # 构建 shared → server → web
npm test -w apps/server                  # 服务端单元测试
npm run test:process-e2e -w apps/server  # 进程级 E2E（请串行运行）
npm test -w apps/web                     # Web 单元测试
npm run test:desktop                     # Tauri 打包与 Rust 测试
npm run lint                             # ESLint 静态守卫
npm run check:tokens                     # 设计令牌守卫
npm run check:invariants                 # 仓库不变量守卫
npm run check:secrets                    # 敏感信息扫描
```
