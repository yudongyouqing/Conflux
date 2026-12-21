# 贡献指南 / Contributing

Conflux 欢迎 Issue、文档改进和 Pull Request。中文说明在前，英文说明在后。

## 中文

### 新功能开发流程（从想法到合并）

一个功能的标准生命周期，每步都有明确产出与验证手段：

1. **需求确认** — 一句话说清“谁、在哪、做什么、期望结果”。
2. **方案设计** — 涉及核心逻辑或 UI 大改时先写简短设计说明（数据从哪来、边界在哪）。
3. **测试先行** — 会话生命周期相关缺陷先写可复现测试再修。
4. **实现** — 业务逻辑只写在 `apps/server/src/core/`，接口层做薄适配（见修改边界）。
5. **本地验证** — 跑完整验证链（见下），完成声明必须附实际命令与结果。
6. **提交** — 在 `feat/` 或 `fix/` 分支上以 Conventional Commits + 说明“为什么”（见分支策略）。
7. **PR + CI** — 分支推远端开 PR 到 `dev`，CI 全绿才可合并；合并后删除分支。
8. **文档同步** — README 与文档站中英双语按需更新（双语同步是仓库约定）。

### UI 开发规范

- **设计令牌强制**：新组件使用 `apps/web/tailwind.config.js` 与 `apps/web/src/index.css` 定义的语义令牌（`ink`/`paper`/`surface`/`line`/`accent` 等），禁止裸灰阶与裸阴影字面量，字号下限 11px（由 `npm run check:tokens` 自动检查）。
- **安静容器，彩色身份卡**：分组框/瓦片用细边框近透明底，视觉重量留给会话卡。
- **类型身份系统**：`claude`=橙（品牌星芒标）、`codex`=石墨（OpenAI 结花标）、`antigravity`（AGY / ACP）=青蓝、`web`=蓝（Globe）——品牌 glyph 在 `brand-icons.tsx`，身份色由色块提供。
- **渐进式披露**：总览恒定密度（目录=一枚瓦片），详情点击下钻；画布管结构，内容按需展开。
- **色彩语义**：绿=状态灯专用；琥珀脉冲=正在回复（busy）；中性灰=元数据。
- **UI 改动必须截图验证**：Playwright 截图 + 几何断言（`boundingBox` 测间距/重叠）比肉眼可靠；美学改动建议加视觉模型评审。
- 布局常量改动同步核对：卡片 CSS 尺寸 ↔ `layout.ts` 的 `NODE_*` ↔ `GraphTab` 的 `CELL_*`。

### 平台陷阱清单（Windows / 跨平台实测）

| 陷阱 | 规则 |
| --- | --- |
| cmd 参数截断 | 长/含引号换行的内容（提示词、摘要）一律走 stdin |
| codex 净化 MCP 子进程环境 | 身份锚定依赖 PID / 显式注册，别指望隐式 env 透传 |
| codex 线程写锁 | TUI 开着时无法 resume 该会话——接管与唤醒策略据此分诊 |
| CRLF | 仓库源码统一 LF（`.gitattributes` 归一）；脚本匹配内容要容忍 |
| 进程级 E2E 并行超时 | `npm run test:process-e2e -w apps/server` 必须串行执行（并发负载会超过 2s 进程探测超时） |
| node --test glob | Node 21+ 特性，CI 与本地统一 Node 22 |
| 同步 IO 卡帧 | 高频事件路径（拖拽 `pointermove`）禁止同步 `localStorage` 写 |
| CI 触发器死锁 | 给分支开保护前必须确认 workflow triggers 覆盖它：`ci.yml` 的 `push`/`pull_request` 过滤要包含 `dev` 与所有 PR 来源前缀 |

### 开发环境

