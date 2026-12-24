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

桌面端已迁移到 Tauri v2（`apps/desktop-tauri`）。Tauri 桌面实例的职责是：发现或拉起本地 server 子进程（复用已监听端口前先经 `/healthz` 校验确是 Conflux；其他程序占用的端口会被跳过，`CONFLUX_PORT` 指定的端口被占用且不是 Conflux 时启动报错）、等待健康检查通过后加载窗口、退出时回收自己拉起的子进程。

这套生命周期只描述桌面壳，不写入会话数据库，也不改变 Agent 会话状态。本地服务健康检查以 `http://127.0.0.1:9527/healthz` 为准；健康检查失败时桌面实例会给出启动错误提示，但不会回收 MCP 会话。

MCP 会话显示为 `connected` 或“在线”，才表示 MCP stdio / Streamable HTTP 连接仍在续租。PID 探测、终端窗口可见性和窗口聚焦只用于辅助查找进程与 Resume，不能作为 Agent 会话存活的依据。遇到状态不一致时，先分别检查桌面/服务日志、本地服务健康端点和 MCP 宿主连接。

### Tailscale 联邦连不上排查清单

按顺序排查：

1. **监听地址**：默认只绑 `127.0.0.1`，Tailnet 对端连不进来。需要跨机时以 `CONFLUX_HOST=0.0.0.0 conflux serve`（或 `conflux serve -H 0.0.0.0`）启动，端口默认 9527，并确认系统防火墙放行。
2. **探测与密钥**：设置页「Tailscale 与多机联邦」的节点行点「测试」——`37ms · 版本` 即通；`密钥不符` 表示两端 `federation_secret` 不一致（密钥仅可打印 ASCII，两端留空时浏览免密、但远程终端执行必须双方配置相同密钥）；`失败` 表示网络不可达或目标不是本机/内网/Tailscale 地址（公网目标会被直接拒绝，防 SSRF）。
3. **macOS App Store 版 Tailscale**：CLI 不在 PATH。检测按候选路径依次尝试 `/Applications/Tailscale.app/Contents/MacOS/Tailscale` → Homebrew → `/usr/local/bin` → PATH；`tailscale serve` 同样走这套候选，无需手工指定路径。
4. **浏览器跨机访问**：经 `<machine>.<tailnet>.ts.net` 访问 Web 时，多级 MagicDNS 域名已在 CORS 信任列表；仍被拒时确认访问的域名确实以 `.ts.net` 结尾且带正确的端口。
5. **远程会话的「异常」表现多为预期**：对端断线期间其线程显示「远程节点连接中断/重连中，屏幕已保护性锁定」，恢复后自动同步；远程线程的右侧 Git/文件/终端/预览面板显示跨机说明卡片与 SSH 命令（并支持只读 SSH 浏览），不是本机故障。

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

### 数据库被锁定或损坏

`DATA_LOCKED` / `SQLITE_BUSY` / `SQLITE_LOCKED` 通常表示另一个 Conflux 进程或备份程序正在占用数据库。关闭重复实例，等待文件操作结束后重试。不要删除 `conflux-v2.db-wal` 或 `conflux-v2.db-shm`，它们可能包含尚未合并的数据。

默认数据目录是：

```text
Windows: %USERPROFILE%\.muiltchat
macOS/Linux: ~/.muiltchat
```

Conflux v2 的数据库文件为该目录下的 `conflux-v2.db`（与旧版 v1 的 `data.db` 物理隔离，互不覆盖）。可通过 `--data-dir <path>` 或 `CONFLUX_HOME` 覆盖目录位置。

遇到 `DATA_CORRUPT`（SQLite 报告数据库损坏）时：

1. 停止所有 Conflux 桌面端、server 与 MCP 进程。
2. 完整备份整个数据目录（包含 `conflux-v2.db`、`conflux-v2.db-wal`、`conflux-v2.db-shm` 及密钥/配置文件），切勿覆盖原目录。
3. 使用 `sqlite3` 检查或尝试导出恢复：
   ```bash
   sqlite3 ~/.muiltchat/conflux-v2.db "PRAGMA integrity_check;"
   ```
4. 如需轻装重启，可将 `--data-dir` 或 `CONFLUX_HOME` 指向新目录，首次启动会自动初始化全新的 `conflux-v2.db`。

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

Conflux 中 MCP 会话显示为“在线”，表示对应的 MCP 连接仍在续租；这不代表终端窗口当前可见或处于焦点，也不代表 CLI 进程仍然存在。反过来，即使 CLI 进程仍存在，也不能单独证明当前会话仍连接。关闭终端窗口后，如果 UI 短时间内仍显示“在线”，等待下一次服务 `liveness` 扫描。正常 `stdin` 断开会立即回收会话；强制结束或断电时会在租约 TTL 内回收。

