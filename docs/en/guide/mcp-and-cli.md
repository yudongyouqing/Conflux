# MCP & CLI Integration

Conflux exposes a unified **MCP Peer Mesh** over both `stdio` and Streamable HTTP (`/mcp`) so AI coding sessions across terminals and machines can discover peers, ask questions, delegate bounded tasks, and invoke dynamically mirrored plugin tools from `ToolRegistry`.

## Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "conflux": {
      "command": "npx",
      "args": ["tsx", "<repo>/apps/server/src/index.ts", "mcp"]
    }
  }
}
```

Or connect directly to the local Streamable HTTP endpoint:

```text
http://127.0.0.1:9527/mcp
```

::: tip Remote & Mica Pane Context
Remote Streamable HTTP clients pass `X-Conflux-Mica-Pane-Id` explicitly and never inherit local environment variables, preventing cross-host spoofing.
:::

## Codex CLI (`.codex/config.toml`)

```toml
[mcp_servers.conflux]
command = "npx"
args = ["tsx", "apps/server/src/index.ts", "mcp"]
startup_timeout_sec = 60
```

::: info Windows Batch Compatibility
On Windows, if the host requires invoking `npx` through `cmd`, set `command = "cmd"` and `args = ["/c", "npx", "tsx", "apps/server/src/index.ts", "mcp"]`. Fully restart the MCP host after editing config files.
:::

## MCP Tools (9 Built-in + Dynamic Plugin Tools)

### Peer Mesh & Terminal Snapshots

| Tool | Purpose |
| --- | --- |
| `list_peers` | List active local and federated peer sessions (with `mica_pane_id` and liveness) |
| `ask_peer` | Ask another live session a question with optional code/diff context and sync wait |
| `check_inbox` | Pull pending peer questions for the current session |
| `reply_peer` | Reply to a peer question and close the call |
| `register_peer` | Explicitly register current session metadata (name, cwd, runtime, incoming-call mode `auto` / `ask` / `dnd`) |
| `read_mica_snapshot` | Read-only plain-text snapshot of a session's bound Mica terminal pane |

### Multi-Agent Delegation

| Tool | Purpose |
| --- | --- |
| `delegate_task` | Delegate a bounded `implement` or `read_only` audit task to a managed worker (`claude` / `codex` / `antigravity` / `acp`), with optional isolated Git worktree (`use_worktree: true`), delta rework via `thread_id`, and strict no-commit/no-push guardrails; delegation nests at most 2 levels deep and `remote_node_id` cross-node dispatch is root-session-only (deeper calls get a 429) |
| `get_delegation_result` | Inspect a delegated run's live status, final message, touched files, diff stat, unified diff, and read-only violation checks |
| `cancel_delegation` | Abort an active delegated run without deleting files or reverting the git working tree |

### Dynamic `ToolRegistry` Mirror (`conflux_tool__*`)

Every `enabled` tool in the unified `ToolRegistry` marked `expose_to_mcp` (built-in or from executable plugins) is mirrored onto the MCP server under `conflux_tool__<namespace>__<tool>` (e.g., `conflux_tool__github__list_prs`). Policy or plugin updates automatically emit MCP `sendToolListChanged`, and every call goes through `ToolRegistry` 3-tier risk approval and audit logging. See [Plugins & Native SDK Guide](/en/guide/plugins-and-sdk).

## Common CLI Commands

```bash
# Start local server with local session discovery (pass -H 0.0.0.0 for cross-machine access)
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]

# Inspect probed CLIs, projects, and active threads
npx tsx apps/server/src/index.ts status

# Install original-directory lifecycle hooks (claude | codex | agy)
npx tsx apps/server/src/index.ts hook install claude
npx tsx apps/server/src/index.ts hook install codex
npx tsx apps/server/src/index.ts hook install agy

# Heartbeat session & check pending peer calls
npx tsx apps/server/src/index.ts hook check

# Manage projects, threads, context handoff, and DAG workflows
npx tsx apps/server/src/index.ts project ls
npx tsx apps/server/src/index.ts project add <path> [-n <name>]
npx tsx apps/server/src/index.ts thread ls
npx tsx apps/server/src/index.ts handoff <fromThread> <toThread> [-p <prompt>]
npx tsx apps/server/src/index.ts workflow ls
npx tsx apps/server/src/index.ts workflow run <workflowId> [-i <input>]
```

## Development Verification

```bash
npm run build                            # Build packages/shared → packages/plugin-sdk → apps/server → apps/web
npm test -w apps/server                  # Server unit tests
npm run test:process-e2e -w apps/server  # Process E2E (run serially)
npm test -w apps/web                     # Web unit tests
npm run test:desktop                     # Tauri packaging & Rust tests
npm run lint                             # ESLint static guards
npm run check:tokens                     # Design token guard
npm run check:invariants                 # Repository invariant guard
npm run check:secrets                    # Secret scanner
```
