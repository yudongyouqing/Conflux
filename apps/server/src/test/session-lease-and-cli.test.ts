import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { LiveEventEnvelope } from "@conflux/shared";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import { SessionLeaseRegistry } from "../core/session-lease.js";
import { startHttpServer } from "../http/server.js";
import { createSseParser } from "../cli/sse-client.js";
import { formatAttachEventLine, parseAttachCommand, runAttachSession } from "../cli/attach.js";
import { parseWrapRuntime, runWrapSession, type WrapEventSource, type WrapSpawnImpl } from "../cli/wrap.js";
import { buildCli } from "../cli/commands.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function captureLiveEvents(): { events: LiveEventEnvelope[]; stop(): void } {
  const events: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => events.push(ev));
  return { events, stop: unsubscribe };
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

interface MockCall {
  method: string;
  url: string;
  body: unknown;
  signal?: AbortSignal | null;
}

interface MockRouteResult {
  status: number;
  json?: unknown;
}

// A fetch double that records every call and answers from a route table.
// Returning a raw `Response` bypasses JSON serialization (used for SSE).
class RecordingFetch {
  readonly calls: MockCall[] = [];

  constructor(
    private readonly route: (call: MockCall) => MockRouteResult | Response | Promise<MockRouteResult | Response>,
  ) {}

  readonly impl = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call: MockCall = {
      method: init?.method ?? "GET",
      url: String(url),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init?.signal ?? undefined,
    };
    this.calls.push(call);
    const res = await this.route(call);
    if (res instanceof Response) return res;
    return new Response(res.json === undefined ? null : JSON.stringify(res.json), {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  };

  urls(): string[] {
    return this.calls.map((call) => `${call.method} ${call.url}`);
  }
}

function controlledSseResponse(): { response: Response; push: (frame: string) => void } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(readable, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    push: (frame: string) => controller.enqueue(encoder.encode(frame)),
  };
}

function collectingWritable(): { stream: NodeJS.WritableStream; text(): string } {
  let buffer = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      buffer += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => buffer };
}

