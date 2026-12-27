import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentThread, Graph, LiveEventEnvelope, Message } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { openDb, stopWalCheckpoint } from "../core/db.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import {
  hangupCall,
  hangupCallAsync,
  recordRemoteDelegationEdge,
  terminalizeRemoteDelegationMessages,
} from "../core/messages.js";
import { setFederationAggregator } from "../core/federation/registry.js";
import type { FederationAggregator } from "../core/federation/aggregator.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));
const ACP_SHIM = fileURLToPath(new URL("./managed-acp-shim.cjs", import.meta.url));

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function until<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw lastErr ?? new Error("Timed out waiting for condition");
}

function parseMcpToolJson<T>(res: unknown): T {
  const content = (res as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text) as T;
}

const ACTIVE_MESSAGE_STATUSES = new Set(["pending", "awaiting_approval", "seen"]);

function activeEdgeCount(graph: Graph): number {
  return graph.edges.filter((e) => e.last_status && ACTIVE_MESSAGE_STATUSES.has(e.last_status))
    .length;
}

async function connectMcpClient(
  base: string,
  sessionId: string,
  cwd: string,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: {
      headers: {
        "x-conflux-session-id": sessionId,
        "x-conflux-name": sessionId,
        "x-conflux-cwd": cwd,
      },
    },
  });
  const client = new Client({ name: "rdel-e2e", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

test("terminalizeRemoteDelegationMessages settles only pending del_* remote edges and never mirrored ask_peer rows", async () => {
  resetLiveEventBusForTest();
  const dir = mkdtempSync(join(tmpdir(), "conflux-rdel-unit-"));
  const db = openDb({ dbPath: join(dir, "conflux-v2.db"), dataDir: dir, scope: "project", cwd: dir });
  const toThread = "remote::node-b::worker-1";
  try {
    const events: Array<{ threadId: string | null; phase: unknown; id: unknown }> = [];
    const unsubscribe = subscribeLiveEvents((ev: LiveEventEnvelope) => {
      if (ev.type !== "peer.message") return;
      events.push({
        threadId: ev.thread_id ?? null,
        phase: (ev.payload as Record<string, unknown>).phase,
        id: (ev.payload as { message?: { id?: number } }).message?.id,
      });
    });

    const delegPending = recordRemoteDelegationEdge(db, {
      from_thread: "web-console",
      to_thread: toThread,
      remote_node_id: "node-b",
      remote_to_name: "Remote Worker",
      remote_to_host: "mac-b",
      brief: "audit the remote schema",
    });
    assert.equal(delegPending.status, "pending");
    assert.match(delegPending.trace_id ?? "", /^del_/);

    const delegDone = recordRemoteDelegationEdge(db, {
      from_thread: "web-console",
      to_thread: toThread,
      remote_node_id: "node-b",
      remote_to_name: "Remote Worker",
      remote_to_host: "mac-b",
      brief: "already settled earlier",
    });
    db.prepare(`UPDATE messages SET status = 'replied', reply = 'original reply' WHERE id = ?`).run(
      delegDone.id,
    );

    // A regular cross-machine ask_peer mirror: remote_message_id set + tr_* trace.
    const mirrorEdgeId = (
      db
        .prepare(`SELECT rowid AS id FROM edges WHERE from_thread = ? AND to_thread = ?`)
        .get("web-console", toThread) as { id: number }
    ).id;
    const mirrorRes = db
      .prepare(
        `INSERT INTO messages
         (edge_id, from_thread, to_thread, question, status, trace_id, hop_count,
          remote_node_id, remote_message_id, remote_from_name, created_at)
         VALUES (?, 'web-console', ?, 'mirror question', 'pending', 'tr_abc123', 1, 'node-b', 55, 'Asker', ?)`,
      )
      .run(mirrorEdgeId, toThread, new Date().toISOString());
    const mirrorId = Number(mirrorRes.lastInsertRowid);

    const settled = terminalizeRemoteDelegationMessages(db, toThread, {
      status: "replied",
      reply: "worker finished the audit",
    });
    assert.deepEqual(
      settled.map((m) => m.id),
      [delegPending.id],
      "only the pending del_* edge settles",
    );

    const rows = db
      .prepare(`SELECT id, status, reply, replied_at FROM messages WHERE id IN (?, ?, ?)`)
      .all(delegPending.id, delegDone.id, mirrorId) as Array<{
      id: number;
      status: string;
      reply: string | null;
      replied_at: string | null;
    }>;
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.equal(byId.get(delegPending.id)?.status, "replied");
    assert.equal(byId.get(delegPending.id)?.reply, "worker finished the audit");
    assert.ok(byId.get(delegPending.id)?.replied_at, "replied_at is stamped");
    assert.equal(byId.get(delegDone.id)?.status, "replied", "already-terminal row untouched");
    assert.equal(byId.get(delegDone.id)?.reply, "original reply", "existing reply never overwritten");
    assert.equal(byId.get(mirrorId)?.status, "pending", "ask_peer mirror untouched");
    assert.equal(byId.get(mirrorId)?.reply, null);

    const repliedEvent = events.find((e) => e.id === delegPending.id && e.phase === "replied");
    assert.ok(repliedEvent, "terminalization broadcasts a replied peer.message");
    assert.equal(repliedEvent.threadId, toThread);

    // Idempotence: a second (late) terminal signal is a no-op, and a
    // different outcome can never overwrite the settled row.
    const again = terminalizeRemoteDelegationMessages(db, toThread, {
      status: "cancelled",
      reply: null,
    });
    assert.deepEqual(again, []);
    const after = db
      .prepare(`SELECT status, reply FROM messages WHERE id = ?`)
      .get(delegPending.id) as { status: string; reply: string | null };
    assert.equal(after.status, "replied");
    assert.equal(after.reply, "worker finished the audit");

    // Fallback texts land when no summary is available. A failed outcome is
    // stored as "replied" with a failure summary — the local delegation
    // display contract (MessageStatus has no "failed" value).
    const fallbackEdge = recordRemoteDelegationEdge(db, {
      from_thread: "web-console",
      to_thread: "remote::node-b::worker-2",
      remote_node_id: "node-b",
      remote_to_name: "Remote Worker 2",
      remote_to_host: "mac-b",
      brief: "another audit",
    });
    terminalizeRemoteDelegationMessages(db, "remote::node-b::worker-2", { status: "cancelled" });
    const cancelledRow = db
      .prepare(`SELECT status, reply FROM messages WHERE id = ?`)
      .get(fallbackEdge.id) as { status: string; reply: string | null };
    assert.equal(cancelledRow.status, "cancelled");
    assert.equal(cancelledRow.reply, "远程委派任务已取消");

    const failedEdge = recordRemoteDelegationEdge(db, {
      from_thread: "web-console",
      to_thread: "remote::node-b::worker-4",
      remote_node_id: "node-b",
      remote_to_name: "Remote Worker 4",
      remote_to_host: "mac-b",
      brief: "doomed audit",
    });
    terminalizeRemoteDelegationMessages(db, "remote::node-b::worker-4", { status: "failed" });
    const failedRow = db
      .prepare(`SELECT status, reply FROM messages WHERE id = ?`)
      .get(failedEdge.id) as { status: string; reply: string | null };
    assert.equal(failedRow.status, "replied", "failed outcomes persist as replied");
    assert.equal(failedRow.reply, "远程委派任务失败：未知错误");

    // A `seen` edge (already read by its worker) settles just like pending.
    const seenEdge = recordRemoteDelegationEdge(db, {
      from_thread: "web-console",
      to_thread: "remote::node-b::worker-5",
      remote_node_id: "node-b",
      remote_to_name: "Remote Worker 5",
      remote_to_host: "mac-b",
      brief: "seen audit",
    });
    db.prepare(`UPDATE messages SET status = 'seen' WHERE id = ?`).run(seenEdge.id);
    const seenSettled = terminalizeRemoteDelegationMessages(db, "remote::node-b::worker-5", {
      status: "replied",
      reply: "seen edge settled",
    });
    assert.deepEqual(seenSettled.map((m) => m.id), [seenEdge.id]);

    // hangupCallAsync on a pending remote delegation edge (remote_message_id
    // NULL) cancels locally without ever trying to forward a null remote
    // message id — the forwarding guard lives on the async variant.
    const hangupEdge = recordRemoteDelegationEdge(db, {
      from_thread: "web-console",
      to_thread: "remote::node-b::worker-3",
      remote_node_id: "node-b",
      remote_to_name: "Remote Worker 3",
      remote_to_host: "mac-b",
      brief: "to be hung up",
    });
    let forwardAttempts = 0;
    setFederationAggregator(
      db,
      {
        forwardMeshCallAction: async () => {
          forwardAttempts += 1;
          return { ok: true, status: 200, message: null };
        },
      } as unknown as FederationAggregator,
    );
    try {
      const hungUp = await hangupCallAsync(db, hangupEdge.id, "manual hangup");
      assert.equal(hungUp.status, "cancelled");
      assert.equal(forwardAttempts, 0, "delegation edges never forward a hangup");
      const hungUpSync = hangupCall(db, hangupEdge.id, "manual hangup again");
      assert.equal(hungUpSync.status, "cancelled");
    } finally {
      setFederationAggregator(db, null);
    }
    unsubscribe();
  } finally {
    stopWalCheckpoint(db);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote delegation edges terminalize over real federation SSE: completion, crash, deletion (#622)", async () => {
  resetLiveEventBusForTest();
  const root = mkdtempSync(join(tmpdir(), "conflux-rdel-e2e-"));
  const dataA = join(root, "data-a");
  const dataB = join(root, "data-b");
  const workA = join(root, "work-a");
  const workB = join(root, "work-b");
  for (const d of [dataA, dataB, workA, workB]) mkdirSync(d, { recursive: true });

  const secret = "rdel-e2e-secret-622";
  const resolveLaunch = (runtime: string, spec: { workdir: string }) => ({
    executable: runtime === "claude" ? CLAUDE_SHIM : ACP_SHIM,
    args: [],
    cwd: spec.workdir,
    env: { ...process.env },
  });

  const portB = await getFreePort();
  const baseB = `http://127.0.0.1:${portB}`;
  const serverB = await startHttpServer({
    host: "127.0.0.1",
    port: portB,
    overrideDataDir: dataB,
    discoveryOptions: { enabled: false },
    federationOptions: { enabled: false, secret },
    threadManagerOptions: { resolveLaunch },
  });

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const serverA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    discoveryOptions: { enabled: false },
    federationOptions: {
      enabled: true,
      manualPeers: [baseB],
      probeIntervalMs: 120,
      secret,
      useTailscaleDetector: false,
    },
    threadManagerOptions: { resolveLaunch },
  });

  const graphOnA = async (): Promise<Graph> =>
    ((await (await fetch(`${baseA}/graph`)).json()) as Graph);
  const activeEdgesOnA = async (): Promise<number> => activeEdgeCount(await graphOnA());
  const messageOnA = async (id: number): Promise<Message | undefined> => {
    const body = (await (await fetch(`${baseA}/mesh/calls?status=all`)).json()) as {
      calls: Message[];
    };
    return body.calls.find((c) => c.id === id);
  };

  let mcpClient: Client | null = null;
  let mcpTransport: StreamableHTTPClientTransport | null = null;
  try {
    const nodeB = await until(async () => {
      const r = await fetch(`${baseA}/federation/nodes`);
      const body = (await r.json()) as {
        nodes: Array<{ node_id: string; connected: boolean }>;
      };
      return body.nodes.find((n) => n.connected);
    });
    assert.ok(nodeB.node_id);

    const mcp = await connectMcpClient(baseA, "mcp-rdel-orch", workA);
    mcpClient = mcp.client;
    mcpTransport = mcp.transport;

    const delegate = async (brief: string, name: string) => {
      const res = await mcpClient!.callTool({
        name: "delegate_task",
        arguments: {
          runtime: "claude",
          cwd: workB,
          brief,
          mode: "read_only",
          name,
          remote_node_id: nodeB.node_id,
        },
      });
      return parseMcpToolJson<{ thread_id: string; message_id: number; remote_node_id: string }>(
        res,
      );
    };

    // 1. Normal completion: the edge is pending while the worker runs, then
    //    settles to replied (with the worker's own summary) when the remote
    //    turn finishes, and /graph stops showing it as an active flow.
    const del1 = await delegate("[WAIT_MS]4000 audit the remote service", "Rdel-Worker-Complete");
    assert.ok(del1.thread_id.startsWith(`remote::${nodeB.node_id}::`));
    assert.equal(del1.remote_node_id, nodeB.node_id);
    const pending1 = await messageOnA(del1.message_id);
    assert.equal(pending1?.status, "pending", "edge is pending while the remote turn runs");
    const graphPending = await graphOnA();
    const edge1 = graphPending.edges.find(
      (e) => e.from === "mcp-rdel-orch" && e.to === del1.thread_id,
    );
    assert.ok(edge1, "/graph shows the remote delegation edge");
    assert.equal(edge1!.last_status, "pending");
    assert.equal(activeEdgeCount(graphPending), 1, "exactly one active flow while running");

    const replied1 = await until(async () => {
      const m = await messageOnA(del1.message_id);
      return m?.status === "replied" ? m : null;
    });
    assert.match(replied1.reply ?? "", /waited:4000/, "worker summary text is preserved");
    await until(async () => (await activeEdgesOnA()) === 0);

    // 2. Failure: the remote worker process dies mid-turn — the edge settles
    //    (stored as replied with a failure summary, matching the local
    //    delegation display) and never stays animated.
    const del2 = await delegate("[CRASH] audit explodes", "Rdel-Worker-Crash");
    const replied2 = await until(async () => {
      const m = await messageOnA(del2.message_id);
      return m?.status === "replied" ? m : null;
    });
    assert.match(
      replied2.reply ?? "",
      /退出|失败|fail|error|unexpected|terminated/i,
      "crash lands a failure-flavored summary, never a clean-completion text",
    );
    await until(async () => (await activeEdgesOnA()) === 0);

    // 3. Deletion: deleting the remote worker mid-run cancels the edge.
    const del3 = await delegate("[WAIT_MS]9000 long audit", "Rdel-Worker-Delete");
    const pending3 = await messageOnA(del3.message_id);
    assert.equal(pending3?.status, "pending");
    const delRes = await fetch(`${baseA}/threads/${encodeURIComponent(del3.thread_id)}`, {
      method: "DELETE",
    });
    assert.ok(delRes.status === 200 || delRes.status === 204);
    const cancelled3 = await until(async () => {
      const m = await messageOnA(del3.message_id);
      return m?.status === "cancelled" ? m : null;
    });
    assert.equal(cancelled3.reply, "远程委派任务已取消");
    await until(async () => (await activeEdgesOnA()) === 0);
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (mcpTransport) await mcpTransport.close().catch(() => {});
    await serverA.close();
    await serverB.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

function mkScriptedThread(prefix: string, id: string, over: Partial<AgentThread> = {}): AgentThread {
  const now = new Date().toISOString();
  return {
    id,
    project_id: null,
    name: `${prefix}-${id}`,
    kind: "managed",
    runtime: "claude",
    state: "running",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: `${prefix}-node`,
    workdir: `/tmp/${prefix}`,
    worktree_path: null,
    worktree_branch: null,
    base_branch: null,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: "turn-live",
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: now,
    heartbeat_at: now,
    created_at: now,
    updated_at: now,
    live: true,
    ...over,
  } as AgentThread;
}

interface ScriptedPeer {
  base: string;
  nodeId: string;
  /** Arm the thread object the scripted create endpoint hands out. */
  setCreateResponse: (thread: AgentThread) => void;
  setSnapshot: (threads: AgentThread[], seq: number) => void;
  emit: (ev: Record<string, unknown>) => void;
  goDark: () => Promise<void>;
  relight: () => Promise<void>;
  close: () => Promise<void>;
}

async function startScriptedPeer(nodeId: string, prefix: string): Promise<ScriptedPeer> {
  let snapshotThreads: AgentThread[] = [];
  let snapshotSeq = 1;
  let createResponse: AgentThread | null = null;
  let sseRes: import("node:http").ServerResponse | null = null;
  const server = createHttpServer((req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          node_id: nodeId,
          hostname: `${prefix}-node`,
          platform: process.platform,
          version: "0.5.3",
          port,
          active_threads: snapshotThreads.length,
          locked_threads: 0,
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/federation/threads") && req.method === "POST") {
      res.setHeader("content-type", "application/json");
      if (!createResponse) {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: "no scripted create response" }));
        return;
      }
      res.statusCode = 201;
      res.end(JSON.stringify({ thread: createResponse }));
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ seq: snapshotSeq, threads: snapshotThreads }));
      return;
    }
    if (req.url?.startsWith("/api/federation/events")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      sseRes = res;
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.headersTimeout = 0;
  server.requestTimeout = 0;
  server.keepAliveTimeout = 30_000;
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    nodeId,
    setCreateResponse: (thread) => {
      createResponse = thread;
    },
    setSnapshot: (threads, seq) => {
      snapshotThreads = threads;
      snapshotSeq = seq;
    },
    emit: (ev) => {
      try {
        sseRes?.write(`data: ${JSON.stringify(ev)}\n\n`);
      } catch {
        // response already gone
      }
    },
    goDark: async () => {
      try {
        sseRes?.destroy();
      } catch {
        // already destroyed
      }
      sseRes = null;
      await new Promise<void>((r) => server.close(() => r()));
    },
    relight: () =>
      new Promise<void>((r) => server.listen(port, "127.0.0.1", r)),
    close: () =>
      new Promise<void>((r) => server.close(() => r())),
  };
}

