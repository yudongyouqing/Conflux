# 插件系统与原生 SDK 能力

Conflux 提供两套互补的扩展与运行时基础设施：

1. **插件系统、Extension Host 与统一工具网关（`ToolRegistry`）**：通过零依赖的 `@conflux/plugin-sdk` 扩展主题、工具、命令、视图与事件钩子，并以工作区信任审批、进程级隔离与三级风险审批协同约束风险。
2. **原生 SDK 全能力对齐**：在统一的 `RuntimeAdapter` 契约下，深度对接 Claude Agent SDK、Codex app-server 与 Antigravity ACP（`agy acp`）。

---

## 插件系统与 `@conflux/plugin-sdk`

### 多作用域发现与优先级

Conflux 自动扫描三个作用域的 `conflux-plugin.json` 清单文件：

| 作用域 | 路径 | 默认信任策略 | 说明 |
| --- | --- | --- | --- |
| `builtin` | 随服务端打包的内置插件（如 `conflux.github` 与内置主题） | 预信任 | 保留 ID，禁止被全局或项目插件遮蔽 |
| `global` | `~/.muiltchat/plugins/<plugin>/` | 预信任 | 用户级主题与工具插件 |
| `project` | `<project>/.conflux/plugins/<plugin>/` | **默认未信任** | 可执行插件必须经用户在 Plugins Manager 显式授予 Workspace Trust 后方可激活 |

### 插件贡献点（Contributions）

- **UI 主题插件与工作区皮肤（声明式 / CSS）**：通过语义色板变量、受检 CSS（加载前剥离注释、解码转义并拦截 `@import` 与远程 `url()` / `image-set()`）及稳定的 `.cfx-skin-*` 表面钩子（`.cfx-skin-msg-user`、`.cfx-skin-msg-assistant`、`.cfx-skin-composer`、`.cfx-skin-sidebar`、`.cfx-skin-header` 等）重绘界面而不改动布局格局；「设置 → 外观」支持内置皮肤预设与本地图片/视频背景（HTTP Range 流式托管、失焦自动暂停与静态省电）。
- **可执行插件工具（`contributes.tools`）**：由独立 Node.js Extension Host 子进程（`child_process.fork`、`shell: false`、双向 JSON-RPC 2.0）承载，自动注册进 `ToolRegistry` 并可动态镜像到 MCP Server（`conflux_tool__*`）。
- **插件斜杠命令（`contributes.commands`）**：集成到输入框原生 `/` 自动补全与命令面板（如内置 GitHub 插件提供的 `/github-pr`）。
- **轻量视图（`contributes.views`）**：支持零 JS 声明式视图模型与 Shadow DOM Web Component 视图，可挂载在 `plugins-panel` 或 `right-inspector`。
- **只读事件钩子（`contributes.hooks.events`）**：按白名单订阅 `thread.updated`、`workflow.run.created`、`workflow.run.updated`、`workflow.step.updated`、`tool.executed`、`plugin.updated`，非阻塞投递且错误隔离。

### 编写可执行插件（示例）

```ts
import { definePlugin } from "@conflux/plugin-sdk";

export default definePlugin({
  id: "acme.issue-helper",
  name: "Issue Helper",
  version: "1.0.0",
  permissions: ["network:https://api.example.com", "secrets:read"],
  tools: [
    {
      name: "acme.list_issues",
      title: "List Issues",
      description: "Fetch open issues from the configured API.",
      riskLevel: "read",
      exposeToMcp: true,
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
        additionalProperties: false,
      },
      async handler(input, ctx) {
        const token = await ctx.secrets.get("apiToken");
        const res = await ctx.http.fetch("https://api.example.com/issues", {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        return { output: JSON.parse(res.bodyText) };
      },
    },
  ],
});
```

### 安全与信任边界

- **工作区信任是真正的安全边界**：项目级可执行插件默认不信任，也不会运行。首次点击「信任并启用」时会弹出披露弹窗，完整列出其声明的权限（含 `network:` URL 前缀与 `secrets:read`）、可回退读取的环境变量名、贡献的工具与风险等级、以及自定义界面脚本；确认后插件代码才会在本机运行。
- **进程隔离不等于沙箱**：每个可执行插件运行在独立的 Node.js 子进程中，用于崩溃隔离、环境变量净化与密钥/网络访问中介，但这不是操作系统级沙箱——受信任的插件代码会以你当前用户的权限运行。
- **Web Component 界面脚本**：Shadow DOM 只隔离样式，不隔离脚本；插件的 `uiFile` 脚本会加载进 Conflux 窗口并与页面同源，可完整访问当前窗口，因此在信任审批中被单独披露。
- **环境变量净化**：子进程仅继承 `PATH`、`HOME`、`TMP` 等最小系统白名单，宿主机上的 `ANTHROPIC_API_KEY`、`GITHUB_TOKEN` 等凭据绝不透传；插件密钥只能通过 `ctx.secrets.get` 按 manifest 声明读取（以 AES-256-GCM 加密存储于 SQLite，密钥文件权限 `0600`）。
- **网络权限与 SSRF 防护**：`ctx.http.fetch` 强制校验 manifest 声明的 `network:<origin-prefix>`，拦截回环/链路本地/元数据地址与越权重定向。
- **内置参考实现**：Conflux 自带 `conflux.github` 可执行插件，提供 `github.list_prs`（`read`）、`github.comment_pr`（`write`，触发三级审批）、`/github-pr` 命令与 PR 视图。

