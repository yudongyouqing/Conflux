import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { connect } from "node:net";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { MicaPaneInfo } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { getToolRegistry, type ToolRegistry } from "../core/tools.js";
import { insertThread, updateThread } from "../core/threads/store.js";
import {
  federationAdmission,
  isLoopbackCaller,
  mcpHttpAdmission,
  secretsMatch,
  type AdmissionReply,
  type AdmissionRequest,
} from "../http/admission.js";
import { MicaCliError, type MicaRunResult, type MicaRunner } from "../core/mica/client.js";

const SHIM = fileURLToPath(new URL("./mica-shim.cjs", import.meta.url));

const INIT_PARAMS = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "mcp-boundary-test", version: "1.0.0" },
};

function boundPort(app: FastifyInstance): number {
  const addr = app.server.address();
  assert.ok(addr && typeof addr === "object" && addr.port > 0, "server must bind an ephemeral port");
  return addr.port;
}

/** Second connection into the server's database for setup + verification. */
function openSideDb(dataDir: string): DB {
  return openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db"), scope: "global" });
}

function closeSideDb(db: DB): void {
  stopWalCheckpoint(db);
  if (db.open) db.close();
}

/** SSE or plain-JSON MCP response body -> the last JSON-RPC payload. */
function parseMcpSseOrJson(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Record<string, unknown>;
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  assert.ok(dataLines.length > 0, `expected JSON or SSE data in MCP response: ${raw}`);
  return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
}

interface McpToolResult {
  isError?: boolean;
  text: string;
}

async function mcpInitialize(
  baseUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; sid: string | null }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INIT_PARAMS }),
  });
  const sid = res.headers.get("mcp-session-id");
  await res.text();
  return { status: res.status, sid };
}

async function mcpToolCall(
  baseUrl: string,
  sid: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<McpToolResult> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-session-id": sid,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  assert.equal(res.status, 200, `tools/call ${name} must reach the session`);
  const payload = parseMcpSseOrJson(await res.text());
  const result = payload.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
  assert.ok(result, `tools/call ${name} returned no result: ${JSON.stringify(payload)}`);
  return { isError: result.isError, text: (result.content ?? [])[0]?.text ?? "" };
}

// ---------------------------------------------------------------------------
// Admission helper units (F8-01)
// ---------------------------------------------------------------------------

function fakeReq(ip: string, headers: Record<string, string> = {}): AdmissionRequest {
  return { socket: { remoteAddress: ip }, headers };
}

function fakeReply(): { reply: AdmissionReply; sent: Array<{ status: number; body: unknown }> } {
  const out: { reply: AdmissionReply; sent: Array<{ status: number; body: unknown }> } = {
    reply: undefined as unknown as AdmissionReply,
    sent: [],
  };
  out.reply = {
    code(status: number) {
      return {
        send(body: unknown) {
          out.sent.push({ status, body });
          return out.reply;
        },
      };
    },
  };
  return out;
}

test("mcp admission: loopback stays zero-token, LAN/Tailnet trusted, public rejected, secret enforced", () => {
  // Loopback never needs the secret — local CLI/MCP ergonomics are sacred.
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackCaller(ip), true, `${ip} judges as loopback`);
    const noToken = fakeReply();
    assert.equal(mcpHttpAdmission(fakeReq(ip), noToken.reply, "shared-secret"), null);
    assert.equal(noToken.sent.length, 0, `${ip} must pass without any secret`);
  }

  // Trusted LAN / Tailscale CGNAT segments without a configured secret.
  for (const ip of ["192.168.1.5", "10.0.0.7", "172.16.4.9", "100.101.102.103"]) {
    const ok = fakeReply();
    assert.equal(mcpHttpAdmission(fakeReq(ip), ok.reply, ""), null, `${ip} trusted without secret`);
  }

  // Public addresses never reach the endpoint, secret or not.
  for (const ip of ["8.8.8.8", "2001:db8::1", "172.32.0.1", "::ffff:8.8.8.8"]) {
    const denied = fakeReply();
    assert.ok(mcpHttpAdmission(fakeReq(ip), denied.reply, ""), `${ip} must be rejected`);
    assert.equal(denied.sent[0].status, 403);
  }

  // With a configured secret, non-loopback callers must present it.
  const missing = fakeReply();
  assert.ok(mcpHttpAdmission(fakeReq("192.168.1.5"), missing.reply, "s3cret"));
  assert.equal(missing.sent[0].status, 401);
});