- Node.js 22 LTS，npm 9 或更高版本。
- 构建或打包 Tauri v2 桌面端（`apps/desktop-tauri`）需要 [Rust 工具链](https://www.rust-lang.org/tools/install)；Windows 上还需 Visual Studio C++ Build Tools（没有本地工具链时使用 GitHub Actions runner）。
- 不需要外部数据库服务。测试使用临时 SQLite 数据库。

### 开始开发

```bash
git clone https://github.com/yudongyouqing/Conflux.git
cd Conflux
npm ci
npm run hooks:install   # 可选：合并到 dev/main 后自动刷新本地桌面包
```

常用验证命令：

```bash
npm run build                            # 构建 packages/shared → packages/plugin-sdk → apps/server → apps/web
npm test -w apps/server                  # 服务端单元测试
npm run test:process-e2e -w apps/server  # 进程级 E2E（串行运行）
npm test -w apps/web                     # Web 单元测试
npm run test:desktop                     # Tauri 暂存与 Rust 测试
npm run lint                             # ESLint（含分层、stdout、无 shell 守卫）
npm run check:tokens                     # 设计令牌守卫
npm run check:invariants                 # 仓库不变量守卫
npm run check:secrets                    # 敏感信息扫描
```

`npm run ci:test` 会串行运行 server、web、desktop、脚本测试、静态守卫与 process-e2e；`npm run ci:build` 会按顺序构建 `packages/shared`、`packages/plugin-sdk`、`apps/server` 和 `apps/web`。修改 Tauri 桌面配置时，可运行 `npm run build:desktop`、`npm run test:desktop` 或 `npm run package:desktop` 验证。

### 修改边界

- `apps/server/src/core/` 是业务规则的唯一来源（含会话线程、原生 SDK 适配器 `managed-claude` / `managed-codex` / `managed-acp`、插件与 Extension Host、ToolRegistry、Mica 桥接与联邦）；HTTP、MCP 和 CLI 应复用这里的操作。
- `packages/shared/` 存放服务端与前端共享的 TypeScript 契约；`packages/plugin-sdk/` 为零依赖的可执行插件 authoring SDK（`@conflux/plugin-sdk`）。
- `apps/web/` 通过 HTTP API / SSE 访问数据，不直接访问 SQLite 或操作系统私有 API。
- Tauri v2 桌面壳能力放在 `apps/desktop-tauri/`（Rust 侧仅暴露最小生命周期、托盘与外链边界）。
- 涉及会话生命周期的修复，先增加可复现测试，再修改实现。
- 保持现有数据目录兼容行为；v0.3.0 已移除旧 `muiltchat` CLI 和 `MUILTCHAT_*` 环境变量，除非明确要求，不要重新引入。

### 数据与敏感信息

不要提交 `conflux-v2.db`（或旧版 `data.db`）、SQLite WAL/SHM 文件、`.muiltchat`、`plugin-secrets.key`、构建产物、`.env` 或真实 API key。分享日志前请删除 API key、Bearer token、`federation_secret`、私钥、个人路径和数据库内容。

提交前运行：

```bash
npm run check:secrets
git diff --check
```

### 分支策略（强制）

- **禁止直接在 `main` 上开发**。任何新功能、缺陷修复、重构都必须先开分支，再提交 PR 合并——`main` 随时保持可发布、CI 可过。
- **分支从最新的 `dev` 切出**，命名体现意图与范围（使用 `feat/`，不要使用 `feature/`；worktree 放在 `.worktrees/<branch>`）：

| 前缀 | 用途 | 示例 |
| --- | --- | --- |
| `feat/` | 新功能 | `feat/123-mention-composer` |
| `fix/` | 缺陷修复 | `fix/124-edge-label-gap` |
| `refactor/` | 重构（不含行为变化） | `refactor/125-wake-decouple` |
| `docs/` | 纯文档 | `docs/126-api-reference` |
| `chore/` | 工具链/依赖/CI | `chore/127-lint-setup` |

- **一个分支一个主题**：混入无关改动会让评审与回滚都变难；顺手修的小问题另开 `fix/` 分支。
- **分支生命周期短**：长期分支合主干前 rebase `dev` 解冲突；合并后立即删除远端与本地分支。

### `dev` → `main` 两级流向（强制）

日常开发目标是 **`dev`**；`main` 只接受来自 `dev` 的合并，发布节奏由此控制：

- 功能/修复分支的 PR 一律以 **`dev`** 为 base（PR 合入 `dev` 前须跑过必需 CI；`dev` 不强制跨 PR 串行重跑，且 PR 正文中的 `Closes #...` 会在合入 `dev` 时自动关闭对应 Issue）。
- `dev` → `main` 走独立发版 PR，由 **`main-merge-gate`** 工作流强制只放行 `dev` 来源，并开启严格的最新分支校验（`strict: true`）。
- AI 编程代理与仓库级精细审美/闭环约束另见 [AGENTS.md](./AGENTS.md)（英文）与 [CLAUDE.md](./CLAUDE.md)（中文）；安全漏洞请通过 [SECURITY.md](./SECURITY.md) 的私密渠道报告。

### Pull Request 检查项

PR 正文与检查需按 [`.github/PULL_REQUEST_TEMPLATE.md`](./.github/PULL_REQUEST_TEMPLATE.md) 与 [CLAUDE.md](./CLAUDE.md#pull-request-规范) 填写完整：

- 说明改动动机（Why）、用户可感知变化（What）并关联对应 Issue（`Closes #...`）。
- 列出涉及模块与架构边界（HTTP/SSE 路由、`#[tauri::command]` + ACL、共享/插件契约、持久化键或回滚方案）。
- 为新行为补充 server、web 或 desktop 测试，并附上**实际运行的命令与观察结果**（`npm run build`、`npm test -w apps/server`、`npm test -w apps/web`、`npm run test:desktop`、`npm run lint`、`npm run check:tokens`、`npm run check:invariants`、`npm run check:secrets`）。
- 涉及 UI / 桌面壳变更时附前/后截图或运行时验证说明。
- 不在 PR 中提交数据库、凭据、个人路径或无关格式化变更。

### Commit 约定

提交主题使用 Conventional Commits，例如：

```text
feat: add plugin slash commands
fix: preserve pending message timestamps
docs: refresh setup and troubleshooting guides
test: cover Codex liveness recovery
build: package Tauri desktop client
ci: run checks on Windows and macOS
```

---

## English

Issues, documentation improvements, and pull requests are welcome. The repository uses Node.js 22 LTS and npm 9 or newer. Building or packaging the Tauri v2 desktop app (`apps/desktop-tauri`) requires the [Rust toolchain](https://www.rust-lang.org/tools/install) (plus Visual Studio C++ Build Tools on Windows; GitHub Actions provides the Windows build environment when the native toolchain is unavailable locally).

Install dependencies with `npm ci` (and optionally `npm run hooks:install` once per clone to auto-refresh the local desktop bundle after merges into `dev`/`main`), then run `npm run build`, `npm test -w apps/server`, `npm run test:process-e2e -w apps/server` (serially), `npm test -w apps/web`, `npm run test:desktop`, `npm run lint`, `npm run check:tokens`, `npm run check:invariants`, and `npm run check:secrets`. `npm run ci:test` runs the full verification suite in sequence, while `npm run ci:build` builds `packages/shared`, `packages/plugin-sdk`, `apps/server`, and `apps/web`.

Keep business rules in `apps/server/src/core/` (including native SDK adapters `managed-claude` / `managed-codex` / `managed-acp`, Plugin & Extension Host, `ToolRegistry`, Mica bridge, and federation), keep shared contracts in `packages/shared/`, keep the zero-dependency plugin SDK in `packages/plugin-sdk/`, keep `apps/web/` on the HTTP/SSE boundary, and keep Tauri v2 shell bindings minimal in `apps/desktop-tauri/`. Add a regression test before changing session lifecycle behavior. Preserve legacy data-directory compatibility; the old `muiltchat` CLI and `MUILTCHAT_*` environment variables were removed in v0.3.0 and must not be reintroduced.

Never commit `conflux-v2.db` (or legacy `data.db`), SQLite WAL/SHM sidecars, `.muiltchat`, `plugin-secrets.key`, build output, `.env` files, or real credentials. Redact credentials, personal paths, and database contents before sharing logs.

All work happens on purpose-named branches (`feat/`, `fix/`, `refactor/`, `docs/`, `chore/`) cut from the latest `dev`; pull requests target `dev` (required checks pass once without cascading reruns; linked `Closes #...` issues close automatically on merge), while `dev -> main` release PRs go through the strict `main-merge-gate` check. See [AGENTS.md](./AGENTS.md) / [CLAUDE.md](./CLAUDE.md) for detailed PR & AI-collaboration standards, and [SECURITY.md](./SECURITY.md) for private vulnerability reporting. UI changes must use the semantic design tokens in `apps/web/tailwind.config.js` and `apps/web/src/index.css` (enforced by `npm run check:tokens`) and maintain parallel English/Chinese documentation (`AGENTS.md` / `CLAUDE.md`, `README.md` / `docs/README.en.md`, and VitePress guides).

Use Conventional Commit subjects such as `feat:`, `fix:`, `docs:`, `test:`, `build:`, and `ci:` so release notes remain easy to generate.
