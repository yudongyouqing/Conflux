import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentThread } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { resetLiveEventBusForTest } from "../core/event-bus.js";
import { openDb, stopWalCheckpoint } from "../core/db.js";
import { insertThread } from "../core/threads/store.js";
import { initGitDir } from "./helpers.js";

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

async function until(desc: string, fn: () => Promise<boolean> | boolean, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for: ${desc}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/**
 * Scripted-peer SSE hygiene: dismiss / archive / offline payloads must REMOVE
 * cached remote threads (or refuse to insert ghosts), imported-offline threads
 * must survive, and removals older than the installed snapshot seq must not
 * delete entries the peer still exports.
 */
test("federation curation: aggregator removes dismissed/archived/offline remote threads and never resurrects ghosts", async () => {
  resetLiveEventBusForTest();
  const prevBackoff = process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS;
  process.env.CONFLUX_FEDERATION_RECONNECT_BACKOFF_MS = "200";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-curation-a-"));

  const mkThread = (id: string, over: Partial<AgentThread>): AgentThread =>
    ({
      id,
      project_id: null,
      name: `curation-${id}`,
      kind: "external",
      runtime: "claude",
      state: "idle",
      approval_mode: "ask",
      incoming_call_mode: "auto",
      host: "curation-node",
      workdir: "/tmp/curation",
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
          node_id: "curation-node-id",
          hostname: "curation-node",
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
  scripted.headersTimeout = 0;
  scripted.requestTimeout = 0;
  scripted.keepAliveTimeout = 30_000;
  const scriptedPort = (scripted.address() as { port: number }).port;
  const scriptedBase = `http://127.0.0.1:${scriptedPort}`;

  snapshot = [
    mkThread("d1", { heartbeat_at: new Date().toISOString(), live: true }),
    mkThread("a1", { heartbeat_at: new Date().toISOString(), live: true }),
    mkThread("o1", { heartbeat_at: new Date().toISOString(), live: true }),
    mkThread("r1", { heartbeat_at: new Date().toISOString(), live: true }),
  ];
  snapshotSeq = 200;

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

  const remoteThreadsOnA = async (): Promise<AgentThread[]> => {
    const res = (await fetch(`${baseA}/threads`)).json() as Promise<{ threads: AgentThread[] }>;
    return (await res).threads.filter((t) => t.id.startsWith("remote::"));
  };
  const remoteIdsOnA = async (): Promise<string[]> =>
    (await remoteThreadsOnA()).map((t) => t.remote_thread_id ?? t.id);

  try {
    await until("snapshot threads aggregated", async () => {
      const ids = await remoteIdsOnA();
      return ["d1", "a1", "o1", "r1"].every((id) => ids.includes(id));
    }, 20_000);

    // 1. dismiss (id-only payload) removes the cached remote thread.
    emit({ id: 210, type: "thread.updated", thread_id: "d1", payload: { action: "dismissed" } });
    await until("dismissed thread removed", async () => !(await remoteIdsOnA()).includes("d1"));

    // 2. archive action removes even though it carries a full thread payload.
    emit({
      id: 211,
      type: "thread.updated",
      thread_id: "a1",
      payload: { action: "archived", thread: mkThread("a1", { archived: true, live: true }) },
    });
    await until("archived thread removed", async () => !(await remoteIdsOnA()).includes("a1"));

    // 3. An offline payload (live: false) removes the existing entry instead of
    //    retaining a stale ghost.
    emit({
      id: 212,
      type: "thread.updated",
      thread_id: "o1",
      payload: { action: "renamed", thread: mkThread("o1", { live: false }) },
    });
    await until("offline thread removed", async () => !(await remoteIdsOnA()).includes("o1"));

    // 4. An offline payload for an unknown thread must NOT insert a ghost…
    emit({
      id: 213,
      type: "thread.updated",
      thread_id: "ghost",
      payload: { action: "heartbeat", thread: mkThread("ghost", { live: false }) },
    });
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!(await remoteIdsOnA()).includes("ghost"), "offline ghost must not be inserted");

    // …but an explicitly imported offline session IS cached and stays browsable.
    emit({
      id: 214,
      type: "thread.updated",
      thread_id: "imp1",
      payload: {
        action: "archive_imported",
        thread: mkThread("imp1", { live: false, origin: "observed", imported_at: new Date().toISOString() }),
      },
    });
    await until("imported offline session cached", async () => (await remoteIdsOnA()).includes("imp1"));
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(
      (await remoteIdsOnA()).includes("imp1"),
      "imported offline session must not be swept by later offline payloads",
    );

    // …and a generic offline update for an imported session keeps it cached
    // (the peer keeps exporting curated imports regardless of liveness).
    emit({
      id: 215,
      type: "thread.updated",
      thread_id: "imp1",
      payload: {
        action: "renamed",
        thread: mkThread("imp1", { live: false, origin: "observed", imported_at: new Date().toISOString() }),
      },
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(
      (await remoteIdsOnA()).includes("imp1"),
      "imported session survives a generic offline payload",
    );

    // …and explicit offline / presence_offline transitions flip the curated
    // import's liveness instead of evicting it from the aggregated cache.
    emit({ id: 216, type: "thread.updated", thread_id: "imp1", payload: { action: "offline" } });
    await until("offline transition keeps imported session with live=false", async () => {
      const t = (await remoteThreadsOnA()).find((x) => x.remote_thread_id === "imp1");
      return Boolean(t && t.live === false);
    });
    emit({ id: 217, type: "thread.updated", thread_id: "imp1", payload: { action: "presence_offline" } });
    await new Promise((r) => setTimeout(r, 400));
    const afterPresence = (await remoteThreadsOnA()).find((x) => x.remote_thread_id === "imp1");
    assert.ok(afterPresence, "presence_offline must keep the imported session cached");
    assert.equal(afterPresence?.live, false, "presence_offline only flips liveness");

    // …while an explicit dismiss still evicts even an imported session.
    emit({ id: 218, type: "thread.updated", thread_id: "imp1", payload: { action: "dismissed" } });
    await until("dismissed imported session removed", async () => !(await remoteIdsOnA()).includes("imp1"));

    // 5. A removal whose seq is at/below the installed snapshot must not delete
    //    an entry the snapshot still exports.
    emit({ id: 150, type: "thread.updated", thread_id: "r1", payload: { action: "dismissed" } });
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(
      (await remoteIdsOnA()).includes("r1"),
      "stale-seq removal must not delete a snapshot-exported entry",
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

/**
 * Two real nodes: dismissing a session on the peer propagates to the
 * aggregator over federation SSE, and the loopback archive proxy endpoints
 * browse & import real scanner-discovered sessions end-to-end.
 */
test("federation curation: dismiss propagates to peers; loopback archive browse & import return remote:: threads with imported_at", async () => {
  resetLiveEventBusForTest();
  // Short presence sweep so the test crosses ≥2 sweep ticks while watching
  // curated imports survive the online/offline transition machinery.
  const prevSweepMs = process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS;
  process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS = "200";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-cur2-a-"));
  const dataB = mkdtempSync(join(tmpdir(), "cfx-cur2-b-"));
  const claudeHome = mkdtempSync(join(tmpdir(), "cfx-cur2-claude-"));
  const repoDir = mkdtempSync(join(tmpdir(), "cfx-cur2-repo-"));
  // A real Git workdir: imports with ensure_project must register genuine
  // project directories, while noise dirs (bare temp paths) never mint rows.
  initGitDir(repoDir);
  const projDir = join(claudeHome, "projects", "C--repo");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(join(claudeHome, "sessions"), { recursive: true });

  // A live (locked, pid-verified) session that enters the federation online set.
  const liveSessionId = "sess-curation-live";
  const liveTranscript = join(projDir, `${liveSessionId}.jsonl`);
  writeFileSync(
    liveTranscript,
    `${JSON.stringify({
      type: "user",
      cwd: repoDir,
      message: { content: "远程节点上的任务" },
      timestamp: new Date().toISOString(),
    })}\n`,
    "utf8",
  );
  writeFileSync(
    join(claudeHome, "sessions", `${liveSessionId}.json`),
    JSON.stringify({ pid: process.pid, sessionId: liveSessionId, cwd: repoDir }),
    "utf8",
  );
  utimesSync(liveTranscript, new Date(), new Date());

  // A finished offline session that only the archive import flow can surface.
  const archiveSessionId = "sess-curation-archive";
  const archiveTranscript = join(projDir, `${archiveSessionId}.jsonl`);
  writeFileSync(
    archiveTranscript,
    `${JSON.stringify({
      type: "user",
      cwd: repoDir,
      message: { content: "归档的历史会话" },
      timestamp: new Date(Date.now() - 120_000).toISOString(),
    })}\n${JSON.stringify({
      type: "assistant",
      cwd: repoDir,
      message: { content: [{ type: "text", text: "已经完成。" }], stop_reason: "end_turn" },
      timestamp: new Date(Date.now() - 60_000).toISOString(),
    })}\n`,
    "utf8",
  );
  utimesSync(archiveTranscript, new Date(), new Date());

  const portA = await getFreePort();
  const portB = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const baseB = `http://127.0.0.1:${portB}`;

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

  const threadsOn = async (base: string): Promise<AgentThread[]> =>
    ((await (await fetch(`${base}/threads`)).json()) as { threads: AgentThread[] }).threads;

  try {
    const info = (await (await fetch(`${baseB}/api/federation/info`)).json()) as { node_id: string };
    assert.ok(info.node_id);

    // 1. A aggregates the peer's live session under a remote:: id.
    let liveRemote: AgentThread | undefined;
    await until("live session aggregated on A", async () => {
      const ts = await threadsOn(baseA);
      liveRemote = ts.find((t) => t.external_session_id === liveSessionId);
      return Boolean(liveRemote);
    });
    assert.ok(liveRemote);
    const liveLocalId = (await threadsOn(baseB)).find((t) => t.external_session_id === liveSessionId)!.id;

    // 2. Dismissing on B propagates over federation SSE and removes it from A.
    const dismissRes = await fetch(`${baseB}/threads/${liveLocalId}/dismiss`, { method: "POST" });
    assert.equal(dismissRes.status, 200);
    await until("dismissed session leaves A's aggregated list", async () => {
      const ts = await threadsOn(baseA);
      return !ts.some((t) => t.external_session_id === liveSessionId);
    });

    // 3. B's peer archive route lists the scanner-discovered sessions; the
    //    dismissed one counts as not-imported so it can come back.
    const peerArchive = (await (
      await fetch(`${baseB}/api/federation/archive?include_recent=1&catalog=1&limit=20`)
    ).json()) as {
      sessions: Array<{ external_session_id: string; already_imported: boolean; cwd: string }>;
      has_more: boolean;
    };
    assert.ok(
      peerArchive.sessions.some((s) => s.external_session_id === archiveSessionId),
      "offline archive session must be listed for peers",
    );
    assert.ok(
      peerArchive.sessions.some((s) => s.external_session_id === liveSessionId && !s.already_imported),
      "dismissed session stays re-importable",
    );
    assert.equal(peerArchive.has_more, false, "peer archive route forwards the completeness flag");

    // 4. Loopback proxy browse on A reaches the same list.
    const nodes = ((await (await fetch(`${baseA}/federation/nodes`)).json()) as {
      nodes: Array<{ node_id: string; connected: boolean }>;
    }).nodes;
    const nodeB = nodes.find((n) => n.node_id === info.node_id);
    assert.ok(nodeB?.connected);
    const proxyArchive = (await (
      await fetch(
        `${baseA}/federation/nodes/${encodeURIComponent(info.node_id)}/archive?include_recent=1&catalog=1&limit=20`,
      )
    ).json()) as {
      sessions: Array<{ external_session_id: string }>;
      has_more: boolean;
    };
    assert.ok(
      proxyArchive.sessions.some((s) => s.external_session_id === archiveSessionId),
      "loopback archive proxy lists the remote archive",
    );
    assert.equal(proxyArchive.has_more, false, "loopback archive proxy forwards the peer's completeness flag");
    const unknownNode = await fetch(`${baseA}/federation/nodes/node-missing/archive`);
    assert.equal(unknownNode.status, 404);

    // 5. Loopback proxy import returns a remote:: thread with imported_at and
    //    caches it in the aggregator so it shows up in A's thread list.
    const importRes = await fetch(
      `${baseA}/federation/nodes/${encodeURIComponent(info.node_id)}/archive/import`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runtime: "claude",
          external_session_id: archiveSessionId,
          ensure_project: true,
        }),
      },
    );
    assert.equal(importRes.status, 201);
    const importedThread = ((await importRes.json()) as { thread: AgentThread }).thread;
    assert.ok(
      importedThread.id.startsWith(`remote::${info.node_id}::`),
      "imported thread must be namespaced remote::",
    );
    assert.ok(importedThread.imported_at, "imported_at must be preserved on the remote thread");
    assert.equal(importedThread.origin, "observed");
    await until("imported remote thread cached in aggregator", async () => {
      const ts = await threadsOn(baseA);
      return ts.some((t) => t.id === importedThread.id && Boolean(t.imported_at));
    });
    // The remote machine also registered the project for the imported dir.
    const workspace = (await (
      await fetch(`${baseA}/federation/nodes/${encodeURIComponent(info.node_id)}/workspace`)
    ).json()) as { projects: Array<{ root_path: string }> };
    assert.ok(
      workspace.projects.some((p) => p.root_path.replace(/\\/g, "/") === repoDir.replace(/\\/g, "/")),
      "ensure_project registers the imported directory on the peer",
    );

    // 6. Re-import the previously-live (dismissed) session too, so both an
    //    offline import and a previously-live import sit in the caches.
    const reimportRes = await fetch(
      `${baseA}/federation/nodes/${encodeURIComponent(info.node_id)}/archive/import`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runtime: "claude",
          external_session_id: liveSessionId,
          ensure_project: true,
        }),
      },
    );
    assert.equal(reimportRes.status, 201);

    // 7. Presence sweeps converge without evicting curated imports: after
    //    ≥2 sweep ticks (200ms interval, ~550ms wait) both the peer's
    //    federation export and A's aggregated cache still list the imports.
    await new Promise((r) => setTimeout(r, 550));
    const exportB = ((await (
      await fetch(`${baseB}/api/federation/threads`)
    ).json()) as { threads: AgentThread[] }).threads;
    assert.ok(
      exportB.some((t) => t.external_session_id === archiveSessionId && Boolean(t.imported_at)),
      "peer federation export keeps the offline imported session across presence sweeps",
    );
    assert.ok(
      exportB.some((t) => t.external_session_id === liveSessionId && Boolean(t.imported_at)),
      "peer federation export keeps the previously-live imported session across presence sweeps",
    );
    const threadsOnAAfterSweeps = await threadsOn(baseA);
    assert.ok(
      threadsOnAAfterSweeps.some(
        (t) => t.id === importedThread.id && Boolean(t.imported_at),
      ),
      "aggregator keeps the imported remote session across presence sweep ticks",
    );
    assert.ok(
      threadsOnAAfterSweeps.some((t) => t.external_session_id === liveSessionId && Boolean(t.imported_at)),
      "aggregator keeps the previously-live imported remote session across sweep ticks",
    );

    // 7b. Flip the external heartbeat TTL to zero so the previously-live
    //     re-imported session genuinely crosses the online→offline boundary,
    //     then confirm ≥2 more sweep ticks keep both imports everywhere.
    const prevTtl = process.env.CONFLUX_PEER_TTL_MS;
    process.env.CONFLUX_PEER_TTL_MS = "0";
    try {
      await new Promise((r) => setTimeout(r, 550));
      const exportAfterTtl = ((await (
        await fetch(`${baseB}/api/federation/threads`)
      ).json()) as { threads: AgentThread[] }).threads;
      assert.ok(
        exportAfterTtl.some((t) => t.external_session_id === liveSessionId && Boolean(t.imported_at)),
        "peer export keeps the imported session through its offline transition",
      );
      const onAAfterTtl = await threadsOn(baseA);
      assert.ok(
        onAAfterTtl.some((t) => t.external_session_id === liveSessionId && Boolean(t.imported_at)),
        "aggregator keeps the imported session through its offline transition",
      );
      assert.ok(
        onAAfterTtl.some(
          (t) =>
            t.external_session_id === liveSessionId &&
            Boolean(t.imported_at) &&
            t.live === true,
        ),
        "presence sweep must not emit offline transitions for curated imports",
      );
      assert.ok(
        onAAfterTtl.some((t) => t.id === importedThread.id && Boolean(t.imported_at)),
        "aggregator keeps the offline import through the TTL flip sweeps",
      );
    } finally {
      if (prevTtl === undefined) delete process.env.CONFLUX_PEER_TTL_MS;
      else process.env.CONFLUX_PEER_TTL_MS = prevTtl;
    }

    // 8. Strict body validation on both federation archive-import endpoints:
    //    non-string external_session_id and unsupported runtime both 400.
    for (const badBody of [
      { runtime: "claude", external_session_id: 5 },
      { runtime: "invalid", external_session_id: "some-session" },
    ]) {
      const peerRes = await fetch(`${baseB}/api/federation/archive/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badBody),
      });
      assert.equal(peerRes.status, 400, `peer import must reject ${JSON.stringify(badBody)}`);
      const proxyRes = await fetch(
        `${baseA}/federation/nodes/${encodeURIComponent(info.node_id)}/archive/import`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(badBody),
        },
      );
      assert.equal(proxyRes.status, 400, `proxy import must reject ${JSON.stringify(badBody)}`);
    }

    // 9. Stopped managed thread parity & POST /threads/:id/adopt (local + federated):
    const projRes = await fetch(`${baseB}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root_path: repoDir, name: "parity-repo" }),
    });
    assert.ok(projRes.status === 200 || projRes.status === 201);
    const { project: remoteProj } = (await projRes.json()) as { project: { id: number } };
    const dbB = openDb({ dbPath: join(dataB, "conflux-v2.db"), dataDir: dataB } as never);
    let managedStopped: AgentThread;
    let liveObs: AgentThread;
    try {
      managedStopped = insertThread(dbB, {
        project_id: remoteProj.id,
        name: "Stopped Managed On B",
        kind: "managed",
        origin: "managed",
        runtime: "claude",
        state: "stopped",
        workdir: repoDir,
      });
      liveObs = insertThread(dbB, {
        project_id: null,
        name: "Active Observed On B",
        kind: "external",
        origin: "observed",
        runtime: "claude",
        state: "running",
        workdir: repoDir,
        external_session_id: "sess-adopt-remote",
        heartbeat_at: new Date().toISOString(),
      });
    } finally {
      stopWalCheckpoint(dbB);
      dbB.close();
    }
    const exportWithStopped = ((await (
      await fetch(`${baseB}/api/federation/threads`)
    ).json()) as { threads: AgentThread[] }).threads;
    const exportedManaged = exportWithStopped.find((t) => t.id === managedStopped.id);
    assert.ok(exportedManaged, "stopped managed thread must be exported for 1:1 remote parity");
    assert.equal(exportedManaged.project_id, remoteProj.id);

    // Adopt a live observed thread on B via A's federated /threads/:id/adopt proxy.
    const remoteAdoptId = `remote::${info.node_id}::${liveObs.id}`;
    const adoptRes = await fetch(`${baseA}/threads/${encodeURIComponent(remoteAdoptId)}/adopt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: remoteProj.id }),
    });
    assert.equal(adoptRes.status, 200, "federated POST /threads/:id/adopt must succeed");
    const { thread: adopted } = (await adoptRes.json()) as { thread: AgentThread };
    assert.equal(adopted.id, remoteAdoptId);
    assert.equal(adopted.project_id, remoteProj.id);
    assert.ok(adopted.imported_at, "adopted thread must stamp imported_at");
    const cachedAfterAdopt = (await threadsOn(baseA)).find((t) => t.id === remoteAdoptId);
    assert.equal(cachedAfterAdopt?.project_id, remoteProj.id);
    assert.ok(cachedAfterAdopt?.imported_at);
  } finally {
    if (prevSweepMs === undefined) delete process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS;
    else process.env.CONFLUX_FEDERATION_PRESENCE_SWEEP_MS = prevSweepMs;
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
