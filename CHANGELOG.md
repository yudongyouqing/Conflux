# 更新日志 / Changelog

所有重要变化都会记录在这里。自 `v26.1227.1` 起采用日历版本号 `v<YY>.<MMDD>.<build>`。

## [26.1227.2] - 2026-12-27

### 发布闭环、概览避让与桌面端打包修复 / Release Closure, Overview Clearance & Packaging Fixes

- **Windows 日历版本号 NSIS 打包与便携 Node 闭环**：新增 `resolve-bundle-config.mjs` 平台打包配置叠加器——Windows 正式发布仅构建签名 **NSIS** 安装包（规避 WiX `.msi` `minor <= 255` 限制，使 `26.MMDD.build` 三端发布全绿），并在启用 `CONFLUX_BUNDLE_NODE=1` 时自动将 `resources/node` 写入 Tauri bundler 配置，彻底打通 `staging → bundle → runtime` 链路。
- **概览卡片零遮挡避让与状态栏极简收口**：打开右上角卡片式概览浮层时，主对话区平滑预留右侧安全避让空间，确保卡片不压住 `导出 MD`、消息气泡与输入框；移除底部状态栏残留的 diff 行数（`+N -M`）与 PR 检查数，并将概览内 `"See all"` 统一中文化为「展开全部」。
- **CI 稳定性与治理规范**：修复 macOS CI 超大请求体 413 提前断连（`ECONNRESET`）偶发抖动，并在双语 `AGENTS.md` / `CLAUDE.md` 中正式补齐「需求防退化」「打包交付」「发版后流水线与资产核验」三条全链路闭环铁律。

## [26.1227.1] - 2026-12-27

### 工作区、会话体验与远端联邦对齐 / Workspace UX, Session Curation & Remote Parity

- **纯目录工作区与严格会话策展**：`+ 工作区` 严格聚焦本地项目目录管理（已发现目录 + 导入目录），与 `+ 新建`（新建会话）及「导入会话」边界分离；工作区仅保留三类明确来源（Conflux 托管、显式导入、MCP/Hook 外部会话），支持从活跃收件箱直接拖拽会话加入工作区，并实现本机与 Tailscale 远端机器 1:1 显示与操作对齐（含切机自动同步活跃会话）。
- **工作台与弹窗体验打磨**：推出卡片式浮层概览弹窗、单行停靠审批条（左侧命令 / 右侧放行或拒绝）、运行中 4 行遮罩 Live Tail 实时输出与失败自动展开、连续只读探索步骤自动合并折叠（`已查阅 N 步`）、首轮前原地切换引擎/Worktree 及已有会话一键迁入独立 Worktree；设置中心整合为单页连续滚动 + 左侧锚点跳转与滚动监听。
- **Antigravity 来源精准分类**：扫描器兼容读取 `conversation_summaries.db` 的 `source` 与 `app_data_dir` 元数据，精准区分 `AGY CLI`、`AGY App` 与 `AGY IDE`，并为所有非 CLI 会话提供一致的安全接管交接兜底。

### 安全加固、稳定性与性能大修 / Security Hardening, Reliability & Performance

- **默认安全边界收口**：桌面端与服务端默认仅绑定 `127.0.0.1`（LAN/跨机模式需显式开启），破坏性与管理端点统一增加回环守卫；跨机远程终端与敏感代理写入强制校验非空 `federation_secret`；`/mcp` 收紧会话身份绑定与失败订阅清理；修复 Windows 跨盘符路径穿越风险；合并 PR 与清理 Worktree 增加二次确认与未提交脏检查。
- **插件信任披露与透明边界**：项目级可执行插件的「信任并启用」升级为完整权限披露确认弹窗（列出声明权限、`network:` URL 前缀、`secrets:read`、`envFallback` 变量名、工具风险等级与 Web Component 脚本风险）；同步收紧 Skills `realpath` 隔离、`plugin_states` 复合主键与委派递归深度上限。
- **性能与生命周期优化**：Git / `gh` 子进程与每轮检查点转为异步执行，PR 详情轮询按需门控；ACP 流式分片改为瞬态帧 + 增量事件拉取；内嵌终端超时按进程树完整回收、工作区文件读取限定 256KB 上界；桌面端支持内嵌便携 Node 运行时优先解析（可选 `--bundle-node` / `CONFLUX_BUNDLE_NODE=1`）与启动阶段耗时日志（`db_ms` / `plugins_ms` / `routes_ms` / `listen_ms` / `total_ms`），并移除未挂载的历史死组件与 `@xyflow/react` 冗余依赖。

