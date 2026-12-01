# Conflux v2 多运行时实时发现、Transcript 内容同步、统一运行锁与 Tailscale 多机联邦实施计划

> **关联需求**：GitHub Issue #366
> **基线分支**：`dev`（需先拉取最新 `origin/dev`，已包含 Tauri v2 全面迁移）
> **建议拆分**：拆分为 **2 个顺序 PR** 从最新 `dev` 推进，每个 PR 独立可测、独立可合并：
> - **PR 1（`feat/366-local-discovery-transcript-lock`）**：Phase 1 + Phase 2（Claude / Codex / AGY 本机实时探测 + Transcript 增量内容渲染 + 24h 分层与历史归档 + 本地统一运行锁与 `resume_wait` / `worktree_fork` 接管）
> - **PR 2（`feat/366-tailscale-peer-federation`）**：Phase 3 + Phase 4（真实 Tailscale 自动检测 + 多级 `.ts.net` CORS 修复 + 可选 `tailscale serve` HTTPS + 同 Tailnet Conflux 节点自动发现与 Peer-to-Peer 联邦聚合 + 跨机运行锁同步）

---

## 0. 开发红线与仓库约束（实现前必读）

1. **共享类型唯一入口**：所有共享 TypeScript 契约均在 `packages/shared/src/index.ts`（不要新建 `types.ts`）；改动后必须先 `npm run build -w packages/shared`。
2. **SQLite Schema 演进**：当前 `SCHEMA_VERSION = 23`（位于 `apps/server/src/core/db.ts`）。新增列必须升到 `SCHEMA_VERSION = 24` 并采用与 `openDb()` 一致的幂等 `ALTER TABLE agent_threads ADD COLUMN ...` 写法；设置项复用现有 `app_settings` 表，不要另建设置表。
3. **测试隔离（防止污染既有套件）**：`startHttpServer()`（`apps/server/src/http/server.ts`）必须通过 `HttpServerOptions` 暴露 `discoveryOptions` 和 `federationOptions`（支持 `enabled: false` 与注入临时根目录/mock prober）。所有单元测试严禁读取开发机真实的 `~/.claude`、`~/.codex`、`~/.gemini`，必须使用 `mkdtempSync` 临时 fixture 目录。
4. **安全调用外部命令**：调用 `tailscale`、`claude`、`codex`、`git` 一律使用 `execFile` / `spawn`（`shell: false`）并设置明确超时（探测类命令 ≤ 2000ms），严禁字符串拼接 shell 命令。
5. **前端设计规范**：所有新增/修改的 React 组件必须遵守 `docs/DESIGN-TOKENS.md`（禁止写死原始灰阶颜色如 `text-gray-500` / `bg-slate-900`，字号不低于 11px，必须通过 `npm run check:tokens`）。
6. **代码注释规范**：代码注释只解释“为什么”，**严禁在代码注释中出现 GitHub Issue 或 PR 编号**。
7. **禁止修改现有核心语义**：不要破坏既有 Managed Executor（Claude / Codex / ACP）、Hook/MCP `/mesh/peers/heartbeat`、Mica Bridge（`apps/server/src/core/mica/`）和 Room/Workflow 编排。

---

## 1. 锁定产品契约与边界

| 维度 | 锁定要求 |
| --- | --- |
| **覆盖运行时** | **Claude Code**（`claude`）、**Codex CLI**（`codex`）、**Antigravity**（`antigravity`，同时扫描 `antigravity-cli` 与 IDE 版 `antigravity`） |
| **主列表分层** | ① 运行中（`lock.locked === true` 或 `state === "running"`）实时置顶；② 最近 **24 小时**内活跃会话直接展示；③ 超过 24 小时的历史会话收进「历史归档」按需搜索/导入 |
| **外部会话交互边界** | 默认只读实时观测（展示完整历史与增量 transcript）；设置项提供两种接管/发消息模式：`resume_wait`（等锁解开后按原 `cwd` + `external_session_id` 续聊）和 `worktree_fork`（在隔离 Git worktree 新开独立会话） |
| **统一运行锁语义** | **无论会话位于本机还是远程 Tailscale 节点，只要正在运行，工作台输入区必须立即上锁**（对话流继续实时只读滚动），直到本轮结束锁释放才放开；远程节点断线重连期间保持保护性锁定 |
| **多机网络范围** | 聚焦 **LAN + Tailscale Peer-to-Peer 自动联邦聚合**（零外部中继依赖）；传输层预留扩展接口，本次**不实现**公网 E2EE Relay |

