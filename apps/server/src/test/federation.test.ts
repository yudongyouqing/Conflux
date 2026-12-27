import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentThread } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import { isLoopbackAddress } from "../core/federation/types.js";
import { resolveGitBinary } from "../core/git-worktree.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));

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

test("federation with shared secret: authed discovery, no secret leak, loopback-only admin routes, remote:: takeover ids", async () => {
  resetLiveEventBusForTest();
  // HTTP header values must stay ASCII; the shared secret is no exception.
  const SECRET = "fed-secret-e2e-9f3a";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-sec-a-"));
  const dataB = mkdtempSync(join(tmpdir(), "cfx-sec-b-"));
  const claudeHome = mkdtempSync(join(tmpdir(), "cfx-sec-claude-"));
  mkdirSync(join(claudeHome, "projects", "C--repo"), { recursive: true });
  mkdirSync(join(claudeHome, "sessions"), { recursive: true });

  // B's observed session lives in a real git repo so worktree_fork works.
  const repoDir = mkdtempSync(join(tmpdir(), "cfx-sec-repo-"));
  const gitBin = resolveGitBinary();
  const git = (args: string[]) =>
    execFileSync(gitBin, args, { cwd: repoDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  writeFileSync(join(repoDir, "README.md"), "# sec\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);

  const sessionId = "sess-sec-1";
  const transcriptPath = join(claudeHome, "projects", "C--repo", `${sessionId}.jsonl`);
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      type: "user",
      message: { content: "密钥保护的双机会话" },
      cwd: repoDir,
      timestamp: new Date().toISOString(),
    })}\n`,
    "utf8",
  );
  writeFileSync(
    join(claudeHome, "sessions", `${sessionId}.json`),
    JSON.stringify({ pid: process.pid, sessionId, cwd: repoDir }),
    "utf8",
  );
  utimesSync(transcriptPath, new Date(), new Date());

  const portA = await getFreePort();
  const portB = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;

  // Node B: discovery on, protected by the shared secret, shim runtime.
  const appB = await startHttpServer({
    host: "127.0.0.1",
    port: portB,
    overrideDataDir: dataB,
    threadManagerOptions: {
      resolveLaunch: (runtime, spec) => ({
        executable: runtime === "claude" ? CLAUDE_SHIM : process.execPath,
        args: [],
        cwd: spec.workdir,
        env: { ...process.env },
      }),
    },
    discoveryOptions: {
      enabled: true,
      claudeHome,
      codexHome: join(claudeHome, "codex-empty"),
      agyHomes: [],
    },
    federationOptions: { secret: SECRET },
  });
  const discoveryB = (
    appB as unknown as { confluxDiscovery: { scanOnce(): Promise<void> } }
  ).confluxDiscovery;
  await discoveryB.scanOnce();

  // Wrong/missing secret must be rejected by B's admission middleware.
  const noSecret = await fetch(`${baseB}/api/federation/info`);
  assert.equal(noSecret.status, 403);
  const wrongSecret = await fetch(`${baseB}/api/federation/info`, {
    headers: { "X-Conflux-Federation-Secret": "not-the-secret" },
  });
  assert.equal(wrongSecret.status, 403);

  // Node A: aggregator enabled with the matching secret.
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 300,
      manualPeers: [baseB],
      secret: SECRET,
      useTailscaleDetector: false,
    },
  });

  const listThreadsOn = async (base: string): Promise<AgentThread[]> =>
    ((await (await fetch(`${base}/threads`)).json()) as { threads: AgentThread[] }).threads;

  try {
    let remote: AgentThread | undefined;
    await until("secret-protected discovery still aggregates", async () => {
      const ts = await listThreadsOn(baseA);
      remote = ts.find((t) => t.id.startsWith("remote::"));
      return Boolean(remote);
    });
    assert.ok(remote);
    assert.equal(remote!.external_session_id, sessionId);

    // The nodes endpoint reports the secret's existence but never its value.
    const nodesBody = await (await fetch(`${baseA}/federation/nodes`)).text();
    assert.ok(!nodesBody.includes(SECRET), "plaintext secret must never echo");
    const nodes = JSON.parse(nodesBody) as {
      nodes: Array<{ connected: boolean }>;
      settings: { has_secret: boolean; federation_secret?: string };
    };
    assert.equal(nodes.settings.has_secret, true);
    assert.equal(nodes.settings.federation_secret, undefined);
    assert.equal(nodes.nodes[0]?.connected, true);

    // Loopback callers may mutate local admin state; the guard itself rejects
    // every non-loopback address family used by LAN/Tailnet peers.
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackAddress("192.168.1.5"), false);
    assert.equal(isLoopbackAddress("100.101.102.103"), false);
    const putSettings = await fetch(`${baseA}/federation/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manual_peers: [baseB] }),
    });
    assert.equal(putSettings.status, 200);

    // Invalid peer URLs are rejected before touching settings.
    const badPeers = await fetch(`${baseA}/federation/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manual_peers: ["file:///etc/passwd"] }),
    });
    assert.equal(badPeers.status, 400);

    // Connectivity diagnostics: authenticated RTT against the live peer.
    const probeOk = await fetch(`${baseA}/federation/nodes/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base_url: baseB }),
    });
    assert.equal(probeOk.status, 200);
    const probeBody = (await probeOk.json()) as {
      ok: boolean;
      secret_valid: boolean;
      rtt_ms: number;
      version: string | null;
      active_threads: number | null;
      node_id: string | null;
    };
    assert.equal(probeBody.ok, true);
    assert.equal(probeBody.secret_valid, true);
    assert.ok(probeBody.rtt_ms >= 0);
    assert.equal(probeBody.node_id, remote!.remote_node_id);
    assert.ok(probeBody.version);
    assert.ok((probeBody.active_threads ?? 0) >= 1);

    // SSRF guard: probing public targets is refused outright.
    for (const evil of ["https://evil.com", "http://8.8.8.8:9527", "file:///etc/passwd"]) {
      const probeEvil = await fetch(`${baseA}/federation/nodes/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base_url: evil }),
      });
      assert.equal(probeEvil.status, 400, `public target must be rejected: ${evil}`);
    }

    // Redirects are refused: a private target 302-ing to a public address
    // must not turn the probe into an SSRF hop.
    const redirectSrv = createHttpServer((req, res) => {
      res.writeHead(302, { Location: "http://example.com/" });
      res.end();
    });
    await new Promise<void>((resolve) => redirectSrv.listen(0, "127.0.0.1", resolve));
    const redirectAddr = redirectSrv.address();
    const redirectPort = typeof redirectAddr === "object" && redirectAddr ? redirectAddr.port : 0;
    try {
      const probeRedirect = await fetch(`${baseA}/federation/nodes/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base_url: `http://127.0.0.1:${redirectPort}` }),
      });
      const redirectBody = (await probeRedirect.json()) as { ok: boolean; error: string };
      assert.equal(probeRedirect.status, 200);
      assert.equal(redirectBody.ok, false, "a redirecting target must not count as reachable");
      assert.match(redirectBody.error, /连接失败/);
    } finally {
      redirectSrv.close();
    }

    // A node configured with the WRONG secret reports the mismatch verdict.
    const dataC = mkdtempSync(join(tmpdir(), "cfx-sec-c-"));
    const portC = await getFreePort();
    const appC = await startHttpServer({
      host: "127.0.0.1",
      port: portC,
      overrideDataDir: dataC,
      federationOptions: { secret: "definitely-not-the-secret" },
    });
    try {
      const probeWrong = await fetch(`http://127.0.0.1:${portC}/federation/nodes/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ base_url: baseB }),
      });
      const wrongBody = (await probeWrong.json()) as {
        ok: boolean;
        secret_valid: boolean;
        status: number;
        error: string;
      };
      assert.equal(wrongBody.ok, false);
      assert.equal(wrongBody.secret_valid, false, "403 from the peer means secret mismatch");
      assert.equal(wrongBody.status, 403);
      assert.match(wrongBody.error, /密钥/);
    } finally {
      try {
        await appC.close();
      } catch {
        // already closed
      }
      try {
        rmSync(dataC, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }

    // The local serve toggle stays reachable for loopback callers (the CLI
    // itself is absent here, so it reports a clean failure instead of running).
    const serveRes = await fetch(`${baseA}/system/tailscale/serve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(serveRes.status, 200);
    assert.equal(((await serveRes.json()) as { ok: boolean }).ok, false);

    // Remote worktree_fork returns the new thread under the remote:: namespace
    // so the frontend can route to it instead of hitting a local 404.
    const fork = await fetch(`${baseA}/threads/${remote!.id}/takeover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "远程分叉", mode: "worktree_fork" }),
    });
    assert.equal(fork.status, 200);
    const forkBody = (await fork.json()) as { mode: string; thread: AgentThread };
    assert.equal(forkBody.mode, "worktree_fork");
    assert.ok(
      forkBody.thread.id.startsWith(`remote::${remote!.remote_node_id}::`),
      "forked remote thread id must stay in the remote:: namespace",
    );
    assert.ok(forkBody.thread.worktree_path, "remote fork creates a real worktree on B");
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

test("federation presence: online-only counts, SSE lifecycle 0->1->0, TTL sweep convergence", async () => {
  resetLiveEventBusForTest();
  const prevTtl = process.env.CONFLUX_PEER_TTL_MS;
  const prevSweep = process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS;
  process.env.CONFLUX_PEER_TTL_MS = "600";
  process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS = "150";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-presence-a-"));
  const dataB = mkdtempSync(join(tmpdir(), "cfx-fed-presence-b-"));

  const portA = await getFreePort();
  const portB = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;

  const appB = await startHttpServer({ host: "127.0.0.1", port: portB, overrideDataDir: dataB });
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [baseB],
      useTailscaleDetector: false,
    },
  });

  const listThreadsOn = async (base: string, qs = ""): Promise<AgentThread[]> => {
    const res = (await fetch(`${base}/api/federation/threads${qs}`)).json() as Promise<{
      threads: AgentThread[];
    }>;
    return (await res).threads;
  };
  const infoOn = async (base: string) =>
    ((await (await fetch(`${base}/api/federation/info`)).json()) as {
      active_threads: number;
      locked_threads: number;
    });
  const remoteOnA = async () => {
    // A's workbench listing merges aggregated remote:: threads; the federation
    // export endpoint intentionally excludes them (anti-loop).
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads.filter((t) => t.id.startsWith("remote::"));
  };
  const registerPeer = async () => {
    const res = await fetch(`${baseB}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Conflux-Session-Id": "fed-presence-peer",
        "X-Conflux-Host": "yuqi",
        "X-Conflux-Cwd": dataB,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "presence-test", version: "1.0.0" },
        },
      }),
    });
    return res.headers.get("mcp-session-id");
  };

  try {
    // 1. Empty node: zero online, zero history.
    assert.equal((await infoOn(baseB)).active_threads, 0);
    assert.equal((await listThreadsOn(baseB)).length, 0);

    // 2. Registration vouches liveness: A aggregates exactly the online peer.
    const sid1 = await registerPeer();
    assert.ok(sid1);
    await until("remote peer aggregated", async () => (await remoteOnA()).length === 1);
    assert.equal(
      (await infoOn(baseB)).active_threads,
      1,
      "only heartbeated sessions count as active",
    );
    assert.equal((await listThreadsOn(baseB, "?include_offline=true")).length, 1);

    // 3. No further beats: the session crosses the TTL and the presence sweep
    //    must converge both B's counts and A's aggregated view back to zero,
    //    while history stays queryable on B.
    await until("ttl expiry drops remote peer on A", async () => (await remoteOnA()).length === 0);
    assert.equal((await infoOn(baseB)).active_threads, 0, "sweep converges active_threads");
    assert.equal((await listThreadsOn(baseB)).length, 0, "default export is online-only");
    assert.equal(
      (await listThreadsOn(baseB, "?include_offline=true")).length,
      1,
      "offline history stays queryable",
    );
    const graphRes = (await fetch(`${baseA}/graph`)).json() as Promise<{
      nodes: Array<{ id: string }>;
    }>;
    assert.equal(
      (await graphRes).nodes.filter((n) => n.id.startsWith("remote::")).length,
      0,
      "graph drops offline remote nodes",
    );

    // 4. Re-register -> online again; sustained tool-call heartbeats keep it
    //    online across several TTL windows without ever dropping.
    const sid2 = await registerPeer();
    assert.ok(sid2);
    await until("re-registered peer aggregated", async () => (await remoteOnA()).length === 1);
    for (let i = 0; i < 7; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const beat = await fetch(`${baseB}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sid2!,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 100 + i,
          method: "tools/call",
          params: { name: "list_peers", arguments: {} },
        }),
      });
      assert.equal(beat.status, 200, "heartbeat tool call must succeed");
      assert.equal(
        (await remoteOnA()).length,
        1,
        `sustained heartbeats keep the peer online across TTL windows (round ${i})`,
      );
    }

    // 5. An explicit close (DELETE /mcp) must remove it promptly instead of
    //    waiting for the TTL.
    const del = await fetch(`${baseB}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": sid2! },
    });
    assert.ok(del.status === 200 || del.status === 204);
    await until("explicit close removes remote peer", async () => (await remoteOnA()).length === 0);

    // 6. Deletion propagates: the row disappears entirely, history included.
    const sid3 = await registerPeer();
    assert.ok(sid3);
    await until("third registration aggregated", async () => (await remoteOnA()).length === 1);
    const delThread = await fetch(`${baseB}/threads/fed-presence-peer`, { method: "DELETE" });
    assert.ok(delThread.status === 200 || delThread.status === 204);
    await until("deletion removes remote peer", async () => (await remoteOnA()).length === 0);
    assert.equal(
      (await listThreadsOn(baseB, "?include_offline=true")).length,
      0,
      "deleted rows leave history too",
    );

    // 7. Node disconnect: the sender's threads leave A's online set the
    //    moment the connection drops, while details stay browsable and a
    //    protective lock blocks writes.
    const sid4 = await registerPeer();
    assert.ok(sid4);
    await until("fourth registration aggregated", async () => (await remoteOnA()).length === 1);
    await appB.close();
    await until("disconnect drops remote peer from online views", async () => {
      const graphRes = (await fetch(`${baseA}/graph`)).json() as Promise<{
        nodes: Array<{ id: string }>;
      }>;
      return (await graphRes).nodes.filter((n) => n.id.startsWith("remote::")).length === 0;
    });
    const afterDrop = (await (
      await fetch(`${baseA}/threads`)
    ).json()) as { threads: AgentThread[] };
    const dropped = afterDrop.threads.find((t) => t.id.startsWith("remote::"));
    assert.ok(dropped, "disconnected remote thread stays browsable");
    assert.equal(dropped!.live, false, "disconnected remote leaves the online set immediately");
    assert.equal(dropped!.lock?.locked, true, "protective lock engages on disconnect");
    assert.equal(dropped!.lock?.reason, "remote_disconnected");
  } finally {
    if (prevTtl === undefined) delete process.env.CONFLUX_PEER_TTL_MS;
    else process.env.CONFLUX_PEER_TTL_MS = prevTtl;
    if (prevSweep === undefined) delete process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS;
    else process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS = prevSweep;
    await appA.close();
    try {
      await appB.close();
    } catch {
      // already closed by the disconnect scenario
    }
    for (const dir of [dataA, dataB]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Windows handle lag; temp dirs are disposable.
      }
    }
  }
});