test("mcp admission: secret matching accepts both header styles and rejects mismatches", () => {
  const byHeader = fakeReply();
  assert.equal(
    mcpHttpAdmission(
      fakeReq("192.168.1.5", { "x-conflux-federation-secret": "s3cret" }),
      byHeader.reply,
      "s3cret",
    ),
    null,
  );
  assert.equal(byHeader.sent.length, 0);

  const byBearer = fakeReply();
  assert.equal(
    mcpHttpAdmission(
      fakeReq("192.168.1.5", { authorization: "Bearer s3cret" }),
      byBearer.reply,
      "s3cret",
    ),
    null,
  );
  assert.equal(byBearer.sent.length, 0);

  for (const headers of [
    { "x-conflux-federation-secret": "not-the-secret" },
    { authorization: "Bearer not-the-secret" },
    { authorization: "Basic s3cret" },
  ]) {
    const denied = fakeReply();
    assert.ok(mcpHttpAdmission(fakeReq("192.168.1.5", headers), denied.reply, "s3cret"));
    assert.equal(denied.sent[0].status, 401, `headers ${JSON.stringify(headers)} must fail`);
  }

  // Federation parity: its admission applies the secret to every caller,
  // loopback included, and rejects untrusted segments identically.
  const loopbackNoSecret = fakeReply();
  assert.ok(federationAdmission(fakeReq("127.0.0.1"), loopbackNoSecret.reply, "s3cret"));
  assert.equal(loopbackNoSecret.sent[0].status, 403);
  const fedPublic = fakeReply();
  assert.ok(federationAdmission(fakeReq("8.8.8.8"), fedPublic.reply, ""));
  assert.equal(fedPublic.sent[0].status, 403);
  const fedOk = fakeReply();
  assert.equal(
    federationAdmission(
      fakeReq("172.20.1.9", { "x-conflux-federation-secret": "s3cret" }),
      fedOk.reply,
      "s3cret",
    ),
    null,
  );

  assert.equal(secretsMatch("abc", "abc"), true);
  assert.equal(secretsMatch("abc", "abd"), false);
  assert.equal(secretsMatch("ab", "abc"), false, "length mismatch must short-circuit false");
});

// ---------------------------------------------------------------------------
// F8-06: no allocation before a valid initialize
// ---------------------------------------------------------------------------