---

## 统一工具网关（`ToolRegistry`）

所有内置工作区工具与插件工具都通过 `ToolRegistry` 统一治理：

| 风险级别 | 默认审批行为 | 审批决策选项 |
| --- | --- | --- |
| `read` | 自动放行 | — |
| `write` | 挂起等待人工审批 | `allow_once` / `allow_session` / `allow_always` / `deny` |
| `destructive` | 强制逐次确认（不可永久豁免） | `allow_once` / `deny` |

- **统一调用方**：支持 `mcp`、`workflow`（DAG 工具节点）、`ui`、`command` 与 `plugin` 五类调用来源。
- **审计与体积上限**：每次调用记录输入/输出摘要、耗时与审批状态，输出载荷硬上限 64 KB。
- **MCP 动态同步**：启用 `expose_to_mcp` 后自动以 `conflux_tool__<sanitized_name>` 暴露到 MCP Server，并在启用/禁用或策略修改时推送 `sendToolListChanged`。

---

## 原生 SDK 能力对齐矩阵

Conflux 在 `apps/server/src/core/managed/` 下统一封装了三大原生协议适配器（均复用本机已登录 CLI 凭据）：

| 能力领域 | Claude Agent SDK (`claude`) | Codex app-server (`codex`) | Antigravity ACP (`antigravity` / `acp`) |
| --- | :---: | :---: | :---: |
| 实时模型发现、调优与切换 | ✅ 发现 + 热切换 + Output Styles + Fast Mode + Effort + 思考预算 + 1M Beta | ✅ `model/list` + 轮次内模型/推理强度热切 + 实验特性与原生配置 | ✅ 发现 + 会话内热切换 |
| 权限 / 执行模式与安全审查 | ✅ 启动/运行期 `permissionMode` + 工具白/黑名单 + 只读协议禁写 + `onUserDialog` | ✅ 启动/轮次内 `approvalPolicy` + 权限预设 + **Guardian 一键放行** | ✅ `setMode` |
| 正在执行时插话引导（Steer） | ✅ `steerTurn` | ✅ `steerTurn` | ✅ `steerTurn` |
| 后台任务与子智能体追踪 | ✅ 停止 / 切后台 / 子代理实时文本摘要 / 子代理 transcript | — | ✅ `--agent` |
| MCP 管理、资源与 OAuth | ✅ 状态 / 重连 / 启停 / 动态替换 / 权限模式 / 资源读取 | ✅ 状态 / 重连 / **OAuth 登录** / 资源读取 / **直接调用工具 (`mcpServer/tool/call`)** | ✅ 优先挂载 Streamable HTTP MCP（自动降级 stdio） |
| MCP Elicitation 交互表单 | ✅ 原生表单 / URL 卡片 + 完成事件 | ✅ 原生表单卡片 + OAuth 完成事件 | — |
| 原生会话操作与懒加载回放 | ✅ 离线/在线 rename · tag · archive · fork · 文件回滚 · 官方历史读取兜底 | ✅ rename · archive · delete · fork · 对话回退 · 原生 Shell · **懒加载分页 turns/items** | ✅ `session/new` · `session/load` · `session/fork` · `session/close` · `session/list` |
| 账号、内置登录与速率限制 | ✅ 上下文用量 + 账号 + 速率限制 + `localSettings`/`userSettings` 持久化 | ✅ 上下文用量 + 账号 + 速率限制 + **内置 OAuth/设备码登录与登出** | ✅ `usage_update` / `turnUsage` + `_meta.antigravity` + **内置认证/登出** |
| 原生代码审查与实时 Diff | ✅ 审查工作流 + 语义着色实时 Diff | ✅ 原生 `review/start` + 语义着色实时 Diff | ✅ `plan` |
| 护栏、多目录、沙箱与结构化输出 | ✅ 预算/轮次/任务 Token 预算/回退模型 + 多目录 + 沙箱 + JSON Schema + 空闲预热 | ✅ 沙箱（含 `writableRoots` 多目录 + **Windows 沙箱就绪检测/初始化**）+ `outputSchema` | ✅ `--agent` + **动态增删附加目录** + `--sandbox` + **`@file` 原生 `embeddedContext`** |
| 本地技能、插件与 `/` 补全 | ✅ 热重载技能 + 会话插件/技能白名单 + `commands_changed` `/` 补全 | ✅ **原生 `skills/list` 启停与技能输入块** + **Codex 插件/应用管理** + `hooks/list` | ✅ Skill Manager + ACP `available_commands_update` `/` 补全 |

::: tip 优雅降级原则
对于某一运行时暂未提供的原生能力，Conflux 会在 UI 与接口层自动按能力矩阵隐藏或降级提示，不会阻塞核心会话与工作台功能。
:::