---

## PR 1：Phase 1 + Phase 2 — 多运行时本地实时发现、Transcript 内容渲染与统一运行锁

### Task 1.1：扩展共享契约与数据库 Schema（v23 → v24）

**修改文件**：
- `packages/shared/src/index.ts`
- `apps/server/src/core/db.ts`
- `apps/server/src/core/threads/store.ts`

**具体改动**：
1. 在 `packages/shared/src/index.ts` 新增类型并扩展现有接口：
   ```ts
   export type TakeoverMode = "resume_wait" | "worktree_fork";

   export type ThreadOrigin = "managed" | "observed" | "hook_mcp" | "remote";

   export type SessionLockReason =
     | "running_turn"
     | "managed_executing"
     | "external_busy"
     | "remote_running"
     | "remote_disconnected";

   export type SessionLockSource =
     | "local_scanner"
     | "managed_executor"
     | "hook"
     | "remote_federation";

   export interface SessionLockState {
     locked: boolean;
     reason: SessionLockReason | null;
     source: SessionLockSource;
     host: string;
     updated_at: string;
   }

   export interface TranscriptItem {
     id: string;
     role: "user" | "assistant" | "tool" | "system";
     kind: "text" | "thinking" | "tool_use" | "tool_result" | "summary" | "error";
     text: string;
     tool_name?: string | null;
     tool_input?: string | null;
     timestamp: string;
     raw_offset: number;
   }

   export interface ThreadTranscriptResponse {
     thread_id: string;
     runtime: RuntimeId;
     available: boolean;
     items: TranscriptItem[];
     next_cursor: number; // byte offset for incremental polling/SSE sync
     has_more_before: boolean;
   }

   export interface ArchivedSessionSummary {
     runtime: RuntimeId;
     external_session_id: string;
     cwd: string;
     title: string;
     transcript_path: string | null;
     last_activity_at: string;
     source_variant?: string | null;
   }
   ```
2. 扩展 `LiveEventType`：增加 `"session.lock_changed" | "transcript.delta" | "federation.updated"`。
3. 扩展 `AgentThread`（全部可选字段，保持 100% 向后兼容）：
   - `origin?: ThreadOrigin;`
   - `transcript_path?: string | null;`
   - `source_variant?: string | null;`
   - `transcript_available?: boolean;`
   - `lock?: SessionLockState;`
   - `remote_node_id?: string | null;`
   - `remote_thread_id?: string | null;`
4. 在 `apps/server/src/core/db.ts`：
   - `SCHEMA_VERSION` 从 `23` 升至 `24`。
   - 在 `agent_threads` 建表 SQL 与 `openDb()` 迁移块中添加 3 个列（幂等 `ALTER TABLE`）：
     - `origin TEXT NOT NULL DEFAULT 'managed'`
     - `transcript_path TEXT`
     - `source_variant TEXT`
   - 新增唯一/查询索引：`CREATE INDEX IF NOT EXISTS idx_threads_runtime_ext ON agent_threads(runtime, external_session_id);`
