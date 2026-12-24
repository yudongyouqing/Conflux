# 安全策略 / Security Policy

## 中文

### 支持的版本

安全修复仅针对最新发布的稳定版本与 `dev` 主开发分支提供。

| 版本 | 是否支持安全更新 |
| --- | --- |
| `0.5.x` / `dev` | 支持 |
| `< 0.5.0` | 不再维护（建议升级） |

### 内置安全边界

Conflux 采用本地优先设计，默认包含以下纵深防御措施：

- **默认回环监听**：服务端默认仅绑定 `127.0.0.1:9527`，不向局域网或公网暴露本地 API。
- **跨机联邦 SSRF 护栏**：对等节点探测仅允许本机、私网段与 Tailscale 地址，拒绝公网目标；支持在两端配置一致的 `federation_secret`（可打印 ASCII）进行鉴权。经联邦代理的远程终端执行（`/api/federation/proxy/.../terminal/exec`）无条件要求服务端已配置非空 `federation_secret`，未配置时返回 `403 FEDERATION_SECRET_REQUIRED`；本机界面直连 `/threads/:id/terminal/exec` 不受影响。注意：绑定 `0.0.0.0` 即按产品模型信任整个局域网直接访问本机 API（含本地路由），共用网络请务必配置密钥。
- **无 shell 终端桥接**：Mica 控制通道与进程管理避免通过 shell 拼接用户可控参数，且远端 Streamable HTTP MCP 客户端不会继承本机环境变量。
- **脱敏数据与密钥隔离**：接口与设置视图仅返回脱敏状态，不回显完整密钥。

### 插件与 Extension Host 安全模型

- **独立子进程隔离与环境变量净化**：每个可执行插件通过 `child_process.fork`（`shell: false`）在隔离的 Node.js Extension Host 进程中运行；子进程仅继承最小白名单系统变量（`PATH`/`HOME`/`TMP` 等），宿主机环境变量中的 API Key、Token 绝不泄漏给插件。
- **项目插件 Workspace Trust 门禁**：来自仓库 `.conflux/plugins/` 的项目级可执行插件默认处于未信任状态，必须经用户显式批准信任后才允许激活；内置插件 ID 受保留保护，禁止被全局或项目级插件遮蔽。
- **加密且掩码的插件密钥**：声明为 `secret` 的插件配置通过 AES-256-GCM 加密存入 SQLite，密钥文件以 `0600` 权限保存在 Conflux 数据目录；HTTP 响应与日志仅返回掩码与来源状态，不输出明文。
- **CSS 静态净化与路径约束**：主题插件 CSS 在加载前先剥离注释并解码 CSS 转义序列，严格拦截 `@import` 与远程 `url()` / `image-set()` 外链，并拒绝符号链接越界或绝对路径引用。
- **统一工具网关审批与 SSRF 防护**：`ToolRegistry` 按 `read` / `write` / `destructive` 三级风险执行审批策略与审计记录；插件网络请求必须经宿主 `ctx.http.fetch` 代理，强制校验 manifest `network:<origin-prefix>` 权限并拦截回环/链路本地/未授权重定向及路径逃逸。

### 报告安全漏洞

**请勿在公开 Issue 中披露未修复的安全漏洞。**

请通过以下私密渠道联系维护者：

1. 使用本仓库的 [GitHub Private Vulnerability Reporting](https://github.com/yudongyouqing/Conflux/security/advisories/new) 提交安全公告草稿。
2. 请在报告中尽量附带：受影响版本、复现步骤或 PoC、潜在影响范围与建议修复思路。
3. 分享日志或数据库快照前，请先移除个人路径、API Key、Bearer Token、`federation_secret` 与敏感业务代码。

---

## English

### Supported Versions

Security fixes are provided for the latest stable release and the active `dev` branch.

| Version | Supported |
| --- | --- |
| `0.5.x` / `dev` | Yes |
| `< 0.5.0` | No |

### Built-in Security Boundaries

Conflux is local-first by design and enforces the following defaults:

- **Loopback-only by default**: The server and the desktop app's embedded server bind to `127.0.0.1:9527` unless `-H 0.0.0.0` / `CONFLUX_HOST=0.0.0.0` is explicitly configured.
- **SSRF-guarded federation**: Peer probing allows only loopback, private LAN, and Tailscale targets, rejecting public internet endpoints; optional shared-secret auth is available via `federation_secret`. Remote terminal execution over the federation proxy (`/api/federation/proxy/.../terminal/exec`) unconditionally requires a non-empty `federation_secret` on the serving peer and fails with `403 FEDERATION_SECRET_REQUIRED` otherwise; the local UI keeps calling `/threads/:id/terminal/exec` directly. Note that binding `0.0.0.0` trusts the whole LAN with direct access to the local API (local routes included) under the product's trust model — always configure the secret on shared networks.
- **Shell-free control channels**: External Mica terminal commands avoid shell interpolation, and remote Streamable HTTP MCP clients never inherit local process environment variables.
- **Masked credentials**: Settings views and API responses report configuration status only and never echo plaintext secrets.

### Plugin & Extension Host Security Model

- **Worker isolation & env scrubbing**: Executable plugins run in an isolated Node.js Extension Host child process (`child_process.fork`, `shell: false`) with a minimal environment allowlist — host credentials (`ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, etc.) are never inherited by plugin workers.
- **Workspace trust gate for project plugins**: Project-scoped executable plugins discovered under `.conflux/plugins/` start untrusted and cannot activate until explicitly trusted by the user. Reserved built-in plugin IDs cannot be shadowed by global or project plugins.
- **Encrypted, masked plugin secrets**: Secret plugin settings are encrypted at rest with AES-256-GCM using a `0600` key file inside the Conflux data directory; plaintext secrets are resolved only inside host-mediated `ctx.secrets.get` calls and never echoed in HTTP responses or logs.
- **CSS sanitizer & path confinement**: UI theme CSS strips comments and decodes CSS backslash escapes before rejecting `@import` and remote `url()` / `image-set()` references; symlink escapes and out-of-root paths are blocked.
- **ToolRegistry 3-tier approval & SSRF guards**: All tools execute through `ToolRegistry` with `read` / `write` / `destructive` risk-tier approval policies and audit logging. Plugin network calls flow through host-mediated `ctx.http.fetch`, enforcing manifest `network:<origin-prefix>` permissions, safe redirect validation, and loopback/metadata SSRF protection.

### Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues.**

Instead, open a private report via [GitHub Security Advisories](https://github.com/yudongyouqing/Conflux/security/advisories/new) with reproduction steps, affected versions, and impact. Redact any API keys, tokens, `federation_secret`, or personal paths before sharing logs.