async function startAggregatorNode(dataDir: string, peerBase: string): Promise<{
  base: string;
  close: () => Promise<void>;
  nodeConnected: (nodeId: string) => Promise<boolean>;
  messageById: (id: number) => Promise<Message | undefined>;
}> {
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: { enabled: false },
    federationOptions: {
      enabled: true,
      manualPeers: [peerBase],
      probeIntervalMs: 150,
      useTailscaleDetector: false,
    },
  });
  return {
    base,
    close: () => app.close(),
    nodeConnected: async (nodeId) => {
      const r = await fetch(`${base}/federation/nodes`);
      const body = (await r.json()) as { nodes: Array<{ node_id: string; connected: boolean }> };
      return Boolean(body.nodes.find((n) => n.node_id === nodeId && n.connected));
    },
    messageById: async (id) => {
      const body = (await (await fetch(`${base}/mesh/calls?status=all`)).json()) as {
        calls: Message[];
      };
      return body.calls.find((c) => c.id === id);
    },
  };
}

test("a remote completion signal that beats the local edge insert is buffered and consumed at creation (#622)", async () => {
  resetLiveEventBusForTest();
  const peer = await startScriptedPeer("race-node-id", "race");
  const dataA = mkdtempSync(join(tmpdir(), "conflux-rdel-race-a-"));
  const workA = mkdtempSync(join(tmpdir(), "conflux-rdel-race-w-"));
  const node = await startAggregatorNode(dataA, peer.base);

  let mcpClient: Client | null = null;
  let mcpTransport: StreamableHTTPClientTransport | null = null;
  try {
    peer.setSnapshot([mkScriptedThread("race", "s0", { state: "idle", active_turn_id: null })], 10);
    await until(() => node.nodeConnected(peer.nodeId), 20_000);

    // The remote worker finishes BEFORE the orchestrator records its local
    // edge. Emit the terminal thread.event first, then wait until the
    // aggregator has processed it — its rewritten local broadcast is
    // observable on the in-process event bus, and the terminalization runs
    // before that broadcast — so the verdict is guaranteed buffered before
    // delegate_task creates the edge.
    const namespaced = `remote::${peer.nodeId}::w-race`;
    const seen: string[] = [];
    const unsubscribe = subscribeLiveEvents((ev: LiveEventEnvelope) => {
      if (ev.type === "thread.event" && ev.thread_id === namespaced) seen.push("event");
      if (ev.type === "thread.updated" && ev.thread_id === namespaced) seen.push("update");
    });
    peer.emit({
      id: 11,
      type: "thread.event",
      thread_id: "w-race",
      payload: {
        event: {
          seq: 1,
          thread_id: "w-race",
          run_id: 9,
          type: "status",
          payload: { status: "completed", result: "race-done-summary" },
          created_at: new Date().toISOString(),
        },
      },
    });
    await until(() => seen.includes("event"), 20_000);
    // The text-less `turn_finished` echo that follows every result frame must
    // NOT overwrite the richer buffered verdict (first writer wins).
    peer.emit({
      id: 12,
      type: "thread.updated",
      thread_id: "w-race",
      payload: {
        action: "turn_finished",
        state: "completed",
        thread: mkScriptedThread("race", "w-race", {
          state: "idle",
          active_turn_id: null,
          updated_at: new Date().toISOString(),
        }),
      },
    });
    await until(() => seen.includes("update"), 20_000);
    unsubscribe();

    peer.setCreateResponse(
      mkScriptedThread("race", "w-race", { state: "idle", active_turn_id: null }),
    );
    const mcp = await connectMcpClient(node.base, "mcp-race-orch", workA);
    mcpClient = mcp.client;
    mcpTransport = mcp.transport;
    const del = parseMcpToolJson<{ thread_id: string; message_id: number }>(
      await mcpClient.callTool({
        name: "delegate_task",
        arguments: {
          runtime: "claude",
          cwd: workA,
          brief: "audit before the edge existed",
          mode: "read_only",
          name: "Race-Worker",
          remote_node_id: peer.nodeId,
        },
      }),
    );
    assert.equal(del.thread_id, namespaced);

    const settled = await until(async () => {
      const m = await node.messageById(del.message_id);
      return m?.status === "replied" ? m : null;
    });
    assert.equal(
      settled.reply,
      "race-done-summary",
      "the buffered verdict's summary is applied to the freshly created edge",
    );
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (mcpTransport) await mcpTransport.close().catch(() => {});
    await node.close();
    await peer.close();
    for (const dir of [dataA, workA]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }
  }
});

