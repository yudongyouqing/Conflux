# Conflux 会话在线状态与联邦同步修复计划

给 GLM 执行。可用 `executing-plans` 逐项推进。仓库为 `yudongyouqing/Conflux`，目标分支为 `dev`。审计基线为 `ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1`。开始前读取同一工作区的 [issue 草稿](../../issue-drafts/stale-session-presence.md)，其中包含固定版本的源码链接、生产只读统计和隔离复现结果。两个文档当前均可从原工作区读取，新 worktree 只带已提交的文件。

**交付目标**　用户打开 Conflux 时，能看清哪些会话当前在线、哪些只是最近使用过，以及它们属于哪台设备。退出、超时、删除、重连之后，两台机器的在线列表最终一致。历史会话仍可按原 ID 查看和恢复。

**实现顺序**　PR 1 定义本机在线状态；PR 2 将这个判断传播至远端和界面。PR 3 修复产生重复记录的入口；PR 4 处理服务异常重启遗留的托管状态。先交付 PR 1、2，它们直接解决用户看到的虚高计数。PR 3、4 各自有独立的复现和验收，无需等它们完成才交付前两项。

## 开工与基线

- [ ] 在原工作区记录 `git status --short --branch`、`git rev-parse HEAD`，然后 `git fetch origin dev`。用 `gh issue list --state open`、`gh pr list --state open --base dev` 查重。编制计划时仅有无关的 #378 开放，未见以 dev 为目标的开放 PR。执行当天重新核对。
- [ ] 按仓库规则复用或创建 issue。主 issue 跟踪 PR 1、2，仅在两项完成时关闭；重复注册与托管恢复分别关联独立 issue。分支采用 `fix/<实际编号>-session-presence` 等仓库约定格式。各 PR 从包含其依赖的最新 dev 开独立 worktree。若 PR 1 等待人工合并，可先做与它独立的注册去重。
- [ ] 使用仓库的 Node.js、npm workspaces、TypeScript、SQLite 和 Node test runner。首次运行定向测试前执行 `npm run build -w packages/shared`。新 fixture 复用 `apps/server/src/test/helpers.ts` 的 `makeDb()`，跨进程或双实例使用各自的临时数据目录和端口，发现扫描指向 fixture homes。
- [ ] 209 行是 12 月 3 日一次只读快照。测试使用下表的固定样本与可控时钟。生产库批量更新、归档或清理不在这份实施计划的授权范围内。

## 要验收的行为

| 固定场景 | 默认在线视图与联邦活跃数 | 历史、锁和恢复 |
| --- | --- | --- |
| 外部 idle，心跳仍在有效期 | 在线 | 可接收调用 |
| 外部 idle，心跳过期且无其他存活证据 | 离线，计数减一 | 历史和原 ID 保留，下次有效注册后重现 |
| 长时间无新 transcript，但 scanner 能确认会话对应的本机进程仍活着 | 在线 | 空闲会话可保持解锁 |
| 仅有近期 transcript，进程和心跳均无有效证据 | 可列为最近使用，排除于在线数 | 保留回看入口 |
| 显式 stopped，随后收到旧的扫描结果或延迟事件 | 离线 | 新一代会话的有效注册可以恢复 |
| 本机已知托管子进程正在等待审批 | 在线，持锁 | 保留待审批记录 |
| 远端机器掉线 | 从在线数中排除 | 保留已打开详情和断连保护锁，重连后按快照恢复 |

建议以服务端生成的 `live` 作为展示口径。`state` 描述执行状态，`lock` 控制能否写入，近期活动窗口服务于历史浏览。现有 `stopped` 支持续聊；共享契约中没有 `finished`。默认 `list_peers` 的一致性按各入口本来能枚举的会话范围验收，`include_offline=true` 继续返回历史。

## PR 1　统一本机在线判定，修复心跳回退