5. 在 `apps/server/src/core/threads/store.ts`：
   - 更新 `ThreadRow`、`rowToThread()`、`createThread()`、`updateThread()`、`ensureMcpThread()` 持久化/读取 `origin`、`transcript_path`、`source_variant`。
   - 新增 `upsertObservedThread(db, input)`：按 `(runtime, external_session_id)` 查找现有记录（兼容 `id === external_session_id` 的既有 Hook/MCP 线程），存在则原地合并补充 `transcript_path`、`last_seen_at`、`state`、`pid`、`source_variant`（**绝不覆盖** `managed` 线程的 `origin`）；不存在则创建 `kind: "external", origin: "observed"` 线程，并按 `cwd` 关联已有 `project_id`（若目录尚未注册 project，保持 `project_id: null` 或复用现有 project 查找，不强行制造垃圾 project）。

---

### Task 1.2：实现三大运行时本地会话发现器（`apps/server/src/core/discovery/`）

**新建文件**：
- `apps/server/src/core/discovery/types.ts`
- `apps/server/src/core/discovery/claude-scanner.ts`
- `apps/server/src/core/discovery/codex-scanner.ts`
- `apps/server/src/core/discovery/agy-scanner.ts`
- `apps/server/src/core/discovery/coordinator.ts`

**各运行时扫描与锁状态机规范（务必防误锁与死锁）**：

1. **通用进程存活判定辅助函数**：
   - `isPidAlive(pid: number | null)`: 使用 `process.kill(pid, 0)`，捕获 `EPERM` 视为存活，`ESRCH` 视为已退出。
   - **新鲜度兜底常量**：`ACTIVE_WRITE_WINDOW_MS = 15_000`（15 秒内有写入），`STALE_LOCK_TIMEOUT_MS = 5 * 60_000`（若文件超过 5 分钟无变化且无存活 PID，强制判定解锁，杜绝死锁）。

2. **Claude Code 适配器（`claude-scanner.ts`）**：
   - 默认根路径：`~/.claude`（可通过 options 注入 `claudeHome`）。
   - 扫描源：
     - 活跃会话：`~/.claude/sessions/*.json`（解析 `pid`、`sessionId`、`cwd`、`startedAt`）。
     - 会话目录：`~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`（忽略 `<session-id>/subagents/` 作为独立主线程）。
     - 标题/cwd 辅助索引：`~/.claude/history.jsonl`（读取尾部最近记录快速提取 `display`/`project`）。
   - 锁判定（`locked: true` 条件）：
     - 对应 `sessions/*.json` 的 `pid` 存活 **且** 满足以下任一：
       - `.jsonl` 末尾最后一条有效记录处于未闭合轮次（`type === "user"`，或 `type === "assistant"` 且包含 `tool_use` 尚无后续 `tool_result` 或 `stop_reason === "tool_use"`）；
       - `.jsonl` 的 `mtimeMs` 在 `ACTIVE_WRITE_WINDOW_MS` 内持续增长。
     - 当末尾出现闭合的 `assistant` 文本回复（`stop_reason === "end_turn"` 且无未决 `tool_use`）或 PID 退出，立刻判定 `locked: false`。

3. **Codex CLI 适配器（`codex-scanner.ts`）**：
   - 默认根路径：`~/.codex`（可注入 `codexHome`）。
   - 扫描源：
     - 快速索引：`~/.codex/session_index.jsonl`（字段 `id`、`thread_name`、`updated_at`）。
     - Rollout 文件：`~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<session-id>.jsonl`（默认只扫最近 2 天目录以保证毫秒级扫描，归档搜索时再扫全量日期目录）。
     - 可选只读补充：`~/.codex/state_5.sqlite`（**必须以 `{ readonly: true, fileMustExist: true }` 打开且用 `try/catch` 兜底**，避免与正在写库的 Codex 进程冲突）。
   - 解析首条 `session_meta` 提取真实 `cwd` 与 `id`。
   - 锁判定（`locked: true` 条件）：
     - 读取 rollout 文件最后 16KB 尾部 JSONL 行；若最后出现 `turn_context` / `user_message` / `function_call` 但之后尚无 `task_complete` / `turn_aborted` / 最终 `agent_message` **且** 文件 `mtimeMs` 在 2 分钟内（或有活跃写入），判定 `locked: true`；遇到 `task_complete` / `turn_aborted` 或超时无更新立即判定 `locked: false`。

