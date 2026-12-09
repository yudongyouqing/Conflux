import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { MicaDomainInfo, MicaPaneInfo, MicaScreenFrame } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { openDb, stopWalCheckpoint } from "../core/db.js";
import { insertThread, getThread, updateThread } from "../core/threads/store.js";
import { resetLiveEventBusForTest } from "../core/event-bus.js";
import { type MicaRunner, splitCommandToArgv } from "../core/mica/client.js";
import { matchPaneForObservedThread } from "../core/mica/pane-matcher.js";

function makeTestSocketPath(): string {
  const id = randomUUID().slice(0, 12);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\conflux-test-mica-mux-${id}`;
  }
  return join(tmpdir(), `conflux-test-mica-mux-${id}.sock`);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

function makeLocalDomain(): MicaDomainInfo {
  return {
    domain_id: "local",
    kind: "local",
    state: "connected",
    os: process.platform === "win32" ? "windows" : "linux",
    path_style: process.platform === "win32" ? "windows" : "posix",
    hostname: "test-host",
    rtt_ms: 0,
    capabilities: {
      env_injection: true,
      lossless_reconnect: true,
      kitty_graphics: process.platform !== "win32",
      process_inspect: true,
    },
  };
}

interface RecordedRpc {
  method: string;
  params: Record<string, unknown>;
}

class MockMicaMuxServer {
  readonly endpoint: string;
  private server: Server | null = null;
  private readonly clients = new Set<Socket>();
  readonly panes = new Map<number, MicaPaneInfo>();
  readonly domains = new Map<string, MicaDomainInfo>([["local", makeLocalDomain()]]);
  readonly calls: RecordedRpc[] = [];
  nextPaneId = 100;
  seq = 10;

  constructor(endpoint = makeTestSocketPath()) {
    this.endpoint = endpoint;
  }

  async start(): Promise<void> {
    this.server = createServer((socket) => {
      this.clients.add(socket);
      socket.setEncoding("utf8");
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (line.trim()) this.handleLine(socket, line);
          idx = buf.indexOf("\n");
        }
      });
      socket.on("close", () => this.clients.delete(socket));
      socket.on("error", () => this.clients.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.endpoint, () => resolve());
    });
  }

  async stop(): Promise<void> {
    for (const sock of this.clients) {
      sock.destroy();
    }
    this.clients.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  pushEvent(event: string, data: Record<string, unknown>): void {
    this.seq += 1;
    const frame = `${JSON.stringify({ event, seq: this.seq, ts: Date.now(), data })}\n`;
    for (const sock of this.clients) {
      if (!sock.destroyed) sock.write(frame);
    }
  }

  private writeResponse(socket: Socket, payload: Record<string, unknown>): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(payload)}\n`);
  }

  private handleLine(socket: Socket, line: string): void {
    const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
    const params = req.params ?? {};
    this.calls.push({ method: req.method, params });

    switch (req.method) {
      case "hello":
        if (params.protocol_version !== 2) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "protocol_mismatch", message: "expected v2" },
          });
          return;
        }
        this.writeResponse(socket, {
          id: req.id,
          ok: true,
          result: {
            protocol_version: 2,
            server_version: "1.6.0-test",
            current_seq: this.seq,
            domains: [...this.domains.values()],
          },
        });
        return;

      case "domain.list":
        this.writeResponse(socket, { id: req.id, ok: true, result: [...this.domains.values()] });
        return;

      case "domain.reconnect": {
        const domainId = typeof params.domain_id === "string" ? params.domain_id : "";
        const dom = this.domains.get(domainId);
        if (!dom) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "bad_target", message: `unknown domain ${domainId}` },
          });
          return;
        }
        dom.state = "connected";
        const affected: number[] = [];
        for (const p of this.panes.values()) {
          if (p.domain_id === domainId) {
            p.domain_state = "connected";
            affected.push(p.pane_id);
          }
        }
        this.writeResponse(socket, { id: req.id, ok: true, result: dom });
        this.pushEvent("domain_state_changed", {
          domain_id: domainId,
          state: "connected",
          affected_pane_ids: affected,
        });
        return;
      }

      case "pane.list":
        this.writeResponse(socket, { id: req.id, ok: true, result: [...this.panes.values()] });
        return;

      case "pane.spawn": {
        const domainId = typeof params.domain_id === "string" ? params.domain_id : "local";
        const dom = this.domains.get(domainId);
        if (!dom) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "domain_unsupported", message: `unknown domain ${domainId}` },
          });
          return;
        }
        const paneId = this.nextPaneId++;
        const pane: MicaPaneInfo = {
          pane_id: paneId,
          domain_id: dom.domain_id,
          domain_kind: dom.kind,
          domain_state: dom.state,
          path_style: dom.path_style,
          gui_attached: false,
          window_id: null,
          tab_index: null,
          workspace_group: typeof params.workspace_group === "string" ? params.workspace_group : null,
          owner: params.owner === "conflux" ? "conflux" : "user",
          metadata: (params.metadata as Record<string, string> | undefined) ?? {},
          pid: 50000 + paneId,
          foreground_process: null,
          cwd: typeof params.cwd === "string" ? params.cwd : null,
          host_mapped_cwd:
            dom.kind === "wsl" && typeof params.cwd === "string"
              ? `\\\\wsl.localhost\\Ubuntu-24.04${params.cwd.replace(/\//g, "\\")}`
              : null,
          title: dom.kind === "local" ? "PowerShell" : "bash",
          is_active: true,
          is_focused: false,
          is_quick_terminal: false,
          prompt_state: "idle",
          last_exit_code: null,
          badge: null,
          progress: null,
        };
        this.panes.set(paneId, pane);
        this.writeResponse(socket, { id: req.id, ok: true, result: pane });
        return;
      }

      case "pane.focus": {
        const paneId = Number(params.pane_id);
        const pane = this.panes.get(paneId);
        if (!pane) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "bad_target", message: "pane not found" },
          });
          return;
        }
        if (params.attach_gui !== false) {
          pane.gui_attached = true;
          pane.window_id = 1;
        }
        this.writeResponse(socket, { id: req.id, ok: true, result: { ok: true } });
        return;
      }

      case "pane.signal": {
        const paneId = Number(params.pane_id);
        if (!this.panes.has(paneId)) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "bad_target", message: "pane not found" },
          });
          return;
        }
        this.writeResponse(socket, { id: req.id, ok: true, result: { ok: true } });
        return;
      }

      case "pane.set_title": {
        const paneId = Number(params.pane_id);
        const pane = this.panes.get(paneId);
        if (!pane) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "bad_target", message: "pane not found" },
          });
          return;
        }
        if (typeof params.set === "string") pane.title = params.set;
        this.writeResponse(socket, { id: req.id, ok: true, result: { title: pane.title, tab_index: 0 } });
        return;
      }

      case "pane.set_metadata": {
        const paneId = Number(params.pane_id);
        const pane = this.panes.get(paneId);
        if (!pane) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "bad_target", message: "pane not found" },
          });
          return;
        }
        const patch = (params.patch ?? {}) as Record<string, string | null>;
        pane.metadata = { ...(pane.metadata ?? {}) };
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete pane.metadata[k];
          else pane.metadata[k] = v;
        }
        this.writeResponse(socket, { id: req.id, ok: true, result: { ok: true } });
        return;
      }

      case "pane.set_badge": {
        const paneId = Number(params.pane_id);
        const pane = this.panes.get(paneId);
        if (!pane) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "bad_target", message: "pane not found" },
          });
          return;
        }
        pane.badge = {
          state: params.state as "none" | "idle" | "running" | "attention",
          text: typeof params.text === "string" ? params.text : null,
          sticky: Boolean(params.sticky),
        };
        this.writeResponse(socket, { id: req.id, ok: true, result: { ok: true } });
        return;
      }

      case "pane.close": {
        const paneId = Number(params.pane_id);
        this.panes.delete(paneId);
        this.writeResponse(socket, { id: req.id, ok: true, result: { closed: true } });
        return;
      }

      case "pane.subscribe_screen": {
        const paneId = Number(params.pane_id);
        if (!this.panes.has(paneId)) {
          this.writeResponse(socket, {
            id: req.id,
            ok: false,
            error: { code: "bad_target", message: "pane not found" },
          });
          return;
        }
        this.writeResponse(socket, { id: req.id, ok: true, result: { ok: true } });
        const initial: MicaScreenFrame = {
          pane_id: paneId,
          seq: ++this.seq,
          screen_rev: 1,
          mode: "full",
          cols: 100,
          rows: 30,
          cursor: { row: 1, col: 0, visible: true },
          text: "booting build...\n",
          total_lines: 1,
          truncated: false,
        };
        this.pushEvent("screen_frame", initial as unknown as Record<string, unknown>);
        return;
      }

      case "pane.unsubscribe_screen":
        this.writeResponse(socket, { id: req.id, ok: true, result: { ok: true } });
        return;

      case "events.subscribe":
        this.writeResponse(socket, { id: req.id, ok: true, result: { ok: true } });
        return;

      default:
        this.writeResponse(socket, {
          id: req.id,
          ok: false,
          error: { code: "invalid_params", message: `unknown method: ${req.method}` },
        });
    }
  }
}

