# 故障排查 / Troubleshooting

本文按“现象 → 检查 → 处理”记录常见问题。Conflux 默认只绑定本机回环地址，不会把本地 API 暴露到局域网。

## 中文

### 页面打不开

先确认使用的是与启动命令匹配的地址：

| 启动方式 | 工作空间 | API 健康检查 |
| --- | --- | --- |
| `npm run dev:desktop` | Tauri v2 桌面窗口 | `http://127.0.0.1:9527/healthz` |
| `npm run dev:web-stack` | `http://127.0.0.1:5173/` | `http://127.0.0.1:9527/healthz` |
| `npm start` | `http://127.0.0.1:9527/` | `http://127.0.0.1:9527/healthz` |

浏览器开发模式下，`5173` 是 Vite 页面端口，`9527` 是 API 端口。看到 `VITE ready` 只说明 Vite 已启动；看到 `http server listening` 只说明 API 已监听。可以分别检查：

```powershell
(Invoke-WebRequest http://127.0.0.1:5173/ -UseBasicParsing).StatusCode
(Invoke-WebRequest http://127.0.0.1:9527/healthz -UseBasicParsing).Content
```

预期第二条返回包含 `{"ok":true}`。如果 `localhost` 无法打开，优先使用 `127.0.0.1`，避免本机 IPv4/IPv6 解析差异。

不要同时运行 `npm run dev:desktop` 和 `npm run dev:web-stack`，它们会竞争 `5173`、`9527` 和同一个 SQLite 数据目录。停止当前开发命令后再切换入口。

### 桌面壳状态与 MCP 会话在线

桌面端已迁移到 Tauri v2（原 Electron 壳已退役，随之移除 Main/Renderer 私有 ping/pong 的 UI 响应检测）。Tauri 桌面实例的职责是：发现或拉起本地 server 子进程、等待健康检查通过后加载窗口、退出时回收自己拉起的子进程。

这套生命周期只描述桌面壳，不写入会话数据库，也不改变 Agent 会话状态。本地服务健康检查以 `http://127.0.0.1:9527/healthz` 为准；健康检查失败时桌面实例会给出启动错误提示，但不会回收 MCP 会话。

MCP 会话显示为 `connected` 或“在线”，才表示 MCP stdio 连接仍在通过 lease 续租。PID 探测、终端窗口可见性和窗口聚焦只用于辅助查找进程与 Resume，不能作为 Agent 会话存活的依据。遇到状态不一致时，先分别检查桌面/服务日志、本地服务健康端点和 MCP 宿主连接。

### Tailscale 联邦连不上排查清单

按顺序排查：

1. **监听地址**：默认只绑 `127.0.0.1`，Tailnet 对端连不进来。需要跨机时以 `CONFLUX_HOST=0.0.0.0 conflux serve`（或 `conflux serve -H 0.0.0.0`）启动，端口默认 9527，并确认系统防火墙放行。
2. **探测与密钥**：设置页「Tailscale 与多机联邦」的节点行点「测试」——`37ms · 版本` 即通；`密钥不符` 表示两端 `federation_secret` 不一致（密钥仅可打印 ASCII，两端留空表示不校验）；`失败` 表示网络不可达或目标不是本机/内网/Tailscale 地址（公网目标会被直接拒绝，防 SSRF）。
3. **macOS App Store 版 Tailscale**：CLI 不在 PATH。检测按候选路径依次尝试 `/Applications/Tailscale.app/Contents/MacOS/Tailscale` → Homebrew → `/usr/local/bin` → PATH；`tailscale serve` 同样走这套候选，无需手工指定路径。
4. **浏览器跨机访问**：经 `<machine>.<tailnet>.ts.net` 访问 Web 时，多级 MagicDNS 域名已在 CORS 信任列表；仍被拒时确认访问的域名确实以 `.ts.net` 结尾且带正确的端口。
5. **远程会话的「异常」表现多为预期**：对端断线期间其线程显示「远程节点连接中断/重连中，屏幕已保护性锁定」，恢复后自动同步；远程线程的右侧 Git/文件/终端/预览面板只显示跨机说明卡片与 SSH 命令（这些操作都在来源机器上执行），不是本机故障。

### Mica 桥接排查

- Conflux 对 Mica 全程优雅降级：CLI 缺失或未运行时，工作台内嵌 Shell 不受影响；`mica` 不在 PATH 时在设置中配置 `mica_path` 后重试。
- pane 绑定：`MICA_PANE_ID` 只经 hook / stdio MCP 注入，或 Streamable HTTP MCP 的 `X-Conflux-Mica-Pane-Id` 请求头生效（远程主机不继承本机 env，防跨机冒用）；pane 关闭时绑定自动清理；未装 Hook 的会话由 `pane-matcher.ts` 按标题/cwd/空闲度匹配归属，匹配不到是正常降级。
- 快照只读：`read_mica_snapshot` 无副作用；命令非零退出时提示条可一键把快照发给当前 Agent 排查。

