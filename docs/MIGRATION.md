# 迁移指南 / Migration Guide

Conflux 以非破坏性方式处理旧版 `muiltchat` 与 v1 数据目录。普通启动不会删除、移动或覆盖旧数据；v2 使用独立的数据库文件 `conflux-v2.db`。

## v0.3.0+ 配置变更 / Configuration changes since v0.3.0

v0.2.0 支持旧名称；v0.3.0 起已移除它们。升级前将任何 `MUILTCHAT_` 前缀替换为 `CONFLUX_`，包括 `HOME`、`HOST`、`PORT`、`LOG_FILE`、`LOG_LEVEL`、`WEB_DIST`、`SESSION_ID`、`AGENT_ID`、`AGENT_RUNTIME`、`ASSUME_SESSION`、`CLAUDE_PID`、`CODEX_PID`。旧变量将被忽略；若原先用 `MUILTCHAT_HOME` 指定自定义数据目录，务必先设置相同值的 `CONFLUX_HOME`。安装或重新链接新版本后，请更新 shell alias、服务配置和 MCP 宿主环境并重启宿主。

Version v0.2.0 accepts legacy names; v0.3.0 and later remove them. Replace every `MUILTCHAT_` prefix with `CONFLUX_`, including logging, web resource, session, Agent, and PID settings. Old variables are ignored. If you used `MUILTCHAT_HOME` for a custom data directory, set `CONFLUX_HOME` to that same path before upgrading. Update shell aliases and service/MCP environments and restart the host after reinstalling or relinking the package.

## 中文

### 兼容关系

| 旧配置 | 新推荐配置 | 行为 |
| --- | --- | --- |
| CLI `muiltchat` | CLI `conflux` | v0.3.0 起不再提供旧入口，请改用 `conflux`。 |
| MCP key `muiltchat` | MCP key `conflux` | 旧 key 可以继续使用，但同一 `.mcp.json` 只保留一个 key。 |
| `MUILTCHAT_HOME` / `MUILTCHAT_HOST` / `MUILTCHAT_PORT` | `CONFLUX_HOME` / `CONFLUX_HOST` / `CONFLUX_PORT` | v0.3.0 起不再读取旧变量，请改用 `CONFLUX_*`。 |
| `~/.muiltchat` | 默认继续沿用或显式设置 `CONFLUX_HOME` | 默认仍读取 `~/.muiltchat`，不会自动删除或移动旧目录。 |
| v1 `data.db` | v2 `conflux-v2.db` | Conflux v2 与旧版 v1 `data.db` 物理隔离，首次启动自动创建并维护 `conflux-v2.db`，原 `data.db` 保持原样。 |
| npm package `muiltchat` / `@muiltchat/shared` | `conflux` / `@conflux/shared` / `@conflux/plugin-sdk` | 内部包已更名；v0.3.0 起已移除旧 CLI bin 和环境变量。 |

目录解析优先级为：CLI `--data-dir` → `CONFLUX_HOME` → 项目级 `.muiltchat`（`--scope project` + `CLAUDE_PROJECT_DIR`）→ 全局 `~/.muiltchat`。

### 迁移数据目录到自定义位置

如果希望把默认 `~/.muiltchat` 数据目录迁到自定义路径（例如 `~/.conflux`）：

1. 先停止 Tauri 桌面端（含其拉起的本地 server 子进程）、独立运行的 `conflux serve` 和所有 MCP 宿主。
2. 完整复制数据目录到目标路径，务必同时包含 `conflux-v2.db`、`conflux-v2.db-wal`、`conflux-v2.db-shm` 以及 `plugin-secrets.key`（如有）：
   ```bash
   # macOS / Linux
   cp -a ~/.muiltchat ~/.conflux
   ```
   ```powershell
   # Windows PowerShell
   Copy-Item -Recurse "$env:USERPROFILE\.muiltchat" "$env:USERPROFILE\.conflux"
   ```
3. 设置环境变量 `CONFLUX_HOME`（或在启动命令中传入 `--data-dir`）指向新目录，重启 Conflux 并确认历史项目与线程正常可见后，再决定是否清理旧备份。

> [!NOTE]
> 旧目录中的 v1 `data.db`（及 `data.db-wal` / `data.db-shm`）仅属于早期 v1 历史归档；Conflux v2 运行时仅读写 `conflux-v2.db`，且会在启动时自动执行 v2 内部的 schema 增量迁移。

### MCP 迁移后的重启

如果修改了 `.mcp.json` 或 `.codex/config.toml` 的 server key 或路径，必须完全重启 MCP 宿主。刷新 Conflux 页面不会重建 stdio 连接。不要同时保留 `conflux` 和 `muiltchat` 两个 key，否则会启动两份 server 并产生重复会话。

## English

Conflux handles legacy `muiltchat` and v1 data directories non-destructively. A normal startup does not move, delete, or overwrite legacy files; Conflux v2 uses its own isolated SQLite database file (`conflux-v2.db`).

| Legacy | Recommended | Behavior |
| --- | --- | --- |
| CLI `muiltchat` | CLI `conflux` | Since v0.3.0, Conflux no longer provides the legacy bin; use `conflux`. |
| MCP key `muiltchat` | MCP key `conflux` | Keep exactly one key in a project `.mcp.json`. |
| `MUILTCHAT_HOME` / `MUILTCHAT_HOST` / `MUILTCHAT_PORT` | `CONFLUX_HOME` / `CONFLUX_HOST` / `CONFLUX_PORT` | Since v0.3.0, Conflux no longer reads legacy variables; use `CONFLUX_*`. |
| `~/.muiltchat` | Default or explicit `CONFLUX_HOME` | `~/.muiltchat` remains the default root; existing files are never moved automatically. |
| v1 `data.db` | v2 `conflux-v2.db` | Conflux v2 writes to `conflux-v2.db`, physically isolated from legacy v1 `data.db`, which stays untouched. |
| npm package `muiltchat` / `@muiltchat/shared` | `conflux` / `@conflux/shared` / `@conflux/plugin-sdk` | Internal packages are renamed; v0.3.0 removed the legacy CLI bin and environment variables. |

The data-directory precedence is `--data-dir`, `CONFLUX_HOME`, project-scoped `.muiltchat` (`--scope project` + `CLAUDE_PROJECT_DIR`), and finally `~/.muiltchat`.

### Relocating the data directory

Stop the Tauri desktop app (including its managed server child process), any standalone server, and every MCP host before copying your data directory. Copy the entire directory — including `conflux-v2.db`, `conflux-v2.db-wal`, `conflux-v2.db-shm`, and `plugin-secrets.key` (if present) — to the new destination, then point `CONFLUX_HOME` or `--data-dir` to the new path. Keep the original directory as a backup until you verify the migrated instance. Legacy v1 `data.db` files are never modified by Conflux v2, and v2 applies its own internal SQLite schema migrations automatically on startup.

Restart the MCP host completely after changing `.mcp.json` or `.codex/config.toml`. Reloading the web page does not recreate a stdio connection, and keeping both MCP keys creates duplicate servers and sessions.