function createEndpointRunner(
  endpoint: string,
  state: { running: boolean; startedDaemonCount: number },
): MicaRunner {
  return {
    async exec(args) {
      if (args[0] === "mux" && args[1] === "endpoint") {
        return {
          stdout: JSON.stringify({
            ctl_endpoint: endpoint,
            running: state.running,
            protocol_version: 2,
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "mux" && args[1] === "start") {
        state.startedDaemonCount += 1;
        state.running = true;
        return { stdout: "", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: `unexpected cli call: ${args.join(" ")}`, code: 1 };
    },
    spawn() {
      throw new Error("v1 mica watch must not be spawned when mica-mux v2 is active");
    },
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 25);
      t.unref?.();
    });
  }
  assert.ok(predicate(), "condition timed out");
}

test("splitCommandToArgv handles quoted paths without shell invocation", () => {
  assert.deepEqual(splitCommandToArgv('claude --cwd "C:\\Program Files\\demo" -p \'hello world\''), [
    "claude",
    "--cwd",
    "C:\\Program Files\\demo",
    "-p",
    "hello world",
  ]);
});

test("mica-mux v2 direct pipe: status probe, headless/tab spawn, metadata rebind, signal, live screen stream, and Mode 2 safe close", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-v2-"));
  const mux = new MockMicaMuxServer();
  const runnerState = { running: false, startedDaemonCount: 0 };
  let app: FastifyInstance | null = null;

  try {
    const port = await getFreePort();
    app = await startHttpServer({
      host: "127.0.0.1",
      port,
      overrideDataDir: dataDir,
      micaBridgeOptions: {
        createRunner: () => createEndpointRunner(mux.endpoint, runnerState),
        badgeDebounceMs: 20,
      },
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Read-only status probe never spawns the daemon when mux is stopped.
    const statusStopped = await fetch(`${baseUrl}/mica/status`).then((r) => r.json());
    assert.equal(statusStopped.available, true);
    assert.equal(statusStopped.running, false);
    assert.equal(statusStopped.transport, "mux_v2");
    assert.equal(statusStopped.protocol_version, 2);
    assert.equal(runnerState.startedDaemonCount, 0);

    // Start the mock mica-mux socket server and mark running.
    await mux.start();
    runnerState.running = true;

    const statusLive = await fetch(`${baseUrl}/mica/status`).then((r) => r.json());
    assert.equal(statusLive.running, true);
    assert.equal(statusLive.transport, "mux_v2");
    assert.equal(statusLive.domains.length, 1);
    assert.equal(statusLive.domains[0].domain_id, "local");

    // Verify hello negotiated protocol_version=2 and suppress_native_toast=true.
    const helloCall = mux.calls.find((c) => c.method === "hello");
    assert.ok(helloCall, "expected hello handshake");
    assert.equal(helloCall.params.protocol_version, 2);
    assert.equal(helloCall.params.suppress_native_toast, true);

    // Create a local managed thread in SQLite.
    const db = openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db") });
    const thread = insertThread(db, {
      name: "mux-v2-worker",
      kind: "managed",
      runtime: "claude",
      workdir: dataDir,
    });
    const thread2 = insertThread(db, {
      name: "mux-v2-rebind",
      kind: "managed",
      runtime: "codex",
      workdir: dataDir,
    });

    // 2. Headless spawn passes argv, owner="conflux", metadata, and does NOT force attach_gui.
    const headlessRes = await fetch(`${baseUrl}/threads/${thread.id}/mica/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "headless", argv: ["node", "-e", "console.log(1)"] }),
    });
    assert.equal(headlessRes.status, 200);
    const headlessBody = (await headlessRes.json()) as { pane: MicaPaneInfo; reused: boolean };
    assert.equal(headlessBody.reused, false);
    const paneId = headlessBody.pane.pane_id;

    const spawnCall = mux.calls.find((c) => c.method === "pane.spawn");
    assert.ok(spawnCall);
    assert.equal(spawnCall.params.mode, "headless");
    assert.equal(spawnCall.params.owner, "conflux");
    assert.deepEqual(spawnCall.params.argv, ["node", "-e", "console.log(1)"]);
    assert.deepEqual(spawnCall.params.metadata, { "conflux.thread_id": thread.id });
    assert.equal(
      mux.calls.filter((c) => c.method === "pane.focus").length,
      0,
      "headless spawn must not auto-focus GUI",
    );

    // 3. Explicit focus attaches GUI.
    const focusRes = await fetch(`${baseUrl}/threads/${thread.id}/mica/focus`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attach_gui: true }),
    });
    assert.equal(focusRes.status, 200);
    assert.equal(mux.panes.get(paneId)?.gui_attached, true);

    // 4. Native signal endpoint forwards SIGINT to mica-mux.
    const sigRes = await fetch(`${baseUrl}/threads/${thread.id}/mica/signal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signal: "SIGINT" }),
    });
    assert.equal(sigRes.status, 200);
    assert.ok(
      mux.calls.some((c) => c.method === "pane.signal" && c.params.pane_id === paneId && c.params.signal === "SIGINT"),
    );

    // 5. Live streaming plain-text screen SSE receives full + append frames and auto-unsubscribes on close.
    const ac = new AbortController();
    const streamRes = await fetch(
      `${baseUrl}/threads/${thread.id}/mica/screen/stream?throttle_ms=150&scrollback_lines=100`,
      { signal: ac.signal },
    );
    assert.equal(streamRes.status, 200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";

    // Wait for initial `full` frame.
    while (!sseText.includes("booting build...")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseText += decoder.decode(chunk.value, { stream: true });
    }
    assert.ok(sseText.includes("event: screen_frame"));
    assert.ok(sseText.includes('"mode":"full"'));

    // Push an `append` delta frame from mock mica-mux.
    const appendFrame: MicaScreenFrame = {
      pane_id: paneId,
      seq: ++mux.seq,
      screen_rev: 2,
      mode: "append",
      cols: 100,
      rows: 30,
      cursor: { row: 2, col: 0, visible: true },
      text: "compiled 12/12\n",
      total_lines: 2,
      truncated: false,
    };
    mux.pushEvent("screen_frame", appendFrame as unknown as Record<string, unknown>);
    while (!sseText.includes("compiled 12/12")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseText += decoder.decode(chunk.value, { stream: true });
    }
    assert.ok(sseText.includes('"mode":"append"'));

    // Closing the SSE stream must automatically call pane.unsubscribe_screen.
    ac.abort();
    await reader.cancel().catch(() => undefined);
    await waitForCondition(() =>
      mux.calls.some((c) => c.method === "pane.unsubscribe_screen" && c.params.pane_id === paneId),
    );

    // 6. Metadata auto-rebind via resync_required restores unbound thread without CIM scanning.
    mux.panes.set(205, {
      pane_id: 205,
      domain_id: "local",
      domain_kind: "local",
      domain_state: "connected",
      path_style: process.platform === "win32" ? "windows" : "posix",
      gui_attached: false,
      window_id: null,
      tab_index: null,
      workspace_group: null,
      owner: "conflux",
      metadata: { "conflux.thread_id": thread2.id },
      pid: 77777,
      foreground_process: null,
      cwd: dataDir,
      host_mapped_cwd: null,
      title: "restored",
      is_active: false,
      is_focused: false,
      is_quick_terminal: false,
      prompt_state: "idle",
      last_exit_code: null,
      badge: null,
      progress: null,
    });
    mux.pushEvent("resync_required", { current_seq: mux.seq });
    await waitForCondition(() => getThread(db, thread2.id)?.mica_pane_id === 205);

    // 7. pane_closed(reason="server_shutdown") unbinds cleanly.
    mux.panes.delete(205);
    mux.pushEvent("pane_closed", { pane_id: 205, reason: "server_shutdown" });
    await waitForCondition(() => getThread(db, thread2.id)?.mica_pane_id === null);

    // 8. Mode 2 safe teardown: closing Conflux server MUST NOT send pane.close or server.shutdown.
    const closeCallsBefore = mux.calls.filter(
      (c) => c.method === "pane.close" || c.method === "server.shutdown",
    ).length;
    await app.close();
    app = null;
    const closeCallsAfter = mux.calls.filter(
      (c) => c.method === "pane.close" || c.method === "server.shutdown",
    ).length;
    assert.equal(closeCallsAfter, closeCallsBefore, "Conflux shutdown must never kill Mica Mode 2 panes");

    stopWalCheckpoint(db);
    db.close();
  } finally {
    if (app) await app.close();
    await mux.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("pane-matcher prioritizes metadata over PID ancestry and isolates non-local domain PIDs/paths", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-matcher-v2-"));
  const db = openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db") });
  try {
    const tMeta = insertThread(db, {
      name: "meta-thread",
      kind: "external",
      runtime: "claude",
      workdir: dataDir,
    });
    let ancestorCalls = 0;
    const matched = await matchPaneForObservedThread(
      db,
      { threadId: tMeta.id, pid: 12345, cwd: dataDir },
      {
        async listPanes() {
          return [
            {
              pane_id: 88,
              pid: 99999,
              cwd: "/some/other/dir",
              domain_id: "local",
              metadata: { "conflux.thread_id": tMeta.id },
            },
          ];
        },
        async ancestorPids() {
          ancestorCalls += 1;
          return [];
        },
      },
    );
    assert.equal(matched, 88);
    assert.equal(ancestorCalls, 0, "exact metadata match must skip OS process table inspection");

    // Remote SSH pane sharing the same numeric PID as a local process MUST NEVER match.
    const tRemoteGuard = insertThread(db, {
      name: "local-observed",
      kind: "external",
      runtime: "codex",
      workdir: dataDir,
    });
    updateThread(db, tRemoteGuard.id, { mica_pane_id: null });
    const rejected = await matchPaneForObservedThread(
      db,
      { threadId: tRemoteGuard.id, pid: 4242, cwd: dataDir },
      {
        async listPanes() {
          return [
            {
              pane_id: 91,
              pid: 4242,
              cwd: dataDir,
              domain_id: "ssh:prod-gpu-01",
              path_style: "posix",
            },
          ];
        },
        async ancestorPids() {
          return [4242];
        },
      },
    );
    assert.equal(rejected, null, "non-local domain panes must never match via local PID/cwd");
  } finally {
    stopWalCheckpoint(db);
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("mica-mux SSH/WSL domains: list, reconnect, protective disconnect lock, and direct domain open", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-domains-"));
  const mux = new MockMicaMuxServer();
  mux.domains.set("wsl:Ubuntu-24.04", {
    domain_id: "wsl:Ubuntu-24.04",
    kind: "wsl",
    state: "connected",
    os: "linux",
    path_style: "posix",
    hostname: "ubuntu-wsl",
    rtt_ms: 1,
    capabilities: {
      env_injection: true,
      lossless_reconnect: true,
      kitty_graphics: true,
      process_inspect: true,
    },
  });
  mux.domains.set("ssh:prod-gpu-01", {
    domain_id: "ssh:prod-gpu-01",
    kind: "ssh_mux",
    state: "connected",
    os: "linux",
    path_style: "posix",
    hostname: "prod-gpu-01",
    rtt_ms: 22,
    capabilities: {
      env_injection: true,
      lossless_reconnect: true,
      kitty_graphics: true,
      process_inspect: true,
    },
  });

  const runnerState = { running: true, startedDaemonCount: 0 };
  let app: FastifyInstance | null = null;

  try {
    await mux.start();
    const port = await getFreePort();
    app = await startHttpServer({
      host: "127.0.0.1",
      port,
      overrideDataDir: dataDir,
      micaBridgeOptions: {
        createRunner: () => createEndpointRunner(mux.endpoint, runnerState),
        badgeDebounceMs: 20,
      },
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. GET /mica/domains returns all registered local/WSL/SSH domains.
    const domainsRes = (await fetch(`${baseUrl}/mica/domains`).then((r) => r.json())) as {
      running: boolean;
      domains: MicaDomainInfo[];
    };
    assert.equal(domainsRes.running, true);
    assert.deepEqual(
      domainsRes.domains.map((d) => d.domain_id),
      ["local", "wsl:Ubuntu-24.04", "ssh:prod-gpu-01"],
    );

    // 2. Local thread spawns into ssh:prod-gpu-01 domain.
    const db = openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db") });
    const thread = insertThread(db, {
      name: "gpu-trainer",
      kind: "managed",
      runtime: "claude",
      workdir: dataDir,
    });
    const openRes = await fetch(`${baseUrl}/threads/${thread.id}/mica/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "headless", domain_id: "ssh:prod-gpu-01", cwd: "/home/ubuntu/train" }),
    });
    assert.equal(openRes.status, 200);
    const openBody = (await openRes.json()) as { pane: MicaPaneInfo };
    assert.equal(openBody.pane.domain_id, "ssh:prod-gpu-01");
    assert.equal(openBody.pane.path_style, "posix");
    assert.equal(openBody.pane.cwd, "/home/ubuntu/train");

    // 3. domain_state_changed("disconnected") engages protective remote_disconnected lock on the thread.
    const gpuDomain = mux.domains.get("ssh:prod-gpu-01")!;
    gpuDomain.state = "disconnected";
    mux.pushEvent("domain_state_changed", {
      domain_id: "ssh:prod-gpu-01",
      state: "disconnected",
      affected_pane_ids: [openBody.pane.pane_id],
    });
    let detailLocked: { thread: { lock?: { locked: boolean; reason: string | null; host: string } } } | null = null;
    const lockDeadline = Date.now() + 2_000;
    while (Date.now() < lockDeadline) {
      const candidate = (await fetch(`${baseUrl}/threads/${thread.id}`).then((r) => r.json())) as {
        thread: { lock?: { locked: boolean; reason: string | null; host: string } };
      };
      if (candidate.thread.lock?.locked === true) {
        detailLocked = candidate;
        break;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 25);
        t.unref?.();
      });
    }
    assert.ok(detailLocked, "expected protective disconnect lock to engage");
    assert.equal(detailLocked.thread.lock?.locked, true);
    assert.equal(detailLocked.thread.lock?.reason, "remote_disconnected");
    assert.equal(detailLocked.thread.lock?.host, "ssh:prod-gpu-01");

    // 4. POST /mica/domains/reconnect brings domain back to connected and clears the protective lock.
    const reconnectRes = await fetch(`${baseUrl}/mica/domains/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ domain_id: "ssh:prod-gpu-01" }),
    });
    assert.equal(reconnectRes.status, 200);
    const reconnectBody = (await reconnectRes.json()) as { domain: MicaDomainInfo };
    assert.equal(reconnectBody.domain.state, "connected");

    await waitForCondition(() => mux.calls.some((c) => c.method === "domain.reconnect"));
    const detailUnlocked = (await fetch(`${baseUrl}/threads/${thread.id}`).then((r) => r.json())) as {
      thread: { lock?: { locked: boolean } };
    };
    assert.notEqual(detailUnlocked.thread.lock?.locked, true);

    // 5. POST /mica/domains/open supports direct Federation-to-Mica SSH jump at POSIX workdir.
    const jumpRes = await fetch(`${baseUrl}/mica/domains/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        domain_id: "ssh:prod-gpu-01",
        cwd: "/srv/remote-app",
        mode: "tab",
        title: "Remote Claude",
      }),
    });
    assert.equal(jumpRes.status, 200);
    const jumpBody = (await jumpRes.json()) as { pane: MicaPaneInfo };
    assert.equal(jumpBody.pane.domain_id, "ssh:prod-gpu-01");
    assert.equal(jumpBody.pane.cwd, "/srv/remote-app");
    assert.ok(
      mux.calls.some(
        (c) => c.method === "pane.set_title" && c.params.pane_id === jumpBody.pane.pane_id && c.params.set === "Remote Claude",
      ),
    );

    // 6. Unknown domain reconnect returns 404 via standard error envelope.
    const missingDomRes = await fetch(`${baseUrl}/mica/domains/reconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ domain_id: "ssh:does-not-exist" }),
    });
    assert.equal(missingDomRes.status, 404);

    // 7. pane_closed(reason="domain_lost") unbinds cleanly.
    mux.panes.delete(openBody.pane.pane_id);
    mux.pushEvent("pane_closed", { pane_id: openBody.pane.pane_id, reason: "domain_lost" });
    await waitForCondition(() => getThread(db, thread.id)?.mica_pane_id === null);

    stopWalCheckpoint(db);
    db.close();
  } finally {
    if (app) await app.close();
    await mux.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
