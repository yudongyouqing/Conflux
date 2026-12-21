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

### Security & Federation Behavior

- **SSRF guard**: Peer probing accepts only loopback, private LAN, and Tailscale addresses; public internet targets are rejected.
- **Optional shared secret**: Configure matching `federation_secret` (printable ASCII) on both peers for authentication, or leave empty on trusted private networks.
- **Per-node SSE aggregation**: Remote threads appear in the local topology and workbench under `remote::<node>::<id>`, forwarding live thread events, approvals, and Git dirty notifications.
- **Remote workspaces & session creation**: Switching the sidebar machine switcher to a connected peer loads its registered projects and CLI probes directly and lets you start new managed sessions on that remote host.
- **Transparent workspace proxy**: Connected remote threads transparently proxy prompts, approvals, file tree & read-only preview, Git Review (diff, stage/hunk, commit, push, PR), and remote terminal execution through an allowlisted peer proxy while explicitly blocking host-local `terminal/open-system` and nested remote loops.
- **MagicDNS CORS**: Multi-level `<machine>.<tailnet>.ts.net` origins are trusted automatically for cross-machine web access.
- **Disconnect protection**: While a remote peer is offline, remote mutations fail fast and the tool pane degrades cleanly to an SSH fallback card until the peer reconnects.

## Mica External Terminal Bridge

Conflux integrates with Mica external terminals and degrades gracefully whenever Mica is absent or not running:

- **Shell-free CLI control channel**: Supports `open`, `attach`, right-hand `split`, `focus`, `close`, and read-only snapshots.
- **Live tab badges**: Mirrors thread status (idle, running, awaiting approval) onto Mica terminal tab badges.
- **One-click failure recovery**: On non-zero command exits, send a read-only `read_mica_snapshot` straight to the active agent for diagnosis.
- **Custom binary path**: If `mica` is not on `PATH`, set `mica_path` in Conflux Settings.

Need help diagnosing connection or bridge issues? See [Troubleshooting](/TROUBLESHOOTING).
