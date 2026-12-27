# 仓库指南

## 治理与协作

- 发现新问题先查 issue（无匹配则新建），从最新 `dev` 切出 `<type>/<issue>-<slug>`（用 `feat` 而非 `feature`；worktree 放 `.worktrees/<branch>`），使用 Conventional Commits。
- **显式推送**：任何 push 前必须先在对话中告知分支与提交；拒绝权限即用户意图，禁止绕行。
- **分级合并**：无行为变更的 `docs`/`chore` PR 全绿后可自动合并；`feat`/`fix` PR 即使全绿也留给用户手动合并。
- PR 操作仅用 `gh` CLI；`dev -> main` 需用户确认；合并后清理本地分支。
- **发版版本号规范（`v26.日期.版本号`）**：后续所有正式发版统一采用 `v<YY>.<日期>.<序号>` 格式（例如 `v26.1227.1`；`package.json` / `Cargo.toml` / `tauri.conf.json` 中使用符合 SemVer 的无前导零数字格式，如 `26.1227.1` 或 1 月 5 日用 `26.105.1`），同一天多次发版依次递增末尾序号（从 `1` 开始）。
- **发版全量文档同步**：每次发布新版本（`dev -> main` 或版本号递增）时，必须同步更新官网 VitePress 文档（`docs/`，含中英首页 `docs/index.md` / `docs/en/index.md`、指南 `docs/guide/**` / `docs/en/guide/**` 与 `docs/public/llms.txt`）、双语 README（`README.md` / `docs/README.en.md`）、`CHANGELOG.md` 以及所有面向用户的其他文档，确保任意形式的文档都与新版本能力保持一致，并验证 `npm run docs:build` 通过。
- `AGENTS.md` 与 `CLAUDE.md` 同步维护（英/中并行）。

## Pull Request 规范

所有合入 `dev`（以及发版合入 `main`）的 PR 均须按大型开源项目审阅标准编写，确保维护者无需猜测即可看清改动意图、影响面与实测证据：

- **粒度与目标分支**：一个 PR 只解决一个聚焦主题或单一 Issue（标题遵循 Conventional Commits：`<type>(<scope>): <summary> (#<issue>)`），严禁夹带无关修复或顺手重构；大改动拆分为独立小 PR。日常 PR 一律以 `dev` 为 base，`dev -> main` 发版 PR 仅在用户确认后发起。
- **PR 描述必须明确列出的核心要素**（全部必填，禁止留空占位或只打空勾不写依据）：
  1. **摘要与动机（Summary & Motivation）**：说明**为什么**需要此改动、**解决了什么根因/痛点**，以及用户可感知的行为变化。
  2. **关联 Issue（Linked Issue）**：正文写明 `Closes #<issue>`（拆分子 PR 时写 `Refs #<issue>`）。
  3. **关键改动与架构边界（Key Changes & Architecture Boundary）**：列出涉及模块/核心文件，并显式标出新增或变更的 HTTP/SSE 路由、`#[tauri::command]` 与桌面 ACL 权限、`@conflux/shared` / `@conflux/plugin-sdk` 契约、数据库迁移或持久化存储键（`localStorage` / 配置）。
  4. **兼容性、安全与回滚（Compatibility, Security & Rollback）**：说明是否存在破坏性变更、对存量会话/配置/数据目录的向后兼容策略、权限与密钥边界、以及出现问题时的回滚方式（无破坏性变更时显式注明 `无`）。
  5. **实测验证证据（Verification Evidence）**：列出**实际运行过的命令与真实结果数据**（禁止凭记忆报绿，禁止篡改或放宽断言/阈值）：
     - 基础构建与静态守卫：`npm run build`、`npm run lint`、`npm run check:tokens`、`npm run check:invariants`、`npm run check:secrets`；
     - 对应受影响测试：`npm test -w apps/server`、`npm run test:process-e2e -w apps/server`（串行）、`npm test -w apps/web`、`npm run test:desktop`、`npm run test:e2e:web`、`node scripts/e2e/chat-first-smoke.mjs`（未涉及项需明示跳过原因）。
  6. **视觉与真实运行态证明（Visual / Runtime Proof）**：涉及前端 UI、动效或桌面壳改动时，必须提供改前/改后截图、Playwright 布局几何断言或真实桌面包验证说明，并覆盖空态、已停止/冷启动、`observed` 会话与报错重试路径。
  7. **文档同步（Documentation Sync）**：说明双语文档（`AGENTS.md` / `CLAUDE.md`、`README.md` / `docs/README.en.md`、VitePress 指南）是否已同步更新或无需改动的原因。
- **合入前后卫生**：合入前彻底解冲突且确认必需 CI 全绿，禁止夹带调试日志、临时文件、敏感凭据或新增规则屏蔽（`eslint-disable`、`@ts-ignore`）糊弄过检；合入后立即清理已合并的远端/本地分支及 `.worktrees/<branch>`。

## 全链路闭环铁律（禁止半拉子交付）

任何面向用户的新功能、SDK 能力或缺陷修复，在宣告完成前必须做到**全链路闭环、前后端闭环、逻辑闭环**——严禁只写后端路由/接口不接前端、严禁留孤儿 `api.*` 方法、严禁功能藏在真实会话压根看不到的死角里：

- **全栈纵向闭环**：必须完整打通「底层协议 / 核心逻辑 → HTTP/SSE 路由 → `apps/web/src/api.ts` → 前端可发现的交互入口 → 自动化测试」。只要 `api.*` 在 `apps/web/src/` 中调用数为 0，就**不算完成**。
- **前后端与桌面端 ACL 闭环**：新增 HTTP 接口必须有对应前端真实消费；在 `apps/desktop-tauri/src-tauri/src/lib.rs` 注册的每一个 `#[tauri::command]`，必须同步加入 `permissions/conflux-commands.json` 并在 `capabilities/default.json` 对 `http://127.0.0.1:*` / `http://localhost:*` 放行（Tauri v2.13+ Release 包会直接 ACL 拦截未授权的本地服务远程源命令）。
- **逻辑与真实运行态闭环**：不只测 happy path——必须覆盖未连接/已停止的 `managed` 会话、`observed` 外部发现会话、首轮无数据空态、报错重试与真实桌面包运行验证，避免「单测 mock 全绿、真实打开用不了」。
- **需求与防退化闭环**：每次修改或重构已有交互形态时（如将停靠侧栏改为卡片式浮层），必须显式回查用户之前对该界面的全部硬约束（如不遮挡会话区、不展示多余数字、工作区与会话边界分离），并用单测或 Playwright 几何断言锁定，严禁改了新形态却把旧约束悄悄改丢。
- **打包与交付链路闭环**：任何涉及桌面资源、环境变量开关或运行时的新能力，必须完整打通「staging 脚本 → Tauri 打包配置（`tauri.bundle.conf.json`）→ 运行时解析 → 真实打包验证」全链路，严禁只写脚本与运行时读取却漏接 bundler 映射。
- **发版与部署结果闭环**：合并发版 PR 或推送 Tag 绝不等于「已发版」——必须跟踪 GitHub Actions（`Release` 与 `Deploy GitHub Pages`）直至三端构建与 `Publish GitHub Release` 全部变绿，并用 `gh release view <tag>` 实证 `Latest`、三端签名安装包与 `latest.json` 真实上线，同时核对 `main` / `dev` 同步状态后，才允许向用户报告发版完成。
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
