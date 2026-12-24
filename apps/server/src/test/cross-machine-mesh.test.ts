import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  WEB_CONSOLE_ID,
  type AgentThread,
  type Graph,
  type Message,
} from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { openDb, stopWalCheckpoint } from "../core/db.js";
import { heartbeatThread, insertThread } from "../core/threads/store.js";
import { buildGraph } from "../core/graph.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));
const ACP_SHIM = fileURLToPath(new URL("./managed-acp-shim.cjs", import.meta.url));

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

async function until<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw lastErr ?? new Error("Timed out waiting for condition");
}

function parseMcpToolJson<T>(res: unknown): T {
  const content = (res as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text) as T;
}

test("buildGraph filters stale finished edges while retaining active and recent edges", () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-graph-fresh-"));
  const dbPath = join(dir, "conflux-v2.db");
  const db = openDb({ dbPath, dataDir: dir, scope: "project", cwd: dir });
  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const staleIso = new Date(nowMs - 2 * 60 * 60_000).toISOString();
    const recentIso = new Date(nowMs - 5 * 60_000).toISOString();

    insertThread(db, {
      id: "t-a",
      name: "Agent A",
      runtime: "claude",
      kind: "external",
      workdir: dir,
      host: "local",
      state: "idle",
      last_seen_at: nowIso,
    });
    insertThread(db, {
      id: "t-b",
      name: "Agent B",
      runtime: "claude",
      kind: "external",
      workdir: dir,
      host: "local",
      state: "idle",
      last_seen_at: nowIso,
    });
    insertThread(db, {
      id: "t-c",
      name: "Agent C",
      runtime: "claude",
      kind: "external",
      workdir: dir,
      host: "local",
      state: "idle",
      last_seen_at: nowIso,
    });
    insertThread(db, {
      id: "t-d",
      name: "Agent D",
      runtime: "claude",
      kind: "external",
      workdir: dir,
      host: "local",
      state: "idle",
      last_seen_at: nowIso,
    });
    for (const id of ["t-a", "t-b", "t-c", "t-d"]) heartbeatThread(db, id);

    // Edge 1: stale & replied (2h old) -> hidden by default
    db.prepare(`INSERT INTO edges (from_thread, to_thread, weight, last_interact_at) VALUES (?, ?, 1, ?)`).run(
      "t-a",
      "t-b",
      staleIso,
    );
    const m1 = db
      .prepare(
        `INSERT INTO messages (edge_id, from_thread, to_thread, question, reply, status, created_at, replied_at)
         VALUES (1, 't-a', 't-b', 'old q', 'old a', 'replied', ?, ?)`,
      )
      .run(staleIso, staleIso).lastInsertRowid;
    db.prepare(`UPDATE edges SET last_message_id = ? WHERE from_thread = 't-a' AND to_thread = 't-b'`).run(m1);

    // Edge 2: recent & replied (5m old) -> visible
    db.prepare(`INSERT INTO edges (from_thread, to_thread, weight, last_interact_at) VALUES (?, ?, 1, ?)`).run(
      "t-a",
      "t-c",
      recentIso,
    );
    const m2 = db
      .prepare(
        `INSERT INTO messages (edge_id, from_thread, to_thread, question, reply, status, created_at, replied_at)
         VALUES (2, 't-a', 't-c', 'recent q', 'recent a', 'replied', ?, ?)`,
      )
      .run(recentIso, recentIso).lastInsertRowid;
    db.prepare(`UPDATE edges SET last_message_id = ? WHERE from_thread = 't-a' AND to_thread = 't-c'`).run(m2);

    // Edge 3: old timestamp (2h old) BUT still active ('pending') -> MUST stay visible
    db.prepare(`INSERT INTO edges (from_thread, to_thread, weight, last_interact_at) VALUES (?, ?, 1, ?)`).run(
      "t-a",
      "t-d",
      staleIso,
    );
    const m3 = db
      .prepare(
        `INSERT INTO messages (edge_id, from_thread, to_thread, question, status, created_at)
         VALUES (3, 't-a', 't-d', 'still pending', 'pending', ?)`,
      )
      .run(staleIso).lastInsertRowid;
    db.prepare(`UPDATE edges SET last_message_id = ? WHERE from_thread = 't-a' AND to_thread = 't-d'`).run(m3);

    const defaultGraph = buildGraph(db, { nowMs, threadManager: null });
    assert.deepEqual(
      defaultGraph.edges.map((e) => `${e.from}->${e.to}`).sort(),
      ["t-a->t-c", "t-a->t-d"],
      "default graph must hide stale finished edges while keeping recent and active edges",
    );

    const allEdgesGraph = buildGraph(db, { nowMs, includeStaleEdges: true, threadManager: null });
    assert.deepEqual(
      allEdgesGraph.edges.map((e) => `${e.from}->${e.to}`).sort(),
      ["t-a->t-b", "t-a->t-c", "t-a->t-d"],
      "includeStaleEdges=true must return stale edges too",
    );
  } finally {
    stopWalCheckpoint(db);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-machine mesh call mirroring, reply sync, remote approve/hangup, MCP peers/ask/delegate, and graph edges", async () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-cross-mesh-"));
  const dataA = join(root, "data-a");
  const dataB = join(root, "data-b");
  const workA = join(root, "work-a");
  const workB = join(root, "work-b");
  mkdirSync(dataA, { recursive: true });
  mkdirSync(dataB, { recursive: true });
  mkdirSync(workA, { recursive: true });
  mkdirSync(workB, { recursive: true });

  const secret = "cross-mesh-secret-544";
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

  const headers = { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID };
  let serverBClosed = false;
  let mcpClient: Client | null = null;
  let mcpTransport: StreamableHTTPClientTransport | null = null;

  try {
    // Wait for federation attach.
    const nodeB = await until(async () => {
      const r = await fetch(`${baseA}/federation/nodes`);
      const body = (await r.json()) as {
        nodes: Array<{ node_id: string; connected: boolean; hostname: string }>;
      };
      return body.nodes.find((n) => n.connected);
    });
    assert.ok(nodeB.node_id);

    // Disable pair cooldown on Server A & B so rapid sequential test calls don't hit 429.
    for (const base of [baseA, baseB]) {
      const setRes = await fetch(`${base}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ pair_cooldown_ms: 0 }),
      });
      assert.equal(setRes.status, 200);
    }

    // Create a local managed thread on Server A and a remote managed thread on Server B.
    const resA = await fetch(`${baseA}/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runtime: "claude", workdir: workA, name: "Local-Lead" }),
    });
    assert.equal(resA.status, 201);
    const localThread = ((await resA.json()) as { thread: AgentThread }).thread;

    const resB = await fetch(`${baseB}/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runtime: "claude", workdir: workB, name: "Remote-Mac-Worker" }),
    });
    assert.equal(resB.status, 201);
    const rawRemoteThread = ((await resB.json()) as { thread: AgentThread }).thread;
    const remoteNamespacedId = `remote::${nodeB.node_id}::${rawRemoteThread.id}`;

    // Wait for Server A's /graph to include the live remote node.
    await until(async () => {
      const g = (await (await fetch(`${baseA}/graph`)).json()) as Graph;
      return g.nodes.find((n) => n.id === remoteNamespacedId);
    });

    // 1. Send a cross-machine mesh call from Local-Lead -> Remote-Mac-Worker via POST /mesh/calls.
    const callRes = await fetch(`${baseA}/mesh/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from_thread: localThread.id,
        to_thread: remoteNamespacedId,
        question: "check remote schema",
        context: "diff --git a/schema.ts b/schema.ts",
      }),
    });
    assert.equal(callRes.status, 201);
    const callBody = (await callRes.json()) as { message: Message; delivered: boolean };
    assert.equal(callBody.message.from_session, localThread.id);
    assert.equal(callBody.message.to_session, remoteNamespacedId);
    assert.equal(callBody.message.to_name, "Remote-Mac-Worker");
    assert.equal(callBody.message.remote_node_id, nodeB.node_id);
    assert.ok(typeof callBody.message.remote_message_id === "number");

    // 2. Verify /graph on Server A exposes the directed cross-machine edge immediately.
    const graphAfterCall = (await (await fetch(`${baseA}/graph`)).json()) as Graph;
    const crossEdge = graphAfterCall.edges.find(
      (e) => e.from === localThread.id && e.to === remoteNamespacedId,
    );
    assert.ok(crossEdge, "Server A /graph must include cross-machine edge local -> remote::...");

    // 3. Wait for managed-claude-shim on Server B to complete the turn and stream the reply back via SSE.
    const syncedReply = await until(async () => {
      const r = await fetch(`${baseA}/mesh/calls?status=all`);
      const body = (await r.json()) as { calls: Message[] };
      const match = body.calls.find((c) => c.id === callBody.message.id);
      return match?.status === "replied" ? match : null;
    });
    assert.equal(syncedReply.status, "replied");
    assert.ok(syncedReply.reply && syncedReply.reply.length > 0);

    // 4. Test remote call-mode toggle -> 'ask', approve from Server A, and sync reply.
    const askModeRes = await fetch(
      `${baseA}/threads/${encodeURIComponent(remoteNamespacedId)}/call-mode`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ incoming_call_mode: "ask" }),
      },
    );
    assert.equal(askModeRes.status, 200);

    const pendingCallRes = await fetch(`${baseA}/mesh/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from_thread: localThread.id,
        to_thread: remoteNamespacedId,
        question: "needs approval across machines",
      }),
    });
    assert.equal(pendingCallRes.status, 201);
    const pendingCall = ((await pendingCallRes.json()) as { message: Message }).message;
    assert.equal(pendingCall.status, "awaiting_approval");

    const approveRes = await fetch(`${baseA}/mesh/calls/${pendingCall.id}/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(approveRes.status, 200);

    const approvedReply = await until(async () => {
      const r = await fetch(`${baseA}/mesh/calls?status=all`);
      const body = (await r.json()) as { calls: Message[] };
      const match = body.calls.find((c) => c.id === pendingCall.id);
      return match?.status === "replied" ? match : null;
    });
    assert.equal(approvedReply.status, "replied");

    // 5. Test remote hangup from Server A cancels on BOTH Server A and Server B.
    const hangupCallRes = await fetch(`${baseA}/mesh/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from_thread: localThread.id,
        to_thread: remoteNamespacedId,
        question: "call to cancel",
      }),
    });
    assert.equal(hangupCallRes.status, 201);
    const toHangup = ((await hangupCallRes.json()) as { message: Message }).message;
    assert.equal(toHangup.status, "awaiting_approval");

    const hangupRes = await fetch(`${baseA}/mesh/calls/${toHangup.id}/hangup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "不再需要" }),
    });
    assert.equal(hangupRes.status, 200);
    const hungUpBody = (await hangupRes.json()) as { message: Message };
    assert.equal(hungUpBody.message.status, "cancelled");

    // Confirm Server B's copy is also cancelled.
    const remoteCallsB = (await (await fetch(`${baseB}/mesh/calls?status=all`)).json()) as {
      calls: Message[];
    };
    const remoteCopy = remoteCallsB.calls.find((c) => c.id === toHangup.remote_message_id);
    assert.equal(remoteCopy?.status, "cancelled");

    // 6. Test DND rejection.
    const dndRes = await fetch(
      `${baseA}/threads/${encodeURIComponent(remoteNamespacedId)}/call-mode`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ incoming_call_mode: "dnd" }),
      },
    );
    assert.equal(dndRes.status, 200);
    // Wait briefly so thread.updated propagates dnd mode to aggregator cache too.
    await new Promise((r) => setTimeout(r, 150));

    const dndCallRes = await fetch(`${baseA}/mesh/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from_thread: localThread.id,
        to_thread: remoteNamespacedId,
        question: "blocked by dnd",
      }),
    });
    assert.equal(dndCallRes.status, 403);

    // Restore remoteB to auto mode for MCP tests.
    await fetch(`${baseA}/threads/${encodeURIComponent(remoteNamespacedId)}/call-mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ incoming_call_mode: "auto" }),
    });
    await new Promise((r) => setTimeout(r, 150));

    // 7. MCP over Streamable HTTP on Server A: list_peers, ask_peer(wait_seconds), delegate_task(remote_node_id).
    mcpTransport = new StreamableHTTPClientTransport(new URL(`${baseA}/mcp`), {
      requestInit: {
        headers: {
          "x-conflux-session-id": "mcp-caller-a",
          "x-conflux-name": "MCP-Orchestrator",
          "x-conflux-cwd": workA,
        },
      },
    });
    mcpClient = new Client({ name: "cross-mesh-test", version: "1.0.0" });
    await mcpClient.connect(mcpTransport);

    const peersRes = await mcpClient.callTool({ name: "list_peers", arguments: {} });
    const peersJson = parseMcpToolJson<{
      peers: Array<{ id: string; name: string; remote_node_id: string | null; live: boolean }>;
    }>(peersRes);
    const remotePeerEntry = peersJson.peers.find((p) => p.id === remoteNamespacedId);
    assert.ok(remotePeerEntry, "MCP list_peers must include live remote federated peer");
    assert.equal(remotePeerEntry.remote_node_id, nodeB.node_id);
    assert.equal(remotePeerEntry.live, true);

    // ask_peer targeting remote peer by its unique name with synchronous wait_seconds!
    const askMcpRes = await mcpClient.callTool({
      name: "ask_peer",
      arguments: {
        to: "Remote-Mac-Worker",
        question: "hello via mcp cross-machine",
        wait_seconds: 10,
      },
    });
    const askMcpJson = parseMcpToolJson<{
      message: Message;
      reply: string | null;
      timed_out: boolean;
    }>(askMcpRes);
    assert.equal(askMcpJson.timed_out, false, "MCP ask_peer should wake up synchronously on remote reply");
    assert.equal(askMcpJson.message.status, "replied");
    assert.ok(askMcpJson.reply && askMcpJson.reply.length > 0);

    // delegate_task with remote_node_id spawns a remote delegated worker and links an edge on /graph.
    const delMcpRes = await mcpClient.callTool({
      name: "delegate_task",
      arguments: {
        runtime: "claude",
        cwd: workB,
        brief: "audit remote service",
        mode: "read_only",
        name: "Remote-Delegated-Auditor",
        remote_node_id: nodeB.node_id,
      },
    });
    const delMcpJson = parseMcpToolJson<{
      thread_id: string;
      remote_node_id: string;
      message_id: number;
    }>(delMcpRes);
    assert.ok(delMcpJson.thread_id.startsWith(`remote::${nodeB.node_id}::`));
    assert.equal(delMcpJson.remote_node_id, nodeB.node_id);

    const graphWithDel = await until(async () => {
      const g = (await (await fetch(`${baseA}/graph`)).json()) as Graph;
      return g.edges.find((e) => e.from === "mcp-caller-a" && e.to === delMcpJson.thread_id)
        ? g
        : null;
    });
    assert.ok(
      graphWithDel.nodes.some((n) => n.id === delMcpJson.thread_id),
      "/graph must display remote delegated worker node and edge",
    );

    // 8. Shut down Server B -> remote nodes & edges disappear from /graph, new calls fail fast with 503.
    await serverB.close();
    serverBClosed = true;

    await until(async () => {
      const g = (await (await fetch(`${baseA}/graph`)).json()) as Graph;
      return !g.nodes.some((n) => n.id === remoteNamespacedId);
    });

    const offlineCallRes = await fetch(`${baseA}/mesh/calls`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from_thread: localThread.id,
        to_thread: remoteNamespacedId,
        question: "should fail when remote offline",
      }),
    });
    assert.equal(offlineCallRes.status, 503);
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
    if (mcpTransport) await mcpTransport.close().catch(() => {});
    await serverA.close();
    if (!serverBClosed) await serverB.close();
    rmSync(root, { recursive: true, force: true });
  }
});
