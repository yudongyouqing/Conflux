# Plugins & Native SDK Parity

Conflux ships two complementary extensibility and runtime pillars:

1. **Plugin System, Extension Host & Unified Tool Gateway (`ToolRegistry`)**: Extend themes, tools, slash commands, views, and event hooks with the zero-dependency `@conflux/plugin-sdk`, guarded by Workspace Trust approval, per-process isolation, and 3-tier risk approval working together.
2. **Full Native SDK Parity**: Drive Claude Agent SDK, Codex app-server, and Antigravity ACP (`agy acp`) through one unified `RuntimeAdapter` contract.

---

## Plugin System & `@conflux/plugin-sdk`

### Multi-Scope Discovery & Trust

Conflux scans three scopes for `conflux-plugin.json` manifests:

| Scope | Location | Default Trust | Notes |
| --- | --- | --- | --- |
| `builtin` | Bundled with server build (e.g., `conflux.github` & built-in themes) | Pre-trusted | Reserved IDs; cannot be shadowed by global or project plugins |
| `global` | `~/.muiltchat/plugins/<plugin>/` | Pre-trusted | User-wide theme and executable plugins |
| `project` | `<project>/.conflux/plugins/<plugin>/` | **Untrusted** | Executable plugins require explicit Workspace Trust approval in Plugins Manager before activation |

### Contribution Points

- **UI Theme Plugins & Workspace Skins (declarative / CSS)**: Customize light/dark palettes via semantic tokens, sanitized CSS (comments stripped, CSS escapes decoded, `@import` and remote `url()` / `image-set()` blocked), and stable `.cfx-skin-*` surface hooks (`.cfx-skin-msg-user`, `.cfx-skin-msg-assistant`, `.cfx-skin-composer`, `.cfx-skin-sidebar`, `.cfx-skin-header`, etc.) that repaint surfaces without altering layout geometry. **Settings → Appearance** also includes built-in skin presets and local image/video backdrops (HTTP Range streaming, automatic pause on blur/hidden, and low-power static mode).
- **Executable Tools (`contributes.tools`)**: Hosted inside an isolated Node.js Extension Host child process (`child_process.fork`, `shell: false`, bidirectional JSON-RPC 2.0), bridged directly into `ToolRegistry` and optionally mirrored onto MCP (`conflux_tool__*`).
- **Plugin Slash Commands (`contributes.commands`)**: Surfaced in the composer's native `/` autocomplete and command palette (such as `/github-pr` from the built-in GitHub plugin).
- **Lightweight Views (`contributes.views`)**: Supports zero-JS declarative view models and Shadow DOM Web Components mounted in `plugins-panel` or `right-inspector`.
- **Read-Only Event Hooks (`contributes.hooks.events`)**: Allowlisted subscriptions to `thread.updated`, `workflow.run.created`, `workflow.run.updated`, `workflow.step.updated`, `tool.executed`, and `plugin.updated` with non-blocking, error-isolated delivery.

### Authoring an Executable Plugin

```ts
import { definePlugin } from "@conflux/plugin-sdk";

export default definePlugin({
  id: "acme.issue-helper",
  name: "Issue Helper",
  version: "1.0.0",
  permissions: ["network:https://api.example.com", "secrets:read"],
  tools: [
    {
      name: "acme.list_issues",
      title: "List Issues",
      description: "Fetch open issues from the configured API.",
      riskLevel: "read",
      exposeToMcp: true,
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 50 } },
        additionalProperties: false,
      },
      async handler(input, ctx) {
        const token = await ctx.secrets.get("apiToken");
        const res = await ctx.http.fetch("https://api.example.com/issues", {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        return { output: JSON.parse(res.bodyText) };
      },
    },
  ],
});
```

### Security & Trust Boundary