### 端口已被占用

启动失败时如果看到 `PORT_IN_USE`，先查看占用者：

```powershell
Get-NetTCPConnection -LocalPort 5173,9527 -State Listen -ErrorAction SilentlyContinue |
  Select-Object LocalAddress,LocalPort,OwningProcess
Get-Process -Id <PID>
```

如果占用者是本次启动遗留的 Conflux 桌面（Tauri 壳或其 server 子进程），关闭它后重试。不要在没有确认进程归属时结束进程，也不要连接一个未知服务；Conflux 会拒绝接管非本应用的监听端口。

### 数据库被锁定

`DATA_LOCKED` / `SQLITE_BUSY` / `SQLITE_LOCKED` 通常表示另一个 Conflux、旧的 `muiltchat` 服务或备份程序正在使用数据库。关闭重复实例，等待文件操作结束后重试。不要删除 `data.db-wal` 或 `data.db-shm`，它们可能包含尚未合并的数据。

默认数据目录是：

```text
Windows: %USERPROFILE%\.muiltchat
macOS/Linux: ~/.muiltchat
```

检查当前目录：

```powershell
npx tsx apps/server/src/index.ts path
```

### 数据库损坏

`DATA_CORRUPT` 表示 SQLite 报告数据库损坏或不是有效数据库。先停止所有 Conflux 进程，再完整备份数据目录，包括 `data.db`、`data.db-wal`、`data.db-shm` 和配置文件。不要覆盖原目录。

如果服务仍能启动，先导出可读取的数据：

```powershell
npx tsx apps/server/src/index.ts data export --output .\conflux-backup.json
```

恢复时使用一份新的数据目录和事务导入：

```powershell
npx tsx apps/server/src/index.ts --data-dir .\conflux-recovered data import --file .\conflux-backup.json --conflict copy
```

导入失败会回滚当前事务。原目录和迁移源目录始终保留，确认恢复结果后再处理备份。

### MCP 中看不到当前会话

检查项目 `.mcp.json` 中是否只有一个 Conflux server。新配置使用 `conflux` key；旧项目可以继续使用 `muiltchat` key，但不要同时保留两个 key，否则会启动两份 MCP server，产生重复会话。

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

Codex CLI 不读取 `.mcp.json`；其项目级挂载使用仓库根目录的 `.codex/config.toml`（`[mcp_servers.conflux]`，仅 trusted 项目生效），格式见 README「Codex CLI」一节。