test("federation presence: authoritative snapshot beats delayed events; legacy stopped objects stay offline", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-scripted-a-"));

  const mkThread = (id: string, over: Partial<AgentThread>): AgentThread =>
    ({
      id,
      project_id: null,
      name: `scripted-${id}`,
      kind: "external",
      runtime: "claude",
      state: "idle",
      approval_mode: "ask",
      incoming_call_mode: "auto",
      host: "scripted-node",
      workdir: "/tmp/scripted",
      worktree_path: null,
      worktree_branch: null,
      base_branch: null,
      model: null,
      instructions: null,
      extra_env: null,
      provider_thread_id: null,
      active_turn_id: null,
      pid: null,
      parent_thread_id: null,
      last_synced_context_id: 0,
      last_seen_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ...over,
    }) as AgentThread;

  // A fully scripted peer node: we control the snapshot, its event seq and
  // the SSE frames it emits, including deliberately stale and clock-skewed
  // ones.
  let snapshot: AgentThread[] = [];
  let snapshotSeq = 0;
  let sseRes: import("node:http").ServerResponse | null = null;
  const emit = (ev: Record<string, unknown>) => {
    try {
      sseRes?.write(`data: ${JSON.stringify(ev)}\n\n`);
    } catch {
      // response already gone
    }
  };
  const scripted = createHttpServer((req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          node_id: "scripted-node-id",
          hostname: "scripted-node",
          platform: "linux",
          version: "0.4.0",
          port: scriptedPort,
          active_threads: snapshot.length,
          locked_threads: 0,
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ seq: snapshotSeq, threads: snapshot }));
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
  await new Promise<void>((r) => scripted.listen(0, "127.0.0.1", r));
  // Long-lived SSE responses must never trip Node's per-request timeouts,
  // especially on slow CI runners.
  scripted.headersTimeout = 0;
  scripted.requestTimeout = 0;
  scripted.keepAliveTimeout = 30_000;
  const scriptedPort = (scripted.address() as { port: number }).port;
  const scriptedBase = `http://127.0.0.1:${scriptedPort}`;

  // Arm the scripted state BEFORE the aggregator starts: the prober attaches
  // the moment the server is up, and on a slow runner that first attach can
  // outrun the test body — a snapshot captured before arming would forever
  // miss the scripted content.
  const s1Thread = mkThread("s1", { heartbeat_at: new Date().toISOString() });
  snapshot = [s1Thread];
  snapshotSeq = 100;

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteIdsOnA = async (): Promise<string[]> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads
      .filter((t) => t.id.startsWith("remote::"))
      .map((t) => t.remote_thread_id ?? t.id);
  };
  const graphRemoteIdsOnA = async (): Promise<string[]> => {
    const res = (await fetch(`${baseA}/graph`)).json() as Promise<{ nodes: Array<{ id: string }> }>;
    return (await res).nodes.filter((n) => n.id.startsWith("remote::")).map((n) => n.id);
  };

  try {
    // 1. Snapshot carries S1 (armed pre-start); a live SSE upsert adds S2.
    await until("s1 aggregated", async () => (await remoteIdsOnA()).includes("s1"), 20_000);
    // A NEWER-seq event adds S2 even with a badly skewed (future) clock.
    // Like a real sender, the scripted peer's snapshot converges to include
    // S2 shortly after emitting, so a transport-lost frame heals on the next
    // snapshot instead of starving the wait.
    const s2Thread = mkThread("s2", {
      heartbeat_at: new Date(Date.now() + 90 * 60_000).toISOString(),
    });
    emit({
      id: 105,
      type: "thread.updated",
      thread_id: "s2",
      payload: { action: "heartbeat", thread: s2Thread },
    });
    setTimeout(() => {
      // Never downgrade a later test phase that already moved the seq on.
      if (snapshotSeq < 105 && !snapshotThreads.some((t) => t.id === "s2")) {
        snapshotThreads = [...snapshotThreads, s2Thread];
        snapshotSeq = 105;
      }
    }, 300);
    await until("s2 aggregated via sse upsert", async () => (await remoteIdsOnA()).includes("s2"));

    // 2. Reconnect fetches an authoritative snapshot (seq 120) without S2:
    //    the delayed entry must be dropped, not merged.
    snapshot = snapshot.filter((t) => t.id === "s1");
    snapshotSeq = 120;
    sseRes?.destroy();
    sseRes = null;
    await until("s2 dropped by authoritative snapshot", async () => !(await remoteIdsOnA()).includes("s2"));
    assert.ok((await remoteIdsOnA()).includes("s1"), "snapshot content survives");

    // 3. A delayed event whose seq is at/below the snapshot's must not
    //    resurrect the removed entry — no matter how fresh its clock claims
    //    to be (cross-machine skew immunity).
    emit({
      id: 110,
      type: "thread.updated",
      thread_id: "s2",
      payload: {
        action: "heartbeat",
        thread: mkThread("s2", { heartbeat_at: new Date(Date.now() + 2 * 3600_000).toISOString() }),
      },
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(
      !(await remoteIdsOnA()).includes("s2"),
      "stale-seq event must not resurrect removed entry despite a fresh clock",
    );

    // 4. Conversely an event with a seq ABOVE the snapshot admits a new
    //    entry even when its clock fields look old: ordering follows the
    //    sender's sequence, never wall clocks.
    emit({
      id: 130,
      type: "thread.updated",
      thread_id: "s4",
      payload: {
        action: "heartbeat",
        thread: mkThread("s4", {
          heartbeat_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
          live: true,
        }),
      },
    });
    await until("new-seq event admitted regardless of clock", async () =>
      (await remoteIdsOnA()).includes("s4"),
    );

    // 5. Legacy shape: an old-version node sends a full stopped object. It
    //    stays browsable history but never joins the online topology.
    emit({
      id: 135,
      type: "thread.updated",
      thread_id: "s3",
      payload: {
        action: "heartbeat",
        thread: mkThread("s3", {
          state: "stopped",
          heartbeat_at: new Date().toISOString(),
        }),
      },
    });
    await until("legacy stopped object cached", async () => (await remoteIdsOnA()).includes("s3"));
    const graphIds = await graphRemoteIdsOnA();
    assert.ok(
      !graphIds.some((id) => id.endsWith("::s3")),
      "stopped remote threads never join the online topology",
    );
    assert.ok(graphIds.some((id) => id.endsWith("::s1")), "online remote stays in topology");
  } finally {
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation presence: events that beat a slow snapshot survive the install, removals respect the seq anchor", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-slow-snap-a-"));

  const mkThread = (id: string, over: Partial<AgentThread>): AgentThread =>
    ({
      id,
      project_id: null,
      name: `slow-snap-${id}`,
      kind: "external",
      runtime: "claude",
      state: "idle",
      approval_mode: "ask",
      incoming_call_mode: "auto",
      host: "slow-snap-node",
      workdir: "/tmp/slow-snap",
      worktree_path: null,
      worktree_branch: null,
      base_branch: null,
      model: null,
      instructions: null,
      extra_env: null,
      provider_thread_id: null,
      active_turn_id: null,
      pid: null,
      parent_thread_id: null,
      last_synced_context_id: 0,
      last_seen_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ...over,
    }) as AgentThread;

  // The scripted peer serves /info immediately but delays /threads, so the
  // SSE subscription wins the race on every connect/reconnect.
  let snapshotSeq = 0;
  let snapshotThreads: AgentThread[] = [];
  const snapshotDelayMs = 500;
  let sseRes: import("node:http").ServerResponse | null = null;
  const emit = (ev: Record<string, unknown>) => {
    try {
      sseRes?.write(`data: ${JSON.stringify(ev)}\n\n`);
    } catch {
      // response already gone
    }
  };
  const scripted = createHttpServer((req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          node_id: "slow-snap-node-id",
          hostname: "slow-snap-node",
          platform: "linux",
          version: "0.4.0",
          port: scriptedPort,
          active_threads: snapshotThreads.length,
          locked_threads: 0,
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      const seq = snapshotSeq;
      const threads = snapshotThreads;
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ seq, threads }));
      }, snapshotDelayMs);
      return;
    }
    if (req.url?.startsWith("/api/federation/events")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      sseRes = res;
      onSseOpen?.();
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  let onSseOpen: (() => void) | null = null;
  await new Promise<void>((r) => scripted.listen(0, "127.0.0.1", r));
  // Long-lived SSE responses must never trip Node's per-request timeouts,
  // especially on slow CI runners.
  scripted.headersTimeout = 0;
  scripted.requestTimeout = 0;
  scripted.keepAliveTimeout = 30_000;
  const scriptedPort = (scripted.address() as { port: number }).port;
  const scriptedBase = `http://127.0.0.1:${scriptedPort}`;

  // Arm the scripted state BEFORE the aggregator starts: the prober attaches
  // the moment the server is up, and on a slow runner that first attach can
  // outrun the test body — the SSE open hook would never fire on the already
  // established stream and the empty snapshot would install unarmed.
  snapshotSeq = 10;
  snapshotThreads = [];
  const early = mkThread("s-early", { heartbeat_at: new Date().toISOString(), live: true });
  let earlyConverged = false;
  onSseOpen = () => {
    emit({
      id: 11,
      type: "thread.updated",
      thread_id: "s-early",
      payload: { action: "heartbeat", thread: early },
    });
    if (!earlyConverged) {
      earlyConverged = true;
      setTimeout(() => {
        // Never downgrade a later test phase that already moved the seq on.
        if (snapshotSeq < 11) {
          snapshotThreads = [early];
          snapshotSeq = 11;
        }
      }, 300);
    }
  };

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteIdsOnA = async (): Promise<string[]> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads
      .filter((t) => t.id.startsWith("remote::"))
      .map((t) => t.remote_thread_id ?? t.id);
  };

  try {
    // 1. Add-order: an SSE event (seq 11) arrives while the empty snapshot
    //    (seq 10) is still in flight. The install must not wipe it — the
    //    buffered frame replays over the anchor. Like a real sender, the
    //    scripted peer's snapshot converges to include the thread shortly
    //    after emitting, so a lost frame heals on the next snapshot instead
    //    of starving the test forever.
    await until(
      "event beating the slow snapshot survives install",
      async () => (await remoteIdsOnA()).includes("s-early"),
      20_000,
    );

    // 2. Remove-order (older than the snapshot): reconnect with a delayed
    //    snapshot (seq 30) that still exports the thread, while a removal
    //    frame (seq 25) is already buffered. The anchor must reject it.
    snapshotSeq = 30;
    snapshotThreads = [early];
    onSseOpen = () => {
      emit({
        id: 25,
        type: "thread.updated",
        thread_id: "s-early",
        payload: { action: "presence_offline", thread_id: "s-early" },
      });
    };
    sseRes?.destroy();
    sseRes = null;
    const nodeConnected = async () => {
      const res = (await fetch(`${baseA}/federation/nodes`)).json() as Promise<{
        nodes: Array<{ node_id: string; connected: boolean }>;
      }>;
      return Boolean((await res).nodes.find((n) => n.node_id === "slow-snap-node-id")?.connected);
    };
    await until("disconnect observed", async () => !(await nodeConnected()));
    await until("node reconnects and installs the newer snapshot", async () => nodeConnected());
    assert.ok(
      (await remoteIdsOnA()).includes("s-early"),
      "removal older than the installed snapshot must not delete an exported entry",
    );

    // 3. Remove-order (newer than the snapshot): the same removal at seq 35
    //    applies and the entry leaves the cache.
    emit({
      id: 35,
      type: "thread.updated",
      thread_id: "s-early",
      payload: { action: "presence_offline", thread_id: "s-early" },
    });
    await until("removal newer than the snapshot applies", async () =>
      !(await remoteIdsOnA()).includes("s-early"),
    );
  } finally {
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation presence: a session coming online during reconnect stays visible", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-reconn-a-"));

  const mkThread = (id: string, over: Partial<AgentThread>): AgentThread =>
    ({
      id,
      project_id: null,
      name: `reconn-${id}`,
      kind: "external",
      runtime: "claude",
      state: "idle",
      approval_mode: "ask",
      incoming_call_mode: "auto",
      host: "reconn-node",
      workdir: "/tmp/reconn",
      worktree_path: null,
      worktree_branch: null,
      base_branch: null,
      model: null,
      instructions: null,
      extra_env: null,
      provider_thread_id: null,
      active_turn_id: null,
      pid: null,
      parent_thread_id: null,
      last_synced_context_id: 0,
      last_seen_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ...over,
    }) as AgentThread;

  // The scripted peer keeps its snapshot empty for the whole test: the
  // session is only ever announced via its online event, exactly like a
  // sender whose sweep has no further transition to publish.
  const snapshotSeq = 5;
  const snapshotThreads: AgentThread[] = [];
  let snapshotDelayMs = 0;
  let onSnapshotRequested: (() => void) | null = null;
  let sseRes: import("node:http").ServerResponse | null = null;
  const emit = (ev: Record<string, unknown>) => {
    try {
      sseRes?.write(`data: ${JSON.stringify(ev)}\n\n`);
    } catch {
      // response already gone
    }
  };
  const scripted = createHttpServer((req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          node_id: "reconn-node-id",
          hostname: "reconn-node",
          platform: "linux",
          version: "0.4.0",
          port: scriptedPort,
          active_threads: 0,
          locked_threads: 0,
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      const seq = snapshotSeq;
      const threads = snapshotThreads;
      const delay = snapshotDelayMs;
      onSnapshotRequested?.();
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ seq, threads }));
      }, delay);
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
  await new Promise<void>((r) => scripted.listen(0, "127.0.0.1", r));
  scripted.headersTimeout = 0;
  scripted.requestTimeout = 0;
  scripted.keepAliveTimeout = 30_000;
  const scriptedPort = (scripted.address() as { port: number }).port;
  const scriptedBase = `http://127.0.0.1:${scriptedPort}`;

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteIdsOnA = async (): Promise<string[]> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads
      .filter((t) => t.id.startsWith("remote::"))
      .map((t) => t.remote_thread_id ?? t.id);
  };
  const nodeConnected = async () => {
    const res = (await fetch(`${baseA}/federation/nodes`)).json() as Promise<{
      nodes: Array<{ node_id: string; connected: boolean }>;
    }>;
    return Boolean((await res).nodes.find((n) => n.node_id === "reconn-node-id")?.connected);
  };

  try {
    // 1. First attach installs the empty snapshot cleanly.
    await until("node connected with empty snapshot", nodeConnected, 20_000);
    assert.equal((await remoteIdsOnA()).length, 0);

    // 2. Arm the reconnect trap: the snapshot response is slow (800ms) and
    //    the sender announces the session 300ms into that flight — after the
    //    snapshot was generated, before it installs. The SSE subscription
    //    must already be standing by then, or the event is lost forever (the
    //    session stays online, so no sweep transition ever re-announces it).
    const liveThread = mkThread("s-live", { heartbeat_at: new Date().toISOString(), live: true });
    snapshotDelayMs = 800;
    onSnapshotRequested = () => {
      setTimeout(() => {
        emit({
          id: 6,
          type: "thread.updated",
          thread_id: "s-live",
          payload: { action: "presence_online", thread: liveThread },
        });
      }, 300);
    };

    sseRes?.destroy();
    sseRes = null;
    await until("disconnect observed", async () => !(await nodeConnected()));

    // 3. Reconnect subscribes first, reads the (still empty) snapshot second;
    //    the mid-flight online event must survive and the session appear.
    await until(
      "mid-reconnect online session becomes visible",
      async () => (await remoteIdsOnA()).includes("s-live"),
      20_000,
    );

    // 4. It stays online with no further events (no flicker, no sweep crutch).
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(
      (await remoteIdsOnA()).includes("s-live"),
      "persistently-online session stays visible without re-announcements",
    );
    const graphIds = (
      (await (await fetch(`${baseA}/graph`)).json()) as { nodes: Array<{ id: string }> }
    ).nodes
      .filter((n) => n.id.startsWith("remote::"))
      .map((n) => n.id);
    assert.ok(graphIds.some((id) => id.endsWith("::s-live")), "online session joins the topology");
  } finally {
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation presence: stalled SSE handshakes time out and retry; healthy streams outlive the handshake deadline", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  const prevHandshake = process.env.CONFLUX_FEDERATION_SSE_HANDSHAKE_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  process.env.CONFLUX_FEDERATION_SSE_HANDSHAKE_MS = "400";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-hs-a-"));

  const keepThread = {
    id: "s-keep",
    project_id: null,
    name: "keepalive-session",
    kind: "external",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "stall-node",
    workdir: "/tmp/stall",
    worktree_path: null,
    worktree_branch: null,
    base_branch: null,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    live: true,
  } as AgentThread;

  // "stall": accept the SSE request and never send headers — the handshake
  // must time out and the attach retry. "healthy": respond immediately and
  // keepalive every 250ms — the stream must outlive the 400ms deadline.
  let sseMode: "stall" | "healthy" = "stall";
  let sseRequests = 0;
  const scripted = createHttpServer((req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          node_id: "stall-node-id",
          hostname: "stall-node",
          platform: "linux",
          version: "0.4.0",
          port: scriptedPort,
          active_threads: 1,
          locked_threads: 0,
        }),
      );
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ seq: 1, threads: [keepThread] }));
      return;
    }
    if (req.url?.startsWith("/api/federation/events")) {
      sseRequests += 1;
      if (sseMode === "stall") return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      const ping = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          clearInterval(ping);
        }
      }, 250);
      res.on("close", () => clearInterval(ping));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => scripted.listen(0, "127.0.0.1", r));
  scripted.headersTimeout = 0;
  scripted.requestTimeout = 0;
  scripted.keepAliveTimeout = 30_000;
  const scriptedPort = (scripted.address() as { port: number }).port;
  const scriptedBase = `http://127.0.0.1:${scriptedPort}`;

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteThreadOnA = async (): Promise<AgentThread | undefined> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads.find((t) => t.id.endsWith("::s-keep"));
  };
  const nodeConnected = async () => {
    const res = (await fetch(`${baseA}/federation/nodes`)).json() as Promise<{
      nodes: Array<{ node_id: string; connected: boolean }>;
    }>;
    return Boolean((await res).nodes.find((n) => n.node_id === "stall-node-id")?.connected);
  };

  try {
    // 1. The stalled handshake must have been attempted and abandoned.
    await until("stalled sse handshake observed", async () => sseRequests >= 1);
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(sseRequests >= 1, "stalled handshake was attempted");
    assert.ok(
      !(await remoteThreadOnA()),
      "a node whose handshake never completes stays invisible",
    );

    // 2. Go healthy: the retry attaches, installs the snapshot, and the
    //    session becomes visible.
    sseMode = "healthy";
    await until("healthy attach aggregates the session", async () =>
      Boolean(await remoteThreadOnA()),
    20_000,
    );
    assert.ok(sseRequests >= 2, "stalled handshake timed out into a retry");

    // 3. The healthy stream must outlive the handshake deadline: after 3x
    //    the 400ms limit the node stays connected, the session stays live,
    //    no protective remote_disconnected lock appears, and — decisively —
    //    no new SSE connection is opened (a body-level timeout would flap
    //    the stream and reconnect on every deadline).
    const requestsAtHealth = sseRequests;
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(
      sseRequests,
      requestsAtHealth,
      "healthy stream is never torn down past the handshake deadline",
    );
    assert.ok(await nodeConnected(), "healthy sse stream survives past the handshake deadline");
    const after = await remoteThreadOnA();
    assert.ok(after, "session still aggregated");
    assert.notEqual(after!.live, false, "keepalive stream is never marked offline");
    assert.notEqual(after!.lock?.reason, "remote_disconnected", "no protective lock on health");
    const graphIds = (
      (await (await fetch(`${baseA}/graph`)).json()) as { nodes: Array<{ id: string }> }
    ).nodes
      .filter((n) => n.id.startsWith("remote::"))
      .map((n) => n.id);
    assert.ok(graphIds.some((id) => id.endsWith("::s-keep")), "session stays in the topology");
  } finally {
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    if (prevHandshake === undefined) delete process.env.CONFLUX_FEDERATION_SSE_HANDSHAKE_MS;
    else process.env.CONFLUX_FEDERATION_SSE_HANDSHAKE_MS = prevHandshake;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

// Shared scaffolding for the scripted-peer federation scenarios below: a
// uniform thread fixture, the /api/federation/info responder, and a scripted
// peer whose timeouts never trip long-lived SSE streams on slow CI runners.
function mkFedThread(prefix: string, id: string): AgentThread {
  const now = new Date().toISOString();
  return {
    id,
    project_id: null,
    name: `${prefix}-${id}`,
    kind: "external",
    runtime: "claude",
    state: "idle",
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
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: now,
    heartbeat_at: now,
    created_at: now,
    updated_at: now,
    live: true,
  } as AgentThread;
}

function fedInfoBody(nodeId: string, hostname: string, port: number): string {
  return JSON.stringify({
    node_id: nodeId,
    hostname,
    platform: "linux",
    version: "0.4.0",
    port,
    active_threads: 1,
    locked_threads: 0,
  });
}

async function startScriptedPeer(
  mkHandler: (port: number) => import("node:http").RequestListener,
): Promise<{ server: import("node:http").Server; base: string; port: number }> {
  const scripted = createHttpServer();
  await new Promise<void>((r) => scripted.listen(0, "127.0.0.1", r));
  scripted.headersTimeout = 0;
  scripted.requestTimeout = 0;
  scripted.keepAliveTimeout = 30_000;
  const port = (scripted.address() as { port: number }).port;
  scripted.on("request", mkHandler(port));
  return { server: scripted, base: `http://127.0.0.1:${port}`, port };
}

test("federation: an unterminated >2MB SSE frame overflows the buffer, disconnects cleanly, and reconnects", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-overflow-a-"));
  const mkThread = (id: string) => mkFedThread("overflow", id);

  // Only the FIRST SSE connection floods a >2MB unterminated frame, gated
  // until the test has confirmed aggregation so the overflow hits a session
  // with cached threads to protect; every later connection is well-behaved,
  // proving the overflow disconnect is recoverable rather than wedged.
  let sseOpens = 0;
  let floodRes: import("node:http").ServerResponse | null = null;
  let floodReleased = false;
  const flood = `data: ${"x".repeat(Math.floor(2.2 * 1024 * 1024))}`;
  const deliverFlood = () => {
    try {
      // No trailing \n\n: the aggregator's read buffer must hit its cap,
      // abort the stream, and protect the cached threads.
      floodRes?.write(flood);
    } catch {
      // response already gone
    }
  };
  const releaseFlood = () => {
    floodReleased = true;
    deliverFlood();
  };
  const { server: scripted, base: scriptedBase } = await startScriptedPeer((port) => (req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(fedInfoBody("overflow-node-id", "overflow-node", port));
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ seq: 1, threads: [mkThread("s-ov")] }));
      return;
    }
    if (req.url?.startsWith("/api/federation/events")) {
      sseOpens += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      if (sseOpens === 1) {
        floodRes = res;
        if (floodReleased) deliverFlood();
      }
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteThreadOnA = async (): Promise<AgentThread | undefined> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads.find((t) => t.id.endsWith("::s-ov"));
  };
  const nodeConnected = async () => {
    const res = (await fetch(`${baseA}/federation/nodes`)).json() as Promise<{
      nodes: Array<{ node_id: string; connected: boolean }>;
    }>;
    return Boolean((await res).nodes.find((n) => n.node_id === "overflow-node-id")?.connected);
  };

  // Durable evidence instead of polling the transient connected=false window:
  // the disconnect announcement carries the thread in its protective state,
  // and the callback runs synchronously with the disconnect itself.
  const protectiveAnnouncements: AgentThread[] = [];
  let announceAtSseOpens = 0;
  const unsubscribe = subscribeLiveEvents((ev) => {
    const payload = ev.payload as Record<string, unknown> | undefined;
    if (ev.type === "thread.updated" && payload?.action === "remote_disconnected") {
      protectiveAnnouncements.push(payload.thread as AgentThread);
      announceAtSseOpens = sseOpens;
    }
  });

  try {
    // 1. Healthy aggregate first, so the overflow has state to protect.
    await until("overflow thread aggregated", async () => Boolean(await remoteThreadOnA()), 20_000);
    assert.ok(await nodeConnected(), "node starts connected before the flood");

    // 2. Release the flood on connection #1: the cap trips, the node is
    //    announced offline with the protective lock, never OOMing.
    releaseFlood();
    await until("overflow announces the protective disconnect", () => protectiveAnnouncements.length >= 1);
    assert.equal(announceAtSseOpens, 1, "the overflow tore down the first connection specifically");
    const locked = protectiveAnnouncements[0];
    assert.ok(locked.id.endsWith("::s-ov"), "the overflowed node's thread is the one protected");
    assert.equal(locked.live, false);
    assert.equal(locked.lock?.reason, "remote_disconnected");

    // 3. Recovery: the reconnect ladder retries, connection #2 is clean, and
    //    the fresh snapshot clears the protective state.
    await until("overflow recovers on a clean stream", async () => {
      const connected = await nodeConnected();
      return connected && sseOpens >= 2;
    }, 20_000);
    const healed = await remoteThreadOnA();
    assert.ok(healed, "thread re-aggregated after overflow recovery");
    assert.notEqual(healed!.lock?.reason, "remote_disconnected", "protective lock clears on resync");
  } finally {
    unsubscribe();
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation: slow snapshots retry without tearing down the healthy SSE stream, then install with buffered frames", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  const prevSnapshotTimeout = process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS = "400";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-slowretry-a-"));
  const mkThread = (id: string) => mkFedThread("slowretry", id);

  // The scripted peer keeps ONE SSE stream for the whole healthy phase. Its
  // snapshot endpoint stalls the first two requests past the (400ms) timeout,
  // then answers immediately — a slow DERP/Tailnet link that heals.
  let snapshotRequests = 0;
  let delayAllSnapshots = false;
  const snapshotDelayMs = 1500;
  let sseOpens = 0;
  let sseRes: import("node:http").ServerResponse | null = null;
  const emit = (ev: Record<string, unknown>) => {
    try {
      sseRes?.write(`data: ${JSON.stringify(ev)}\n\n`);
    } catch {
      // response already gone
    }
  };
  let onSseOpen: (() => void) | null = null;
  const { server: scripted, base: scriptedBase } = await startScriptedPeer((port) => (req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(fedInfoBody("slowretry-node-id", "slowretry-node", port));
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      snapshotRequests += 1;
      const slow = snapshotRequests <= 2 || delayAllSnapshots;
      // Fast answers carry a higher seq so the buffered live frame (seq 11)
      // replays cleanly over the installed anchor.
      const seq = slow ? 1 : 10;
      const threads = [mkThread("s-slow")];
      const delay = slow ? snapshotDelayMs : 0;
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ seq, threads }));
      }, delay);
      return;
    }
    if (req.url?.startsWith("/api/federation/events")) {
      sseOpens += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      sseRes = res;
      onSseOpen?.();
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  // The live frame must be emitted the moment the stream opens so it lands
  // while the FIRST (doomed) snapshot is still in flight.
  onSseOpen = () => {
    emit({
      id: 11,
      type: "thread.updated",
      thread_id: "s-live",
      payload: { action: "presence_online", thread: mkThread("s-live") },
    });
  };

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteIdsOnA = async (): Promise<string[]> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads
      .filter((t) => t.id.startsWith("remote::"))
      .map((t) => t.remote_thread_id ?? t.id);
  };
  const nodeConnected = async () => {
    const res = (await fetch(`${baseA}/federation/nodes`)).json() as Promise<{
      nodes: Array<{ node_id: string; connected: boolean }>;
    }>;
    return Boolean((await res).nodes.find((n) => n.node_id === "slowretry-node-id")?.connected);
  };

  try {
    // 1. Two snapshot attempts have already timed out while the stream stayed
    //    up: the node must still be connected over the SAME SSE connection.
    await until("two slow snapshot attempts observed", async () => snapshotRequests >= 2, 20_000);
    assert.ok(await nodeConnected(), "slow snapshots never tear down the healthy SSE stream");
    assert.equal(sseOpens, 1, "no SSE reconnect while only the snapshot is slow");

    // 2. The third attempt succeeds: the snapshot installs and the frame that
    //    raced past every failed attempt replays over the anchor.
    await until("retry installs the snapshot", async () =>
      (await remoteIdsOnA()).includes("s-slow"),
    );
    await until("buffered live frame survives the retries", async () =>
      (await remoteIdsOnA()).includes("s-live"),
    );
    assert.ok(snapshotRequests >= 3, "the install came from a bounded snapshot-only retry");
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(sseOpens, 1, "healthy stream is still the original connection");
    assert.ok(await nodeConnected());

    // 3. Persistently failing snapshots (stream healthy) eventually fall back
    //    to the full reconnect: after the mid-flight SSE drop the fresh stream
    //    burns through its snapshot retries and tears itself down.
    delayAllSnapshots = true;
    sseRes?.destroy();
    sseRes = null;
    await until("stream restart observed", async () => sseOpens >= 2, 20_000);
    await until("persistent snapshot failures escalate to full reconnect", async () => sseOpens >= 3, 20_000);
  } finally {
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    if (prevSnapshotTimeout === undefined) delete process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS;
    else process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS = prevSnapshotTimeout;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation: repeated offline reconnect failures announce the disconnect once per outage", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-spam-a-"));
  const mkThread = (id: string) => mkFedThread("spam", id);

  let sseRes: import("node:http").ServerResponse | null = null;
  const { server: scripted, base: scriptedBase, port: scriptedPort } = await startScriptedPeer((port) => (req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(fedInfoBody("spam-node-id", "spam-node", port));
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ seq: 1, threads: [mkThread("s-spam")] }));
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

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteThreadOnA = async (): Promise<AgentThread | undefined> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads.find((t) => t.id.endsWith("::s-spam"));
  };
  const nodeConnected = async () => {
    const res = (await fetch(`${baseA}/federation/nodes`)).json() as Promise<{
      nodes: Array<{ node_id: string; connected: boolean }>;
    }>;
    return Boolean((await res).nodes.find((n) => n.node_id === "spam-node-id")?.connected);
  };

  // Count A's own offline announcements (the scripted peer never emits
  // remote:: events, so filtering by thread/node is unambiguous).
  const collected: Array<{ type: string; threadId: string | null; action: unknown; nodeId: unknown }> = [];
  const unsubscribe = subscribeLiveEvents((ev) => {
    collected.push({
      type: ev.type,
      threadId: ev.thread_id ?? null,
      action: (ev.payload as Record<string, unknown> | undefined)?.action,
      nodeId: (ev.payload as Record<string, unknown> | undefined)?.node_id,
    });
  });

  const darkWindowMs = 1_300;
  const goDark = async () => {
    sseRes?.destroy();
    sseRes = null;
    await new Promise<void>((r) => scripted.close(() => r()));
    await new Promise((r) => setTimeout(r, darkWindowMs));
  };
  const relight = async () => {
    await new Promise<void>((r) => scripted.listen(scriptedPort, "127.0.0.1", r));
    await until("node reconnects after outage", nodeConnected, 20_000);
    await until("thread is live again after outage", async () => {
      const t = await remoteThreadOnA();
      return Boolean(t && t.live !== false && t.lock?.reason !== "remote_disconnected");
    });
  };
  const nodeDisconnectedCount = () =>
    collected.filter(
      (ev) => ev.type === "federation.updated" && ev.action === "node_disconnected" && ev.nodeId === "spam-node-id",
    ).length;

  try {
    await until("spam guard thread aggregated", async () => Boolean(await remoteThreadOnA()), 20_000);
    const remoteId = (await remoteThreadOnA())!.id;
    const protectiveLockEvents = () =>
      collected.filter((ev) => ev.type === "session.lock_changed" && ev.threadId === remoteId).length;
    const remoteDisconnectedEvents = () =>
      collected.filter(
        (ev) => ev.type === "thread.updated" && ev.action === "remote_disconnected" && ev.threadId === remoteId,
      ).length;

    // 1. First outage: one announcement for the whole dark window, no matter
    //    how many reconnect attempts fail inside it.
    await goDark();
    assert.equal(nodeDisconnectedCount(), 1, "exactly one node_disconnected per outage");
    assert.equal(protectiveLockEvents(), 1, "exactly one protective lock event per outage");
    assert.equal(remoteDisconnectedEvents(), 1, "exactly one remote_disconnected per outage");
    assert.ok(!(await nodeConnected()), "node still offline inside the dark window");

    // 2. The outage ends: the node returns, threads unlock, and the dedup
    //    flag resets so the NEXT genuine outage can announce again.
    await relight();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(nodeDisconnectedCount(), 1, "no extra announcements after recovery");

    // 3. Second outage across several failed retries: again exactly one.
    await goDark();
    assert.equal(nodeDisconnectedCount(), 2, "a new outage announces again (flag was reset)");
    assert.equal(protectiveLockEvents(), 2);
    assert.equal(remoteDisconnectedEvents(), 2);
  } finally {
    unsubscribe();
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation: the SSE buffer cap env seam overrides the 2MB default", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  const prevCap = process.env.CONFLUX_FEDERATION_SSE_BUFFER_BYTES;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  process.env.CONFLUX_FEDERATION_SSE_BUFFER_BYTES = "65536";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-seamcap-a-"));
  const mkThread = (id: string) => mkFedThread("seamcap", id);

  // Same gated-flood shape as the default-cap test, but sized for the 64KB
  // seam: 100KB unterminated must trip it.
  let sseOpens = 0;
  let floodRes: import("node:http").ServerResponse | null = null;
  let floodReleased = false;
  const flood = `data: ${"x".repeat(100 * 1024)}`;
  const deliverFlood = () => {
    try {
      floodRes?.write(flood);
    } catch {
      // response already gone
    }
  };
  const { server: scripted, base: scriptedBase } = await startScriptedPeer((port) => (req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(fedInfoBody("seamcap-node-id", "seamcap-node", port));
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ seq: 1, threads: [mkThread("s-seam")] }));
      return;
    }
    if (req.url?.startsWith("/api/federation/events")) {
      sseOpens += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      if (sseOpens === 1) {
        floodRes = res;
        if (floodReleased) deliverFlood();
      }
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteThreadOnA = async (): Promise<AgentThread | undefined> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads.find((t) => t.id.endsWith("::s-seam"));
  };
  const nodeConnected = async () => {
    const res = (await fetch(`${baseA}/federation/nodes`)).json() as Promise<{
      nodes: Array<{ node_id: string; connected: boolean }>;
    }>;
    return Boolean((await res).nodes.find((n) => n.node_id === "seamcap-node-id")?.connected);
  };

  const protectiveAnnouncements: AgentThread[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => {
    const payload = ev.payload as Record<string, unknown> | undefined;
    if (ev.type === "thread.updated" && payload?.action === "remote_disconnected") {
      protectiveAnnouncements.push(payload.thread as AgentThread);
    }
  });

  try {
    await until("seam thread aggregated", async () => Boolean(await remoteThreadOnA()), 20_000);
    assert.ok(await nodeConnected(), "node starts connected before the flood");
    floodReleased = true;
    deliverFlood();
    await until("small cap still trips on overflow", () => protectiveAnnouncements.length >= 1);
    assert.equal(
      protectiveAnnouncements[0].lock?.reason,
      "remote_disconnected",
      "the env-tuned cap protects cached threads",
    );
    await until("seam-cap node recovers", async () => (await nodeConnected()) && sseOpens >= 2, 20_000);
  } finally {
    unsubscribe();
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    if (prevCap === undefined) delete process.env.CONFLUX_FEDERATION_SSE_BUFFER_BYTES;
    else process.env.CONFLUX_FEDERATION_SSE_BUFFER_BYTES = prevCap;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation: a snapshot landing after the stream died never revives the session", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  const prevSnapshotTimeout = process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "2000";
  // Generous timeout: the in-flight snapshot must SUCCEED at the transport
  // level and be discarded purely because its stream was torn down.
  process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS = "5000";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-latesnap-a-"));
  const mkThread = (id: string) => mkFedThread("latesnap", id);

  let sseRes: import("node:http").ServerResponse | null = null;
  const { server: scripted, base: scriptedBase } = await startScriptedPeer((port) => (req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(fedInfoBody("latesnap-node-id", "latesnap-node", port));
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      // Every snapshot answers, but slowly: the first response outlives the
      // SSE stream that requested it.
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ seq: 1, threads: [mkThread("s-late")] }));
      }, 1000);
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

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteThreadOnA = async (): Promise<AgentThread | undefined> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads.find((t) => t.id.endsWith("::s-late"));
  };

  // node_synced counts installs: without the liveness guard the late response
  // installs once AND the real reconnect installs again (2); with the guard
  // only the reconnect's install counts (1).
  let nodeSyncedCount = 0;
  const unsubscribe = subscribeLiveEvents((ev) => {
    const payload = ev.payload as Record<string, unknown> | undefined;
    if (ev.type === "federation.updated" && payload?.action === "node_synced" && payload?.node_id === "latesnap-node-id") {
      nodeSyncedCount += 1;
    }
  });

  try {
    // Wait for the first SSE stream + its slow snapshot to be in flight, then
    // kill the stream: the snapshot response arrives ~800ms later, while the
    // 2000ms reconnect backoff keeps any new attach from claiming it.
    await until("first stream open", () => sseRes !== null, 20_000);
    await new Promise((r) => setTimeout(r, 200));
    sseRes?.destroy();
    sseRes = null;
    // The reconnect at ~2s opens a fresh stream whose own (also slow)
    // snapshot installs at ~3.3s. Waiting past that window before counting
    // is what discriminates: WITHOUT the guard the late response installs at
    // ~1s AND the reconnect installs again (2); WITH it only the reconnect
    // ever installs (1).
    await until("reconnected snapshot installs the thread", async () => Boolean(await remoteThreadOnA()), 20_000);
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(
      nodeSyncedCount,
      1,
      "a snapshot that outlives its stream is discarded, not installed",
    );
  } finally {
    unsubscribe();
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    if (prevSnapshotTimeout === undefined) delete process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS;
    else process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS = prevSnapshotTimeout;
    await appA.close();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});