## [0.5.4] - 2026-12-22

### 跨机工作区与多 Agent 协作 / Cross-Machine Workspaces & Multi-Agent Mesh

- **侧边栏电脑 / Tailscale 切换器（方案 B）**：点击工作区顶部电脑胶囊即可在「本机」与在线 Tailscale 远端机器之间切换视角，支持跨机浏览项目目录、远程新建会话、透明文件树 / Git / 线程代理，并自动隐藏断连节点的旧数据。
- **跨机多 Agent 协作闭环（图谱即 Swarm）**：服务端打通跨机呼叫镜像、回复同步与 MCP 委派代理；输入框支持 `@peer` 直连建边（可选附带当前 Diff）与右下角同行回复停靠栏（一键投入对话）；实时拓扑图升级为单击进入、完整边数据流展示与看板视图。

### 桌面端冷启动提速与稳定性 / Desktop Cold-Start & Stability

- **桌面端冷启动 P0 提速**：使用 `esbuild` 将桌面端内嵌服务端打包为单文件（资源文件数从 6,428 降至 67，降幅 99%），注入 `NODE_COMPILE_CACHE` 并在桌面模式跳过 Swagger 初始化，大幅压低 Windows 首次与热启动耗时。
- **升级与重置兜底**：修复旧版 SQLite v36→v37 迁移崩溃（`no such column: remote_node_id`）及冷启动失败卡死问题；修复 `dev:desktop` 误读旧资源与 HTML 入口缓存；新增「设置 → 数据与重置」一键清空全部本地数据与设置，并将桌面冷启动等待超时放宽至 45 秒。

### 工作台体验、自定义皮肤与三家 Agent 补齐 / Workbench Polish, Skins & Agent Parity

- **Codex 原生 `$skill` 与 Antigravity IDE 接管兜底**：Codex 输入框支持任意位置 `$` 自动补全本地与实时 `skills/list` 技能并透传 `turn/start` 原生技能块；修复 `agy` CLI 无头恢复参数（`--resume ... -p`），并为无法原地 CLI 恢复的 `antigravity-ide` 会话提供原目录托管交接兜底（含无闪屏跳转与提示横幅）。
- **界面重构与自定义外观**：系统打磨视觉层级、空间连续动效与文案；重做 Git Review、浏览器式动态标签、按会话隔离的右侧面板状态、AGY 风格概览面板（默认展开 4+ PR 与按区块开关）、`k / M` 上下文格式、5h/7d 速率限额与底栏隔离；新增工作区表面皮肤与本地图片/视频动态背景引擎（含失焦暂停与低功耗静态模式）。
- **细节与平台修复**：修复 Claude 托管与外部 CLI 实时流式推送问题、macOS 红绿灯与 40px 顶栏对齐、插件市场分类（含通用分组）与离线运行时调优、打开系统默认终端，以及 13 项 UI/响应式/无障碍审查修复。

## [0.5.3] - 2026-12-16

### Tauri 2.13 远程源 ACL 自动更新修复 / Desktop ACL & Updater Fix

- 新增 `apps/desktop-tauri/src-tauri/permissions/conflux-commands.json` 并在 `capabilities/default.json` 中对本地 `http://127.0.0.1:*` / `http://localhost:*` 放行全部自定义 Tauri 命令（自动更新检查与下载安装、目录选择器、原生主题、显示窗口），彻底修复发布包中 Tauri 2.13 拦截自动更新与本地命令的问题；同步精简「设置 → 软件更新」多余说明小字。

### 对话框重做与离线本机直读 / Composer Overhaul & Offline Telemetry

