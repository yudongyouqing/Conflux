# 仓库指南

## 治理与协作

- 发现新问题先查 issue（无匹配则新建），从最新 `dev` 切出 `<type>/<issue>-<slug>`（用 `feat` 而非 `feature`；worktree 放 `.worktrees/<branch>`），使用 Conventional Commits。
- **显式推送**：任何 push 前必须先在对话中告知分支与提交；拒绝权限即用户意图，禁止绕行。
- **分级合并**：无行为变更的 `docs`/`chore` PR 全绿后可自动合并；`feat`/`fix` PR 即使全绿也留给用户手动合并。
- PR 操作仅用 `gh` CLI；`dev -> main` 需用户确认；合并后清理本地分支。
- `AGENTS.md` 与 `CLAUDE.md` 同步维护（英/中并行）。

## 全链路闭环铁律（禁止半拉子交付）

任何面向用户的新功能、SDK 能力或缺陷修复，在宣告完成前必须做到**全链路闭环、前后端闭环、逻辑闭环**——严禁只写后端路由/接口不接前端、严禁留孤儿 `api.*` 方法、严禁功能藏在真实会话压根看不到的死角里：

- **全栈纵向闭环**：必须完整打通「底层协议 / 核心逻辑 → HTTP/SSE 路由 → `apps/web/src/api.ts` → 前端可发现的交互入口 → 自动化测试」。只要 `api.*` 在 `apps/web/src/` 中调用数为 0，就**不算完成**。
- **前后端与桌面端 ACL 闭环**：新增 HTTP 接口必须有对应前端真实消费；在 `apps/desktop-tauri/src-tauri/src/lib.rs` 注册的每一个 `#[tauri::command]`，必须同步加入 `permissions/conflux-commands.json` 并在 `capabilities/default.json` 对 `http://127.0.0.1:*` / `http://localhost:*` 放行（Tauri v2.13+ Release 包会直接 ACL 拦截未授权的本地服务远程源命令）。
- **逻辑与真实运行态闭环**：不只测 happy path——必须覆盖未连接/已停止的 `managed` 会话、`observed` 外部发现会话、首轮无数据空态、报错重试与真实桌面包运行验证，避免「单测 mock 全绿、真实打开用不了」。
- **界面克制收口**：新增 SDK/高级能力优先采用纯图标 + 悬停详情卡，或收纳进已有弹窗/抽屉，禁止在对话框主栏无序堆叠文字胶囊和多余说明小字。

## 非自动化环境注意事项

- `npm run test:process-e2e -w apps/server` 需串行运行（并发套件负载会超出 2 秒进程探测超时）。
- 跨机 HTTP 访问需显式传 `-H 0.0.0.0`。
- 每个本地仓库执行一次 `npm run hooks:install` 即可在 `dev`/`main` 合并后自动清理旧残留并替换最新本地桌面包（`npm run refresh:desktop`；临时跳过可设 `CONFLUX_SKIP_POST_MERGE_REFRESH=1`）。
