# Mica L2 控制面与 Conflux 深度联动实施计划

> **适用仓库**：双仓协同开发
> - **Part A（Mica 仓库：`yudongyouqing/mica`，本地 `C:\Project folder\项目\mica`）**：收口标签居中修复、升级 `badge.text` 悬停提示、新增 CLI `split` 控制命令（L2），并核验 Dependabot 依赖。
> - **Part B（Conflux 仓库：`yudongyouqing/Conflux`，本地 `C:\Project folder\项目\muiltchat`）**：打通自动发现会话（#366）与 Mica Pane 的免 Hook 自动关联、同步运行锁到 Mica 标签徽标、支持分屏打开、防护远程联邦线程误调本机 Mica，并根治 `mica-bridge.test.ts` 的 CI 时序竞态。
>
> **建议 PR 拆分（按顺序推进）**：
> 1. **Mica PR 1**（`fix/tab-label-centering-and-badge-tooltip` → `mica:dev`）：合入已有 `frame.rs` 居中修复 + 新增 `badge.text` 标签悬停 tooltip。
> 2. **Mica PR 2**（`feat/cli-split-pane` → `mica:dev`）：新增 `mica split` CLI / IPC 控制命令（复用现有 `pane_id`、`cwd`、`env`、`--json` 契约）。
> 3. **Conflux PR 1**（`fix/mica-bridge-test-stability-and-auto-bind` → `Conflux:dev`）：根治 `mica-bridge.test.ts` mock 状态文件并发竞态 + 新增无 Hook 外部发现会话与 Mica Pane 的 PID/CWD 自动关联 + 锁状态徽标同步 + 远程联邦线程防护 + 接入 `split` 打开模式。

---

## 0. 双仓通用开发红线（实现前必读）

### Mica 仓库（Rust）
1. 严禁修改、替换或重启本机已安装的 Mica 可执行文件，也不要改用户个人 PowerShell / oh-my-posh 配置。
2. 遵循既有线程安全与死锁红线（见 `mica/docs/superpowers/plans/2026-11-27-agent-control.md`）：UI 线程之间严禁互相等待；跨窗口派发使用有界邮箱 + 超时；显式无效 `cwd` 必须报错而非静默回退。
3. 提交前必须通过：
   ```bash
   cargo fmt --all -- --check
   cargo clippy --workspace --all-targets -- -D warnings
   cargo test --workspace
   ```

### Conflux 仓库（TypeScript / Node / React）
1. 共享契约统一维护在 `packages/shared/src/index.ts`。
2. 所有 Mica CLI 调用必须保持 `execFile` / `spawn`（`shell: false`, `windowsHide: true`）与显式超时。
3. 所有 Web UI 改动必须符合 `docs/DESIGN-TOKENS.md`（通过 `npm run check:tokens`）。
4. 代码注释禁止出现 GitHub Issue 或 PR 编号。
5. 提交前必须通过：`npm run build`、`npm run lint`、`npm run check:tokens`、`npm run check:secrets`、`npm test -w apps/server`、`npm test -w apps/web`。

---

## Part A：Mica 仓库任务清单（`yudongyouqing/mica`）

### Task A.1：收口标签文字防跳动修复 + `badge.text` 悬停提示

**背景**：
- 本地工作区 `crates/mica-render/src/frame.rs` 已有未提交的修复与单元测试（`tab_label_centering_is_stable_across_shortcut_pill_visibility`），修复按下标签暂时隐藏快捷键药丸 `⌃⇧N` 时标签文字左右跳动的问题。
- 此前 L1 仅在标签页渲染了状态圆点，`badge.text` 保留在数据面尚未展示在悬停 tooltip 中（`crates/mica-app/src/app/render.rs:470` 已有现成的 `mica_render::frame::tooltip_quads`）。

**涉及文件**：
- `crates/mica-render/src/frame.rs`（保留现有居中修复与测试；确认 `tooltip_quads` 支持展示副行/拼接徽标备注）
- `crates/mica-app/src/app/render.rs`（在标签页悬停 tooltip 文案组装处：当该标签活跃/关联 pane 存在非空 `badge.text` 时，将 tooltip 格式化为 `"<tab_title> · <badge.text>"` 或换行展示；无 `badge.text` 时保持原行为不变）
- `crates/mica-app/src/app/` 对应悬停命中与状态单测

**验收标准**：
- 既有 `tab_label_centering_is_stable_across_shortcut_pill_visibility` 测试通过；
- 新增单元测试验证：有 `badge.text` 时悬停 tooltip 文本包含该备注，清空 `badge`（`state = none` 或空 text）后 tooltip 立即恢复为纯标题，不残留旧文案；
- 100% / 125% / 150% / 200% DPI 与窄窗口下 tooltip 不越界截断崩溃。