4. **Antigravity (AGY) 适配器（`agy-scanner.ts`）**：
   - 默认根路径：同时探测 `~/.gemini/antigravity-cli`（`source_variant: "antigravity-cli"`）和 `~/.gemini/antigravity`（`source_variant: "antigravity-ide"`），均支持测试注入。
   - 扫描源：
     - 活跃锁：`presence/<conversation-id>.lock`。
     - 摘要索引：`conversation_summaries.db`（只读打开 + `try/catch` 容错；若表结构变化或锁冲突，优雅降级直接扫 `brain/<conversation-id>/.system_generated/logs/transcript.jsonl`）。
     - 对话目录：`brain/<conversation-id>/.system_generated/logs/transcript.jsonl`。
   - 锁判定（`locked: true` 条件）：
     - `presence/<id>.lock` 存在 **且**（`transcript.jsonl` 在 `ACTIVE_WRITE_WINDOW_MS` 内有写入，或最后一条记录为待处理的用户输入/工具调用未闭合）；锁文件消失或本轮 assistant 回复已落盘且超过写入静默窗即判定 `locked: false`。

5. **协调器（`coordinator.ts`）**：
   - 单例/实例托管在 `startHttpServer()`（支持 `discoveryOptions?: { enabled?: boolean; pollIntervalMs?: number; claudeHome?: string; codexHome?: string; agyHomes?: string[] }`）。
   - 启动时立即执行一次 `scanOnce()`，随后通过 `fs.watch`（防抖 400ms，macOS/Windows 均兼容，`try/catch` 容错不存在的目录）+ 低频周期兜底（默认 3000ms）持续同步。
   - **24 小时窗口分层**：
     - 仅将「活跃运行中」或「`last_activity_at` 在最近 24 小时内」的发现会话自动 `upsertObservedThread` 进主 `agent_threads` 表；
     - 超过 24 小时的历史会话保留在内存/按需索引，由 `searchArchivedSessions()` 提供搜索，用户点「导入/查看」时再按需写入或直接读取 transcript。
   - **统一锁合并优先级（`resolveEffectiveLock(thread)`）**：
     1. 若为 `managed` 线程且 `ThreadManager` 正在执行 turn ⇒ `locked: true, source: "managed_executor", reason: "managed_executing"`；
     2. 若 Hook 刚上报 running 状态且未收到 `Stop`（在超时窗口内）⇒ `locked: true, source: "hook", reason: "running_turn"`；
     3. 否则采用 `LocalSessionScanner` 实时判定的 `lock` 状态；
     4. 只要 `lock.locked` 发生变化，立即通过 `publishLiveEvent({ type: "session.lock_changed", thread_id, payload: { lock } })` 推送 SSE，并同步更新 `thread.state`（`running` ↔ `idle`）。

---

### Task 1.3：实现三运行时增量 Transcript 解析器与 HTTP API

**新建文件**：
- `apps/server/src/core/discovery/transcript-reader.ts`

**修改文件**：
- `apps/server/src/http/routes/threads.ts`
- `apps/server/src/http/server.ts`
- `apps/server/src/core/threads/executor.ts`（在 `decorateThread` 中附加 `lock` 与 `transcript_available`）