**入口**　`apps/server/src/core/graph.ts`、`apps/server/src/core/threads/store.ts`、`apps/server/src/core/threads/executor.ts`、`apps/server/src/core/discovery/types.ts`、`apps/server/src/core/discovery/coordinator.ts`、`apps/server/src/mcp/server.ts`、`apps/server/src/http/routes/mcp.ts`、`apps/server/src/http/routes/mesh.ts`。涉及迁移时检查 `apps/server/src/core/db.ts` 和 `packages/shared/src/index.ts`。

- [ ] 在 `agent-mesh.test.ts` 和 `discovery-scanners.test.ts` 建立红测。注册外部会话，记录心跳 T，再导入活动时间 T−10 分钟的同一会话。断言新心跳保留、默认 MCP 列表仍能找到它、工作台的 `live` 与图谱一致。第二个样本只有 transcript，第三个样本只有旧版 `kind=external, origin=managed`。给 TTL 边界传入固定时间。
- [ ] 从 `isThreadCurrentlyLive` 抽出可供图谱、线程装饰和 MCP 使用的同一判断，避免 `graph.ts` 与 executor 相互导入。按 `kind` 分派托管与外部逻辑。stdio MCP 独立进程取不到 HTTP 进程的 manager，应使用共享库中的新鲜心跳或可验证的会话存活证据；为有、无 manager 两条路径各写测试。托管 executor 现有队列轮询会刷新心跳。
- [ ] 区分注册心跳与 transcript 活动。扫描仍可更新历史排序，但其旧 mtime 不能把心跳倒拨，反复扫描同一文件也不能续在线。若需增加心跳列，使用可空字段和版本迁移；旧行的已知证据按来源解释，无法区分的记录保留历史，通过下一次真实心跳恢复。用两个 SQLite 连接交错执行观测和心跳，在 SQL 写入时保证更新顺序。
- [ ] 检查各 scanner 能提供的证据。当前 `DiscoveredSession` 只有 `pid`、`lock` 和 `last_activity_at` 等字段。只采信对应 runtime、主机与会话的有效进程或新鲜活动证据；单独存储的旧 PID、任意正在运行的同名 CLI、文件被枚举均不足以认定在线。远程 MCP 的 PID 不在本机探测。
- [ ] 覆盖正常 SessionEnd、stdio 结束、HTTP MCP 关闭和异常消失。特别检查 `closeSession` 与服务 `onClose` 的删除顺序，以及同一逻辑会话重连后旧 transport 再关闭的顺序。正常关闭及时离线，漏收关闭靠证据到期收敛。真实心跳发布更新后的线程快照。
- [ ] 首选派生离线状态。若需要定时通知，复用 serve 生命周期，按状态变化发布事件，关闭服务时停止计时器。覆盖空闲长会话和并发续约，禁止简单按七天将持久化行统一写成终态。

可直接加入服务端套件的首条红测。沿用套件的 `test` 和 `assert`，从 `./helpers.js`、`../mcp/server.js`、`../core/threads/store.js` 导入下列现有函数。基线会把旧时间写回；完成 PR 1 后，心跳应保持新鲜。

```typescript
test("旧 transcript 观察保留刚收到的心跳", () => {
  const { db, dataDir, cleanup } = makeDb();
  try {
    const id = ensureMcpThread(db, {
      id: "heartbeat-before-scan",
      external_session_id: "heartbeat-before-scan",
      runtime: "claude",
      project_dir: dataDir,
    });
    const heartbeat = Date.parse(getThread(db, id)!.last_seen_at);
    upsertObservedThread(db, {
      runtime: "claude",
      external_session_id: "heartbeat-before-scan",
      workdir: dataDir,
      last_seen_at: new Date(heartbeat - 600_000).toISOString(),
    });
    assert.ok(Date.parse(getThread(db, id)!.last_seen_at) >= heartbeat);
  } finally {
    cleanup();
  }
});
```