- **极简单行对话框 + 统一 3-Tab 控制浮层（`ComposerControlHub`）**：收拢原先 7+ 个散落控制按钮，新增顶部轻状态带（默认零高度）、长粘贴自动折叠芯片（≥16 KiB / ≥300 行）、圆形毛玻璃向下箭头回到底部按钮。
- **AGY 风格两重级联模型下拉框（`ModelEffortSelect`）**：合并模型与思考强度为单个胶囊，一级选模型 ▸ 二级侧滑选思考强度（含键盘导航与防闪烁桥接），统一覆盖对话框、新建工作区与接力弹窗。
- **离线上下文用量 & 本机 MCP 直读（`offline-telemetry.ts`）**：无需唤醒子进程即可直接读取本机 Claude / Codex / Antigravity 会话日志尾部 token 用量、窗口占比、限额与本机/项目 MCP 服务器配置（零密钥回传），并将上下文圆环与 MCP 按钮统一为 150ms 悬停展开的单浮层卡片。

### 全栈 SDK 闭环与反逻辑修复 / Full SDK Closure & Logic Hardening

- 补齐后端 ↔ 前端 100% SDK 闭环：子代理运行记录与可用定义双视图、MCP 资源读取与 Codex 工具调用、Codex 分页历史回放（含条目翻页）与原生 `config/write`、工具白/黑名单与任务预算配置、Claude 运行时一键预热、Codex 权限预设点选与额外可写目录（`writableRoots`）、停止实时会话与二次确认永久删除、ACP/Antigravity 原生分叉与自定义 `acp` 引擎创建。
- 修复全仓库审计出的 18 项反逻辑行为：直连模式 Codex/ACP 原生分叉 409 死锁、离线 Codex 限额单位 100x 错配、未登录时登录入口被隐藏、流式输出滚动误关浮层、切会话脏状态残留、自动审批与结构化输出时间线展示、`/clear` 与离线 Codex `/compact`/`/review` 命令处理、设置页报错样式与侧边栏筛选逻辑等；清理废弃的 `SessionOpsBar.tsx`。

## [0.5.2] - 2026-12-16

### 三端发布打包优化 / 3-Platform Release & Packaging Fixes

- 桌面端资源打包（`stage-server-bundle.mjs`）排除 `@anthropic-ai/claude-agent-sdk-*` 平台自带独立 CLI 二进制包（约 300 MB）：彻底修复 Linux AppImage `linuxdeploy-plugin-gtk.sh`（`ldd`）打包失败，并将 Windows / macOS / Linux 安装包体积缩减约 300 MB，正式打通三端构建与 Minisign 签名自动更新清单 `latest.json` 发布。
- 补齐 `probeClaudeSdkModels()` 与 `prewarmClaudeIdleProcess()`（启动预热及 `POST /runtime/prewarm`）传递已解析的本机 `pathToClaudeCodeExecutable`，确保所有 `@anthropic-ai/claude-agent-sdk` 调用均稳定走用户本机 Claude CLI。

## [0.5.1] - 2026-12-16

### Tauri v2 签名自动更新 / Signed Desktop Auto-Updater

- 新增单通道（Stable）Tauri v2 自动更新能力（`tauri-plugin-updater` + `tauri-plugin-process` + Minisign 签名 + GitHub Releases `latest.json` 清单），支持启动 5 秒后静默检查、侧边栏可关闭更新提示、以及「设置 → 软件更新」版本检查、跳过版本与下载进度条；安装前自动停止本地 `ManagedServer` 以避免 Windows SQLite 文件锁冲突。

### 三端原生 SDK 全量补齐 / Complete Native SDK Parity (Claude · Codex · Antigravity ACP)

- **工作台实时调优与彩色 Diff（A 组）**：新增 Claude 调优浮层（Output Styles 发现/切换/重载、Fast Mode 开关、Effort 强度预设、Thinking Token 预算档位），并将实时轮次 Diff 升级为语义色阶 unified diff（含文件数、`+N/-M` 统计与一键复制）。
- **Claude Agent SDK（B1–B8）**：补齐 `context-1m-2025-08-07` 1M 上下文 Beta、工具白/黑名单与只读委派协议级禁写、`onUserDialog` 交互卡片桥接、子代理实时文本流与独立停控、`localSettings`/`userSettings` 持久化写回、`taskBudget`/`title`/`planModeInstructions`、官方历史会话读取兜底与按会话本地插件/技能白名单。
- **Codex App-Server（C1–C8）**：补齐内置账号 OAuth/设备码登录与登出、Guardian 严格审查一键放行、原生技能协议（`skills/list`、`skills/config/write`、`UserInput { type: "skill" }`）、`excludeTurns: true` 懒加载分页历史回放（`thread/turns/list`、`thread/items/list`）、原生配置/实验特性/权限预设管理、Windows 沙箱就绪检测与初始化、多端同步通知与 `mcpServer/tool/call` / `hooks/list`，以及 Codex 原生插件与应用面板。
- **Antigravity ACP（D1–D5）**：补齐内置认证/登出流、工作区内安全 `@file` 原生 `embeddedContext` 资源块、Streamable HTTP MCP 自动优先挂载（平滑回退 stdio）、`session/list` 与 `_meta.antigravity` 元信息展示，以及动态增删 `additionalDirectories`。