**具体改动**：
1. `transcript-reader.ts`：
   - 实现 `readTranscript(runtime, transcriptPath, opts?: { cursor?: number; limit?: number })`:
     - 使用 `openSync` / `readSync` 从指定 `cursor` 字节偏移增量读取（首次无 cursor 时从文件尾部读取最近 256KB 或分页读取，避免 100MB 大 transcript 卡死主线程）。
     - 逐行 `JSON.parse`，对**半行写入/截断行**（最后一行未以 `\n` 结尾或 JSON 不完整）不报错且不推进偏移，留待下次增量继续读。
     - 分别实现 3 套纯函数行映射器：
       - `parseClaudeLine`：`user` / `assistant`（拆出 `text`、`thinking`、`tool_use`、`tool_result`）/ `summary`。
       - `parseCodexLine`：`event_msg`（`user_message` / `agent_message` / `agent_reasoning`）/ `response_item`（工具调用与输出）。
       - `parseAgyLine`：兼容 `transcript.jsonl` 紧凑字段（用户消息、助手输出、工具调用/返回；遇到 `truncated_fields` 保留可读摘要）。
   - 当 `coordinator.ts` 检测到某个活跃线程的 `transcript_path` 文件大小增长且该线程当前被订阅/活跃时，增量读取新增 `TranscriptItem[]` 并通过 `publishLiveEvent({ type: "transcript.delta", thread_id, payload: { items, next_cursor } })` 实时推送！
2. `apps/server/src/http/routes/threads.ts` 新增接口：
   - `GET /threads/:id/transcript?cursor=<number>&limit=<number>`：返回 `ThreadTranscriptResponse`（对本地外部会话直接读取本地 transcript；若为远程联邦线程，Phase 4 透传至远程节点）。
   - `GET /threads/archive?q=<keyword>&runtime=<claude|codex|antigravity>&limit=<number>`：检索 24h 以前的历史会话列表（返回 `ArchivedSessionSummary[]`）。
   - `POST /threads/archive/import`：将用户选中的某条历史归档会话导入主列表并返回完整 `AgentThread`（后续即可查看 transcript 或接管）。
   - `GET /settings/takeover` & `PUT /settings/takeover`（读写 `app_settings` 中 `takeover_mode`，默认 `"resume_wait"`）。
   - `POST /threads/:id/takeover`（请求体 `{ prompt: string; mode?: TakeoverMode }`）：
     - 优先使用请求体 `mode`，否则读取全局设置 `takeover_mode`；
     - 若 `mode === "worktree_fork"`：校验 `thread.workdir` 为 git 仓库（非 git 仓库返回明确 400 提示），读取最近 transcript 摘要作为上下文，调用现有 `ThreadManager.createAndStartThread({ ..., use_worktree: true, runtime: thread.runtime, initial_prompt })` 创建独立新会话并返回 `{ mode: "worktree_fork", thread: newThread }`；
     - 若 `mode === "resume_wait"`：
       - 先实时检查 `lock.locked`；**若当前上锁，立即返回 `409 Conflict`（含 `{ code: "SESSION_LOCKED", lock }`），严禁抢占！**
       - 若已解锁：标记本地临时执行锁（`locked: true, reason: "running_turn"`），调用现有 `buildWakeCommand`（`apps/server/src/core/hooks.ts`：`claude --resume <id> -p <prompt>` / `codex exec resume <id> <prompt>` / `agy chat --resume <id> <prompt>`）在原 `cwd` 异步执行，执行期间持续保持锁，进程退出后释放锁并广播 `session.lock_changed` 与最新 `transcript.delta`。

---

### Task 1.4：前端工作台 UI（分层列表 + Transcript 视图 + 统一运行锁 + 接管模式设置）

**修改文件**：
- `apps/web/src/api.ts`（新增 transcript / archive / takeover / settings API）
- `apps/web/src/hooks.ts` & `apps/web/src/use-live-events.ts`（订阅 `session.lock_changed`、`transcript.delta`、`federation.updated` 实时刷新 React Query 缓存）
- `apps/web/src/components/WorkspaceSidebar.tsx`：
  - 将会话分组/排序明确体现：**运行中（带锁定/呼吸灯徽章）置顶 → 最近 24h 活跃 → 底部「历史归档」搜索入口**（弹出/展开历史搜索并支持一键导入查看）。
