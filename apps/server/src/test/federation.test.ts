import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentThread } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { resetLiveEventBusForTest } from "../core/event-bus.js";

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

function touch(path: string, atMs = Date.now()): void {
  const t = new Date(atMs);
  utimesSync(path, t, t);
}

async function until(desc: string, fn: () => Promise<boolean> | boolean, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for: ${desc}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/**
 * Two isolated Conflux instances in one process simulate a two-machine
 * federation: node B exposes a locally discovered (locked) Claude session,
 * node A aggregates it over the federation protocol.
 *
 * A keeps its own discovery OFF so the shared in-process event bus only ever
 * carries B-side local events — mirroring the production one-process-per-node
 * boundary and proving no second-hand re-broadcast loops.
 */
test("federation: auto discovery, remote aggregation, transcript proxy, lock sync, protective disconnect, 409 takeover", async () => {
  resetLiveEventBusForTest();
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-a-"));
  const dataB = mkdtempSync(join(tmpdir(), "cfx-fed-b-"));
  const claudeHome = mkdtempSync(join(tmpdir(), "cfx-fed-claude-"));
  mkdirSync(join(claudeHome, "projects", "C--repo"), { recursive: true });
  mkdirSync(join(claudeHome, "sessions"), { recursive: true });

  const sessionId = "sess-fed-7777";
  const repoDir = mkdtempSync(join(tmpdir(), "cfx-fed-repo-"));
  const transcriptPath = join(claudeHome, "projects", "C--repo", `${sessionId}.jsonl`);
  const userLine = `${JSON.stringify({
    type: "user",
    message: { content: "远程节点上的任务" },
    timestamp: new Date().toISOString(),
  })}\n`;
  const closedLine = `${JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "远程任务完成。" }], stop_reason: "end_turn" },
    timestamp: new Date().toISOString(),
  })}\n`;
  writeFileSync(transcriptPath, closedLine + userLine, "utf8");
  writeFileSync(
    join(claudeHome, "sessions", `${sessionId}.json`),
    JSON.stringify({ pid: process.pid, sessionId, cwd: repoDir }),
    "utf8",
  );
  touch(transcriptPath);

  const portA = await getFreePort();
  const portB = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;

  // Node B: discovery on (fixture homes), federation serving (no aggregator).
  const appB = await startHttpServer({
    host: "127.0.0.1",
    port: portB,
    overrideDataDir: dataB,
    discoveryOptions: {
      enabled: true,
      claudeHome,
      codexHome: join(claudeHome, "codex-empty"),
      agyHomes: [],
    },
  });
  const discoveryB = (
    appB as unknown as { confluxDiscovery: { scanOnce(): Promise<void> } }
  ).confluxDiscovery;
  await discoveryB.scanOnce();

  // Node A: aggregation on, pointed at B via an injected manual peer.
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 300,
      manualPeers: [baseB],
      useTailscaleDetector: false,
    },
  });

  const listThreadsOn = async (base: string): Promise<AgentThread[]> =>
    ((await (await fetch(`${base}/threads`)).json()) as { threads: AgentThread[] }).threads;

  try {
    // 1. B's own federation identity is stable and local-only.
    const info = (await (await fetch(`${baseB}/api/federation/info`)).json()) as {
      node_id: string;
      active_threads: number;
    };
    assert.ok(info.node_id);

    // 2. A auto-discovers B and aggregates the remote session under a
    //    conflict-free remote:: id, carrying the live lock.
    let remote: AgentThread | undefined;
    await until("remote thread aggregated on A", async () => {
      const ts = await listThreadsOn(baseA);
      remote = ts.find((t) => t.id.startsWith("remote::"));
      return Boolean(remote);
    });
    assert.ok(remote);
    assert.equal(remote!.runtime, "claude");
    assert.equal(remote!.external_session_id, sessionId);
    assert.equal(remote!.remote_node_id, info.node_id);
    assert.equal(remote!.lock?.locked, true, "remote running session locks A's workbench");
    assert.equal(remote!.transcript_available, true);

    // 3. No re-broadcast loop: B's federation list stays local-only even while
    //    A is aggregating it.
    const fedThreadsB = (
      (await (await fetch(`${baseB}/api/federation/threads`)).json()) as { threads: AgentThread[] }
    ).threads;
    assert.equal(
      fedThreadsB.filter((t) => t.id.startsWith("remote::")).length,
      0,
      "aggregated remote threads must never be re-broadcast",
    );

    // 4. Transcript proxying through A reaches B's fixture content.
    const transcript = (await (
      await fetch(`${baseA}/threads/${remote!.id}/transcript`)
    ).json()) as {
      available: boolean;
      items: Array<{ role: string; text: string }>;
      next_cursor: number;
    };
    assert.equal(transcript.available, true);
    assert.ok(transcript.items.some((it) => it.text.includes("远程节点上的任务")));

    // 5. Remote takeover refuses with 409 while the remote lock is held.
    const conflict = await fetch(`${baseA}/threads/${remote!.id}/takeover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "远程继续", mode: "resume_wait" }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(((await conflict.json()) as { code: string }).code, "SESSION_LOCKED");

    // 6. Lock release on B propagates to A in near-real-time via federation SSE.
    writeFileSync(transcriptPath, closedLine, { flag: "a" });
    touch(transcriptPath, Date.now() + 1000);
    await discoveryB.scanOnce();
    await until("remote lock release propagates", async () => {
      const ts = await listThreadsOn(baseA);
      const t = ts.find((x) => x.id === remote!.id);
      return Boolean(t && t.lock && t.lock.locked === false);
    });

    // 7. Federation admin endpoints reflect the live node.
    const nodes = ((await (await fetch(`${baseA}/federation/nodes`)).json()) as {
      nodes: Array<{ node_id: string; connected: boolean; thread_count: number }>;
    }).nodes;
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].node_id, info.node_id);
    assert.equal(nodes[0].connected, true);

    // 8. Remote node going down flips its threads into the protective
    //    remote_disconnected lock instead of silently unlocking.
    await appB.close();
    await until("protective remote_disconnected lock", async () => {
      const ts = await listThreadsOn(baseA);
      const t = ts.find((x) => x.id === remote!.id);
      return Boolean(t && t.lock?.locked && t.lock.reason === "remote_disconnected");
    });
  } finally {
    try {
      await appA.close();
    } catch {
      // already closed
    }
    try {
      await appB.close();
    } catch {
      // already closed
    }
    for (const dir of [dataA, dataB, claudeHome, repoDir]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }
  }
});