### 发布打包修复 / Packaging Fixes

- 修复 Linux AppImage 打包时误将 `@anthropic-ai/claude-agent-sdk-linux-x64-musl` 打入 glibc 产物导致 `linuxdeploy` 报缺少 `libc.musl-x86_64.so.1` 的问题，使 Windows / macOS / Linux 三端发布与 `latest.json` 生成完整打通。
- 消除 macOS 托盘图标 `TrayIconBuilder::icon_as_template` 弃用编译警告。

## [0.5.0] - 2026-12-15

### 插件系统与 Extension Host / Plugin System & Extension Host

- 新增零依赖插件开发套件 `@conflux/plugin-sdk`（`packages/plugin-sdk`），支持预打包 ESM 可执行插件在独立隔离的 Node.js Extension Host 子进程（双向 JSON-RPC 2.0）中运行。
- 新增本地多作用域插件发现（`builtin` / 全局 `~/.muiltchat/plugins/` / 项目级 `.conflux/plugins/`）与 Plugins Manager 管理界面；支持声明式及 CSS UI 主题插件、声明式视图与 Shadow DOM Web Component 视图、插件 `/` 斜杠命令以及只读事件钩子（`contributes.hooks.events`）。
- 内置参考可执行插件 `conflux.github`（`github.list_prs`、`github.comment_pr`、`/github-pr` 命令与 PR 视图）。
- 加固插件纵深安全边界：子进程环境变量白名单净化、项目级可执行插件 Workspace Trust 信任门禁、AES-256-GCM 加密插件密钥（前端仅掩码展示）、CSS 远程 `url()` / `@import` / `image-set()` 拦截与防转义绕过、网络权限前缀校验及 SSRF/符号链接/路径逃逸防护。

### 统一工具系统 / Unified Tool System

- 新增 `ToolRegistry` 统一工具网关：支持三级风险审批（`read` / `write` / `destructive`）、调用审计日志、动态同步暴露到 MCP Server（`conflux_tool__*` 命名空间，配置变更时推送 `sendToolListChanged`），并支持作为 Workflow DAG 中的工具节点直接编排。

### 原生 SDK 全能力对齐 / Full Native SDK Parity

- 全面打通 **Claude Agent SDK**、**Codex app-server** 与 **Antigravity ACP（`agy acp`）** 原生协议能力：实时模型发现与切换、后台任务与子智能体追踪（停止/切后台/子会话 transcript 查看）、动态 MCP 与 Codex MCP OAuth 登录及资源读取、原生会话操作（重命名/标签/归档/分叉/文件回滚/Codex 对话回退）、空闲预热（idle prewarm）、Prompt 建议、MCP Elicitation 交互表单卡片、账号与速率限制监控、Codex 原生代码审查（`review/start`）、预算/轮次/回退模型护栏、多目录与沙箱模式、Hook 可观测性，以及工作流结构化 JSON Schema 输出。

### 本地技能管理、多智能体委派与工作台增强 / Skills, Delegation & Workbench

- 新增本地 Skill Manager（统一扫描与部署 `.agents/skills`、`.claude/skills`、`.codex/skills`、`.gemini/skills` 全局与项目技能）以及输入框原生 `/` 斜杠命令自动补全。
- MCP Server 新增 3 个多智能体委派工具：`delegate_task`、`get_delegation_result`、`cancel_delegation`（支持只读审计模式与隔离 Git Worktree 并行编码，内置禁止 commit/push 护栏），使内置 MCP 工具总数达到 9 个（另加动态 `ToolRegistry` 插件工具）。
- 新增仓库 Pull Request 浏览器、远程线程 Mica SSH 只读浏览（SSH peek）、设置页重构，以及中英双语 VitePress 官网与文档站。

## [0.4.0] - 2026-12-02

### Tauri v2 桌面迁移（取代 Electron）

