# MCP & CLI Integration

Conflux exposes a unified **MCP Peer Mesh** over both `stdio` and Streamable HTTP (`/mcp`) so AI coding sessions across terminals and machines can discover and query each other directly.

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

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `list_peers` | List active local and federated peer sessions (with `mica_pane_id` and liveness) |
| `ask_peer` | Ask another live session a question with optional code/diff context and sync wait |
| `check_inbox` | Pull pending peer questions for the current session |
| `reply_peer` | Reply to a peer question and close the call |
| `register_peer` | Explicitly register current session metadata (name, cwd, runtime) |
| `read_mica_snapshot` | Read-only plain-text snapshot of a session's bound Mica terminal pane |

## Common CLI Commands

```bash
# Start local server with local session discovery (pass -H 0.0.0.0 for cross-machine access)
npx tsx apps/server/src/index.ts serve [-H 0.0.0.0]

# Inspect server, node, and thread overview
npx tsx apps/server/src/index.ts status

# Install and verify Claude Code lifecycle hooks
npx tsx apps/server/src/index.ts hook install claude
npx tsx apps/server/src/index.ts hook check

# Manage projects, threads, and DAG workflows
npx tsx apps/server/src/index.ts project ls
npx tsx apps/server/src/index.ts thread ls
npx tsx apps/server/src/index.ts workflow ls

# Inspect resolved data directory
npx tsx apps/server/src/index.ts path
```

## Development Verification

```bash
npm run build                            # Build shared → server → web
npm test -w apps/server                  # Server unit tests
npm run test:process-e2e -w apps/server  # Process E2E (run serially)
npm test -w apps/web                     # Web unit tests
npm run test:desktop                     # Tauri packaging & Rust tests
npm run lint                             # ESLint static guards
npm run check:tokens                     # Design token guard
npm run check:invariants                 # Repository invariant guard
npm run check:secrets                    # Secret scanner
```
