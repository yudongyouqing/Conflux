# CLAUDE.md

Conflux（兼容别名 muiltchat）：本地优先的 AI 编程会话协作工作空间。Tauri v2 桌面壳 + React 工作空间 + Fastify/SQLite 内核，MCP/HTTP/CLI 三接口共用同一 core。

## 分支流向

开发目标是 **dev**（feat/fix 分支 PR → dev）；main 只接受 dev 的 PR（main-merge-gate 强制）。禁止直推任何受保护分支。

发现新问题的标准流程：**先搜 issue → 没有就创建 → 从最新 dev 开新分支**（分支与 issue 对应，PR 链接 issue）。

分支命名规范：`<type>/<slug>`，type 与 Conventional Commits 一致（`feat` / `fix` / `docs` / `ci` / `chore` / `refactor` / `test`，统一 `feat` 不用 `feature`）；关联 issue 时 `<type>/<issue号>-<slug>`（如 `feat/13-channel-highlight`）；slug 为小写 kebab-case 英文、≤5 词、描述行为；不加 `-from-dev` 之类机制后缀；worktree 目录用 `.worktrees/<分支名>`。

Agent 协作规矩：

- **推送必须显式**：任何 push（直接命令、脚本内嵌、gh）之前必须在回复中明示要推的分支与提交；权限系统拒绝的推送不得换载体绕过。
- **合并分级**：docs/chore 等无行为变化的 PR，检查全绿后 agent 可自动合并；feat/fix 等改行为的 PR，检查绿后停在 open 等用户人工合并。
- **PR 操作走 gh CLI**（`gh pr create` / `gh pr merge --merge --auto`），不自制 API 脚本。
- **AGENTS.md 与 CLAUDE.md 双语并行维护**：任何规范变更两份同步改。
- **dev → main**：里程碑或积累一批 PR 后从 dev 发 PR 回 main，发起前经用户确认。合并后远端分支由 GitHub 自动删除（已开启），本地分支随手删。

## 常用命令

```bash
npm run dev:desktop        # Tauri v2 桌面开发模式（自动构建并复用/拉起本地 server）
npm run dev:all            # 同 dev:desktop（别名）；纯浏览器栈用 dev:web-stack
npm test -w apps/server    # server 回归测试（core 层）
npm run test:process-e2e -w apps/server  # 运行实例真实子进程 E2E（串行执行，勿与并行套件同时跑）
npm test -w apps/web       # web 单元测试
npm run test:desktop       # Tauri v2 桌面端测试（打包脚本单测 + Rust cargo test）
npm run build              # shared → server → web 全量构建
npm run lint               # eslint（server/web/shared 源码）
npm run check:tokens       # 设计令牌静态校验
npm run check:secrets      # 敏感信息扫描
npm run format             # prettier
```

端口：API 9527（`/docs` 有 OpenAPI）、Vite 5173。数据目录默认 `~/.muiltchat`（可用 `CONFLUX_HOME` 覆盖，v0.3.0 起不再读取 `MUILTCHAT_*` 环境变量；迁移见 docs/MIGRATION.md）。

## 架构边界（改代码前必读）