- 桌面端全面迁移 Tauri v2：原 Electron 壳退役（含 `electron-updater` 自动更新链路）；`dev:desktop` / `test:desktop` / 打包脚本切换到 `apps/desktop-tauri`，发布流水线产出 Windows NSIS/MSI、macOS DMG、Linux AppImage/deb/rpm 安装包（未签名）。
- 多运行时本地实时发现：无需安装 Hook 即可探测本机 Claude / Codex / Antigravity 会话（活 PID + 未闭合轮次锁判定、死锁兜底），24 小时活跃分层与历史归档按需搜索导入；`.jsonl` transcript 字节偏移增量只读同步。
- 统一运行锁：本机与远程会话运行期间工作台输入区自动上锁、结束即解锁；外部会话接管支持 `resume_wait`（原目录续聊，上锁拒绝抢占）与 `worktree_fork`（隔离 worktree 分叉）两种模式。
- 真实 Tailscale 检测与 Peer-to-Peer 联邦：跨平台 CLI/LocalAPI 探测、多级 `.ts.net` MagicDNS CORS 修复、可选 `tailscale serve` HTTPS；同 Tailnet Conflux 节点自动发现与聚合（远程线程、transcript、takeover 与 mesh 呼叫透明代理，断线保护性锁定）。

### Mica 终端桥 L2

- hook-free 会话的 pane 归属匹配（`pane-matcher.ts`，按标题/cwd/空闲度）；线程停止时锁徽标即时清除；Mica 打开新增 `mode: "split"` 右侧分屏；远程联邦会话防护——只有本机线程可绑定本机 pane。

### 体验打磨（Phase 5）

- 只读 Transcript：tool_use/tool_result 配对折叠卡片（错误高亮、分区复制）、尾部截断提示条、智能粘底滚动与「跳到最新」悬浮按钮、关键字过滤与全部展开/折叠。
- 远程线程右侧面板统一跨机降级（来源主机/工作目录卡片 + 一键复制 `ssh` 续聊命令），本地查询不再对 `remote::` id 发起无效请求；侧边栏新增「已锁」筛选、节点筛选胶囊与断线主机标注；联邦节点连通性诊断（RTT / 远端版本 / Secret 校验）。

### 聊天优先工作界面与助手整合

