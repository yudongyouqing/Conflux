# 新机开发环境搭建 / New Machine Setup

> 在一台新机器上从零跑起 Conflux 的完整清单。照着做即可，不依赖任何历史会话记忆。

## 中文

### 前置要求

- Node.js **22 LTS**（`node -v` 确认；server 包声明 ≥18 兼容）
- npm ≥ 9
- Git
- [Rust 工具链](https://www.rust-lang.org/tools/install)（构建或打包 `apps/desktop-tauri` Tauri v2 桌面端必需）
- AI 编程 CLI（按需安装并登录：Claude Code CLI、Codex CLI、Antigravity `agy`）
- Windows 本地打包桌面安装包时：Visual Studio C++ Build Tools（用于 `better-sqlite3` 等原生模块重编与 Rust MSVC 链接）

### ⚠️ 克隆路径不要带空格

`node-gyp` 无法在含空格的路径下重编原生模块（实测：`C:\Project folder\...` 下本地打包直接失败）。建议：

```bash
git clone https://github.com/yudongyouqing/Conflux.git C:\dev\Conflux
cd C:\dev\Conflux
```

### 安装依赖与 Git Hooks

```bash
npm ci
npm run hooks:install   # 每个克隆目录执行一次：合并到 dev/main 后自动刷新本地桌面包（npm run refresh:desktop）
```

如需临时跳过合并后的自动桌面包刷新，设置环境变量 `CONFLUX_SKIP_POST_MERGE_REFRESH=1`。

### 机器本地的三件事（每个新机按需重做）

1. **原目录 CLI 生命周期 Hooks（可选，按已装运行时安装）**：
   ```bash
   npx tsx apps/server/src/index.ts hook install claude
   npx tsx apps/server/src/index.ts hook install codex
   npx tsx apps/server/src/index.ts hook install agy
   ```
   hooks 写入的是本机路径与 Hub 地址，换机后需重新安装。
2. **会话数据（可选）**：要带走历史数据，先停止旧机上的 Conflux，将 `~/.muiltchat` 目录（含 `conflux-v2.db` 及其 `-wal` / `-shm` 伴生文件）完整复制到新机同位置；也可以轻装上阵（首次启动自动创建新库）。
3. **本地工具权限**：如使用 Claude Code 参与开发，`.claude/settings.local.json` 是机器本地的（已 gitignore），Bash / 推送等权限需在新机重新确认。

### AI 工具挂载

- **Claude Code MCP**：仓库根的 `.mcp.json` 已含 `conflux` server（相对路径，免配置）；改动后需完全重启 MCP 宿主。
- **Codex**：仓库根的 `.codex/config.toml` 已含项目级挂载（trusted 项目生效）；首次在新目录启动 Codex 需批准信任。

### 验证清单（与 CI 等价）

```bash
npm run build                            # packages/shared → packages/plugin-sdk → apps/server → apps/web
npm test -w apps/server                  # 服务端单元测试
npm run test:process-e2e -w apps/server  # 进程级 E2E（请串行运行）
npm test -w apps/web                     # Web 单元测试
npm run test:desktop                     # Tauri 打包与 Rust 测试
npm run lint                             # ESLint（0 error）
npm run check:tokens                     # 设计令牌守卫
npm run check:invariants                 # 仓库不变量守卫
npm run dev:desktop                      # 拉起 Tauri v2 桌面端
```

全部通过即环境就绪。

---

## English

### Requirements

- Node.js **22 LTS** (`node -v`; the server package declares ≥18 compatibility)
- npm ≥ 9
- Git
- [Rust toolchain](https://www.rust-lang.org/tools/install) (required for building or packaging the Tauri v2 desktop app in `apps/desktop-tauri`)
- AI coding CLIs as needed (Claude Code CLI, Codex CLI, Antigravity `agy`)
- On Windows when packaging desktop installers: Visual Studio C++ Build Tools (for native `better-sqlite3` rebuilds and Rust MSVC linking)

### ⚠️ Clone path must not contain spaces

`node-gyp` cannot rebuild native modules under a path with spaces (verified: local packaging fails under `C:\Project folder\...`). Prefer:

```bash
git clone https://github.com/yudongyouqing/Conflux.git C:\dev\Conflux
cd C:\dev\Conflux
```

### Install dependencies & Git hooks

```bash
npm ci
npm run hooks:install   # Run once per clone: auto-refreshes local desktop bundle after merges into dev/main
```

Set `CONFLUX_SKIP_POST_MERGE_REFRESH=1` whenever you want to skip the post-merge desktop refresh.

### Three machine-local things (redo per machine as needed)

1. **Original-directory CLI hooks (optional, install per runtime)**:
   ```bash
   npx tsx apps/server/src/index.ts hook install claude
   npx tsx apps/server/src/index.ts hook install codex
   npx tsx apps/server/src/index.ts hook install agy
   ```
   Hook entries embed local paths and hub URLs, so reinstall them on each new machine.
2. **Session data (optional)**: stop Conflux on the old machine and copy `~/.muiltchat` (including `conflux-v2.db` and its `-wal` / `-shm` sidecars) to the same path on the new machine, or start fresh (the database is created automatically on first launch).
3. **Local permission grants**: if developing with Claude Code, `.claude/settings.local.json` is machine-local (gitignored) — approve Bash/push permissions again on the new machine.

### AI tool mounting

- **Claude Code MCP**: the repo-root `.mcp.json` already defines the `conflux` server (relative paths, zero config); fully restart the MCP host after any change.
- **Codex**: the repo-root `.codex/config.toml` carries the project-scope mount (trusted projects only); approve project trust on first launch in a new directory.

### Verification checklist (CI-equivalent)

```bash
npm run build                            # packages/shared → packages/plugin-sdk → apps/server → apps/web
npm test -w apps/server                  # Server unit tests
npm run test:process-e2e -w apps/server  # Process-level E2E (run serially)
npm test -w apps/web                     # Web unit tests
npm run test:desktop                     # Tauri staging & Rust tests
npm run lint                             # ESLint (0 errors)
npm run check:tokens                     # Design token guard
npm run check:invariants                 # Repository invariants guard
npm run dev:desktop                      # Launch Tauri v2 desktop app
```

All green → environment ready.