- **Workspace Trust is the real security boundary**: Project-scoped executable plugins are untrusted and never run by default. Clicking "Trust & Enable" first opens a disclosure modal listing the plugin's declared permissions (including `network:` URL prefixes and `secrets:read`), environment variable fallback names, contributed tools with their risk levels, and any custom UI scripts; only after confirmation does the plugin's code run on your machine.
- **Process isolation is not a sandbox**: Each executable plugin runs in its own Node.js child process for crash isolation, environment scrubbing, and secrets/network mediation — but this is not an OS-level sandbox: trusted plugin code runs with your user privileges.
- **Web Component UI scripts**: Shadow DOM isolates styling only, never script; a plugin's `uiFile` script is loaded into the Conflux window same-origin with full access to that window, which is why it is disclosed separately during trust approval.
- **Scrubbed worker environment**: Workers inherit only a minimal OS allowlist (`PATH`, `HOME`, `TMP`, etc.); host credentials (`ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, etc.) are never exposed. Secrets flow solely through `ctx.secrets.get`, encrypted at rest in SQLite with AES-256-GCM (`0600` key file).
- **Network permission & SSRF guards**: `ctx.http.fetch` enforces manifest `network:<origin-prefix>` rules and blocks loopback, link-local, metadata endpoints, and unauthorized redirects.
- **Built-in reference plugin**: Conflux bundles `conflux.github`, providing `github.list_prs` (`read`), `github.comment_pr` (`write`, gated by 3-tier approval), `/github-pr`, and a declarative PR panel view.

---

## Unified Tool Gateway (`ToolRegistry`)

Every built-in workspace tool and executable plugin tool runs through `ToolRegistry`:

| Risk Tier | Default Policy | Approval Decisions |
| --- | --- | --- |
| `read` | Auto-allow | — |
| `write` | Pause for human approval | `allow_once` / `allow_session` / `allow_always` / `deny` |
| `destructive` | Require explicit confirmation every time | `allow_once` / `deny` |

- **Unified callers**: Serves `mcp`, `workflow` (DAG tool nodes), `ui`, `command`, and `plugin` invocations consistently.
- **Audit & payload caps**: Logs summarized inputs/outputs, latency, and approval outcomes with a 64 KB output ceiling.
- **Live MCP sync**: Tools with `enabled && expose_to_mcp` mirror under `conflux_tool__<sanitized_name>` and trigger MCP `sendToolListChanged` whenever policies or plugins change.

---

## Native SDK Parity Matrix

Conflux drives all three native protocols under `apps/server/src/core/managed/` using existing local CLI logins:

| Capability | Claude Agent SDK (`claude`) | Codex app-server (`codex`) | Antigravity ACP (`antigravity` / `acp`) |
| --- | :---: | :---: | :---: |
| Live model discovery, tuning & switching | ✅ Discover + live switch + Output Styles + Fast Mode + Effort + thinking budget + 1M beta | ✅ `model/list` + per-turn model/effort switch + experimental features & native config | ✅ Discover + live switch |
| Permission / execution mode & safety | ✅ Launch/runtime `permissionMode` + tool allow/disallow lists + read-only enforcement + `onUserDialog` | ✅ Launch/per-turn `approvalPolicy` + permission profiles + **Guardian one-click approval** | ✅ `setMode` |
| Mid-turn steering (`steerTurn`) | ✅ Supported | ✅ Supported | ✅ Supported |
| Background tasks & subagents | ✅ Stop / background / subagent text digest / subagent transcripts | — | ✅ `--agent` |
| Dynamic MCP, resources & OAuth | ✅ Status / reconnect / toggle / dynamic replace / per-server mode / read resource | ✅ Status / reconnect / **OAuth login** / read resource / **direct tool call (`mcpServer/tool/call`)** | ✅ Prefers Streamable HTTP MCP (graceful stdio fallback) |
| MCP Elicitation interactive cards | ✅ Form & URL cards + completion events | ✅ Form cards + OAuth completion events | — |
| Native session ops & lazy hydration | ✅ Offline/online rename · tag · archive · fork · file rewind · official session fallback | ✅ Rename · archive · delete · fork · turn revert · native shell · **lazy paginated turns/items** | ✅ `session/new` · `session/load` · `session/fork` · `session/close` · `session/list` |
| Account, built-in auth & rate limits | ✅ Context usage + account + rate limits + `localSettings`/`userSettings` persistence | ✅ Context usage + account + rate limits + **built-in OAuth/device-code login & logout** | ✅ `usage_update` / `turnUsage` + `_meta.antigravity` + **built-in auth/logout** |
| Native code review & live diff | ✅ Review workflow + colorized unified live diff | ✅ Native `review/start` + colorized unified live diff | ✅ `plan` |
| Guardrails, multi-dir, sandbox & schema | ✅ Budget/turns/task budget/fallback model + extra dirs + sandbox + JSON Schema + prewarm | ✅ Sandbox (`writableRoots` + **Windows sandbox readiness/setup**) + `outputSchema` | ✅ `--agent` + **dynamic `additionalDirectories`** + `--sandbox` + **`@file` native `embeddedContext`** |
| Local Skills, plugins & `/` autocomplete | ✅ Hot reload skills + per-session plugins/skills + `commands_changed` `/` autocomplete | ✅ **Native `skills/list` toggle & skill input blocks** + **Codex plugins/apps** + `hooks/list` | ✅ Skill Manager + ACP `available_commands_update` `/` autocomplete |

::: tip Graceful Capability Detection
When a runtime does not expose a specific native method, Conflux cleanly hides or degrades that control in the UI without affecting core threads or workbench workflows.
:::