test("transient disconnect never settles a running remote worker; snapshot reconciliation heals missed completions (#622)", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  const prevIdleMs = process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  // Keep the premature-settle guard real but short: the heal assert must come
  // from snapshot state, not from a trivially-passed age check.
  process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS = "300";
  const peer = await startScriptedPeer("heal-node-id", "heal");
  const dataA = mkdtempSync(join(tmpdir(), "conflux-rdel-heal-a-"));
  const workA = mkdtempSync(join(tmpdir(), "conflux-rdel-heal-w-"));
  const node = await startAggregatorNode(dataA, peer.base);

  let mcpClient: Client | null = null;
  let mcpTransport: StreamableHTTPClientTransport | null = null;
  try {
    peer.setSnapshot([mkScriptedThread("heal", "s0", { state: "idle", active_turn_id: null })], 10);
    await until(() => node.nodeConnected(peer.nodeId), 20_000);

    peer.setCreateResponse(mkScriptedThread("heal", "w-live"));
    const mcp = await connectMcpClient(node.base, "mcp-heal-orch", workA);
    mcpClient = mcp.client;
    mcpTransport = mcp.transport;
    const del = parseMcpToolJson<{ thread_id: string; message_id: number }>(
      await mcpClient.callTool({
        name: "delegate_task",
        arguments: {
          runtime: "claude",
          cwd: workA,
          brief: "long remote audit",
          mode: "read_only",
          name: "Heal-Worker",
          remote_node_id: peer.nodeId,
        },
      }),
    );
    const pending = await node.messageById(del.message_id);
    assert.equal(pending?.status, "pending");

    // Dark window: the SSE stream dies and the peer stays unreachable. The
    // worker is still running on the remote node — a transient drop alone
    // must not settle its edge, no matter how old the edge grows.
    await peer.goDark();
    await until(async () => !(await node.nodeConnected(peer.nodeId)), 20_000);
    await new Promise((r) => setTimeout(r, 700));
    const stillPending = await node.messageById(del.message_id);
    assert.equal(
      stillPending?.status,
      "pending",
      "transient disconnect must not prematurely settle a running remote worker",
    );

    // The worker finished while we were away (its completion events were
    // never delivered); the next authoritative snapshot shows it idle. The
    // reconnect install reconciles the aged pending edge to replied.
    peer.setSnapshot(
      [
        mkScriptedThread("heal", "s0", { state: "idle", active_turn_id: null }),
        mkScriptedThread("heal", "w-live", { state: "idle", active_turn_id: null }),
      ],
      20,
    );
    await peer.relight();
    await until(() => node.nodeConnected(peer.nodeId), 20_000);
    const healed = await until(async () => {
      const m = await node.messageById(del.message_id);
      return m?.status === "replied" ? m : null;
    });
    assert.ok(healed.replied_at, "snapshot reconciliation stamps replied_at");
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (mcpTransport) await mcpTransport.close().catch(() => {});
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    if (prevIdleMs === undefined) delete process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS;
    else process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS = prevIdleMs;
    await node.close();
    await peer.close();
    for (const dir of [dataA, workA]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }
  }
});