若拆分时间字段，把最后一个断言对准专用于心跳的字段，并断言同一线程仍出现在默认 MCP 列表中。定向验证，从仓库根目录运行：

```powershell
node --import tsx --test apps/server/src/test/agent-mesh.test.ts apps/server/src/test/discovery-scanners.test.ts apps/server/src/test/v2-kernel-git.test.ts
```

## PR 2　联邦快照、SSE 和设备展示

**依赖**　PR 1 的在线判定。服务端入口为 `apps/server/src/http/routes/federation.ts`、`apps/server/src/core/federation/types.ts`、`apps/server/src/core/federation/aggregator.ts`、`apps/server/src/http/routes/projects.ts` 和 `apps/server/src/http/routes/threads.ts`。界面入口为 `apps/web/src/components/WorkspaceSidebar.tsx`、`apps/web/src/components/LiveMeshGraph.tsx` 和 `apps/web/src/components/SettingsView.tsx`。

- [ ] 扩展 `federation.test.ts` 的双实例测试。在 B 创建一条在线、两条离线，连上 A。断言 B 的 `active_threads=1`，A 的在线拓扑只含这一条；`locked_threads` 来自在线会话的实际执行锁。完整历史入口仍返回对应离线会话。明确并测试联邦 `/threads` 默认导出的可见集合以及 `thread_count` 在设置页的含义。
- [ ] 保持同一条 SSE 连接，依次让会话停止、重新注册、被删除。再让一个无新事件的会话自然跨过 TTL。A 的列表和计数应逐步变为 0、1、0；额外的 TTL 样本在规定的刷新周期内消失。现有删除事件只有 `thread_id` 和 `action: "deleted"`，发送方和接收方均应处理可重复的移除事件。禁止每次刷新为所有历史行重发事件。
- [ ] 覆盖断线重连、快照和订阅之间的变更，以及旧版本发送的 `stopped` 完整对象。接收端收到权威快照时替换缓存集合，避免延迟旧事件复活已移除的条目。保持 `remote::` 防循环。掉线期间，活动集合和断连保护锁各自按上表验收。
- [ ] 移除远端图谱固定 `live: true` 和侧栏对所有 managed 的在线计数例外。用服务端结论计算徽标及在线筛选，保留已选中会话和现有托管工作区的访问入口。检查近期会话、图谱、设置三个实际入口。
- [ ] 在侧栏、拓扑、节点筛选使用一致的设备标识：联邦按 `remote_node_id`；有本机来源依据的旧 `localhost` 与本机主机名归入同组；直连外部 MCP 客户端保留独立主机。两台同名联邦节点分组独立。若图谱丢失来源，更新共享 `GraphNode` 并测试旧载荷回退。兼容逻辑仅影响显示与筛选。
- [ ] 在宽、窄视口各验证一次。截图须包含本机别名、同名远端节点、离线但已打开的会话，记录在线数字与实际返回集合。

```powershell
node --import tsx --test apps/server/src/test/federation.test.ts
cd apps/web; node --import tsx --test test/federation-ui.test.ts test/phase5-ui.test.ts test/discovery-ui.test.ts
```

Web 测试必须从 `apps/web` 目录运行：tsx 的 JSX 变换跟随 cwd，仓库根会退回 classic 变换导致全量假失败（已在 2026-12-03 实测复现）。

## PR 3　统一发现和注册身份

**入口**　`apps/server/src/core/threads/store.ts` 的 `findByRuntimeExternalSession`、`upsertObservedThread`，以及 `apps/server/src/mcp/server.ts` 的 `ensureMcpThread`。追踪 `apps/server/src/http/routes/mesh.ts` 中传入原生 session ID 的 heartbeat/offline 和 inbox 调用。

