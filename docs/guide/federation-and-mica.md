# 多机联邦与 Mica 桥接

## LAN / Tailscale 点对点联邦

Conflux 支持在局域网或 Tailscale Tailnet 内以点对点方式联合多台开发机，无需搭建中心控制服务器。

### 开启跨机监听

服务端默认仅绑定 `127.0.0.1`。需要接受对等节点或远端浏览器访问时，显式绑定 `0.0.0.0`：

```bash
npx tsx apps/server/src/index.ts serve -H 0.0.0.0
```

或通过环境变量：

```bash
CONFLUX_HOST=0.0.0.0 npx tsx apps/server/src/index.ts serve
```

### 安全边界与机制

- **SSRF 护栏**：节点探测仅允许本机、私网段与 Tailscale 地址，公网目标会被直接拒绝。
- **可选共享密钥**：两端配置一致的 `federation_secret`（仅限可打印 ASCII）即可开启节点鉴权；留空表示内网免密。
- **按节点 SSE 聚合**：远程线程统一以 `remote::<node>::<id>` 命名空间合入本地拓扑图与工作台，实时转发会话事件、审批状态与 Git 变更通知。
- **远程工作区与会话创建**：在侧边栏「项目工作区」切换到已连接的对等节点后，直接浏览该节点的已注册项目与可用 CLI，并在远端节点上新建托管会话。
- **透明工作区代理**：已连接的远程会话通过白名单代理直接支持对话发送、审批、文件树浏览与只读预览、Git Review（Diff / Stage / Hunk / Commit / Push / PR）及远端终端命令执行；显式阻止本机弹窗命令（`terminal/open-system`）与嵌套远程回环。
- **MagicDNS CORS 支持**：通过 `<machine>.<tailnet>.ts.net` 跨机访问 Web 工作空间时自动放行对应多级域名。
- **断线保护**：对端节点离线期间，远程写操作快速失败并返回离线提示，侧边工具栏优雅降级为 SSH 连接引导，网络恢复后自动重连同步。

## Mica 外部终端桥接

Conflux 与外部终端 Mica 深度联动，并在 Mica 未安装或未运行时自动优雅降级：

- **无 shell CLI 控制通道**：支持新建（`open`）、附加（`attach`）、右侧分屏（`split`）、聚焦（`focus`）、关闭（`close`）及只读终端快照。
- **标签徽标同步**：工作台中的线程状态（空闲、运行中、等待审批等）实时同步到对应 Mica 终端标签。
- **一键排障回传**：终端命令返回非零退出码时，可一键调用 `read_mica_snapshot` 将纯文本输出快照发送给当前智能体排查原因。
- **自动路径回退**：若 `mica` 不在系统 `PATH` 中，可在工作台设置页配置 `mica_path`。

遇到连接或桥接问题？请查阅 [故障排查](/TROUBLESHOOTING)。