test("snapshot reconciliation cancels edges whose remote worker vanished while disconnected (#622)", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  const peer = await startScriptedPeer("vanish-node-id", "vanish");
  const dataA = mkdtempSync(join(tmpdir(), "conflux-rdel-vanish-a-"));
  const workA = mkdtempSync(join(tmpdir(), "conflux-rdel-vanish-w-"));
  const node = await startAggregatorNode(dataA, peer.base);

  let mcpClient: Client | null = null;
  let mcpTransport: StreamableHTTPClientTransport | null = null;
  try {
    peer.setSnapshot([mkScriptedThread("vanish", "s0", { state: "idle", active_turn_id: null })], 10);
    await until(() => node.nodeConnected(peer.nodeId), 20_000);

    peer.setCreateResponse(mkScriptedThread("vanish", "w-gone"));
    const mcp = await connectMcpClient(node.base, "mcp-vanish-orch", workA);
    mcpClient = mcp.client;
    mcpTransport = mcp.transport;
    const del = parseMcpToolJson<{ thread_id: string; message_id: number }>(
      await mcpClient.callTool({
        name: "delegate_task",
        arguments: {
          runtime: "claude",
          cwd: workA,
          brief: "audit until the node disappears",
          mode: "read_only",
          name: "Vanish-Worker",
          remote_node_id: peer.nodeId,
        },
      }),
    );
    const pending = await node.messageById(del.message_id);
    assert.equal(pending?.status, "pending");

    // Dark window, then the peer returns WITHOUT the worker (deleted or
    // stopped while away): the reconnect snapshot drops it entirely.
    await peer.goDark();
    await until(async () => !(await node.nodeConnected(peer.nodeId)), 20_000);
    await new Promise((r) => setTimeout(r, 500));
    peer.setSnapshot([mkScriptedThread("vanish", "s0", { state: "idle", active_turn_id: null })], 20);
    await peer.relight();
    await until(() => node.nodeConnected(peer.nodeId), 20_000);

    const cancelled = await until(async () => {
      const m = await node.messageById(del.message_id);
      return m?.status === "cancelled" ? m : null;
    });
    assert.equal(cancelled.reply, "远程委派任务已取消");
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (mcpTransport) await mcpTransport.close().catch(() => {});
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    await node.close();
    await peer.close();
    for (const dir of [dataA, workA]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }
  }
});