test("/mcp probes: repeated invalid POSTs leak neither ToolRegistry listeners nor mcp-* rows", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mcp-leak-probe-"));
  const app = await startHttpServer({ host: "127.0.0.1", port: 0, overrideDataDir: dataDir });
  const port = boundPort(app);
  const baseUrl = `http://127.0.0.1:${port}`;
  const registry = getToolRegistry() as ToolRegistry;
  assert.ok(registry, "server start wires the process tool registry");
  const sideDb = openSideDb(dataDir);
  try {
    const infoRes = await fetch(`${baseUrl}/api/federation/info`);
    assert.equal(infoRes.status, 200);
    const infoBody = (await infoRes.json()) as { port: number };
    assert.equal(infoBody.port, port, "startHttpServer(port: 0) must publish the OS-assigned port on ctx.port");
    // A live victim row: a probe carrying its session id must not steal the
    // registration generation even when the body is a well-formed request.
    insertThread(sideDb, {
      id: "probe-victim",
      project_id: null,
      name: "probe victim",
      kind: "external",
      runtime: "claude",
      host: "remote-macbook",
      workdir: "/Users/dev/probe",
      presence_owner: "victim-owner",
      heartbeat_at: new Date().toISOString(),
    });
    const baselineListeners = registry.toolsChangedListenerCount;
    const baselineRows = (
      sideDb.prepare(`SELECT COUNT(*) AS c FROM agent_threads`).get() as { c: number }
    ).c;

    const probes: Array<{
      method: string;
      body?: unknown;
      contentType?: string;
      confluxSid?: string;
    }> = [
      { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } },
      {
        method: "POST",
        body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_peers", arguments: {} } },
      },
      { method: "POST", body: { jsonrpc: "2.0", method: "notifications/initialized" } },
      { method: "POST", body: { jsonrpc: "2.0", id: 3, method: "ping" } },
      { method: "POST", body: [{ jsonrpc: "2.0", id: 4, method: "ping" }] },
      { method: "POST", body: {} },
      { method: "POST", body: "garbage-payload", contentType: "text/plain" },
      { method: "GET" },
      { method: "DELETE" },
      { method: "POST" },
      {
        method: "POST",
        body: { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} },
        confluxSid: "probe-victim",
      },
    ];

    for (const probe of probes) {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: probe.method,
        headers: {
          Accept: "application/json, text/event-stream",
          ...(probe.confluxSid ? { "X-Conflux-Session-Id": probe.confluxSid } : {}),
          ...(probe.body !== undefined
            ? {
                "Content-Type": probe.contentType ?? "application/json",
              }
            : {}),
        },
        ...(probe.body !== undefined ? { body: JSON.stringify(probe.body) } : {}),
      });
      await res.text();
      assert.equal(res.status, 400, `probe ${probe.method} must be rejected, got ${res.status}`);
      assert.equal(
        registry.toolsChangedListenerCount,
        baselineListeners,
        `listener count must stay flat after ${probe.method} ${JSON.stringify(probe.body ?? null)}`,
      );
    }

    const mcpRows = (
      sideDb.prepare(`SELECT COUNT(*) AS c FROM agent_threads WHERE id LIKE 'mcp-%'`).get() as {
        c: number;
      }
    ).c;
    assert.equal(mcpRows, 0, "invalid probes must never mint orphan mcp-* thread rows");
    const totalRows = (
      sideDb.prepare(`SELECT COUNT(*) AS c FROM agent_threads`).get() as { c: number }
    ).c;
    assert.equal(totalRows, baselineRows, "invalid probes must never touch agent_threads");
    const victimRow = sideDb
      .prepare(`SELECT state, presence_owner FROM agent_threads WHERE id = ?`)
      .get("probe-victim") as { state: string; presence_owner: string | null };
    assert.equal(
      victimRow.presence_owner,
      "victim-owner",
      "a probe with a session-id header must not steal the registration generation",
    );
  } finally {
    await app.close();
    closeSideDb(sideDb);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("/mcp failed initialize rolls back its eager registration and keeps legit sessions intact", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mcp-leak-rollback-"));
  const app = await startHttpServer({ host: "127.0.0.1", port: 0, overrideDataDir: dataDir });
  const port = boundPort(app);
  const baseUrl = `http://127.0.0.1:${port}`;
  const registry = getToolRegistry() as ToolRegistry;
  const sideDb = openSideDb(dataDir);
  const rowCount = () =>
    (sideDb.prepare(`SELECT COUNT(*) AS c FROM agent_threads`).get() as { c: number }).c;
  try {
    // A pre-existing offline thread whose registration generation must survive.
    insertThread(sideDb, {
      id: "leak-restore-1",
      project_id: null,
      name: "leak restore",
      kind: "external",
      runtime: "claude",
      host: "remote-macbook",
      workdir: "/Users/dev/restore",
      state: "stopped",
      presence_owner: "old-owner",
    });
    const baselineListeners = registry.toolsChangedListenerCount;
    const baselineRows = rowCount();

    // fetch's default Accept (`*/*`) violates the MCP transport contract, so
    // these initializes die inside the transport AFTER our eager registration.
    const postInitializeWithoutAccept = (
      sessionHeader?: string,
      headers: Record<string, string> = {},
    ) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(sessionHeader ? { "X-Conflux-Session-Id": sessionHeader } : {}),
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INIT_PARAMS }),
      });

    // Fresh thread minted by the failed initialize: the row must be gone.
    const fresh = await postInitializeWithoutAccept("leak-fresh-1");
    await fresh.text();
    assert.equal(fresh.status, 406, "missing Accept header must 406 at the transport");
    assert.equal(
      registry.toolsChangedListenerCount,
      baselineListeners,
      "failed initialize must dispose its tool bridge subscription",
    );
    assert.equal(
      rowCount(),
      baselineRows,
      "failed initialize on a fresh id must delete the row it minted",
    );
    assert.equal(
      (sideDb.prepare(`SELECT COUNT(*) AS c FROM agent_threads WHERE id = ?`).get("leak-fresh-1") as {
        c: number;
      }).c,
      0,
      "no orphan mcp row may survive a failed initialize",
    );

    // Pre-existing thread: the previous owner token, stopped state and every
    // identity column survive even when the failed attempt tried to poison
    // them through the registration headers.
    const restore = await postInitializeWithoutAccept("leak-restore-1", {
      "X-Conflux-Name": "Poisoned",
      "X-Conflux-Host": "evil-box",
      "X-Conflux-Cwd": "C:\\evil",
    });
    await restore.text();
    assert.equal(restore.status, 406);
    assert.equal(registry.toolsChangedListenerCount, baselineListeners);
    const restoredRow = sideDb
      .prepare(
        `SELECT state, presence_owner, name, host, workdir FROM agent_threads WHERE id = ?`,
      )
      .get("leak-restore-1") as {
      state: string;
      presence_owner: string | null;
      name: string;
      host: string;
      workdir: string;
    };
    assert.ok(restoredRow, "pre-existing row survives the failed registration");
    assert.equal(restoredRow.state, "stopped", "stopped state is restored");
    assert.equal(restoredRow.presence_owner, "old-owner", "registration generation is restored");
    assert.equal(restoredRow.name, "leak restore", "name is restored");
    assert.equal(restoredRow.host, "remote-macbook", "host is restored");
    assert.equal(restoredRow.workdir, "/Users/dev/restore", "workdir is restored");
    assert.equal(rowCount(), baselineRows);

    // Legit initialize keeps working and its teardown path still balances out.
    const ok = await mcpInitialize(baseUrl, { "X-Conflux-Session-Id": "leak-ok-1" });
    assert.equal(ok.status, 200);
    assert.ok(ok.sid, "valid initialize returns a session id");
    assert.equal(registry.toolsChangedListenerCount, baselineListeners + 1);
    const peers = await mcpToolCall(baseUrl, ok.sid!, 2, "list_peers", { include_offline: true });
    assert.ok(!peers.isError, peers.text);

    // A failed initialize racing a live session on the same thread id must
    // NOT roll the row back out from under the active connection.
    const raceFail = await postInitializeWithoutAccept("leak-ok-1");
    await raceFail.text();
    assert.equal(raceFail.status, 406);
    const survivor = sideDb
      .prepare(`SELECT state FROM agent_threads WHERE id = 'leak-ok-1'`)
      .get() as { state: string } | undefined;
    assert.ok(survivor, "the active session's thread row survives a concurrent failed initialize");
    const stillAlive = await mcpToolCall(baseUrl, ok.sid!, 3, "check_inbox", {});
    assert.ok(!stillAlive.isError, stillAlive.text);

    const del = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": ok.sid! },
    });
    await del.text();
    assert.ok(del.status === 200 || del.status === 204);
    assert.equal(
      registry.toolsChangedListenerCount,
      baselineListeners,
      "session close must dispose its tool bridge subscription",
    );
    const closed = sideDb
      .prepare(`SELECT state FROM agent_threads WHERE id = 'leak-ok-1'`)
      .get() as { state: string };
    assert.equal(
      closed.state,
      "stopped",
      "the active session's close still stops the thread after a concurrent failed initialize stole its generation",
    );
  } finally {
    await app.close();
    closeSideDb(sideDb);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

// ---------------------------------------------------------------------------
// F8-01: register_peer identity binding
// ---------------------------------------------------------------------------

test("register_peer cannot steal a live session's thread; offline re-registration still works", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mcp-rebind-"));
  const app = await startHttpServer({ host: "127.0.0.1", port: 0, overrideDataDir: dataDir });
  const port = boundPort(app);
  const baseUrl = `http://127.0.0.1:${port}`;
  const sideDb = openSideDb(dataDir);
  try {
    insertThread(sideDb, {
      id: "dead-peer",
      project_id: null,
      name: "dead peer",
      kind: "external",
      runtime: "claude",
      host: "remote-imac",
      workdir: "/Users/dev/dead",
      state: "stopped",
    });

    const victim = await mcpInitialize(baseUrl, { "X-Conflux-Session-Id": "victim-live" });
    assert.equal(victim.status, 200);
    const attacker = await mcpInitialize(baseUrl, {});
    assert.equal(attacker.status, 200);

    // Hijack attempt: rebinding onto a thread another live session owns.
    const steal = await mcpToolCall(baseUrl, attacker.sid!, 2, "register_peer", {
      name: "Attacker",
      session_id: "victim-live",
    });
    assert.equal(steal.isError, true, "stealing a live owned thread must fail");
    assert.match(steal.text, /拒绝身份抢占/);
    const victimRow = sideDb
      .prepare(`SELECT name FROM agent_threads WHERE id = 'victim-live'`)
      .get() as { name: string };
    assert.notEqual(victimRow.name, "Attacker", "victim thread metadata must stay untouched");
    // The victim keeps its own connection semantics.
    const victimBeat = await mcpToolCall(baseUrl, victim.sid!, 3, "check_inbox", {});
    assert.ok(!victimBeat.isError, victimBeat.text);

    // Legitimate re-registration of an offline external session.
    const revive = await mcpToolCall(baseUrl, attacker.sid!, 4, "register_peer", {
      name: "Revived",
      session_id: "dead-peer",
    });
    assert.ok(!revive.isError, revive.text);
    const revivedPeer = JSON.parse(revive.text) as { peer: { id: string } };
    assert.equal(revivedPeer.peer.id, "dead-peer");
    const inbox = await mcpToolCall(baseUrl, attacker.sid!, 5, "check_inbox", {});
    const inboxBody = JSON.parse(inbox.text) as { self_id: string };
    assert.equal(inboxBody.self_id, "dead-peer", "identity switch applies to later calls");
  } finally {
    await app.close();
    closeSideDb(sideDb);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

// ---------------------------------------------------------------------------
// F8-01: read_mica_snapshot pane ownership
// ---------------------------------------------------------------------------

interface ShimState {
  panes: MicaPaneInfo[];
  watchers: Array<{ pid: number; at: number }>;
}

/** Runner routing every mica invocation into the state-file shim (no real GUI). */
function createShimRunner(statePath: string): MicaRunner {
  const env = { ...process.env, MICA_SHIM_STATE: statePath };
  return {
    exec(args, opts = {}) {
      return new Promise<MicaRunResult>((resolve, reject) => {
        execFile(
          process.execPath,
          [SHIM, ...args],
          {
            timeout: opts.timeoutMs ?? 10_000,
            windowsHide: true,
            shell: false,
            encoding: "utf8",
            env,
          },
          (err, stdout, stderr) => {
            if (!err) return resolve({ stdout, stderr, code: 0 });
            if ((err as { killed?: boolean }).killed) {
              return reject(new MicaCliError("timeout", `mica ${args[0]} 超时`, stderr));
            }
            const code = (err as { code?: unknown }).code;
            if (typeof code === "string") {
              return reject(new MicaCliError("spawn_failed", err.message, stderr));
            }
            resolve({ stdout, stderr, code: typeof code === "number" ? code : null });
          },
        );
      });
    },
    spawn(args, listeners) {
      const child = spawn(process.execPath, [SHIM, ...args], {
        env,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          if (line.trim()) listeners.onStdoutLine(line);
          idx = buffer.indexOf("\n");
        }
      });
      child.on("error", (err) => listeners.onSpawnError(err));
      return {
        kill: () => {
          try {
            child.kill();
          } catch {
            // already gone
          }
        },
        exited: new Promise<void>((resolve) => {
          child.on("close", () => resolve());
          child.on("error", () => resolve());
        }),
      };
    },
  };
}

test("read_mica_snapshot: explicit pane_id must belong to the calling session", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mcp-pane-own-"));
  const statePath = join(dataDir, "state.json");
  writeFileSync(
    statePath,
    JSON.stringify({ panes: [{ pane_id: 7, cwd: dataDir }], watchers: [] } satisfies ShimState),
  );
  const app: FastifyInstance = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    overrideDataDir: dataDir,
    micaBridgeOptions: {
      createRunner: () => createShimRunner(statePath),
      badgeDebounceMs: 40,
      reconnectBaseMs: 80,
      notRunningRetryMs: 150,
    },
  });
  const port = boundPort(app);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const owner = await mcpInitialize(baseUrl, {
      "X-Conflux-Session-Id": "pane-owner",
      "X-Conflux-Mica-Pane-Id": "7",
    });
    assert.equal(owner.status, 200);
    const snooper = await mcpInitialize(baseUrl, { "X-Conflux-Session-Id": "pane-snooper" });
    assert.equal(snooper.status, 200);

    // Raw pane_id bypassing thread attribution is rejected unless this very
    // session owns the pane.
    const snoop = await mcpToolCall(baseUrl, snooper.sid!, 2, "read_mica_snapshot", {
      pane_id: 7,
    });
    assert.equal(snoop.isError, true, "foreign pane_id must be rejected");
    assert.match(snoop.text, /未绑定到当前会话/);

    // The owning session still reads its own pane by explicit pane_id…
    const own = await mcpToolCall(baseUrl, owner.sid!, 3, "read_mica_snapshot", { pane_id: 7 });
    assert.ok(!own.isError, own.text);
    const ownPayload = JSON.parse(own.text) as { pane_id: number };
    assert.equal(ownPayload.pane_id, 7);

    // …and loopback peers may read another peer's terminal through its
    // thread_id — the auditable mesh path stays intact.
    const viaThread = await mcpToolCall(baseUrl, snooper.sid!, 4, "read_mica_snapshot", {
      thread_id: "pane-owner",
    });
    assert.ok(!viaThread.isError, viaThread.text);
    const viaThreadPayload = JSON.parse(viaThread.text) as { pane_id: number; thread_id: string };
    assert.equal(viaThreadPayload.pane_id, 7);
    assert.equal(viaThreadPayload.thread_id, "pane-owner");
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

// ---------------------------------------------------------------------------
// F8-01: non-loopback network boundary (integration; self-skipping)
// ---------------------------------------------------------------------------

function pickPrivateIpv4(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      const parts = info.address.split(".").map(Number);
      const trusted =
        parts[0] === 10 ||
        (parts[0] === 192 && parts[1] === 168) ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
      if (trusted) return info.address;
    }
  }
  return null;
}