test("federation: a failed framesDropped resync enters the retry ladder instead of wedging", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  const prevSnapshotTimeout = process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  // Above request #1's 400ms delay so the FIRST snapshot installs (arming
  // framesDropped), while the never-answering resync still times out.
  process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS = "1000";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-fed-resync-a-"));
  const mkThread = (id: string) => mkFedThread("resync", id);

  // 1001 identical upserts overflow the 1000-frame buffer while the first
  // snapshot is still in flight, arming framesDropped for the install.
  let snapshotRequests = 0;
  let sseRes: import("node:http").ServerResponse | null = null;
  const { server: scripted, base: scriptedBase } = await startScriptedPeer((port) => (req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.setHeader("content-type", "application/json");
      res.end(fedInfoBody("resync-node-id", "resync-node", port));
      return;
    }
    if (req.url?.startsWith("/api/federation/threads")) {
      snapshotRequests += 1;
      if (snapshotRequests === 1) {
        // Slow enough for the 1001 frames to overflow the buffer first.
        setTimeout(() => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ seq: 1, threads: [mkThread("s-r1")] }));
        }, 400);
        return;
      }
      if (snapshotRequests === 2) {
        // The resync itself fails: never answer, let the 300ms timeout bite.
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ seq: 2, threads: [mkThread("s-r1"), mkThread("s-r2")] }));
      return;
    }
    if (req.url?.startsWith("/api/federation/events")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      const frame = `data: ${JSON.stringify({
        id: 3,
        type: "thread.updated",
        thread_id: "s-r2",
        payload: { action: "presence_online", thread: mkThread("s-r2") },
      })}\n\n`;
      sseRes = res;
      res.write(frame.repeat(1001));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const appA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    federationOptions: {
      enabled: true,
      probeIntervalMs: 150,
      manualPeers: [scriptedBase],
      useTailscaleDetector: false,
    },
  });

  const remoteIdsOnA = async (): Promise<string[]> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads
      .filter((t) => t.id.startsWith("remote::"))
      .map((t) => t.remote_thread_id ?? t.id);
  };

  try {
    // 1. The first install lands (s-r1 from the snapshot; s-r2 via the
    //    overflowed-but-replayed buffer) and arms the resync.
    await until("first install lands", async () => (await remoteIdsOnA()).includes("s-r1"), 20_000);
    await until("replayed overflow frame lands", async () => (await remoteIdsOnA()).includes("s-r2"));
    // 2. The resync (request #2) fails; without the retry wiring nothing
    //    would ever issue request #3 and the session would silently freeze.
    await until("failed resync escalates into another retry", async () => snapshotRequests >= 3, 20_000);
    // 3. The retry installs the authoritative pair and the session converges.
    await until("resync retry installs both threads", async () => {
      const ids = await remoteIdsOnA();
      return ids.includes("s-r1") && ids.includes("s-r2");
    });
  } finally {
    if (prevBackoff === undefined) delete process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
    else process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = prevBackoff;
    if (prevSnapshotTimeout === undefined) delete process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS;
    else process.env.CONFLUX_FEDERATION_SNAPSHOT_TIMEOUT_MS = prevSnapshotTimeout;
    await appA.close();
    sseRes?.end();
    await new Promise<void>((r) => scripted.close(() => r()));
    try {
      rmSync(dataA, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows handle lag; temp dirs are disposable.
    }
  }
});
