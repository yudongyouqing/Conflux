# 安全策略 / Security Policy

## 中文

### 支持的版本

安全修复仅针对最新发布的稳定版本与 `dev` 主开发分支提供。

| 版本 | 是否支持安全更新 |
| --- | --- |
| `0.4.x` / `dev` | 支持 |
| `< 0.4.0` | 不再维护（建议升级） |

### 内置安全边界

Conflux 采用本地优先设计，默认包含以下纵深防御措施：

- **默认回环监听**：服务端默认仅绑定 `127.0.0.1:9527`，不向局域网或公网暴露本地 API。
- **跨机联邦 SSRF 护栏**：对等节点探测仅允许本机、私网段与 Tailscale 地址，拒绝公网目标；支持在两端配置一致的 `federation_secret`（可打印 ASCII）进行鉴权。
- **无 shell 终端桥接**：Mica 控制通道与进程管理避免通过 shell 拼接用户可控参数，且远端 Streamable HTTP MCP 客户端不会继承本机环境变量。
- **脱敏数据导出**：`conflux data export` 生成不含 API Key 的可移植 Bundle。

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
| `0.4.x` / `dev` | Yes |
| `< 0.4.0` | No |

### Built-in Security Boundaries

Conflux is local-first by design and enforces the following defaults:

- **Loopback-only by default**: The server binds to `127.0.0.1:9527` unless `-H 0.0.0.0` / `CONFLUX_HOST=0.0.0.0` is explicitly configured.
- **SSRF-guarded federation**: Peer probing allows only loopback, private LAN, and Tailscale targets, rejecting public internet endpoints; optional shared-secret auth is available via `federation_secret`.
- **Shell-free control channels**: External Mica terminal commands avoid shell interpolation, and remote Streamable HTTP MCP clients never inherit local process environment variables.
- **Secret-free bundles**: `conflux data export` produces portable JSON bundles without API keys.

### Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues.**

Instead, open a private report via [GitHub Security Advisories](https://github.com/yudongyouqing/Conflux/security/advisories/new) with reproduction steps, affected versions, and impact. Redact any API keys, tokens, `federation_secret`, or personal paths before sharing logs.