手动验证功能分支前，先关闭主工作树遗留的旧 server 和 MCP 宿主/连接，再启动当前工作树。否则 `dist/` 文件或 SQLite 数据库可能来自错误工作树。

### Tauri v2 桌面端构建与原生模块问题

- 确认已安装 [Rust 工具链](https://www.rust-lang.org/tools/install)；Windows 上还需安装 Visual Studio C++ Build Tools。
- 如果在 Windows 上执行 `npm run build:desktop` 或 `npm run package:desktop` 时遇到 `Attempting to build a module with a space in the path`，请将仓库放到不含空格的路径（例如 `C:\src\Conflux`）。`node-gyp` 在带空格的 Windows 路径下无法可靠构建 `better-sqlite3`。
- 验证桌面构建与打包产物可使用：
  ```bash
  npm run build:desktop     # 构建全部 workspace 与 Tauri v2 桌面二进制
  npm run test:desktop      # 验证服务端资源暂存与 Rust 单元测试
  npm run package:desktop   # 打包当前平台安装包（NSIS/MSI/DMG/AppImage）
  npm run refresh:desktop   # 刷新本机已安装的本地桌面包
  ```
- 本机路径或工具链不满足时，使用 GitHub Actions 对应平台 runner 验证。

### CLI 认证与 Provider API Key

Conflux 托管线程直接通过各运行时的原生协议驱动本地 CLI（Claude Agent SDK、Codex app-server、Antigravity `agy acp`）：

- **CLI 原生登录（推荐）**：只要已在终端完成对应 CLI 的登录授权（如 `claude`、`codex` 或 `agy` 账号登录），Conflux 托管线程即可直接复用其本机 CLI 凭据，无需手动填写 API Key。
- **环境变量 API Key（按需）**：若在无交互登录环境或使用 API 计费模式，可在启动服务前设置对应环境变量（例如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`）。
- 设置页与接口只报告配置状态，不会回显完整密钥；插件密钥则使用 AES-256-GCM 加密落盘。切勿将真实密钥写入仓库、Issue 或日志。

### 从旧版 `muiltchat` / v1 迁移

Conflux v2 默认仍沿用 `~/.muiltchat` 数据目录，并在其中创建独立的 `conflux-v2.db`（不会改动或删除旧版 v1 的 `data.db`）。如需指定全新目录，停止服务后复制需要保留的文件，并通过 `CONFLUX_HOME` 或 `--data-dir` 启动即可。完整说明见 [迁移指南](MIGRATION.md)。

---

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

The desktop app runs on Tauri v2 (`apps/desktop-tauri`). The Tauri desktop instance discovers or launches the local server child process (a listening port is reused only after `/healthz` verifies it is Conflux; ports held by other programs are skipped, and a `CONFLUX_PORT` occupied by a foreign listener fails startup with a clear error), loads the window once health checks pass, and reclaims only the children it spawned on exit.

This lifecycle describes only the desktop shell. It is not written to the session database and does not change Agent session state. Local service health is measured against `http://127.0.0.1:9527/healthz`; on failure the desktop instance surfaces a startup error but never reclaims MCP sessions.

An MCP session is live only while its MCP stdio or Streamable HTTP connection continues renewing its lease. PID detection, terminal visibility, and window focus are only helpers for locating a process and handling Resume; they are not proof that an Agent session is alive.

### Tailscale federation connectivity checklist

Work through these in order:

1. **Bind address**: the server binds `127.0.0.1` by default, so Tailnet peers cannot reach it. For cross-machine use start with `CONFLUX_HOST=0.0.0.0 conflux serve` (or `conflux serve -H 0.0.0.0`); the default port is 9527 and the local firewall must allow it.
2. **Probe & secret**: in Settings → Federation, test the node row — latency + version means healthy; secret mismatch means the two ends disagree on `federation_secret` (printable ASCII only; when blank on both ends browsing stays open, but remote terminal execution requires the same non-empty secret on both peers); failure means unreachable or the target is not a loopback/LAN/Tailnet address (public targets are rejected outright as an SSRF guard).
3. **macOS App Store Tailscale**: the CLI is not on PATH. Detection tries `/Applications/Tailscale.app/Contents/MacOS/Tailscale` → Homebrew → `/usr/local/bin` → PATH in order; `tailscale serve` uses the same candidate chain.
4. **Browser cross-machine access**: multi-level `<machine>.<tailnet>.ts.net` MagicDNS origins are on the CORS allow-list; if still blocked, confirm the hostname ends with `.ts.net` and carries the right port.
5. **Remote views**: while a peer is offline its threads show a protective lock and resync on reconnect; right-hand panels for federated threads show a cross-machine card with SSH commands (and read-only SSH peek where available) — this is by design.

### Mica bridge troubleshooting

- Mica degrades gracefully end to end: a missing or non-running CLI never affects the embedded shell; configure `mica_path` in Settings when `mica` is not on PATH.
- Pane binding: `MICA_PANE_ID` only takes effect via hooks / stdio MCP injection or the `X-Conflux-Mica-Pane-Id` header on Streamable HTTP MCP (remote hosts never inherit local env); bindings clear automatically when the pane closes; hook-free sessions are matched by `pane-matcher.ts` using title/cwd/idle heuristics — no match is normal degradation.
- Snapshots are read-only: `read_mica_snapshot` has no side effects; the non-zero-exit alert can send the snapshot to the current agent in one click.

### A port is already in use

For `PORT_IN_USE`, inspect the listener with the commands above. Stop the process only after confirming that it belongs to the current Conflux desktop run (the Tauri shell or its server child). Conflux does not attach to an unknown service on `5173` or `9527`.

### The database is locked or corrupt

`DATA_LOCKED`, `SQLITE_BUSY`, or `SQLITE_LOCKED` usually means that another Conflux process or a backup tool has the database open. Close the duplicate process and retry. Keep `conflux-v2.db-wal` and `conflux-v2.db-shm` alongside `conflux-v2.db`.

The default data directory is `%USERPROFILE%\.muiltchat` on Windows and `~/.muiltchat` on macOS/Linux (override with `--data-dir` or `CONFLUX_HOME`). Conflux v2 stores state in `conflux-v2.db`, physically isolated from legacy v1 `data.db`.

For `DATA_CORRUPT`: stop all Conflux processes, back up the entire data directory (`conflux-v2.db*` and key/config files) without overwriting the original, inspect with `sqlite3 ~/.muiltchat/conflux-v2.db "PRAGMA integrity_check;"`, or point `--data-dir` / `CONFLUX_HOME` at a fresh directory to reinitialize cleanly.

### The current MCP session is missing

Keep exactly one Conflux server entry in the project `.mcp.json`. New projects should use the `conflux` key; older projects may keep the single `muiltchat` key. Fully exit and restart the MCP host after changing the file. Reloading the web page does not recreate a stdio connection.

Codex CLI does not read `.mcp.json`. Its project-scope mount is the repo-root `.codex/config.toml` with a `[mcp_servers.conflux]` table (trusted projects only); see the README for details.

Note: Codex CLI 0.147–0.154 has an MCP tool-catalog regression (upstream [#37567](https://github.com/openai/codex/issues/37567), [#23839](https://github.com/openai/codex/issues/23839)): servers connect and answer `tools/list`, but internal logs show `omitting pending optional MCP server` and model requests omit MCP tools. Diagnostics: `~/.codex/logs_2.sqlite` (`target LIKE 'codex_mcp%'`). Downgrade to 0.146.0 or wait for an upstream fix.

Before manually verifying a feature branch, stop any old server and MCP host/connection from the main worktree, then start the current worktree so `dist/` and SQLite come from the intended checkout.

### Tauri v2 desktop builds & native modules

- Ensure the [Rust toolchain](https://www.rust-lang.org/tools/install) is installed (plus Visual Studio C++ Build Tools on Windows).
- If `npm run build:desktop` or `npm run package:desktop` fails on Windows with `Attempting to build a module with a space in the path`, move the checkout to a path without spaces (e.g., `C:\src\Conflux`) so `node-gyp` can rebuild `better-sqlite3`.
- Supported desktop scripts:
  ```bash
  npm run build:desktop     # Build all workspaces and the Tauri v2 binary
  npm run test:desktop      # Verify server staging and Rust unit tests
  npm run package:desktop   # Build OS installers (NSIS/MSI/DMG/AppImage)
  npm run refresh:desktop   # Refresh the locally installed desktop bundle
  ```

### CLI authentication vs API key env vars

Managed Conflux threads run native CLI protocols directly (Claude Agent SDK, Codex app-server, Antigravity `agy acp`):

- **CLI-auth sessions (recommended)**: once you have signed in locally with `claude`, `codex`, or `agy`, managed sessions automatically reuse your local CLI auth without requiring manual API keys.
- **API key env vars (optional)**: for headless or API-billed setups, set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` before starting the server.
- Settings and API endpoints report configuration status only and never echo full secrets; plugin secrets are stored encrypted with AES-256-GCM. Never commit real keys or paste them into logs.

### Migrating from legacy `muiltchat` / v1

Conflux v2 continues reading `~/.muiltchat` by default and writes to `conflux-v2.db`, leaving any legacy v1 `data.db` untouched. See [MIGRATION.md](MIGRATION.md) for details.

## 诊断信息 / Diagnostic information

When reporting an issue, include the command, platform, Node.js version, the endpoint used, and the stable error code. Redact API keys, bearer tokens, private keys, database contents, and personal paths before sharing logs.

报告问题时，请附上启动命令、操作系统、Node.js 版本、访问的地址和稳定错误码；分享日志前请删除 API key、Bearer token、私钥、数据库内容和个人路径。