- `apps/server/src/core/` 是**唯一业务规则源**；HTTP/MCP/CLI 都是薄适配层，不写业务逻辑。
- HTTP 路由按资源拆在 `src/http/routes/*.ts`，共享 `ServerContext`（DB + 错误映射 + 审计助手），`server.ts` 只做引导。
- 原目录集成在 `core/hooks.ts`：本机网络自识别（Tailscale/RFC1918 优先）、Tier-1 原生 CLI hook 安装（claude/codex/agy）、Tier-2 原目录空闲唤醒（严格校验 session_id 与 cwd 存在后无头唤起原目录 CLI；入口 `conflux hook check` / `conflux wake <sessionId>`）。
- 受管执行端分层：`core/threads/executor.ts`（ThreadManager）是 runtime 无关的调度/状态机（队列、one-turn、exactly-once 终态回写、恢复对账、status/SSE 面）并组合各运行时适配器；`core/managed/adapter.ts` 只保留 RuntimeAdapter 接口；`core/managed-codex|managed-claude|managed-acp/` 是各运行时适配器（协议字段、版本闸门、帧归一化）。新运行时接入 = 实现 RuntimeAdapter。
- 本机会话实时发现独立在 `core/discovery/`：claude/codex/agy 三家扫描器 + 协调器（防抖 fs.watch + 低频轮询），24h 活跃分层进 `agent_threads` 并按 `(runtime, external_session_id)` 与既有 Hook/MCP 线程去重合并；`transcript-reader.ts` 按字节偏移增量解析三家 `.jsonl`（半行容错）；统一运行锁与接管（`resume_wait` / `worktree_fork`）在 `coordinator.ts`。探测默认关闭、仅 CLI `serve` 显式开启——单测严禁读取真实 `~/.claude` 等目录，一律注入临时 fixture。
- Tailscale 真实检测独立在 `core/tailscale/`：`detector.ts` 跨平台候选路径（macOS App Store 路径优先）+ shell-free `status --json` + LocalAPI socket 回退（5s 缓存），`serve.ts` 仅在用户显式点击时启停 `tailscale serve`；HTTP CORS 信任域已含多级 `.ts.net` MagicDNS。
- 多机联邦独立在 `core/federation/`：`peer-prober.ts` 探测同 Tailnet/手动节点（携带密钥头、并发受限），`aggregator.ts` 每节点一条 SSE 长连接、远程线程以 `remote::<node>::<id>` 复合 id 聚合、断线保护性锁定；`/api/federation/*` 只广播本机线程防环路；`assertPrivatePeerUrl` 限制探测目标为本机/内网/Tailscale 防 SSRF；诊断端点 `POST /federation/nodes/test` 仅 loopback。跨机访问需以 `-H 0.0.0.0` 启动（默认只绑 127.0.0.1）。
- Mica 外部终端桥接独立在 `core/mica/`：`client.ts` 封装 CLI 控制通道（一律 execFile/spawn + `shell:false`，`bad_target` 结构化错误码），`pane-id.ts` 归一 env/请求头里的 pane id，`watcher.ts` 单例维护唯一 `mica watch` 订阅（断连退避重连）+ 线程状态→标签徽标同步；pane 消失时自动清 `agent_threads.mica_pane_id` 绑定，CLI 缺失/未运行时全部优雅降级。绑定入口三通道：Claude hook 与 stdio MCP 读注入的 `MICA_PANE_ID`（`mica new-tab --env` 自动注入），Streamable HTTP MCP 只认 `X-Conflux-Mica-Pane-Id` 头、不读本机 env——远程主机不能继承本机 pane，防跨机冒用。`list_peers` 返回每 peer 的 `mica_pane_id`；`read_mica_snapshot` 只读工具供 Agent 无副作用拉终端快照；未装 Hook 的会话由 `pane-matcher.ts` 按标题/cwd/空闲度匹配归属；打开模式除 tab/window 外支持 `mode: "split"` 右侧分屏。UI 侧 pane 非零退出有提示条，可一键把快照发给当前 Agent 排查。

## 关键约定

- **MCP stdout 只输出 JSON-RPC**，日志一律 stderr（`src/log.ts` 的 pino sink）。
- **注释不写 GitHub 编号**：issue/PR 号只出现在 commit message 和 PR 描述里；代码注释解释"为什么"，让读者不跳转工单也能看懂。
- Claude hooks 跑的是 `apps/server/dist/` 编译产物——改 hook 相关逻辑后必须 `npm run build` 才生效。
- 平台陷阱：仓库源码行尾 LF（`.gitattributes` 归一），但工作副本常为 CRLF；写脚本改文件时锚点匹配要容忍 `\r`。
- Codex 硬约束：TUI 打开时线程写锁生效，任何进程无法 resume 该会话（"already has an active writer"）；且 codex 给 MCP 子进程净化环境，本机身份只能靠注入的会话 env（如 `MICA_PANE_ID`）与请求头显式传递，不能指望继承。
- 测试先行：涉及会话生命周期的缺陷先写可复现测试再修；完成声明须附实际跑过的命令与结果。

## 验证清单（提交前）

1. `npm test -w apps/server`（以及串行 `npm run test:process-e2e -w apps/server`）
2. `npm test -w apps/web`
3. `npm run test:desktop`（改动桌面运行时时）
4. `npm run build`
5. `npm run lint`（保持 0 error）、`npm run check:tokens`、`npm run check:secrets`
6. UI 改动：`npx playwright screenshot` 截图自查（playwright 已是 devDependency）；新组件遵守 [docs/DESIGN-TOKENS.md](docs/DESIGN-TOKENS.md)（令牌强制、禁裸灰阶、11px 字号地板、反模式清单）