另注：Codex CLI 0.147–0.154 存在 MCP 工具目录回归（上游 [#37567](https://github.com/openai/codex/issues/37567)、[#23839](https://github.com/openai/codex/issues/23839)）：服务器能连接、握手和响应 `tools/list`，但内部日志出现 `omitting pending optional MCP server`，模型请求里始终没有 MCP 工具（内置 `functions__*` 工具正常）。诊断入口：`~/.codex/logs_2.sqlite` 的 `logs` 表（`target LIKE 'codex_mcp%'`），以及用本地 HTTP sink 抓 `model_providers.custom.base_url` 的请求体核对 `additional_tools`/`tools`。此为 codex 侧问题，与 Conflux 挂载配置无关；可降级到 0.146.0 验证或等待上游修复。

修改配置后必须完全退出并重新启动 MCP 宿主（例如 Claude Code 或其他客户端），仅刷新网页不会重新建立 stdio 连接。确认使用的是当前仓库路径，并检查宿主的 stderr 日志；MCP 的 stdout 只应包含 JSON-RPC 数据。

Conflux 中 MCP 会话显示为“在线”，表示对应的 MCP stdio 连接仍在续租租约；这不代表终端窗口当前可见或处于焦点，也不代表 Codex 或 Claude CLI 进程仍然存在。反过来，即使 Codex 或 Claude CLI 进程仍存在，也不能单独证明当前会话仍连接。关闭终端窗口后，如果 UI 短时间内仍显示“在线”，等待下一次服务 `liveness` 扫描。正常 `stdin` 断开仍会立即回收会话；强制结束宿主或 CLI 进程、以及断电时，服务无法收到正常断开信号，会在租约 TTL（Time to Live）内回收会话。

手动验证功能分支前，先关闭主工作树遗留的旧 server 和 MCP 宿主/连接，再启动当前工作树。否则 `dist/` 文件或 SQLite 数据库可能来自错误工作树，导致验证结果反映了错误的代码或数据。

### Windows 桌面包缺少 better-sqlite3 native 模块

如果 `npm run package:desktop:dir` 输出 `Attempting to build a module with a space in the path`，请将仓库放到不含空格的路径（例如 `C:\src\Conflux`），并确认已安装 Visual Studio C++ Build Tools。node-gyp 在带空格的 Windows 工作路径下无法可靠构建 native 模块。

打包完成后运行 `npm run verify:desktop-package` 检查目录包中的 SQLite native 模块及服务资源。本机路径或工具链不满足时，使用 GitHub Actions Windows runner 验证；其工作路径不含空格。

### Provider 或 API key 未配置

内部智能体需要在启动服务前设置对应环境变量：

```powershell
$env:OPENAI_API_KEY = "<your-openai-key>"
# 或：$env:ANTHROPIC_API_KEY = "<your-anthropic-key>"
npm run dev:server
```

设置页和 `/settings` 只报告是否已配置，不会回显完整 key。不要把真实 key 写入仓库、Issue、日志或导出文件。

### 迁移旧版 muiltchat 数据

Conflux 默认继续读取 `~/.muiltchat`，不会在普通启动时自动移动或删除旧目录。需要新目录时，先停止服务，再显式执行：

```powershell
npx tsx apps/server/src/index.ts migrate --from "$env:USERPROFILE\.muiltchat" --to "$env:USERPROFILE\.conflux"
npx tsx apps/server/src/index.ts migrate --status --to "$env:USERPROFILE\.conflux"
```

迁移只复制文件，源目录保持不变；成功后目标目录会写入 `.conflux-migration.json`。目标有冲突时命令会停止，不会覆盖现有文件。

## English

### The page does not open

Use the endpoint that matches the command you started:

| Mode | Workspace | API health check |
| --- | --- | --- |
| `npm run dev:desktop` | Tauri v2 desktop window | `http://127.0.0.1:9527/healthz` |
| `npm run dev:web-stack` | `http://127.0.0.1:5173/` | `http://127.0.0.1:9527/healthz` |
| `npm start` | `http://127.0.0.1:9527/` | `http://127.0.0.1:9527/healthz` |

In browser development mode, `5173` serves Vite and `9527` serves the API. `VITE ready` confirms only the Vite process; `http server listening` confirms only the API. Check both endpoints with the PowerShell commands above. Prefer `127.0.0.1` when `localhost` resolves unexpectedly.

Do not run `npm run dev:desktop` and `npm run dev:web-stack` at the same time. They share ports and the SQLite data directory.

### Desktop shell health and MCP session liveness

The desktop app now runs on Tauri v2 (the old Electron shell is retired, and with it the private Main-to-Renderer ping/pong UI responsiveness check). The Tauri desktop instance is responsible for discovering or launching the local server child process, loading the window once the health checks pass, and reclaiming only the children it spawned on exit.

This lifecycle describes only the desktop shell. It is not written to the session database and does not change Agent session state. Local service health is measured against `http://127.0.0.1:9527/healthz`; on failure the desktop instance surfaces a startup error but never reclaims MCP sessions.

An MCP session is live only while the MCP stdio connection is shown as `connected` or `online` and continues renewing its lease. PID detection, terminal visibility, and window focus are only helpers for locating a process and handling Resume; they are not proof that an Agent session is alive. When states disagree, check the desktop/service logs, the local service health endpoints, and the MCP host connection separately.

### Tailscale federation connectivity checklist

Work through these in order:

1. **Bind address**: the server binds `127.0.0.1` by default, so Tailnet peers cannot reach it. For cross-machine use start with `CONFLUX_HOST=0.0.0.0 conflux serve` (or `conflux serve -H 0.0.0.0`); the default port is 9527 and the local firewall must allow it.
2. **Probe & secret**: in Settings → "Tailscale 与多机联邦", press 测试 on a node row — `37ms · version` means healthy; `密钥不符` means the two ends disagree on `federation_secret` (printable ASCII only; blank on both ends disables checking); `失败` means unreachable, or the target is not a loopback/LAN/Tailnet address (public targets are rejected outright as an SSRF guard).
3. **macOS App Store Tailscale**: the CLI is not on PATH. Detection tries `/Applications/Tailscale.app/Contents/MacOS/Tailscale` → Homebrew → `/usr/local/bin` → PATH in order; `tailscale serve` uses the same candidate chain, no manual path needed.
4. **Browser cross-machine access**: multi-level `<machine>.<tailnet>.ts.net` MagicDNS origins are on the CORS allow-list; if still blocked, confirm the hostname really ends with `.ts.net` and carries the right port.
5. **"Broken" remote views are usually by design**: while a peer is offline its threads show the protective "远程节点连接中断/重连中" lock and resync on reconnect; the right-hand Git/Files/Terminal/Preview panes for federated threads show a cross-machine card with an SSH command (those operations run on the origin machine) — not a local fault.

### Mica bridge troubleshooting

- Mica degrades gracefully end to end: a missing or non-running CLI never affects the embedded shell; configure `mica_path` in Settings when `mica` is not on PATH.
- Pane binding: `MICA_PANE_ID` only takes effect via hooks / stdio MCP injection or the `X-Conflux-Mica-Pane-Id` header on Streamable HTTP MCP (remote hosts never inherit local env); bindings clear automatically when the pane closes; hook-free sessions are matched by `pane-matcher.ts` using title/cwd/idle heuristics — no match is a normal degradation, not an error.
- Snapshots are read-only: `read_mica_snapshot` has no side effects; the non-zero-exit alert can send the snapshot to the current agent in one click.

### A port is already in use

For `PORT_IN_USE`, inspect the listener with the PowerShell commands above. Stop the process only after confirming that it belongs to the current Conflux desktop run (the Tauri shell or its server child). Conflux does not attach to an unknown service on `5173` or `9527`.

### The database is locked or corrupt

`DATA_LOCKED`, `SQLITE_BUSY`, or `SQLITE_LOCKED` usually means that another Conflux/muiltchat process or a backup tool has the database open. Close the duplicate process and retry. Keep `data.db-wal` and `data.db-shm` alongside `data.db`.

For `DATA_CORRUPT`, stop Conflux, make a complete copy of the data directory, and never overwrite the original. If the service can still start, export readable data and import it into a new directory using `--conflict copy`. Failed imports roll back as one transaction.

The default data directory is `%USERPROFILE%\.muiltchat` on Windows and `~/.muiltchat` on macOS/Linux. `npx tsx apps/server/src/index.ts path` prints the active directory.

### The current MCP session is missing

Keep exactly one Conflux server entry in the project `.mcp.json`. New projects should use the `conflux` key; older projects may keep the single `muiltchat` key. Fully exit and restart the MCP host after changing the file. Reloading the web page does not recreate a stdio connection.

Codex CLI does not read `.mcp.json`. Its project-scope mount is the repo-root `.codex/config.toml` with a `[mcp_servers.conflux]` table (trusted projects only); see the "Codex CLI" section in the README for the contents.

Note: Codex CLI 0.147–0.154 has an MCP tool-catalog regression (upstream [#37567](https://github.com/openai/codex/issues/37567), [#23839](https://github.com/openai/codex/issues/23839)): servers connect, complete the handshake, and answer `tools/list`, but internal logs show `omitting pending optional MCP server` and the model request never includes MCP tools (built-in `functions__*` tools still appear). Diagnostics: the `logs` table in `~/.codex/logs_2.sqlite` (`target LIKE 'codex_mcp%'`), or capture the request body by pointing `model_providers.custom.base_url` at a local HTTP sink and inspecting `additional_tools`/`tools`. This is a Codex-side issue unrelated to the Conflux mount; downgrade to 0.146.0 to confirm or wait for an upstream fix.

When Conflux shows an MCP session as `online`, the MCP stdio connection is still renewing its lease. This does not mean that the terminal window is visible or focused, and it does not mean that the Codex or Claude CLI process still exists. Conversely, an existing Codex or Claude CLI process alone does not prove that the current session is still connected. If the UI still shows `online` briefly after the terminal window closes, wait for the next service `liveness` scan. A normal `stdin` disconnect still reclaims the session immediately; forced termination of the host or CLI process, or a power loss, cannot send a normal disconnect, so the session is reclaimed within the lease TTL.

Before manually verifying a feature branch, stop the old server and MCP host/connection from the main worktree, then start the current worktree. Otherwise the `dist/` files or SQLite database may come from the wrong worktree, so the verification may reflect the wrong code or data.

### Windows package is missing the better-sqlite3 native module

If `npm run package:desktop:dir` reports `Attempting to build a module with a space in the path`, move the checkout to a path without spaces (for example, `C:\src\Conflux`) and install Visual Studio C++ Build Tools. node-gyp cannot reliably build native modules from a Windows working path containing spaces.

After packaging, run `npm run verify:desktop-package` to check the SQLite native module and server resources in the unpacked app. Use the GitHub Actions Windows runner when the local path or toolchain is unsuitable; its workspace path contains no spaces.

### Provider keys and migration

Set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` before starting the server. The UI and `/settings` expose configuration state only. Never commit real keys or put them in logs or export files.

Conflux keeps reading `~/.muiltchat` by default. Explicit migration is reversible: it copies the source, preserves the source directory, and writes `.conflux-migration.json` in the destination. Existing destination files are never overwritten.

## 诊断信息 / Diagnostic information

When reporting an issue, include the command, platform, Node.js version, the endpoint used, and the stable error code. Redact API keys, bearer tokens, private keys, database contents, and personal paths before sharing logs.

报告问题时，请附上启动命令、操作系统、Node.js 版本、访问的地址和稳定错误码；分享日志前请删除 API key、Bearer token、私钥、数据库内容和个人路径。
