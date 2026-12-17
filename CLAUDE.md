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

## 产品设计、动效与文案红线

UI 不好看就是 Bug，动画不优美、体验不自然就是 Bug：

- **视觉层级**：禁止无意义的装饰性小字、禁止无意义的解释性文案、禁止在功能界面随意添加 Slogan、禁止把页面塞得太满。禁止过度卡片化与容器套容器——优先用留白、`bg-tile` 底色与细分割线分组，描边留给输入框、分割线与选中态；颜色、阴影、渐变都必须有功能理由；允许高信息密度，但必须有清晰视觉层级。
- **交互与空间动效**：复杂度留在底层，界面尽可能简单。浮层与模态框必须具备空间连续性（`ModalShell` 统一遮罩 + 微缩进出场；`AnchoredPopover` 按触发点设置 `transform-origin`，退场比入场更短更快）；二级功能按需平滑展开（使用 `SmoothDisclosure`，禁止生硬跳变的 `<details>`）；每次操作必须即刻反馈；日常操作克制，仅在首次引导/关键时刻保留克制仪式感。禁止 `transition-all`（显式声明变更属性），可滚动浮层/抽屉必须加 `overscroll-contain`，全站遵守 `prefers-reduced-motion`。
- **产品文案**：说人话，一句话只表达一个意思；禁止 PRD 腔、咨询报告腔与向用户解释内部架构实现（如 `Shadow DOM`、`语义设计令牌`、`协议层硬约束`、`transcript`）；开发者日常通用词（`Worktree`、`MCP`、`Git`、`PR`、`CLI`、`Token`、`Skill`、`Agent`）自然保留，无需生硬口语化；能删掉 30% 的文案就继续删；后台处理尽量无感。
- **产品哲学**：功能可用只是基本要求；即使用户只看一次的 Onboarding 也值得反复打磨；Web 与桌面端保持统一设计语言；AI 负责实现，产品判断与审美决策由人主导。

## 非自动化环境注意事项

- `npm run test:process-e2e -w apps/server` 需串行运行（并发套件负载会超出 2 秒进程探测超时）。
- 跨机 HTTP 访问需显式传 `-H 0.0.0.0`。
- 每个本地仓库执行一次 `npm run hooks:install` 即可在 `dev`/`main` 合并后自动清理旧残留并替换最新本地桌面包（`npm run refresh:desktop`；临时跳过可设 `CONFLUX_SKIP_POST_MERGE_REFRESH=1`）。