test("stale started upserts never settle a fresh delegation; codex-style completions keep the streamed summary (#622)", async () => {
  resetLiveEventBusForTest();
  const peer = await startScriptedPeer("stale-node-id", "stale");
  const dataA = mkdtempSync(join(tmpdir(), "conflux-rdel-stale-a-"));
  const workA = mkdtempSync(join(tmpdir(), "conflux-rdel-stale-w-"));
  const node = await startAggregatorNode(dataA, peer.base);

  let mcpClient: Client | null = null;
  let mcpTransport: StreamableHTTPClientTransport | null = null;
  try {
    peer.setSnapshot([mkScriptedThread("stale", "s0", { state: "idle", active_turn_id: null })], 10);
    await until(() => node.nodeConnected(peer.nodeId), 20_000);

    // The create response reflects a mid-turn worker (running, active turn,
    // updated_at T2) — exactly what the real HTTP round trip caches.
    const freshTs = new Date(Date.now() + 5_000).toISOString();
    const staleTs = new Date(Date.now() - 5_000).toISOString();
    peer.setCreateResponse(
      mkScriptedThread("stale", "w-guard", { active_turn_id: "turn-1", updated_at: freshTs }),
    );
    const mcp = await connectMcpClient(node.base, "mcp-stale-orch", workA);
    mcpClient = mcp.client;
    mcpTransport = mcp.transport;
    const del = parseMcpToolJson<{ thread_id: string; message_id: number }>(
      await mcpClient.callTool({
        name: "delegate_task",
        arguments: {
          runtime: "claude",
          cwd: workA,
          brief: "audit with a stale started frame in flight",
          mode: "read_only",
          name: "Stale-Worker",
          remote_node_id: peer.nodeId,
        },
      }),
    );
    const namespaced = `remote::${peer.nodeId}::w-guard`;
    const pending = await node.messageById(del.message_id);
    assert.equal(pending?.status, "pending");

    // A delayed `started` upsert (idle, no active turn, OLDER updated_at than
    // the cached running row) lands after the create response: it must not be
    // read as a running-to-idle transition. Wait for its local broadcast so
    // the pending assertion below is deterministic.
    const seenUpdates: string[] = [];
    const unsubscribe = subscribeLiveEvents((ev: LiveEventEnvelope) => {
      if (ev.type === "thread.updated" && ev.thread_id === namespaced) {
        seenUpdates.push(String((ev.payload as Record<string, unknown>).action));
      }
    });
    try {
      peer.emit({
        id: 15,
        type: "thread.updated",
        thread_id: "w-guard",
        payload: {
          action: "started",
          thread: mkScriptedThread("stale", "w-guard", {
            state: "idle",
            active_turn_id: null,
            updated_at: staleTs,
          }),
        },
      });
      await until(() => seenUpdates.includes("remote_updated"), 20_000);
      const stillPending = await node.messageById(del.message_id);
      assert.equal(
        stillPending?.status,
        "pending",
        "a stale started frame must not settle a fresh delegation edge",
      );

      // Codex-style completion: the worker's summary travels as a preceding
      // `text` thread event; the terminal frame itself carries none.
      peer.emit({
        id: 16,
        type: "thread.event",
        thread_id: "w-guard",
        payload: {
          event: {
            seq: 2,
            thread_id: "w-guard",
            run_id: 7,
            type: "text",
            payload: { text: "codex-final-summary" },
            created_at: new Date().toISOString(),
          },
        },
      });
      peer.emit({
        id: 17,
        type: "thread.event",
        thread_id: "w-guard",
        payload: {
          event: {
            seq: 3,
            thread_id: "w-guard",
            run_id: 7,
            type: "status",
            payload: { phase: "turn_completed", turnStatus: "completed" },
            created_at: new Date().toISOString(),
          },
        },
      });
      const settled = await until(async () => {
        const m = await node.messageById(del.message_id);
        return m?.status === "replied" ? m : null;
      });
      assert.equal(
        settled.reply,
        "codex-final-summary",
        "the worker's streamed summary becomes the delegation reply",
      );
    } finally {
      unsubscribe();
    }
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (mcpTransport) await mcpTransport.close().catch(() => {});
    await node.close();
    await peer.close();
    for (const dir of [dataA, workA]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }
  }
});