---

### Task A.2：新增 `mica split` CLI / IPC 分屏控制命令（L2）

**目标**：让 Conflux（及其他 Agent 编排器）除了 `new-tab` / `new-window` 之外，还可以直接把新建的终端 pane 以水平/垂直分屏形式挂在当前窗口或指定 `--target <pane_id>` 旁边，便于同屏对照多个 Agent 或服务日志。

**CLI 契约设计**：
```text
mica split [--target <pane_id>] [--direction <right|down|horizontal|vertical>]
           [--cwd <dir>] [--env KEY=VALUE ...] [--command <cmd>] [--json]
```
- 默认 `--direction right`（向右垂直分屏，与 `horizontal` / `vertical` 别名清晰映射并在错误消息中列出合法值）。
- 默认 `--target` 省略时作用于当前聚焦窗口的活跃 pane；传入非法或不存在的 `pane_id` 时返回标准 `bad_target` 错误码（与 `focus` / `send` / `read` / `badge` 一致）。
- 严格复用现有 pane 创建管线：
  - 提前分配唯一 `pane_id`，注入保留环境变量 `MICA_PANE_ID` 与调用方 `--env`；
  - 显式 `--cwd` 无效时直接报错（不静默回退）；
  - 触发 `pane_created` 事件到 `mica watch` 订阅流；
  - `--json` 返回与其他创建命令结构完全一致的 `MicaPaneInfo`（含 `window_id`、`tab_index`、`pane_id`、`pid`、`cwd`、`title`）。

**涉及文件**：
- `crates/mica-app/src/cli.rs`（解析 `split` 命令与参数校验）
- `crates/mica-app/src/lib.rs`（将 `"split"` 纳入控制命令路由；无运行实例时返回 `not_running` 或按设计报错）
- `crates/mica-app/src/app/ipc.rs` & `crates/mica-app/src/app/window_ipc.rs`（跨窗口按 `pane_id` 定位目标窗口与分屏执行，复用现有分屏原语与有界超时）
- `crates/mica-app/tests/ipc.rs`（新增集成回归：`split` 返回合法 `pane_id` 与 `MICA_PANE_ID`、`--cwd` / `--env` 生效、非法 `--target` 返回 `bad_target`、`mica watch` 收到 `pane_created`）

---

### Task A.3：核验 Mica 仓库待处理 Dependabot PR（`#152`、`#153`）

- 核查 PR `#152`（`anyhow` `1.0.104` → `1.0.105`）与 PR `#153`（`notify` `8.2.2` → `9.0.0`）的 CI 状态与编译兼容性：
  - `#152` 补丁升级无破坏性，CI 绿即可合；
  - `#153` 为 `notify` 主版本升级，若配置热重载模块存在 API 破坏性变更，按新 API 适配或在 PR 中说明后决策，避免破坏配置文件热重载。

---

## Part B：Conflux 仓库任务清单（`yudongyouqing/Conflux`）

### Task B.1：根治 `mica-bridge.test.ts` 的 CI 偶发竞态（高优稳定性修复）

**已定位根因**：
- 在 Linux Release 与 macOS CI 中均复现过 `apps/server/src/test/mica-bridge.test.ts` 的 subtest #8（`mica open binds thread with cwd+env...`）偶发失败：
  1. 测试 CLI shim 在并发执行 `mica open` / `mica focus` / `mica badge` 与后台 `mica watch` 心跳时，对同一份 `statePath` JSON 文件直接调用非原子 `writeFileSync`，高负载下另一个进程读到半写入或瞬时旧快照（导致 `focus` 误报 `bad_target` 500 或 `badge` 断言读到中间态）；
  2. 测试中对防抖后 `badge` 写入的断言应统一通过 `pollUntil` 等待最新状态落盘，而不是依赖固定 `sleep` 或瞬时单次读取。

**修改文件**：
- `apps/server/src/test/mica-bridge.test.ts`：
  - 将 shim 对 `statePath` 的读写改为 **临时文件 + `renameSync` 原子替换**（读取遇到瞬时 `ENOENT`/`SyntaxError` 时做短退避重试 3 次），彻底消除多子进程文件撕裂；
  - 将 `badge` 与 `watch` 相关断言统一改为确定性 `pollUntil`（带清晰失败诊断输出），连续跑 20 轮 `node --import tsx --test apps/server/src/test/mica-bridge.test.ts` 保证 20/20 通过。

---

### Task B.2：无 Hook 自动发现会话 ↔ Mica Pane 自动关联 + 锁状态徽标同步

