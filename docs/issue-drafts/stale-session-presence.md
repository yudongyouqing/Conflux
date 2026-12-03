# fix(mesh): 修正陈旧会话的在线判定和联邦同步

## 现象

Conflux 保留会话历史。外部会话异常退出或停止上报后，旧记录仍可停在 `idle`。工作台和联邦把这批记录继续当作在线或活跃会话。远端节点已结束或已删除会话后，接收端还可能继续显示旧条目。

2026-12-03 20:02（UTC+8）的 Windows 只读快照中，`agent_threads` 有 209 行，全部为 `kind=external`，其中 207 行为 `idle`，2 行为 `running`。按 `last_seen_at` 分桶，近 24 小时有 18 行，1 至 7 天有 141 行，超过 7 天有 50 行，最早约 9 天。这些桶只表示最后记录时间。171 行的 `origin=managed` 与 `kind=external` 并存，旧迁移给 `origin` 回填了统一默认值。38 行使用 `localhost` 标签，其他 171 行使用当前主机名。相关迁移见 [db.ts](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/db.ts#L421-L423)。

## 原因与影响

1. **在线口径分裂。** `list_peers` 默认使用外部心跳 TTL（默认 120 秒），`include_offline=true` 则包含历史记录。工作台和联邦的 `decorateThread()` 对外部记录只判断 `state !== "stopped"`。侧栏还把离线的 `kind=managed` 会话计入在线数。发现层的 24 小时窗口控制新记录何时进入主表，超窗的已有行仍会保留。[MCP 列表](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/mcp/server.ts#L221-L246) · [在线判断](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/graph.ts#L18-L31) · [线程装饰](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/threads/executor.ts#L176-L189) · [侧栏在线数](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/web/src/components/WorkspaceSidebar.tsx#L247-L275) · [发现窗口](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/discovery/coordinator.ts#L191-L206)
2. **联邦快照、事件和图谱会继续扩大误报。** 快照仅排除 `remote::`，`active_threads` 直接取快照长度，`locked_threads` 也接受持久化的 `running`。图谱追加远程节点时强制写入 `live: true`。线程删除事件只有 ID，接收端要求完整 `payload.thread` 并直接忽略删除。仅修改数据库状态或过滤初始快照，已连接的接收端仍会残留条目。[快照](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/http/routes/federation.ts#L73-L100) · [计数](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/federation/types.ts#L85-L98) · [图谱](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/http/routes/projects.ts#L45-L71) · [删除事件](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/threads/executor.ts#L821-L828) · [接收事件](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/federation/aggregator.ts#L313-L331)
3. **心跳和发现共用可被覆盖的时间戳。** 发现合并无条件写入 transcript 的活动时间，可以覆盖同一会话刚收到的 Hook/MCP 心跳，导致默认 `list_peers` 将其判为离线。只用 `last_seen_at` 做定时停止会放大这个问题。[心跳写入](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/threads/store.ts#L432-L438) · [发现合并](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/threads/store.ts#L486-L511)
4. **主机标签参与设备身份判定。** 侧栏的本机筛选使用联邦身份，分组却再次用 hostname 字符串判定远程。本机历史记录里的 `localhost` 可以形成第二组并被标为远程。联邦节点应保留 `node_id` 作为身份依据，展示名可以重复。[侧栏筛选](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/web/src/components/WorkspaceSidebar.tsx#L249-L255) · [分组](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/web/src/components/WorkspaceSidebar.tsx#L324-L331)

## 复现

在内存库中创建三行：过期的外部 `idle`、已显式 `stopped` 的外部会话、没有托管进程但持久化为 `running` 的托管会话。调用联邦接口，返回三行并报告 `active_threads=3` 和 `locked_threads=1`。过期的外部会话在快照中为 `live=true`，通过 `list_peers` 使用的函数判定却为离线。

把一个 `stopped`、`live=false` 的远端记录加入图谱输入，`/graph` 返回 `stopped`、`live=true`。把现有删除事件交给聚合器，同一记录依然在远端缓存。对刚注册的外部会话再合并一份旧 transcript 观察，落库的最后见到时间回退，在线判定随即翻转。

## 验收

- [ ] 工作台、拓扑、默认 `list_peers` 和联邦统计对相同状态给出一致的在线结论。历史与在线可各自查询，保留线程 ID、消息、运行记录和续聊入口。离线托管工作区仍可保留在工作台。
- [ ] 对外部会话区分心跳、transcript 活动、scanner 的存活证据及执行锁。覆盖旧扫描覆盖新心跳、无心跳但有存活证据、正常关闭、异常退出和重新注册。缺少存活证据时允许降为离线。
- [ ] 联邦初始快照、在线变化事件、删除和重连回补遵循同一规则。接收端保持连接时也能移除过期或删除的记录，恢复后能重新出现。断连保护锁和防循环语义继续生效。
- [ ] 本机历史 `localhost` 记录归于本机设备。真正的远程 MCP 主机以及不同 `node_id` 的同名节点保持可区分。
- [ ] 若实现定时状态收敛，覆盖心跳与扫描并发、长时间空闲但仍可用、挂起和锁中的会话，以及关服清理计时器。生产数据的停止或归档阈值由明确的存活规则决定。

## 关联问题

- **注册顺序导致重复。** 内存复现表明，先由 discovery 创建独立 thread ID、再由 Hook 用原生 session ID 注册，同一 `(runtime, external_session_id)` 会留下两行。只读快照有 3 组 Claude 重复键，共 6 行。修复应覆盖两个注册顺序和已有重复数据，并保留关联记录。现有重复组的历史成因需要逐条核对。[MCP 注册](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/mcp/server.ts#L82-L95) · [发现查找](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/threads/store.ts#L446-L486)
- **托管进程异常重启后的状态收敛。** 内存复现中，空的执行器进程表与持久化 `running` 并存时，`list_peers` 使用的在线函数仍返回真。发现层也仅凭持久化状态生成托管执行锁。启动恢复需核对执行器的所有权和进程身份，并同步处理关联 run、approval 和锁。本次生产快照没有 `kind=managed` 行。 [在线判断](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/graph.ts#L18-L26) · [托管锁](https://github.com/yudongyouqing/Conflux/blob/ff58294ceb2ed0f26b8a0eac80cfa058e4a863a1/apps/server/src/core/discovery/coordinator.ts#L296-L307)

相关历史议题 [#324](https://github.com/yudongyouqing/Conflux/issues/324)、[#366](https://github.com/yudongyouqing/Conflux/issues/366) 和 [#372](https://github.com/yudongyouqing/Conflux/issues/372) 已关闭，分别覆盖首页展示窗口、发现与联邦初版、联邦体验打磨。