- 打开应用默认进入聊天工作界面：左侧为聊天室与最近会话，主区为当前目标的对话；上次房间按 id + 创建时间恢复，失败回退最近更新房间（加载失败显示重试，不再误报空态）。
- 房间聊天支持 `@成员` 定向与全员广播（按完整会话 id 路由，重名候选以 id 片段区分）；每个目标的草稿相互独立，发送成功只清空提交时快照；成员失效时阻止发送而非扩大为广播；输入法组合输入 Enter 不误发。
- 单聊复用既有消息问答路径；活动记录（原消息流）中外部会话通道保留边视图，涉及 Web 控制台的条目跳转工作界面对话。
- 房间头部 [聊天|图谱] 相邻切换；房间图仅含成员与成员间真实通道，全局图谱可显式往返，视口与布局按范围记忆；隐藏视图不再轮询（含 inbox 预读、会话列表与助手页查询）。
- 原 Agents 与运行时入口合并为统一「助手」页：编码助手（预设/实例/会话按 id 关联）、模型助手（独立对话）；类型化创建直达分类表单并定位新对象；停止/恢复仍以服务端校验为准。
- 详见 [核心能力与架构](https://yudongyouqing.github.io/Conflux/guide/architecture)。

## [0.3.1] - Unreleased / 未发布候选

### Fixed / 修复

- Include the desktop workspace in the root production dependency graph so packaged applications carry node-pty, electron-updater and their runtime dependencies; unpack native PTY payloads.
- 将桌面 workspace 接入根生产依赖图，确保安装包包含 node-pty、electron-updater 及其运行时依赖，并解包原生 PTY 文件。
- Verify packaged modules and native bindings on Windows, macOS and Linux, including PTY child exit and Windows resource cleanup. Manual workflow verification never publishes a Release.
- 三平台验证成品模块与原生绑定，包含 PTY 子进程退出和 Windows 资源释放；手动工作流验证不会发布 Release。
- v0.3.0 remains a prerelease after its desktop dependency failure. These candidate changes do not claim completed real-device GUI, installation or automatic-update acceptance.
- v0.3.0 因桌面依赖缺失继续保留为预发布；本候选不将成品模块验证视为实机界面、安装或自动更新验收完成。

## [0.3.0] - 2026-11-04

### Breaking changes / 不兼容变更

- Remove the `muiltchat` CLI bin and all `MUILTCHAT_*` environment variables. Use `conflux` and equivalent `CONFLUX_*` names before upgrading. Internal desktop, Agent and MCP launchers now use the new names. Existing `.muiltchat` data directories remain in place; no data is moved or deleted. The published v0.2.0 artifacts are unchanged.
- 移除 `muiltchat` 命令入口与全部 `MUILTCHAT_*` 环境变量，升级前请改用 `conflux` 和相同后缀的 `CONFLUX_*`。现有数据目录保持原位，旧版 v0.2.0 安装包不受影响。

### Added / 新增（未随 v0.2.0 发布 / not in v0.2.0）

- MCP session directory commands, mention resources, and a Conflux skill entry for Codex and Claude Code.
- MCP 会话目录命令、mention 资源引用，以及 Codex / Claude Code 的 Conflux 技能入口。
- Message wake outcomes with manual retry, and managed runtime instance stop/resume; read/reply states stay independent of delivery retries.
- 消息唤醒结果与手动重试、受管运行实例的停止/恢复；已读/回复状态与投递重试相互独立。
- Refined light/dark semantic palettes with existing custom themes preserved.
- 完善浅色/深色语义色板，保留已有自定义主题。
- Server HTTP and SQLite performance baselines with raw samples retained as CI artifacts, plus cross-process lock-contention benchmarks, a recorded 30-minute soak, and a fixed-degree mesh topology; the HTTP server drives its busy budget with the event loop yielded, keeping /healthz responsive (max 48 ms observed across a 10 s lock wait) during lock waits.
- 服务器 HTTP 与 SQLite 性能基准（原始样本由 CI 保存为产物），另增跨进程锁竞争基准、一次 30 分钟 soak 记录与固定度数网状图拓扑；HTTP 服务等待写锁时以事件循环可让出的方式驱动忙等预算，锁等待期间 /healthz 保持响应（10 秒等待实测最大延迟 48ms）。
- A serial process-level E2E suite for managed runtime instances (real ps/lsof/CIM inspection, termination, PID-reuse and delayed-exit guards) and a real-process hooks-backfill E2E on POSIX.
- 受管运行实例的串行进程级 E2E 套件（真实 ps/lsof/CIM 检查、终止、PID 复用与延迟退出守卫），以及 POSIX 上真实进程的 hooks backfill E2E。
- Upgrade-preservation regression: a v8-shaped database with user data migrates to the current schema with every row intact and searchable.
- 升级保留回归：带用户数据的 v8 形态旧库升级到当前 schema，逐行保留且可检索。

### Fixed / 修复

- Lock errors no longer wait on the database twice: HTTP and MCP error paths skip the synchronous audit write behind a held lock and surface a mapped error (503 DATA_LOCKED).
- 锁错误不再二次等待数据库：HTTP 与 MCP 错误路径跳过被持锁阻塞的同步审计写，并返回映射后的错误（503 DATA_LOCKED）。
- Retried write transactions never re-run non-rollbackable side effects: wake launches, typed pushes, terminal injections and backup files execute strictly after the committing transaction; the clear-path backup snapshot now lives inside the deleting transaction, so everything removed is restorable from the backup.
- 可重试写事务不再重放不可回滚的副作用：唤醒启动、typed 推送、终端注入与备份文件严格在提交后执行；清除路径的备份快照移入删除事务，实际删除的数据全部可从备份恢复。
- Process identity hardening on POSIX: Linux preserves argv boundaries for spaced checkout paths, macOS binds a CPU-generation floor with a three-way same/replaced/changed relation, and an unconfirmable (legacy-format) token refuses stop and resume instead of ending the instance.
- POSIX 进程身份加固：Linux 保留含空格路径的 argv 边界，macOS 绑定 CPU 代际下限并区分同进程/确认换代/仍存活但已变化三态，不可确认（旧格式）令牌拒绝停止与恢复而非结束实例。
- Wake runs and resume terminals are pinned to the summoning server's data directory (CONFLUX_HOME), so a custom-home instance no longer spawns children that land in the default database.
- 唤醒运行与恢复终端钉扎发起实例的实际数据目录（CONFLUX_HOME），自定义数据目录的实例不再唤醒出落到默认库的子进程。

## [0.2.0] - 2026-10-27

### 新增

- 增加 Conflux Electron 桌面客户端开发壳、单实例、托盘、服务生命周期管理和窗口安全边界。
- 支持 Claude Code 与 Codex 的会话身份、进程存活探测、恢复继承和异步协作消息。
- 增加版本化数据导出/导入，支持 `skip`、`overwrite` 和 `copy` 冲突策略，并以事务保证回滚。
- 增加 `conflux` CLI 与 MCP 命名，同时保留 `muiltchat` 兼容入口。
- 增加旧数据目录迁移、状态 marker、SQLite 锁/损坏诊断和仓库敏感信息扫描。
- 增加跨平台 CI、Windows 未签名 NSIS 安装包和未打包目录构建流程。
- 增加会话优先级 P0/P1/P2：低优先级向高优先级发起提问会被拒绝，支持人工豁免。
- 增加 `search_sessions` 能力检索（MCP 工具 + Web 提问入口），按会话自述能力找到目标。
- 增加主题系统：设计令牌 CSS 变量化、深浅色并入色板、设置页自定义主题导入。
- 增加设置页数据管理：会话/消息/上下文分类清除，清除前自动全量备份（滚动保留 5 份），配套 `data counts` / `data clear` CLI。
- `hooks install` 自动补录安装时已在运行的 Claude Code 会话（`hooks backfill` 可单独触发）。
- 节点命名与终端标签对齐：取项目目录名（同目录自动加序号），`/rename` 后同步为自定义名。
- 增加 `conflux channel show / watch` 命令查看与监听对话通道历史。

### 改进

- Web、HTTP、MCP、CLI 和 Electron 继续共享同一套 server core 业务规则。
- 默认数据仍读取 `~/.muiltchat`，迁移不会删除源目录，卸载不会删除用户数据目录。
- 错误响应提供稳定错误码，原始异常只写入服务日志，不写入审计结果或导出文件。

### 兼容性

- 继续支持 `MUILTCHAT_HOME`、旧 MCP key、旧 CLI 名称和已有 SQLite 数据。
- 新项目和文档优先使用 `Conflux`、`CONFLUX_HOME` 和 `conflux` MCP key。

## English

## [0.2.0] - 2026-10-27

### Added

- Electron desktop development shell with single-instance behavior, tray support, service lifecycle management, and a secure window boundary.
- Claude Code and Codex session identity, process liveness detection, resume lineage, and asynchronous collaboration messages.
- Versioned data export/import with `skip`, `overwrite`, and `copy` conflict strategies and transactional rollback.
- The `conflux` CLI and MCP name while retaining the `muiltchat` compatibility entry point.
- Legacy data-directory migration, migration markers, actionable SQLite diagnostics, and repository secret scanning.
- Cross-platform CI plus unsigned Windows NSIS and unpacked directory build workflows.
- Session priority tiers P0/P1/P2: lower-priority sessions asking higher ones are rejected, with manual override.
- `search_sessions` capability search (MCP tool + web ask entry) to find peers by what they do.
- Theming: design tokens as CSS variables, light/dark folded into the palette, custom theme import in settings.
- Settings-page data management: category-scoped clear of sessions/messages/context with automatic full backup (latest 5 kept), plus `data counts` / `data clear` CLI.
- `hooks install` backfills Claude Code sessions already running at install time (`hooks backfill` runs it standalone).
- Node naming aligned with terminal tabs: project directory name (with collision suffix), `/rename` synced as the custom name.
- `conflux channel show / watch` commands to inspect and watch conversation channel history.

### Changed

- Web, HTTP, MCP, CLI, and Electron continue to share the server core business rules.
- The default data directory remains `~/.muiltchat`; migration preserves the source and uninstall leaves user data in place.
- HTTP errors expose stable codes while raw exceptions stay in server logs and out of audit results and exports.

### Compatibility

- `MUILTCHAT_HOME`, the legacy MCP key, the legacy CLI name, and existing SQLite data remain supported.
- New projects and documentation prefer `Conflux`, `CONFLUX_HOME`, and the `conflux` MCP key.
