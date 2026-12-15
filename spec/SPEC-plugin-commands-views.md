# Spec: Plugin Commands, Lightweight Views, Workflow Tool Nodes & Event Hooks (`plugin-commands-views`) — V1

- **Module id**: `plugin-commands-views`
- **Tracked Issue**: #464
- **Capability Map**: [spec/capability-map-plugins.md](./capability-map-plugins.md)
- **Source Intent**: [docs/intent/plugin-tool-system.md](../docs/intent/plugin-tool-system.md)
- **Depends on**: `extension-host-github` (#463)
- **Status**: Approved for Phase 4 Implementation

## Objective

Complete the Conflux Plugin & Tool System by wiring plugins into Conflux's daily workflows:
1. **`commands` contribution point** integrated into `/` Slash Commands (`source: "plugin"`) and `Ctrl+K` Command Palette.
2. **Lightweight Plugin UI Panels (`1 + 2`)**: **Declarative View Primitives** (zero-JS native React rendering using `--tk-*` tokens) + **Shadow DOM Web Components** (trusted ESM Custom Element mounted in Shadow DOM with `--tk-*` token inheritance and React `ErrorBoundary`, zero heavy `iframe` overhead).
3. **Workflow DAG `tool` step kind** allowing deterministic tool steps inside multi-agent workflows (routed through `ToolRegistry` with 3-tier approvals and template interpolation).
4. **Read-only `event-bus` `hooks` subscriptions** delivered as non-blocking JSON-RPC notifications to active Extension Host plugins.

## Tech Stack

- Shared & SDK contracts: `packages/shared/src/index.ts`, `packages/plugin-sdk/src/index.ts`
- Extension Host & protocol: `apps/server/src/core/extension-host-protocol.ts`, `apps/server/src/core/extension-host.ts`, `apps/server/src/core/extension-host-worker.ts`
- Slash commands & Workflows: `apps/server/src/core/slash-commands.ts`, `apps/server/src/core/workflows.ts`
- HTTP routes: `apps/server/src/http/routes/plugins.ts`
- Reference GitHub plugin upgrade: `apps/server/src/core/builtin-plugins/github/` (adds `github-pr` command + `github.prs` declarative view)
- Web UI: `apps/web/src/components/PluginViewRenderer.tsx` (declarative renderer + Shadow DOM Web Component host + ErrorBoundary), `PluginsView.tsx`, `CommandPalette.tsx`, `WorkflowView.tsx`, `api.ts`, `hooks.ts`

## Commands

- Build: `npm run build`
- Server tests: `npm test -w apps/server`
- Web tests: `npm test -w apps/web`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Interface Contracts

### 1. Commands Contribution (`contributes.commands`)

- Manifest entry: `{ name, title, description?, argumentHint?, slashCommand?: boolean, toolName?: string }`.
- `SlashCommandItem.source` adds `"plugin"` alongside `"runtime" | "skill" | "host"`.
- `listThreadCommands()` aggregates enabled plugin commands (`slashCommand !== false`).
- `POST /plugins/:id/commands/:name/run` executes either the plugin's registered `ctx.commands.register(name, fn)` handler via Extension Host (`command.invoke`) or its bound `toolName` via `ToolRegistry.invoke(callerKind: "command")`.
- `CommandPalette.tsx` (`Ctrl+K`) lists enabled plugin commands and runs them on selection.

### 2. Lightweight Views (`contributes.views`)

- Manifest entry: `{ id, title, location: "right-inspector" | "plugins-panel", renderer: "declarative" | "web-component", uiFile?: string, tagName?: string, icon?: string }`.
- **Declarative renderer**:
  - `GET /plugins/:id/views/:viewId/render?workdir=...` calls Extension Host `view.render` and returns `PluginDeclarativeViewModel` (`{ title?, subtitle?, sections: Array<ListSection | TableSection | KvSection | MarkdownSection | EmptySection>, actions?: Array<{ id, label, command?, tool?, input? }> }`).
  - `PluginViewRenderer` renders all sections natively with `--tk-*` design tokens and wires action buttons to invoke commands/tools.
- **Shadow DOM Web Component renderer**:
  - `GET /plugins/:id/views/:viewId/asset` serves the path-confined ESM `uiFile` (trusted enabled plugins only; rejects path traversal / > 256 KB).
  - `PluginViewRenderer` mounts an isolated `shadowRoot` (`attachShadow({ mode: "open" })`), syncs `--tk-*` CSS custom properties, loads the module, mounts `<tagName>` with a scoped bridge (`invokeTool`, `runCommand`, `getThemeTokens`), and wraps rendering in a React `ErrorBoundary`.
  - No `iframe` Webview is used.

### 3. Workflow DAG `tool` Step Kind (`apps/server/src/core/workflows.ts`)

- `WorkflowStepKind = "agent" | "human_gate" | "tool"`.
- `WorkflowStepDefinition` adds optional `tool_name?: string | null` and `tool_input_json?: string | null`.
- `validateWorkflowSteps` validates that `kind === "tool"` steps specify a non-empty `tool_name`.
- Execution: interpolates `{{input}}` and `{{steps.<depKey>.output}}` inside `tool_input_json`, invokes `ToolRegistry.invoke(toolName, parsedInput, { callerKind: "workflow", projectId, workdir, traceId })`, records JSON/text output on `workflow_steps.output`, marks step `completed` or `failed`, and advances downstream DAG steps.

### 4. Read-Only Event Hooks (`contributes.hooks`)

- Manifest entry: `hooks?: { events: LiveEventType[] }` (allowlist: `thread.updated`, `workflow.run.created`, `workflow.run.updated`, `workflow.step.updated`, `tool.executed`, `plugin.updated`).
- `ExtensionHost` subscribes to `event-bus.ts` and dispatches matching events asynchronously via non-blocking JSON-RPC notification `hook.event` to plugins that declared the event and registered `ctx.hooks.on(eventType, handler)`.
- Errors or slow handlers inside hooks are isolated and logged via `logger` without blocking `publishLiveEvent`.

## Testing Strategy

- **Server (`apps/server/src/test/plugin-commands-views.test.ts`)**:
  - Plugin command aggregation in `listThreadCommands()` (`source: "plugin"`) & execution via `POST /plugins/:id/commands/:name/run`.
  - Declarative view render (`github.prs` against local mock GitHub HTTP server) + Web Component asset serving & path-confinement rejection.
  - Workflow DAG with a `tool` step feeding into a downstream step (both success & tool-failure propagation, plus approval-gated `write` tool in workflow).
  - Read-only `event-bus` hook delivery to Extension Host plugin (and error isolation when a hook throws).
- **Web (`apps/web/test/plugin-views-ui.test.ts`)**:
  - `PluginViewRenderer` declarative sections + action button dispatch, Shadow DOM Web Component mount + ErrorBoundary fallback, `CommandPalette` showing plugin commands, and `WorkflowView` displaying/creating `tool` steps.

## Boundaries

- **Always**: Keep `apps/server/src/core/**` free of `console.*`, `process.stdout.write`, `shell: true`, and adapter imports; use `ctx.sendHttpError` in HTTP routes; keep `PluginsView` / `PluginViewRenderer` lazy-loaded; pass `npm run check:tokens`, `check:invariants`, `check:secrets`; dispose all forked workers in test `after()` hooks.
- **Never**: Introduce `iframe` Webviews; mention issue numbers in source code comments; touch the developer's real `~`.