- `apps/web/src/components/AgentWorkbench.tsx`：
  - 对 `kind === "external"` 且 `transcript_available` 的会话，加载并实时追加渲染 `GET /threads/:id/transcript` 返回的历史与增量消息/工具调用（空数据时给出清晰提示，不再是一片空白）。
  - **统一运行锁遮罩/横幅（核心交互）**：
    - 只要 `activeThread.lock?.locked === true`（无论本机还是远程节点）：
      - 对话区保持完整可读与自动滚动最新流式输出；
      - 输入框与发送按钮立即禁用并覆盖清晰的锁定条：`该会话正在 [host] 上运行中，屏幕已锁定，待本轮结束后自动解锁`（配锁图标与来源标签）；
      - 若锁定原因不是远程断线，在锁定条右侧提供快捷按钮「改用 Worktree 新开分支会话」（直接以 `worktree_fork` 分叉，不干扰运行中的原会话）。
    - 当 `lock.locked` 变为 `false` 时，SSE 触发瞬间自动解锁输入框，用户按当前默认接管模式（`resume_wait` 或 `worktree_fork`）发送消息。
- `apps/web/src/components/SettingsView.tsx`：
  - 新增「外部会话接管策略」设置项：单选切换 `Resume 原会话（运行中上锁等待结束）` vs `Worktree 新开会话`（持久化调用 `PUT /settings/takeover`）。

---

## PR 2：Phase 3 + Phase 4 — 真实 Tailscale 自动检测、CORS 修复与多机 Peer-to-Peer 联邦

### Task 2.1：修复多级 MagicDNS CORS Bug 与实现真实 Tailscale 检测器

**新建文件**：
- `apps/server/src/core/tailscale/detector.ts`
- `apps/server/src/core/tailscale/serve.ts`

**修改文件**：
- `packages/shared/src/index.ts`（新增 `TailscalePeerInfo`、`TailscaleStatusSnapshot`、`FederationNodeInfo`、扩展 `SystemNetworkInfo` 增加 `tailscale?: TailscaleStatusSnapshot`）
- `apps/server/src/http/server.ts`（修复第 42 行正则）
- `apps/server/src/core/hooks.ts` & `apps/server/src/http/routes/mesh.ts`

**具体改动**：
1. **修复 CORS（`apps/server/src/http/server.ts`）**：
   - 将 `[a-z0-9-]+\.ts\.net` 修正为 `(?:[a-z0-9-]+\.)+ts\.net`，确保 `<machine>.<tailnet>.ts.net` 多级域名全部放行。
2. **跨平台 Tailscale 检测（`detector.ts`）**：
   - 探测二进制候选路径（按平台）：
     - macOS：`/Applications/Tailscale.app/Contents/MacOS/Tailscale`（App Store & Standalone 版）、`/opt/homebrew/bin/tailscale`、`/usr/local/bin/tailscale`、`PATH` 中 `tailscale`；
     - Windows：`C:\Program Files\Tailscale\tailscale.exe`、`PATH` 中 `tailscale.exe`；
     - Linux：`PATH` 中 `tailscale`、`/usr/bin/tailscale`。
   - 执行 shell-free `execFile(bin, ["status", "--json"], { timeout: 2000 })`；若 Linux/Homebrew 存在 `/var/run/tailscale/tailscaled.sock` 也可回退 LocalAPI `GET /localapi/v0/status`（`Host: local-tailscaled.sock`）。
   - 解析 `BackendState`、`Self.TailscaleIPs`（优先 IPv4）、`Self.DNSName`（去尾部 `.`）、`Peer` 字典（提取每个对端的 `ID`、`HostName`、`DNSName`、`TailscaleIPs[0]`、`Online`、`OS`）。
   - 若 Tailscale 未安装或未运行，回退网卡扫描提供 LAN 地址，但**明确返回 `installed: false` / `running: false`**，不再把普通 VPN/代理 CGNAT 网卡误报为 Tailscale。
   - 结果缓存 5 秒（支持显式 `?refresh=1` 强制刷新），避免前端轮询反复 fork 进程。