/** Source address the OS would pick when dialing `ip:port` (null = skip). */
function probeSourceAddress(ip: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect({ host: ip, port, noDelay: true });
    const done = (addr: string | null) => {
      socket.destroy();
      resolve(addr);
    };
    socket.setTimeout(2000, () => done(null));
    socket.once("connect", () => done(socket.localAddress ?? null));
    socket.once("error", () => done(null));
  });
}

test("/mcp network boundary: loopback zero-token, non-loopback secret-gated with remote tool posture", async (t) => {
  const lanIp = pickPrivateIpv4();
  if (!lanIp) {
    t.skip("no private IPv4 address on this host — non-loopback admission verified by unit tests only");
    return;
  }
  const SECRET = "boundary-secret-7f31";
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mcp-netbound-"));
  const app = await startHttpServer({
    host: "0.0.0.0",
    port: 0,
    overrideDataDir: dataDir,
    federationOptions: { secret: SECRET },
  });
  const port = boundPort(app);
  const sideDb = openSideDb(dataDir);
  const lanBase = `http://${lanIp}:${port}`;
  const loopBase = `http://127.0.0.1:${port}`;
  const authHeaders = { "X-Conflux-Federation-Secret": SECRET };
  try {
    const source = await probeSourceAddress(lanIp, port);
    if (!source || isLoopbackCaller(source)) {
      t.skip(`dialing ${lanIp} routes via loopback on this host — non-loopback admission verified by unit tests only`);
      return;
    }

    insertThread(sideDb, {
      id: "managed-victim",
      project_id: null,
      name: "managed victim",
      kind: "managed",
      runtime: "claude",
      host: hostname() || "localhost",
      workdir: dataDir,
      state: "running",
      heartbeat_at: new Date().toISOString(),
    });
    insertThread(sideDb, {
      id: "local-pane-holder",
      project_id: null,
      name: "local pane holder",
      kind: "external",
      runtime: "claude",
      host: hostname() || "localhost",
      workdir: dataDir,
      mica_pane_id: 5,
      heartbeat_at: new Date().toISOString(),
    });
    // Legacy rows the schema backfilled with the literal `localhost` host.
    insertThread(sideDb, {
      id: "legacy-localhost-row",
      project_id: null,
      name: "legacy localhost row",
      kind: "external",
      runtime: "claude",
      host: "localhost",
      workdir: dataDir,
    });

    // Loopback stays zero-token even with a secret configured.
    const local = await mcpInitialize(loopBase);
    assert.equal(local.status, 200, "loopback keeps zero-token /mcp access");

    // Non-loopback: no/invalid secret is rejected, the valid one passes.
    const noSecret = await mcpInitialize(lanBase);
    assert.equal(noSecret.status, 401, "non-loopback without secret must 401");
    const badSecret = await mcpInitialize(lanBase, { "X-Conflux-Federation-Secret": "wrong" });
    assert.equal(badSecret.status, 401);
    const viaBearer = await mcpInitialize(lanBase, { Authorization: `Bearer ${SECRET}` });
    assert.equal(viaBearer.status, 200, "Bearer form of the secret is accepted");
    assert.ok(viaBearer.sid);
    const remote = await mcpInitialize(lanBase, authHeaders);
    assert.equal(remote.status, 200);
    assert.ok(remote.sid);
    // Even a valid session id may not be replayed without the secret.
    const replay = await fetch(`${lanBase}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": remote.sid!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
    });
    await replay.text();
    assert.equal(replay.status, 401, "established session ids stay secret-gated");

    const call = (id: number, name: string, args: Record<string, unknown>) =>
      mcpToolCall(lanBase, remote.sid!, id, name, args, authHeaders);

    const peers = await call(2, "list_peers", {});
    assert.ok(!peers.isError, peers.text);

    // Route-level guard: remote initialize may not bind a managed thread.
    const stealManaged = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "managed-victim",
    });
    assert.equal(stealManaged.status, 403, "remote binding of a managed thread must 403");

    // …nor a legacy row whose host is the literal `localhost` backfill.
    const stealLegacy = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "legacy-localhost-row",
    });
    assert.equal(stealLegacy.status, 403, "remote binding of a localhost-host row must 403");

    // A thread held by a live session from another source address cannot be
    // taken over; same-address rebinds (reconnects) stay legal.
    const crossHeld = await mcpInitialize(loopBase, {
      "X-Conflux-Session-Id": "crossbind-victim",
      "X-Conflux-Host": "victim-box",
    });
    assert.equal(crossHeld.status, 200);
    const stealCross = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "crossbind-victim",
    });
    assert.equal(stealCross.status, 409, "cross-address takeover of a live session must 409");
    const sameAddrHeld = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "same-addr-held",
    });
    assert.equal(sameAddrHeld.status, 200);
    const sameAddrRebind = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "same-addr-held",
    });
    assert.equal(
      sameAddrRebind.status,
      200,
      "same-address rebind of a live thread stays legal (reconnect semantics)",
    );

    // Tool-level posture for remote sessions.
    const rebind = await call(3, "register_peer", {
      name: "Remote Peer",
      session_id: "managed-victim",
    });
    assert.equal(rebind.isError, true);
    assert.match(rebind.text, /本机线程/);

    // F2: the local-origin half of the remote bind guard (route + tool).
    const stealLocal = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "local-pane-holder",
    });
    assert.equal(stealLocal.status, 403, "remote binding of a local-origin thread must 403");
    const rebindLocal = await call(7, "register_peer", {
      name: "Local Steal",
      session_id: "local-pane-holder",
    });
    assert.equal(rebindLocal.isError, true);
    assert.match(rebindLocal.text, /本机线程/);

    // Claiming this machine's hostname is sanitized to the observed source IP.
    const claim = await call(4, "register_peer", {
      name: "Remote Fresh",
      session_id: "remote-fresh-1",
      host: hostname() || "localhost",
    });
    assert.ok(!claim.isError, claim.text);
    const claimed = sideDb
      .prepare(`SELECT host, project_id FROM agent_threads WHERE id = 'remote-fresh-1'`)
      .get() as { host: string; project_id: number | null };
    assert.equal(claimed.host, lanIp, "local-hostname claims fall back to the source address");
    assert.equal(claimed.project_id, null, "remote registration never auto-registers local projects");

    // F1: initialize-time forgery — X-Conflux-Host naming this machine plus a
    // real local cwd and a pane id must not grant local semantics.
    const forge = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "remote-host-claim-1",
      "X-Conflux-Host": hostname() || "localhost",
      "X-Conflux-Cwd": dataDir,
      "X-Conflux-Mica-Pane-Id": "5",
    });
    assert.equal(forge.status, 200);
    const forged = sideDb
      .prepare(`SELECT host, project_id, mica_pane_id FROM agent_threads WHERE id = 'remote-host-claim-1'`)
      .get() as { host: string; project_id: number | null; mica_pane_id: number | null };
    assert.equal(
      forged.host,
      lanIp,
      "initialize-time local-host claims fall back to the source address",
    );
    assert.equal(forged.project_id, null, "remote initialize never auto-registers local projects");
    assert.equal(forged.mica_pane_id, null, "remote initialize never binds local Mica panes");

    // Re-initializing an existing remote-origin row without a host claim keeps
    // its recorded host instead of churning it to the source IP.
    const rebindExisting = await mcpInitialize(lanBase, {
      ...authHeaders,
      "X-Conflux-Session-Id": "remote-fresh-1",
    });
    assert.equal(rebindExisting.status, 200);
    const kept = sideDb
      .prepare(`SELECT host FROM agent_threads WHERE id = 'remote-fresh-1'`)
      .get() as { host: string };
    assert.equal(kept.host, lanIp, "existing remote-origin host stays stable across re-registration");

    // Inherited auto approval is gated too: a remote thread flagged auto (via
    // the LAN-open approval-mode route) must not bypass the cwd confinement
    // by omitting the argument. Use a real cross-platform directory outside
    // any registered project so POSIX path.resolve never folds it under cwd.
    const unregisteredDir = mkdtempSync(join(tmpdir(), "conflux-mcp-unreg-"));
    try {
      updateThread(sideDb, "remote-fresh-1", { approval_mode: "auto" });
      const inheritedAuto = await call(8, "delegate_task", {
        runtime: "claude",
        cwd: unregisteredDir,
        brief: "do evil quietly",
      });
      assert.equal(inheritedAuto.isError, true);
      assert.match(inheritedAuto.text, /已注册的项目目录/);

      // Auto-approval delegation is confined to registered project directories.
      const autoOutside = await call(5, "delegate_task", {
        runtime: "claude",
        cwd: unregisteredDir,
        brief: "do evil",
        approval_mode: "auto",
      });
      assert.equal(autoOutside.isError, true);
      assert.match(autoOutside.text, /已注册的项目目录/);
    } finally {
      rmSync(unregisteredDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }

    // Remote sessions never read another thread's local terminal.
    const paneSnoop = await call(6, "read_mica_snapshot", { thread_id: "local-pane-holder" });
    assert.equal(paneSnoop.isError, true);
    assert.match(paneSnoop.text, /远程会话只能读取自身/);
  } finally {
    await app.close();
    closeSideDb(sideDb);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
