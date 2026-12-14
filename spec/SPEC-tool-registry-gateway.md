# Spec: Unified Tool Registry & Execution Gateway (`tool-registry-gateway`) — V1

- **Module id**: `tool-registry-gateway`
- **Tracked Issue**: #462
- **Capability Map**: [spec/capability-map-plugins.md](./capability-map-plugins.md)
- **Source Intent**: [docs/intent/plugin-tool-system.md](../docs/intent/plugin-tool-system.md)
- **Depends on**: `plugin-core-themes` (#461)
- **Status**: Approved for Phase 2 Implementation

## Objective

Build Conflux's unified **Tool System** (`ToolRegistry` + execution gateway) so tools from built-in modules, plugins (Phase 3 Extension Host), and future external sources share a single contract for JSON Schema validation, 3-tier approval governance (`once` / `session` / `always-trust`), timeout & output truncation, SQLite invocation auditing, and dynamic namespaced exposure over Conflux's MCP Server.

## Tech Stack

- Shared contracts: `packages/shared/src/index.ts`
- SQLite migration: `apps/server/src/core/db.ts` (`SCHEMA_VERSION` 30 → 31: `tool_policies`, `tool_invocations`)
- Core tool registry & gateway: `apps/server/src/core/tools.ts`
- MCP dynamic bridge: `apps/server/src/mcp/server.ts`
- HTTP routes: `apps/server/src/http/routes/tools.ts`, wired into `apps/server/src/http/server.ts` and `apps/web/vite.config.ts` (`/tools`)
- Web UI: `apps/web/src/api.ts`, `apps/web/src/hooks.ts`, `apps/web/src/use-live-events.ts`, `apps/web/src/components/PluginsView.tsx` (Tools / Approvals / Audit tabs inside the lazy-loaded PluginsView), and global pending-approval badge/inbox integration in `TopBar.tsx` / `App.tsx`

## Commands

- Build: `npm run build`
- Server tool tests: `node --import ./node_modules/tsx/dist/loader.mjs --test apps/server/src/test/tool-registry.test.ts`
- Full server tests: `npm test -w apps/server`
- Web tests: `npm test -w apps/web`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Interface Contracts

### Shared Types (`packages/shared/src/index.ts`)

```ts
export type ToolSource = "builtin" | "plugin" | "mcp_external";
export type ToolRiskLevel = "read" | "write" | "destructive";
export type ToolCallerKind = "mcp" | "workflow" | "ui" | "command" | "plugin";
export type ToolApprovalDecision = "allow_once" | "allow_session" | "allow_always" | "deny";
export type ToolInvocationStatus =
  | "pending_approval"
  | "running"
  | "succeeded"
  | "failed"
  | "denied"
  | "timed_out";

export interface ToolDescriptor {
  name: string;
  mcp_name: string;
  title: string;
  description: string;
  source: ToolSource;
  plugin_id?: string | null;
  risk_level: ToolRiskLevel;
  input_schema: Record<string, unknown>;
  expose_to_mcp: boolean;
  enabled: boolean;
  always_trusted: boolean;
}
```

### Execution Pipeline (`apps/server/src/core/tools.ts`)

1. **Lookup & Enabled Guard**: Reject unknown (`TOOL_NOT_FOUND`) or disabled (`TOOL_DISABLED`) tools.
2. **JSON Schema Validation**: Zero-dependency recursive validator checking `type`, `required`, `properties`, `enum`, `minimum`/`maximum`, `minLength`/`maxLength`, `additionalProperties`. Invalid input fails with `INVALID_INPUT`.
3. **3-Tier Risk & Approval Policy**:
   - `read` tools auto-allow immediately.
   - `write` / `destructive` tools check:
     1. `tool_policies.always_trusted === 1` → allow;
     2. in-memory `sessionAllowed` set (`${threadId ?? "global"}::${toolName}`) → allow;
     3. otherwise persist `status = "pending_approval"` row in `tool_invocations`, publish `tool.approval.requested` on `event-bus`, and await `resolveToolApproval(invocationId, decision)` (with configurable timeout):
        - `allow_once`: allow this call only;
        - `allow_session`: add to `sessionAllowed` and allow;
        - `allow_always`: persist `always_trusted = 1` in `tool_policies` and allow;
        - `deny`: update row to `denied`, publish `tool.approval.resolved`, return `APPROVAL_DENIED`.
4. **Execution, Timeout & Output Cap**: Run handler with bounded timeout (default 30s) and 64 KB output summary truncation (`truncated: true`).
5. **Audit & Event**: Persist final status, `output_summary`, `error_message`, `duration_ms`, `completed_at` in `tool_invocations` and publish `tool.executed` on `event-bus`.
6. **Built-in Reference Tools**: Register built-in workspace tools (`conflux.workspace.list_files` [`read`], `conflux.workspace.read_file` [`read`], `conflux.workspace.run_command` [`write`]) backed by `workspace-tools.ts`, so the full registry, approval flow, audit log, and MCP exposure work end-to-end immediately.

### Dynamic MCP Exposure (`apps/server/src/mcp/server.ts`)

- Namespaced MCP tool identifier: `conflux_tool__<sanitized_name>` (dots/slashes replaced with `__`) to avoid collisions with users' external MCP servers.
- Dynamically registers every `enabled && expose_to_mcp` tool on `McpServer` and updates/removes handles + notifies connected clients (`sendToolListChanged()`) when tools or policies change.
- MCP invocations execute through `ToolRegistry.invoke()` with `callerKind: "mcp"` and `threadId: currentThreadId`.

### HTTP API (`/tools`)

- `GET /tools` — Lists all registered tools (with persisted policy overrides) + pending approvals.
- `PATCH /tools/:name/policy` — Updates `enabled`, `expose_to_mcp`, and/or `always_trusted` in `tool_policies` and notifies MCP bridge + `event-bus` (`tool.updated`).
- `POST /tools/:name/invoke` — Invokes a tool from UI/API (`caller_kind: "ui"`), supporting optional `async_approval: true` mode so UI doesn't block while waiting for approval.
- `GET /tools/invocations` — Returns recent `tool_invocations` audit rows (optional `tool_name`, `status`, `limit`).
- `GET /tools/approvals` — Lists currently pending tool approvals.
- `POST /tools/approvals/:id/decide` — Resolves a pending tool approval with `{ decision: "allow_once" | "allow_session" | "allow_always" | "deny" }`.

## Testing Strategy

- **Server (`apps/server/src/test/tool-registry.test.ts`)**:
  - Registration, policy persistence, JSON Schema validation errors, `read` auto-allow, `write`/`destructive` 3-tier approval (`allow_once`, `allow_session`, `allow_always`, `deny`, timeout), execution timeout & 64 KB truncation, `tool_invocations` audit records, HTTP `/tools/*` endpoints, and dynamic MCP exposure + `expose_to_mcp` toggle.
- **Web (`apps/web/test/tools-ui.test.ts`)**:
  - Tools tab inside `PluginsView` (list tools, toggle enabled/MCP/always-trust, approve/deny pending tool approval with 3-tier buttons, view audit log).

## Boundaries

- **Always**: Keep `apps/server/src/core/tools.ts` free of `console.*`, `process.stdout.write`, `shell: true`, and adapter imports (`http`/`cli`/`mcp`); use `ctx.sendHttpError` in HTTP routes; keep `PluginsView` lazy-loaded; pass `npm run check:tokens` & `npm run check:invariants`.
- **Never**: Add heavy new npm dependencies; mention issue numbers in source code comments; mutate real user home directories in tests.