3. **可选 `tailscale serve` HTTPS 支持（`serve.ts`）**：
   - `getTailscaleServeStatus(port)`：调用 `tailscale serve status --json` 判断当前端口是否已开启 HTTPS 反向代理并返回 `https://<magic_dns>`。
   - `enableTailscaleServe(port)` / `disableTailscaleServe(port)`：显式触发 `tailscale serve --bg <port>` / `tailscale serve --https=443 off`（仅在用户点击 UI 按钮时执行，绝不在启动时擅自修改用户 Tailscale 配置）。
   - 在 `mesh.ts` 新增 `POST /system/tailscale/serve`（`{ enabled: boolean }`）并升级 `GET /system/network` 返回完整 `tailscale` 快照。

---

### Task 2.2：多机 Peer-to-Peer 联邦协议与自动聚合器

**新建文件**：
- `apps/server/src/core/federation/types.ts`
- `apps/server/src/core/federation/peer-prober.ts`
- `apps/server/src/core/federation/aggregator.ts`
- `apps/server/src/http/routes/federation.ts`

**修改文件**：
- `apps/server/src/http/server.ts`（注册 `registerFederationRoutes` 与 `startFederationAggregator` / `stopFederationAggregator`）
- `apps/server/src/http/routes/threads.ts`（聚合本地 + 远程线程，并按 `remote_node_id` 透明路由 transcript / takeover 请求）
- `apps/server/src/http/routes/mesh.ts`（跨机 `ask_peer` / `createMeshCall` 支持转发到远程联邦节点）

**具体改动**：
1. **稳定节点身份（`node_id`）**：
   - 首次启动在 `app_settings` 持久化一个随机 UUID 作为本机 `federation_node_id`，搭配 `hostname()` 与 `process.platform`。
2. **联邦服务端接口（`apps/server/src/http/routes/federation.ts`）**：
   - **安全准入中间件**：仅放行来自 loopback（`127.0.0.1`/`::1`）、RFC1918 LAN、Tailscale `100.64.0.0/10` 的远端 IP；若 `app_settings` 中配置了可选 `federation_secret`，校验请求头 `X-Conflux-Federation-Secret`（使用 `timingSafeEqual`）。
   - 接口清单：
     - `GET /api/federation/info`：返回 `{ node_id, hostname, platform, version, port, active_threads, locked_threads }`
     - `GET /api/federation/threads`：返回本机**本地线程**（注意：严禁把聚合来的二级远程线程再二次广播出去，彻底杜绝环路！）
     - `GET /api/federation/threads/:id/transcript`：返回本地线程的 transcript
     - `GET /api/federation/events`：SSE 推送本机 `thread.updated`、`session.lock_changed`、`transcript.delta`
     - `POST /api/federation/threads/:id/takeover`：执行本机线程的 `resume_wait` 或 `worktree_fork`（严格校验本机 `lock`，上锁时返回 `409 Conflict`）
     - `POST /api/federation/mesh/calls`：接收远程发起的跨机 `ask_peer` 调用并注入本机目标会话收件箱。
3. **同 Tailnet 自动探测（`peer-prober.ts`）**：
   - 定期（默认 15s，支持手动触发刷新）从 `TailscaleDetector` 获取在线 `Peer` 列表（排除本机），加上用户在设置中手动添加的 LAN/Tailscale 地址，并发（限制并发度 ≤ 6、单请求超时 1500ms）请求 `http://<peer-ip>:<port>/api/federation/info`（若探测到 `https_url` 优先尝试 HTTPS）。
   - 校验返回的 `node_id !== localNodeId`（防止回环探测到自己）。
