# Federation & Mica Bridge

## LAN / Tailscale Peer-to-Peer Federation

Conflux connects multiple developer machines over LAN or Tailscale without requiring any central server or hosted control plane.

### Enable Cross-Machine Binding

By default, the server listens only on `127.0.0.1`. To accept peer nodes or remote browser connections, bind `0.0.0.0` explicitly:

```bash
npx tsx apps/server/src/index.ts serve -H 0.0.0.0
```

Or via environment variable:

```bash
CONFLUX_HOST=0.0.0.0 npx tsx apps/server/src/index.ts serve
```

The desktop app likewise binds only `127.0.0.1` by default. For cross-machine access to a desktop instance, set the user-level environment variable `CONFLUX_HOST=0.0.0.0` before launching it (the variable also applies to `conflux serve`, where it takes precedence over `-H`); the safer alternative is keeping the loopback default and proxying Tailnet traffic with `tailscale serve` to `http://127.0.0.1:9527`.

### Security & Federation Behavior

- **SSRF guard**: Peer probing accepts only loopback, private LAN, and Tailscale addresses; public internet targets are rejected.
- **Shared secret**: Configure matching `federation_secret` (printable ASCII) on both peers for authentication. When left empty, browsing, read-only proxying, and session collaboration stay password-free on trusted private networks, but remote terminal execution over the federation proxy is refused outright (`403 FEDERATION_SECRET_REQUIRED`). Note that binding `0.0.0.0` trusts the whole LAN with direct access to the local API — always set a secret on shared networks.
- **Same-origin MCP boundary**: The `/mcp` endpoint stays zero-token on loopback; cross-machine connections accept private LAN / Tailscale sources only and must present the same secret (`X-Conflux-Federation-Secret` or `Authorization: Bearer`) once one is configured.
- **Console mutations are local-only (or secret-bearing)**: call approve/hangup, incoming-call policy, room & workflow authoring/runs, and calls placed as the web console accept machine-local callers only. To use them from a remote browser, configure `federation_secret` and open the workspace once with `?conflux_secret=<secret>` — the browser stores it and attaches it to every API call. Read-only browsing is unaffected.
- **Per-node SSE aggregation**: Remote threads appear in the local topology and workbench under `remote::<node>::<id>`, forwarding live thread events, approvals, and Git dirty notifications.
- **Remote workspaces & session creation**: Switching the sidebar machine switcher to a connected peer loads its registered projects and CLI probes directly and lets you start new managed sessions on that remote host. The open session always follows the selected computer, and passively scanned unimported sessions never flood the remote workspace.
- **Remote session archive & import**: On a connected peer, open **Import Sessions** from the remote empty state or a project directory menu to browse and import its real scanner-discovered CLI history on demand; imported sessions join that node's project directories, mirroring the local import experience.
- **Transparent workspace proxy**: Connected remote threads transparently proxy prompts, approvals, file tree & read-only preview, Git Review (diff, stage/hunk, commit, push, PR), and remote terminal execution (requires the shared federation secret on both peers) through an allowlisted peer proxy while explicitly blocking host-local `terminal/open-system` and nested remote loops.
- **MagicDNS CORS**: Multi-level `<machine>.<tailnet>.ts.net` origins are trusted automatically for cross-machine web access.
- **Disconnect protection**: While a remote peer is offline, remote mutations fail fast and the tool pane degrades cleanly to an SSH fallback card until the peer reconnects.

## Cross-Machine Multi-Agent Collaboration & Graph-as-Swarm

Conflux unifies inline `@peer` mentions, MCP inter-agent tools, and the live topology graph into one cross-machine dataflow model:

- **Inline `@peer` direct edges**: Typing `@` in any composer groups live local and Tailscale remote Agents above project files. Selecting a peer (with optional Git diff context) dispatches directly over `POST /mesh/calls`, activating an `A → B` edge without burning a local LLM turn.
- **Bottom-right reply dock with one-click inject**: When a peer replies, the response streams back over federation SSE to the initiator's bottom-right dock with one-click **Inject into conversation**, editable composer fill, and inline approval/hangup controls.
- **Cross-machine MCP parity**: `list_peers`, `ask_peer` (including synchronous `wait_seconds` wakeups), and `delegate_task` (with optional `remote_node_id`; cross-node dispatch is root-session-only) work across live `remote::` federated peers while preserving 5-hop loop limits, cooldowns, and `auto`/`ask`/`dnd` incoming-call policies.
- **Graph-as-Swarm**: The live graph displays only active online nodes and fresh/active edges. Single-clicking any node opens its full workbench (automatically switching the sidebar to that host); clicking an edge opens the full bidirectional `A ↔ B` stream with follow-up input; and the header toggles cleanly between **Graph** and **Board (Message Stream)** views alongside a bottom `@` quick-dispatch bar.

## Mica External Terminal Bridge

Conflux integrates with Mica external terminals and degrades gracefully whenever Mica is absent or not running:

- **Shell-free CLI control channel**: Supports `open`, `attach`, right-hand `split`, `focus`, `close`, and read-only snapshots.
- **Live tab badges**: Mirrors thread status (idle, running, awaiting approval) onto Mica terminal tab badges.
- **One-click failure recovery**: On non-zero command exits, send a read-only `read_mica_snapshot` straight to the active agent for diagnosis.
- **Custom binary path**: If `mica` is not on `PATH`, set `mica_path` in Conflux Settings.

Need help diagnosing connection or bridge issues? See [Troubleshooting](/TROUBLESHOOTING).