**目标**：与 Issue #366（`LocalSessionScanner` + 统一运行锁）无缝衔接——用户在 Mica 终端里直接启动 Claude / Codex / AGY，即便从未执行 `conflux hook install`，Conflux 也能自动识别出该会话所在的 Mica Pane，一键聚焦跳转并实时同步标签圆点徽标。

**涉及文件**：
- `apps/server/src/core/mica/pane-matcher.ts`（新建）
- `apps/server/src/core/mica/watcher.ts`
- `apps/server/src/core/discovery/coordinator.ts`（若在 #366 PR 之后合入则直接接入；若独立先行合入则暴露 `matchPaneForObservedThread(db, { threadId, pid, cwd })` 接口并写好单测）

**匹配与安全规则（宁缺毋滥，绝不误绑）**：
1. **第一优先级（PID 进程树精确匹配）**：
   - 当发现的本地外部会话带有 `pid` 时，查询本机父进程链（Windows 通过只读进程快照或轻量工具、POSIX 通过 `ps -o ppid=`），若祖先 PID 命中 `mica list` 中某个 pane 的 `pid`，**100% 精确绑定该 `pane_id`**。
2. **第二优先级（唯一 CWD 匹配，仅限本机且未被其他线程占用）**：
   - 若无精确 PID 命中，且当前 `mica list` 中**恰好只有 1 个未绑定其他线程的 pane** 其规范化 `cwd` 与会话 `workdir` 完全一致，且该会话位于本机（`!thread.remote_node_id`），则绑定该 pane；存在多个同目录 pane 时**拒绝猜测**，留给用户手动「绑定已有 Pane」。
3. **不覆盖原则**：若线程已有有效 `mica_pane_id`，普通发现扫描绝不覆盖。
4. **锁状态同步到 Mica 标签徽标**：
   - 在 `apps/server/src/core/mica/watcher.ts` 中，除监听 `thread.updated` / `approval.updated` 外，同步监听 `session.lock_changed`：
     - `lock.locked === true` ⇒ 徽标同步为 `{ state: "running", text: thread.name.slice(0, 32) }`；
     - `lock.locked === false` 且无待审批 ⇒ 回落为 `{ state: "idle" }`；
     - 若有未决审批或出错 ⇒ `{ state: "attention", text: ... }`。

---

### Task B.3：Conflux 接入 `mica split` + 远程联邦线程 Mica 防护

**涉及文件**：
- `packages/shared/src/index.ts`（`openInMica` mode 扩展为 `"tab" | "window" | "split"`，增加 `direction?: "right" | "down"`）
- `apps/server/src/core/mica/client.ts`（新增 `splitPane({ targetPaneId?, direction, cwd, env, command })`，走 `execFile` + `shell: false`）
- `apps/server/src/http/routes/mica.ts`：
  - `POST /threads/:id/mica/open` 支持 `mode: "split"`（调用 `client().splitPane(...)`）；
  - **远程联邦线程防护**：当 `thread.remote_node_id != null`（或 `thread.origin === "remote"`）时，禁止调用本机 Mica CLI 执行 `open` / `attach` / `focus` / `send`（明确返回 `400 BAD_REQUEST` 提示「远程节点会话不支持绑定本机 Mica 终端」），仅保留只读快照透传扩展口，避免在 Windows 上误把 Mac 会话绑到本机 Windows Mica 窗口。
- `apps/web/src/api.ts` & `apps/web/src/components/WorkspaceToolPane.tsx`：
  - 在 Mica 工具条增加「分屏打开（Split）」操作（或下拉选择：新标签页 / 新窗口 / 右侧分屏），遵守 `docs/DESIGN-TOKENS.md`；
  - 当当前选中线程为远程联邦线程时，自动隐藏本机 Mica 绑定/打开按钮，展示清晰提示。

---

## 2. 验证与回归清单

### Mica 仓库
- [ ] `cargo fmt --all -- --check`
- [ ] `cargo clippy --workspace --all-targets -- -D warnings`
- [ ] `cargo test --workspace`（含 `tab_label_centering_is_stable_across_shortcut_pill_visibility`、badge tooltip 单测、`mica split` IPC 集成测试）

### Conflux 仓库
- [ ] 连续 20 次运行 `node --import tsx --test apps/server/src/test/mica-bridge.test.ts` 零失败
- [ ] 新增单测覆盖：PID 精确匹配、唯一 CWD 匹配、多同目录 pane 拒绝猜测、已有绑定不被覆盖、`session.lock_changed` → Mica 徽标同步、`mode: "split"` 参数透传、远程线程拒绝绑定本机 Mica
- [ ] 全量门禁：`npm run build`、`npm run lint`、`npm run check:tokens`、`npm run check:secrets`、`npm test -w apps/server`、`npm run test:process-e2e -w apps/server`、`npm test -w apps/web`、`npm run test:desktop`