4. **联邦聚合器与跨机统一锁同步（`aggregator.ts`）**：
   - 对每个发现的在线远程节点维护 1 条 SSE 长连接（`GET /api/federation/events`），断线采用指数退避重连（1s → 2s → 5s → 15s）。
   - 在内存中缓存每个远程节点的线程列表（使用全局无冲突复合 ID `remote::<node_id>::<thread_id>` 呈现给前端，同时保留 `remote_node_id` 与 `remote_thread_id`）。
   - **跨机运行锁端到端保证**：
     - 远程节点推送 `session.lock_changed` → 聚合器毫秒级更新缓存并以 `thread_id: remote::<node_id>::<id>` 转发 `session.lock_changed` 到本机前端 SSE → **本机屏幕立即上锁或解锁**；
     - 远程节点 SSE 断线重连中 → 将该节点下所有远程线程的 `lock` 置为 `{ locked: true, reason: "remote_disconnected", source: "remote_federation", ... }` 并广播，防止网络抖动期间误提交；重连成功拉取最新快照后自动恢复真实锁状态。
5. **前端 Tailscale 状态与联邦管理 UI**：
   - 修改 `apps/web/src/components/ConnectAndHistoryModals.tsx`、`apps/web/src/components/LiveMeshGraph.tsx`、`apps/web/src/components/SettingsView.tsx`：
     - 展示真实 Tailscale 状态（已连接 / 未登录 / 未安装）、本机 Tailscale IP、MagicDNS、可选 `tailscale serve` HTTPS 一键开关；
     - 展示同 Tailnet 自动发现的远程设备列表（在线状态、活跃会话数、一键刷新扫描、手动添加节点、可选联邦密钥设置）；
     - 左侧栏与 `LiveMeshGraph` 按「设备（本机 / 远程 Tailscale 设备）→ 目录 → 会话」分组展示，并为运行中的本地/远程节点统一显示运行锁徽章。

---

## 2. 必须交付的测试与验收门禁

### 单元测试与集成测试清单
1. `apps/server/src/test/discovery-scanners.test.ts`（PR 1）：
   - 临时 fixture 覆盖 Claude / Codex / AGY 三运行时发现；
   - 验证锁状态机：运行中上锁 → 本轮结束解锁 → 死 PID / 超时锁自动释放（无死锁）；
   - 验证 24h 活跃进主列表、超过 24h 进 `/threads/archive` 并支持按需导入；
   - 验证与既有 Hook/MCP/Managed 线程按 `(runtime, external_session_id)` 去重合并，无重复记录。
2. `apps/server/src/test/transcript-reader.test.ts`（PR 1）：
   - 覆盖三家 `.jsonl` 完整解析、byte-offset 增量读取、末尾半行截断容错；
   - 验证 `POST /threads/:id/takeover`：`resume_wait` 在上锁时返回 `409 Conflict`、解锁后正常执行；`worktree_fork` 在上锁时仍可正常创建新 worktree 会话。
3. `apps/server/src/test/tailscale-detector.test.ts`（PR 2）：
   - Mock `tailscale status --json`（在线 / NeedsLogin / 未安装回退 / macOS App Store 路径）；
   - 验证 `isAllowedCorsOrigin()` 放行 `https://macbook.tail1234.ts.net` 多级 MagicDNS 域名并拒绝非受信任公网域名。
4. `apps/server/src/test/federation.test.ts`（PR 2）：
   - 同机启动两个隔离 `CONFLUX_HOME` + 不同端口的 `startHttpServer()` 实例模拟双机联邦；
   - 验证自动发现、远程线程聚合（且无环路二次广播）、远程 transcript 拉取、**远程节点运行中自动上锁 → 结束后自动解锁 → 远程断线保护性锁定**、以及远程 `takeover` 锁冲突返回 `409`。
5. `apps/web/test/`（PR 1 + PR 2）：
   - 覆盖工作台运行锁覆盖层渲染与解锁态恢复、`SettingsView` 接管模式切换、历史归档搜索交互、Tailscale 状态面板渲染。

### 每个 PR 提交前必须全部通过的本地门禁
```bash
npm run build
npm run lint
npm run check:tokens
npm run check:secrets
npm test -w apps/server
npm run test:process-e2e -w apps/server
npm test -w apps/web
npm run test:desktop
```