test("explicit terminal actions settle edges; stale frames and the fresh-idle window never do (#622)", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  const prevIdleMs = process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  // A generous settle window so the reconnect flap below installs its
  // snapshot well INSIDE the fresh-worker grace period.
  process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS = "5000";
  const peer = await startScriptedPeer("actions-node-id", "actions");
  const dataA = mkdtempSync(join(tmpdir(), "conflux-rdel-actions-a-"));
  const workA = mkdtempSync(join(tmpdir(), "conflux-rdel-actions-w-"));
  const node = await startAggregatorNode(dataA, peer.base);

  let mcpClient: Client | null = null;
  let mcpTransport: StreamableHTTPClientTransport | null = null;
  let frameSeq = 11;
  const nextSeq = (): number => frameSeq++;
  try {
    peer.setSnapshot([mkScriptedThread("actions", "s0", { state: "idle", active_turn_id: null })], 10);
    await until(() => node.nodeConnected(peer.nodeId), 20_000);

    const mcp = await connectMcpClient(node.base, "mcp-actions-orch", workA);
    mcpClient = mcp.client;
    mcpTransport = mcp.transport;
    // Each delegation gets a fresh worker whose create response reflects a
    // mid-turn row (running + active turn + a future updated_at).
    const delegateFresh = async (workerId: string) => {
      peer.setCreateResponse(
        mkScriptedThread("actions", workerId, {
          active_turn_id: `turn-${workerId}`,
          updated_at: new Date(Date.now() + 30_000).toISOString(),
        }),
      );
      return parseMcpToolJson<{ thread_id: string; message_id: number }>(
        await mcpClient!.callTool({
          name: "delegate_task",
          arguments: {
            runtime: "claude",
            cwd: workA,
            brief: `audit as ${workerId}`,
            mode: "read_only",
            name: workerId,
            remote_node_id: peer.nodeId,
          },
        }),
      );
    };
    const statusOf = async (id: number) => (await node.messageById(id))?.status;

    // 1. An explicit `stopped` upsert cancels even though the payload's
    //    liveness flag (live=false) routes the frame into the removal path.
    const dStopped = await delegateFresh("w-stopped");
    assert.equal(await statusOf(dStopped.message_id), "pending");
    peer.emit({
      id: nextSeq(),
      type: "thread.updated",
      thread_id: "w-stopped",
      payload: {
        action: "stopped",
        state: "stopped",
        thread: mkScriptedThread("actions", "w-stopped", {
          state: "stopped",
          active_turn_id: null,
          live: false,
          updated_at: new Date(Date.now() + 60_000).toISOString(),
        }),
      },
    });
    await until(async () => (await statusOf(dStopped.message_id)) === "cancelled");
    assert.equal(
      (await node.messageById(dStopped.message_id))?.reply,
      "远程委派任务已取消",
    );

    // 2. A generic running→error upsert (no explicit action, strictly newer
    //    updated_at, active turn cleared) settles as a failure.
    const dError = await delegateFresh("w-error");
    peer.emit({
      id: nextSeq(),
      type: "thread.updated",
      thread_id: "w-error",
      payload: {
        action: "heartbeat",
        thread: mkScriptedThread("actions", "w-error", {
          state: "error",
          active_turn_id: null,
          updated_at: new Date(Date.now() + 90_000).toISOString(),
        }),
      },
    });
    await until(async () => (await statusOf(dError.message_id)) === "replied");
    assert.equal(
      (await node.messageById(dError.message_id))?.reply,
      "远程委派任务失败：未知错误",
      "the generic error transition lands the failure fallback text",
    );

    // 3. `delegation_cancelled` carries only ids: a stale-seq copy settles
    //    nothing, a fresh one cancels.
    const dCancelled = await delegateFresh("w-cancel");
    peer.emit({
      id: 9,
      type: "thread.updated",
      thread_id: "w-cancel",
      payload: { action: "delegation_cancelled", thread_id: "w-cancel", run_id: 4 },
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(
      await statusOf(dCancelled.message_id),
      "pending",
      "a delegation_cancelled frame older than the installed snapshot settles nothing",
    );
    peer.emit({
      id: nextSeq(),
      type: "thread.updated",
      thread_id: "w-cancel",
      payload: { action: "delegation_cancelled", thread_id: "w-cancel", run_id: 4 },
    });
    await until(async () => (await statusOf(dCancelled.message_id)) === "cancelled");

    // 4. `dismissed` and an archived object payload cancel as hard removals.
    const dDismissed = await delegateFresh("w-dismiss");
    peer.emit({
      id: nextSeq(),
      type: "thread.updated",
      thread_id: "w-dismiss",
      payload: { action: "dismissed", thread_id: "w-dismiss" },
    });
    await until(async () => (await statusOf(dDismissed.message_id)) === "cancelled");

    const dArchived = await delegateFresh("w-archived");
    peer.emit({
      id: nextSeq(),
      type: "thread.updated",
      thread_id: "w-archived",
      payload: {
        action: "heartbeat",
        // updated_at stays older than the cached create-response row, so the
        // generic transition cannot fire — the settle must come from the
        // archived-object removal branch itself.
        thread: mkScriptedThread("actions", "w-archived", {
          archived: true,
          state: "idle",
          active_turn_id: null,
          live: false,
          updated_at: new Date().toISOString(),
        }),
      },
    });
    await until(async () => (await statusOf(dArchived.message_id)) === "cancelled");

    // 5. Seq anchor: after a reconnect installs a newer snapshot, a
    //    turn_finished frame at/below the anchor is skipped, one above it
    //    settles.
    const dAnchor = await delegateFresh("w-anchor");
    const anchorSnapshot = [
      mkScriptedThread("actions", "s0", { state: "idle", active_turn_id: null }),
      mkScriptedThread("actions", "w-anchor", {
        active_turn_id: "turn-w-anchor",
        updated_at: new Date(Date.now() + 30_000).toISOString(),
      }),
    ];
    await peer.goDark();
    await until(async () => !(await node.nodeConnected(peer.nodeId)), 20_000);
    await new Promise((r) => setTimeout(r, 300));
    peer.setSnapshot(anchorSnapshot, 30);
    await peer.relight();
    await until(() => node.nodeConnected(peer.nodeId), 20_000);
    peer.emit({
      id: 20,
      type: "thread.updated",
      thread_id: "w-anchor",
      payload: {
        action: "turn_finished",
        state: "completed",
        thread: mkScriptedThread("actions", "w-anchor", {
          state: "idle",
          active_turn_id: null,
        }),
      },
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(
      await statusOf(dAnchor.message_id),
      "pending",
      "a terminal upsert older than the installed snapshot must not settle",
    );
    peer.emit({
      id: 31,
      type: "thread.updated",
      thread_id: "w-anchor",
      payload: {
        action: "turn_finished",
        state: "completed",
        thread: mkScriptedThread("actions", "w-anchor", {
          state: "idle",
          active_turn_id: null,
        }),
      },
    });
    await until(async () => (await statusOf(dAnchor.message_id)) === "replied");

    // 6. Fresh-idle protection: a snapshot install landing well inside the
    //    settle window must leave a brand-new delegation pending even though
    //    the snapshot shows its worker idle.
    const dFresh = await delegateFresh("w-fresh");
    const freshSnapshot = [
      mkScriptedThread("actions", "s0", { state: "idle", active_turn_id: null }),
      mkScriptedThread("actions", "w-fresh", { state: "idle", active_turn_id: null }),
    ];
    await peer.goDark();
    await until(async () => !(await node.nodeConnected(peer.nodeId)), 20_000);
    await new Promise((r) => setTimeout(r, 300));
    peer.setSnapshot(freshSnapshot, 40);
    await peer.relight();
    await until(() => node.nodeConnected(peer.nodeId), 20_000);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(
      await statusOf(dFresh.message_id),
      "pending",
      "an idle snapshot inside the fresh-worker grace window settles nothing",
    );
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (mcpTransport) await mcpTransport.close().catch(() => {});
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    if (prevIdleMs === undefined) delete process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS;
    else process.env.CONFLUX_FEDERATION_DELEGATION_IDLE_MS = prevIdleMs;
    await node.close();
    await peer.close();
    for (const dir of [dataA, workA]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }
  }
});