function sseFrame(envelope: Record<string, unknown>): string {
  return `id: ${Number(envelope.id ?? 1)}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

// ---------------------------------------------------------------------------
// SessionLeaseRegistry unit tests
// ---------------------------------------------------------------------------

test("registry: acquire, idempotent refresh, conflict, force takeover, holder-checked release", () => {
  resetLiveEventBusForTest();
  const registry = new SessionLeaseRegistry();
  const { events, stop } = captureLiveEvents();

  const first = registry.acquire({
    thread_id: "t-1",
    owner: "terminal",
    holder_id: "holder-a",
    pid: 111,
  });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.lease.holder_id, "holder-a");
    assert.equal(first.lease.owner, "terminal");
    assert.equal(first.lease.pid, 111);
    assert.equal(first.lease.revoke_requested_at, null);
  }

  // Same holder re-acquiring is an idempotent refresh, not a conflict.
  const refresh = registry.acquire({
    thread_id: "t-1",
    owner: "terminal",
    holder_id: "holder-a",
    provider_session_id: "sess-42",
  });
  assert.equal(refresh.ok, true);
  if (refresh.ok) {
    assert.equal(refresh.lease.holder_id, "holder-a");
    assert.equal(refresh.lease.provider_session_id, "sess-42");
  }

  // A competing holder gets the current lease back as the conflict.
  const conflict = registry.acquire({
    thread_id: "t-1",
    owner: "daemon",
    holder_id: "holder-b",
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.conflict.holder_id, "holder-a");

  // Force takeover displaces the previous holder and signals it over SSE.
  const takeover = registry.acquire({
    thread_id: "t-1",
    owner: "daemon",
    holder_id: "holder-b",
    force: true,
  });
  assert.equal(takeover.ok, true);
  const revokeEvents = events.filter((ev) => ev.type === "session_lease_revoke");
  assert.equal(revokeEvents.length, 1);
  assert.equal(revokeEvents[0].thread_id, "t-1");
  assert.equal(revokeEvents[0].payload.holder_id, "holder-a");

  // A stale holder cannot drop the newer owner's lease.
  assert.equal(registry.release("t-1", "holder-a"), false);
  assert.equal(registry.get("t-1")?.holder_id, "holder-b");
  assert.equal(registry.release("t-1", "holder-b"), true);
  assert.equal(registry.get("t-1"), null);
  assert.equal(registry.release("t-1"), false);
  stop();
});

test("registry: requestRevoke marks terminal leases and publishes; daemon leases are silent", () => {
  resetLiveEventBusForTest();
  const registry = new SessionLeaseRegistry();
  const { events, stop } = captureLiveEvents();

  assert.equal(registry.requestRevoke("t-missing"), null);

  registry.acquire({ thread_id: "t-2", owner: "terminal", holder_id: "wrap-1", pid: 222 });
  const revoked = registry.requestRevoke("t-2", "ui takeover");
  assert.ok(revoked);
  assert.equal(revoked?.revoke_reason, "ui takeover");
  assert.ok(revoked?.revoke_requested_at);
  const published = events.filter((ev) => ev.type === "session_lease_revoke");
  assert.equal(published.length, 1);
  assert.equal(published[0].payload.reason, "ui takeover");
  assert.equal(published[0].payload.holder_id, "wrap-1");
  assert.ok(typeof published[0].payload.requested_at === "string");

  // Daemon-owned leases have no external process to signal over SSE.
  registry.acquire({ thread_id: "t-3", owner: "daemon", holder_id: "ui" });
  const daemonLease = registry.requestRevoke("t-3");
  assert.equal(daemonLease?.holder_id, "ui");
  assert.equal(events.filter((ev) => ev.type === "session_lease_revoke").length, 1);
  stop();
});

test("registry: leases whose holder stopped refreshing expire and free acquisition", () => {
  resetLiveEventBusForTest();
  let clockSkewMs = 0;
  const registry = new SessionLeaseRegistry({
    staleAfterMs: 60_000,
    now: () => Date.now() + clockSkewMs,
  });

  const first = registry.acquire({ thread_id: "t-4", owner: "terminal", holder_id: "holder-a" });
  assert.equal(first.ok, true);

  clockSkewMs = 60_001;
  // Stale leases read as absent...
  assert.equal(registry.get("t-4"), null);
  // ...and a different holder may re-acquire without force.
  const second = registry.acquire({ thread_id: "t-4", owner: "terminal", holder_id: "holder-b" });
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(second.lease.holder_id, "holder-b");

  registry.dispose();
  assert.deepEqual(registry.list(), []);
});

// ---------------------------------------------------------------------------
// HTTP lease routes (real server on an ephemeral port)
// ---------------------------------------------------------------------------

test("lease HTTP routes: loopback-only guard, CRUD, conflict + force, revoke over live SSE", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-lease-http-"));
  let app: FastifyInstance;
  try {
    app = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      overrideDataDir: dataDir,
      discoveryOptions: { enabled: false },
      federationOptions: { enabled: false },
    });
  } catch (err) {
    rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
  const address = app.server.address();
  assert.ok(typeof address === "object" && address);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const jsonHeaders = { "content-type": "application/json" };

  try {
    // Register an external thread through the existing peer heartbeat API.
    const hb = await app.inject({
      method: "POST",
      url: "/mesh/peers/heartbeat",
      headers: jsonHeaders,
      payload: JSON.stringify({
        session_id: "lease-http-thread",
        cwd: dataDir,
        host: "localhost",
        runtime: "claude",
      }),
    });
    assert.equal(hb.statusCode, 200);
    const threadId = (hb.json() as { peer: { id: string } }).peer.id;

    // ---- 1. Every lease route rejects non-loopback callers with 403 ----
    for (const c of [
      { method: "GET" as const, url: `/threads/${threadId}/lease`, payload: undefined as string | undefined },
      {
        method: "POST" as const,
        url: `/threads/${threadId}/lease/acquire`,
        payload: JSON.stringify({ holder_id: "h1" }),
      },
      {
        method: "POST" as const,
        url: `/threads/${threadId}/lease/release`,
        payload: JSON.stringify({ holder_id: "h1" }),
      },
      {
        method: "POST" as const,
        url: `/threads/${threadId}/lease/revoke`,
        payload: "{}",
      },
    ]) {
      const res = await app.inject({
        method: c.method,
        url: c.url,
        remoteAddress: "192.168.1.50",
        headers: jsonHeaders,
        payload: c.payload,
      });
      assert.equal(res.statusCode, 403, `${c.method} ${c.url} must be loopback-only`);
      assert.equal((res.json() as { code: string }).code, "FORBIDDEN");
    }

    // ---- 2. Unknown threads 404; invalid bodies 400 ----
    assert.equal(
      (await app.inject({ method: "GET", url: "/threads/nope/lease" })).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/threads/nope/lease/acquire",
          headers: jsonHeaders,
          payload: JSON.stringify({ holder_id: "h1" }),
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/threads/${threadId}/lease/acquire`,
          headers: jsonHeaders,
          payload: JSON.stringify({ owner: "robot" }),
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/threads/${threadId}/lease/acquire`,
          headers: jsonHeaders,
          payload: JSON.stringify({ owner: "terminal" }),
        })
      ).statusCode,
      400,
    );

    // ---- 3. Lease CRUD over HTTP ----
    const empty = await app.inject({ method: "GET", url: `/threads/${threadId}/lease` });
    assert.equal(empty.statusCode, 200);
    assert.equal((empty.json() as { lease: unknown }).lease, null);

    const acquire1 = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/acquire`,
      headers: jsonHeaders,
      payload: JSON.stringify({ owner: "terminal", holder_id: "h1", pid: 42 }),
    });
    assert.equal(acquire1.statusCode, 200);
    const lease1 = (acquire1.json() as { lease: { holder_id: string; pid: number | null } }).lease;
    assert.equal(lease1.holder_id, "h1");
    assert.equal(lease1.pid, 42);

    // Idempotent refresh by the same holder.
    const refresh = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/acquire`,
      headers: jsonHeaders,
      payload: JSON.stringify({ holder_id: "h1", provider_session_id: "sess-9" }),
    });
    assert.equal(refresh.statusCode, 200);
    assert.equal(
      (refresh.json() as { lease: { provider_session_id: string | null } }).lease
        .provider_session_id,
      "sess-9",
    );

    const conflict = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/acquire`,
      headers: jsonHeaders,
      payload: JSON.stringify({ holder_id: "h2" }),
    });
    assert.equal(conflict.statusCode, 409);
    const conflictBody = conflict.json() as {
      code: string;
      message: string;
      lease: { holder_id: string };
    };
    assert.equal(conflictBody.code, "LEASE_CONFLICT");
    assert.equal(conflictBody.lease.holder_id, "h1");
    assert.ok(conflictBody.message.includes("h1"));

    const forced = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/acquire`,
      headers: jsonHeaders,
      payload: JSON.stringify({ holder_id: "h2", force: true }),
    });
    assert.equal(forced.statusCode, 200);
    assert.equal((forced.json() as { lease: { holder_id: string } }).lease.holder_id, "h2");

    // Stale holders cannot release a newer owner's lease.
    const staleRelease = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/release`,
      headers: jsonHeaders,
      payload: JSON.stringify({ holder_id: "h1" }),
    });
    assert.equal(staleRelease.statusCode, 200);
    assert.equal((staleRelease.json() as { released: boolean }).released, false);

    const ownerRelease = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/release`,
      headers: jsonHeaders,
      payload: JSON.stringify({ holder_id: "h2" }),
    });
    assert.equal(ownerRelease.statusCode, 200);
    assert.equal((ownerRelease.json() as { released: boolean }).released, true);

    // ---- 4. Revoke emits a live SSE `session_lease_revoke` event ----
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/live/events?thread_id=${encodeURIComponent(threadId)}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const envelopes: Array<Record<string, unknown>> = [];
    const feed = createSseParser((data) => {
      envelopes.push(JSON.parse(data) as Record<string, unknown>);
    });

    const acquireTerminal = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/acquire`,
      headers: jsonHeaders,
      payload: JSON.stringify({ owner: "terminal", holder_id: "wrap-sse", pid: 4242 }),
    });
    assert.equal(acquireTerminal.statusCode, 200);

    const revoke = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/lease/revoke`,
      headers: jsonHeaders,
      payload: JSON.stringify({ reason: "daemon wants control" }),
    });
    assert.equal(revoke.statusCode, 200);
    const revokedLease = (revoke.json() as { lease: { revoke_requested_at: string | null } }).lease;
    assert.ok(revokedLease.revoke_requested_at);

    const deadline = Date.now() + 5_000;
    while (
      !envelopes.some(
        (ev) =>
          ev.type === "session_lease_revoke" &&
          (ev.payload as { holder_id?: string }).holder_id === "wrap-sse",
      ) &&
      Date.now() < deadline
    ) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, rejectRead) =>
          setTimeout(() => rejectRead(new Error("SSE read timed out")), deadline - Date.now()),
        ),
      ]);
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      if (text) feed(text);
    }
    const revokeEvent = envelopes.find((ev) => ev.type === "session_lease_revoke") as
      | { thread_id?: string; payload?: { holder_id?: string; reason?: string } }
      | undefined;
    assert.ok(revokeEvent, "session_lease_revoke must stream over /live/events");
    assert.equal(revokeEvent?.thread_id, threadId);
    assert.equal(revokeEvent?.payload?.holder_id, "wrap-sse");
    assert.equal(revokeEvent?.payload?.reason, "daemon wants control");
    sseAbort.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await app.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// conflux attach
// ---------------------------------------------------------------------------

test("attach: pure helpers format events and parse commands", () => {
  assert.deepEqual(formatAttachEventLine({ type: "user", payload: { text: "fix\nthe bug" } }), {
    text: "> fix the bug",
    newline: true,
  });
  assert.deepEqual(
    formatAttachEventLine({ type: "text", payload: { phase: "delta", delta: "Hello " } }),
    { text: "Hello ", newline: false },
  );
  assert.deepEqual(formatAttachEventLine({ type: "text", payload: { text: "done" } }), {
    text: "done",
    newline: true,
  });
  assert.deepEqual(formatAttachEventLine({ type: "thinking", payload: { text: "pondering" } }), {
    text: "· pondering",
    newline: true,
  });
  assert.deepEqual(
    formatAttachEventLine({ type: "tool", payload: { tool: "Bash", status: "running" } }),
    { text: "# Bash · running", newline: true },
  );
  assert.equal(formatAttachEventLine({ type: "tool", payload: { phase: "output_delta" } }), null);
  assert.deepEqual(formatAttachEventLine({ type: "error", payload: { message: "boom" } }), {
    text: "! boom",
    newline: true,
  });
  assert.deepEqual(
    formatAttachEventLine({
      type: "approval",
      payload: { phase: "requested", approvalId: 7, command: "npm test" },
    }),
    { text: "? approval #7: npm test → /approve 7 | /deny 7", newline: true },
  );
  assert.equal(formatAttachEventLine({ type: "status", payload: { phase: "x" } }), null);

  assert.deepEqual(parseAttachCommand(""), { kind: "noop" });
  assert.deepEqual(parseAttachCommand("  hello world "), { kind: "message", text: "hello world" });
  assert.deepEqual(parseAttachCommand("/QUIT"), { kind: "quit" });
  assert.deepEqual(parseAttachCommand("/detach"), { kind: "quit" });
  assert.deepEqual(parseAttachCommand("/stop"), { kind: "stop" });
  assert.deepEqual(parseAttachCommand("/approve 12"), { kind: "approve", approvalId: 12 });
  assert.deepEqual(parseAttachCommand("/deny 3"), { kind: "deny", approvalId: 3 });
  assert.deepEqual(parseAttachCommand("/approve"), { kind: "unknown", command: "/approve" });
  assert.deepEqual(parseAttachCommand("/bogus x"), { kind: "unknown", command: "/bogus x" });
});

test("attach: streams live SSE, sends turns, handles /stop /approve /deny, detaches cleanly", async () => {
  const base = "http://127.0.0.1:39999";
  const threadId = "t-attach";
  const sse = controlledSseResponse();
  let sseSignal: AbortSignal | null = null;
  let sawSseConnect = false;

  const daemon = new RecordingFetch((call) => {
    if (call.url === `${base}/threads/${threadId}`) {
      return { status: 200, json: { thread: { id: threadId, name: "Alpha", runtime: "claude" } } };
    }
    if (call.url === `${base}/threads/${threadId}/events?limit=24`) {
      return {
        status: 200,
        json: {
          events: [
            { seq: 1, type: "user", payload: { text: "hi there" } },
            { seq: 2, type: "text", payload: { text: "answer one" } },
          ],
        },
      };
    }
    if (call.url.startsWith(`${base}/live/events`)) {
      sawSseConnect = true;
      sseSignal = call.signal ?? null;
      return sse.response;
    }
    if (call.url === `${base}/threads/${threadId}/prompt`) {
      return { status: 200, json: { run: { id: 1 } } };
    }
    if (call.url === `${base}/threads/${threadId}/interrupt`) {
      return { status: 200, json: { accepted: true } };
    }
    if (call.url === `${base}/threads/${threadId}/approvals/7`) {
      return { status: 200, json: { ok: true } };
    }
    if (call.url === `${base}/threads/${threadId}/approvals/9`) {
      return { status: 400, json: { message: "approval not found" } };
    }
    return { status: 404, json: { message: `unmocked ${call.url}` } };
  });

  const input = new PassThrough();
  const out = collectingWritable();
  const controller = new AbortController();

  const attachDone = runAttachSession({
    threadId,
    server: base,
    fetchImpl: daemon.impl,
    input,
    output: out.stream,
    signal: controller.signal,
  });

  await waitFor(() => sawSseConnect);

  // Push frames deliberately split across chunk boundaries to prove the SSE
  // parser buffers correctly.
  sse.push(`id: 5\nda`);
  sse.push(
    `ta: ${JSON.stringify({
      id: 5,
      type: "thread.event",
      thread_id: threadId,
      payload: {
        ephemeral: true,
        event: { seq: -1, type: "text", payload: { phase: "delta", delta: "streaming " } },
      },
    })}\n\n`,
  );
  sse.push(
    sseFrame({
      id: 6,
      type: "thread.event",
      thread_id: threadId,
      payload: {
        ephemeral: true,
        event: {
          seq: -2,
          type: "approval",
          payload: { phase: "requested", approvalId: 7, command: "npm test" },
        },
      },
    }),
  );
  // Let the attach loop consume both pushed frames before detaching.
  await waitFor(() => out.text().includes("? approval #7"));

  input.write("hello world\n");
  input.write("/stop\n");
  input.write("/approve 7\n");
  input.write("/deny 9\n");
  input.write("/bogus x\n");
  await waitFor(() => out.text().includes("! approval not found"));
  input.write("/quit\n");

  await attachDone;

  const text = out.text();
  assert.ok(text.includes("[Conflux] Attached to Alpha (claude)"), "header line");
  assert.ok(text.includes("> hi there"), "history user line");
  assert.ok(text.includes("answer one"), "history text line");
  assert.ok(text.includes("streaming "), "ephemeral text delta streams raw");
  assert.ok(text.includes("? approval #7: npm test → /approve 7 | /deny 7"), "approval prompt");
  assert.ok(text.includes("! approval not found"), "approval error surfaced");
  assert.ok(text.includes("? unknown command: /bogus x"), "unknown command hint");
  assert.ok(text.includes("[Conflux] Detached."), "detach notice");

  const urls = daemon.urls();
  assert.ok(urls.includes(`POST ${base}/threads/${threadId}/prompt`));
  const promptCall = daemon.calls.find((call) => call.url.endsWith("/prompt"));
  assert.deepEqual(promptCall?.body, { prompt: "hello world" });
  const approveCall = daemon.calls.find((call) => call.url.endsWith("/approvals/7"));
  assert.deepEqual(approveCall?.body, { decision: "accept" });
  const denyCall = daemon.calls.find((call) => call.url.endsWith("/approvals/9"));
  assert.deepEqual(denyCall?.body, { decision: "decline" });
  // /stop interrupts exactly once; detaching never stops the daemon session.
  assert.equal(urls.filter((u) => u.includes("/interrupt")).length, 1);
  assert.ok(!urls.some((u) => u.endsWith("/stop")), "detach must not stop the session");
  // The SSE connection is torn down on detach.
  assert.ok(sseSignal?.aborted, "attach must abort its SSE stream on detach");
});

test("attach: --no-history skips the replay and unknown threads fail fast", async () => {
  const base = "http://127.0.0.1:39998";
  const sse = controlledSseResponse();
  let sawSseConnect = false;
  const daemon = new RecordingFetch((call) => {
    if (call.url.startsWith(`${base}/live/events`)) {
      sawSseConnect = true;
      return sse.response;
    }
    return { status: 200, json: { thread: { id: "t2", name: "Beta", runtime: "codex" } } };
  });

  const input = new PassThrough();
  const out = collectingWritable();
  const done = runAttachSession({
    threadId: "t2",
    server: base,
    history: false,
    fetchImpl: daemon.impl,
    input,
    output: out.stream,
  });
  await waitFor(() => sawSseConnect);
  input.write("/quit\n");
  await done;
  assert.ok(
    !daemon.urls().some((u) => u.includes(`/threads/t2/events`)),
    "no history replay",
  );
  assert.ok(out.text().includes("[Conflux] Attached to Beta (codex)"));

  const missing = new RecordingFetch(() => ({ status: 404, json: { message: "thread not found" } }));
  await assert.rejects(
    runAttachSession({
      threadId: "ghost",
      server: base,
      history: false,
      fetchImpl: missing.impl,
      input: new PassThrough(),
      output: collectingWritable().stream,
    }),
    /thread not found/,
  );
});

// ---------------------------------------------------------------------------
// conflux wrap
// ---------------------------------------------------------------------------

const WRAP_SHIM = `
const { writeFileSync } = require("node:fs");
writeFileSync(
  process.env.WRAP_SHIM_OUT,
  JSON.stringify({ args: process.argv.slice(2), pid: process.pid }),
);
if (process.env.WRAP_SHIM_MODE === "linger") {
  setInterval(() => {}, 1000);
}
`;

interface WrapShim {
  dir: string;
  cliArgs: (forwarded: string[]) => string[];
  outPath: string;
  spawnImpl: WrapSpawnImpl;
}

function makeWrapShim(name: string): WrapShim {
  const dir = mkdtempSync(join(tmpdir(), `conflux-wrap-${name}-`));
  const shimPath = join(dir, "shim.cjs");
  writeFileSync(shimPath, WRAP_SHIM, "utf8");
  const outPath = join(dir, "out.json");
  const spawnImpl: WrapSpawnImpl = (command, args, options) =>
    spawn(command, args, { ...options, stdio: "ignore", windowsHide: true });
  return { dir, cliArgs: (forwarded) => [shimPath, ...forwarded], outPath, spawnImpl };
}

function readShimOut(path: string): { args: string[]; pid: number } {
  return JSON.parse(readFileSync(path, "utf8")) as { args: string[]; pid: number };
}

// A deterministic stand-in for the daemon's live event stream: captures the
// handler + signal, and lets the test inject revoke envelopes on demand.
function fakeEventSource(): {
  signal: () => AbortSignal | null;
  emitRevoke: (threadId: string, holderId: string, reason?: string) => void;
  source: WrapEventSource;
} {
  let onEvent: ((envelope: unknown) => void) | null = null;
  let capturedSignal: AbortSignal | null = null;
  return {
    signal: () => capturedSignal,
    emitRevoke: (threadId, holderId, reason = "ui takeover") => {
      onEvent?.({
        type: "session_lease_revoke",
        thread_id: threadId,
        payload: { holder_id: holderId, reason, requested_at: new Date().toISOString() },
      });
    },
    source: (_url, handlers) => {
      onEvent = handlers.onEvent;
      capturedSignal = handlers.signal;
      return { stop() {}, done: Promise.resolve() };
    },
  };
}

function leaseRouteMocks(): (call: MockCall) => MockRouteResult {
  return (call) => {
    if (call.url.endsWith("/mesh/peers/heartbeat")) {
      return { status: 200, json: { peer: { id: "wrap-thread" }, inbox: [] } };
    }
    if (call.url.endsWith("/lease/acquire")) {
      return {
        status: 200,
        json: { lease: { thread_id: "wrap-thread", holder_id: "h", owner: "terminal" } },
      };
    }
    if (call.url.endsWith("/lease/release")) {
      return { status: 200, json: { ok: true, released: true } };
    }
    return { status: 404, json: { message: `unmocked ${call.url}` } };
  };
}

test("wrap: forwards CLI args verbatim and holds + releases the lease around a healthy child", async () => {
  const shim = makeWrapShim("lifecycle");
  process.env.WRAP_SHIM_OUT = shim.outPath;
  delete process.env.WRAP_SHIM_MODE;
  try {
    const daemon = new RecordingFetch(leaseRouteMocks());
    const es = fakeEventSource();
    const err = collectingWritable();

    const result = await runWrapSession({
      runtime: "claude",
      cliArgs: shim.cliArgs(["--resume", "abc 123", "--verbose"]),
      server: "http://127.0.0.1:39997",
      executable: process.execPath,
      fetchImpl: daemon.impl,
      spawnImpl: shim.spawnImpl,
      eventSource: es.source,
      cwd: shim.dir,
      stderr: err.stream,
      leaseRefreshMs: 0,
      holderId: "wrap-holder-1",
      sessionId: "wrap-life-session",
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.handedOff, false);
    assert.equal(result.aborted, false);
    assert.equal(result.leaseHeld, true);
    assert.equal(result.threadId, "wrap-thread");

    assert.ok(existsSync(shim.outPath));
    assert.deepEqual(readShimOut(shim.outPath).args, ["--resume", "abc 123", "--verbose"]);

    const urls = daemon.urls();
    assert.ok(
      urls[0].includes("/mesh/peers/heartbeat"),
      "the wrapper registers its thread before spawning",
    );
    const heartbeat = daemon.calls[0]?.body as {
      session_id?: string;
      cwd?: string;
      runtime?: string;
    };
    assert.equal(heartbeat.session_id, "wrap-life-session");
    assert.equal(heartbeat.cwd, shim.dir);
    assert.equal(heartbeat.runtime, "claude");

    const acquire = daemon.calls.find((call) => call.url.endsWith("/lease/acquire"))
      ?.body as { owner?: string; holder_id?: string; pid?: number };
    assert.equal(acquire?.owner, "terminal");
    assert.equal(acquire?.holder_id, "wrap-holder-1");
    assert.equal(acquire?.pid, process.pid);

    const release = daemon.calls.find((call) => call.url.endsWith("/lease/release"));
    assert.ok(release, "lease always released on exit");
    assert.deepEqual(release?.body, { holder_id: "wrap-holder-1" });
    assert.ok(
      urls.findIndex((u) => u.includes("/lease/acquire")) <
        urls.findIndex((u) => u.includes("/lease/release")),
      "acquire happens before release",
    );
    assert.ok(es.signal()?.aborted, "SSE source is stopped after exit");
    assert.equal(err.text(), "");
  } finally {
    delete process.env.WRAP_SHIM_OUT;
    delete process.env.WRAP_SHIM_MODE;
    rmSync(shim.dir, { recursive: true, force: true });
  }
});

test("wrap: yields on session_lease_revoke — terminates child, releases lease, clean handoff", async () => {
  const shim = makeWrapShim("revoke");
  process.env.WRAP_SHIM_OUT = shim.outPath;
  process.env.WRAP_SHIM_MODE = "linger";
  try {
    let releaseCount = 0;
    const daemon = new RecordingFetch((call) => {
      if (call.url.endsWith("/lease/release")) {
        releaseCount += 1;
        return { status: 200, json: { ok: true, released: true } };
      }
      return leaseRouteMocks()(call);
    });
    const es = fakeEventSource();
    const err = collectingWritable();

    const session = runWrapSession({
      runtime: "codex",
      cliArgs: shim.cliArgs(["--resume", "xyz"]),
      server: "http://127.0.0.1:39996",
      executable: process.execPath,
      fetchImpl: daemon.impl,
      spawnImpl: shim.spawnImpl,
      eventSource: es.source,
      cwd: shim.dir,
      stderr: err.stream,
      leaseRefreshMs: 0,
      holderId: "wrap-holder-2",
    });

    await waitFor(() => existsSync(shim.outPath));
    es.emitRevoke("wrap-thread", "wrap-holder-2", "daemon wants the wheel");

    const result = await session;
    assert.equal(result.handedOff, true);
    assert.equal(result.aborted, false);
    assert.equal(result.leaseHeld, true);
    assert.equal(result.threadId, "wrap-thread");
    assert.ok(err.text().includes("[Conflux] Control handed off to Conflux UI"));
    assert.equal(releaseCount, 1);
    assert.deepEqual(daemon.calls.find((call) => call.url.endsWith("/lease/release"))?.body, {
      holder_id: "wrap-holder-2",
    });
  } finally {
    delete process.env.WRAP_SHIM_OUT;
    delete process.env.WRAP_SHIM_MODE;
    rmSync(shim.dir, { recursive: true, force: true });
  }
});

test("wrap: daemon offline degrades to a plain native CLI run", async () => {
  const shim = makeWrapShim("offline");
  process.env.WRAP_SHIM_OUT = shim.outPath;
  delete process.env.WRAP_SHIM_MODE;
  try {
    const err = collectingWritable();
    const result = await runWrapSession({
      runtime: "claude",
      cliArgs: shim.cliArgs([]),
      server: "http://127.0.0.1:1",
      executable: process.execPath,
      fetchImpl: () => Promise.reject(new TypeError("fetch failed")),
      spawnImpl: shim.spawnImpl,
      eventSource: () => {
        throw new Error("event source must not start without a lease");
      },
      cwd: shim.dir,
      stderr: err.stream,
      leaseRefreshMs: 0,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.leaseHeld, false);
    assert.equal(result.handedOff, false);
    assert.equal(result.threadId, null);
    assert.ok(err.text().includes("running without session lease"));
    assert.ok(existsSync(shim.outPath), "child still ran");
  } finally {
    delete process.env.WRAP_SHIM_OUT;
    delete process.env.WRAP_SHIM_MODE;
    rmSync(shim.dir, { recursive: true, force: true });
  }
});

test("wrap: explicit --thread typo and lease conflicts fail fast without spawning", async () => {
  const shim = makeWrapShim("fatal");
  process.env.WRAP_SHIM_OUT = shim.outPath;
  delete process.env.WRAP_SHIM_MODE;
  try {
    const notFound = new RecordingFetch((call) => ({
      status: call.url.includes("/threads/ghost") ? 404 : 500,
      json: { message: "thread not found" },
    }));
    await assert.rejects(
      runWrapSession({
        runtime: "claude",
        cliArgs: shim.cliArgs([]),
        server: "http://127.0.0.1:39995",
        threadId: "ghost",
        executable: process.execPath,
        fetchImpl: notFound.impl,
        spawnImpl: shim.spawnImpl,
        cwd: shim.dir,
        stderr: collectingWritable().stream,
      }),
      /thread not found/,
    );
    assert.ok(!existsSync(shim.outPath), "nothing spawns on a bad --thread id");

    const conflicted = new RecordingFetch((call) => {
      if (call.url.endsWith("/lease/acquire")) {
        return {
          status: 409,
          json: {
            code: "LEASE_CONFLICT",
            message: "thread busy is controlled by someone",
            lease: { holder_id: "someone" },
          },
        };
      }
      return { status: 200, json: { thread: { id: "busy" } } };
    });
    await assert.rejects(
      runWrapSession({
        runtime: "codex",
        cliArgs: shim.cliArgs([]),
        server: "http://127.0.0.1:39994",
        threadId: "busy",
        executable: process.execPath,
        fetchImpl: conflicted.impl,
        spawnImpl: shim.spawnImpl,
        cwd: shim.dir,
        stderr: collectingWritable().stream,
      }),
      /controlled by someone/,
    );
    assert.ok(!existsSync(shim.outPath), "nothing spawns on a lease conflict");
  } finally {
    delete process.env.WRAP_SHIM_OUT;
    delete process.env.WRAP_SHIM_MODE;
    rmSync(shim.dir, { recursive: true, force: true });
  }
});

test("wrap: runtime parsing and CLI registration", () => {
  assert.equal(parseWrapRuntime("claude"), "claude");
  assert.equal(parseWrapRuntime("CODEX"), "codex");
  assert.equal(parseWrapRuntime("codex"), "codex");
  assert.equal(parseWrapRuntime("agy"), null);
  assert.equal(parseWrapRuntime(""), null);

  const program = buildCli();
  const attach = program.commands.find((cmd) => cmd.name() === "attach");
  const wrap = program.commands.find((cmd) => cmd.name() === "wrap");
  assert.ok(attach, "conflux attach must be registered");
  assert.ok(wrap, "conflux wrap must be registered");
  const longFlags = (cmd: (typeof program.commands)[number]): string[] =>
    cmd.options.map((opt) => opt.long);
  assert.ok(longFlags(attach).includes("--server"));
  assert.ok(longFlags(attach).includes("--no-history"));
  assert.ok(longFlags(wrap).includes("--thread"));
  assert.ok(longFlags(wrap).includes("--executable"));
});