- [ ] 建立四个 fixture：发现先于 Hook、Hook 先于发现、两个连接同时注册、不同主机复用了同一原生 session ID。前三个断言只有一个逻辑会话，第四个断言各自独立。保留显式托管 thread ID 的绑定优先级。
- [ ] 让两个入口在同一事务中解析会话身份并更新唯一目标。已生成的内部 thread ID 保持稳定；Hook 使用原生 ID 时，心跳、离线、发消息和收件箱仍指向同一内部 ID。测试迁移前后通过原有 ID 打开历史的行为。
- [ ] 为已存在重复行的临时库建立回归样本。盘点有外键与仅使用文本 ID 的引用，包括 messages、edges、room_members、context_entries、运行和审批。优先保留原 ID 及关联，以确定的主记录提供在线展示。若合并会丢失历史、成员关系或跨机器身份，则保留原行并输出可核查的诊断。任何去重迁移都应覆盖重复运行和事务回滚。
- [ ] 加入同一旧客户端重复连接、注册时附带 Mica pane、直接用旧 ID 回复历史消息三个断言。记录 3 组生产重复键为原始审计现象，验证使用人工构造数据。

```powershell
node --import tsx --test apps/server/src/test/agent-mesh.test.ts apps/server/src/test/discovery-scanners.test.ts apps/server/src/test/v2-kernel-git.test.ts
```

## PR 4　恢复异常退出的托管执行状态

**入口**　`apps/server/src/http/server.ts` 启动顺序、`apps/server/src/core/threads/executor.ts` 的 `startQueuePolling`、`shutdown` 和意外退出处理、`apps/server/src/core/discovery/coordinator.ts` 的 `computeEffectiveLock`。此项验证的是隔离 fixture 中的托管问题，审计快照中全部为 external。

- [ ] 以临时 SQLite 文件模拟重启。预置一个已失去 owner 的 running 线程、关联的运行及待审批项；另置一个仍由有效 owner 持有的线程。重启过程使用运行时 shim，覆盖等待审批、PID 被复用、两个服务实例共用数据库以及恢复例程重入。
- [ ] 在队列开始消费之前核对 owner、代际和可验证的进程身份。本进程的内存表为空，只说明本进程未接管。确认原 owner 已失效时，使用条件更新并在一个事务内收敛 thread、run、approval；provider 最终结果未知沿用现有 `unknown` 语义。提交后刷新锁和事件。证据不足的条目保留保护状态并提供诊断。
- [ ] 重启后断言真实 owner 可继续工作；已确认失去 owner 的条目退出在线集合、旧审批无法执行，历史可读且能按既有流程 resume。第二次启动状态不再变化，旧 run 不会重发。验证恢复与新 owner 注册并发时，新 owner 的记录保留。

```powershell
node --import tsx --test apps/server/src/test/v2-threads-collab.test.ts apps/server/src/test/v2-http-sse.test.ts
npm run test:process-e2e -w apps/server
```

## 提交、验收与回报

- [ ] 每个 PR 先记录基线失败用例和实际值，再记录修复后同一断言的结果。执行对应定向测试、受影响 workspace 的完整测试及构建。服务端用 `npm test -w apps/server`，Web 用 `npm test -w apps/web`，集成构建用 `npm run build`；执行 `npm run lint`，涉及 UI 时加 `npm run check:tokens`。区分既有失败与本 PR 引入的失败。
- [ ] 推送前运行 `npm run check:secrets`，按仓库规则在对话中列出分支、提交 SHA 及摘要。使用 `gh pr create --base dev`，fix PR 由用户合并。报告 issue/PR 链接、精确 HEAD、测试命令及结果、两实例验收范围、尚未验证的行为。
- [ ] 最终双机手验从两台已授权设备的独立测试数据目录启动：A 持续观察 B，B 上启动、静置、终止、恢复、删除测试会话；再断网并重连。记录每步 A/B 的会话数、锁状态和原 ID 可访问性。若环境只有一台机器，交付双实例结果，并明确标注真实双机、实际 PID 恢复与窄屏截图各自的验证状态。
