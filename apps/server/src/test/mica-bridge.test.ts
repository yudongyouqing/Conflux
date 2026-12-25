import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { LiveEventType, MicaPaneInfo, MicaReadResult, ThreadState } from "@conflux/shared";
import { ensureMcpThread } from "../mcp/server.js";
import { startHttpServer } from "../http/server.js";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { insertThread, updateThread, getThread } from "../core/threads/store.js";
import { publishLiveEvent, resetLiveEventBusForTest } from "../core/event-bus.js";
import {
  createDefaultMicaRunner,
  MICA_TIMEOUTS,
  MicaCliError,
  type MicaRunResult,
  type MicaRunner,
} from "../core/mica/client.js";
import { MicaBridgeService, getMicaBridge, startMicaBridge, stopMicaBridge } from "../core/mica/watcher.js";

// The shim doubles as the module owning the cross-process lock + atomic
// replace discipline; the test mutates state through the same helpers so it
// can never tear or clobber a concurrently running shim process.
const nodeRequire = createRequire(import.meta.url);
const { withStateLock, saveStateAtomic, loadStateRetrying } = nodeRequire("./mica-shim.cjs") as {
  withStateLock<T>(statePath: string, run: () => T): T;
  saveStateAtomic(statePath: string, state: ShimState): void;
  loadStateRetrying(statePath: string): ShimState | null;
};

const SHIM = fileURLToPath(new URL("./mica-shim.cjs", import.meta.url));

interface ShimState {
  panes: MicaPaneInfo[];
  watchers: Array<{ pid: number; at: number }>;
}

type ShimLogName = "opens" | "focuses" | "sent" | "badges" | "events";

interface ShimOpenRecord {
  mode: string;
  cwd: string;
  command: string | null;
  env: Record<string, string>;
}

interface ShimSentRecord {
  pane_id: number;
  text: string;
  literal: boolean;
}

interface ShimBadgeRecord {
  pane_id: number;
  state: string;
  text: string | null;
  sticky: boolean;
}

/**
 * Runner that routes every mica invocation into the state-file shim so the
 * bridge under test never touches a real GUI.
 */
function createShimRunner(statePath: string, hangCommands: string[] = []): MicaRunner {
  const env = {
    ...process.env,
    MICA_SHIM_STATE: statePath,
    ...(hangCommands.length > 0 ? { MICA_SHIM_HANG: hangCommands.join(",") } : {}),
  };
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
            // Match the default runner: execFile timeouts surface as
            // killed+SIGTERM with a null code, not a string errno.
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

async function startServer(
  dataDir: string,
  runner: MicaRunner,
): Promise<{ app: FastifyInstance; baseUrl: string }> {
  const port = await getFreePort();
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    micaBridgeOptions: {
      createRunner: () => runner,
      badgeDebounceMs: 40,
      reconnectBaseMs: 80,
      notRunningRetryMs: 150,
    },
  });
  return { app, baseUrl: `http://127.0.0.1:${port}` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readShimState(statePath: string): ShimState {
  const state = loadStateRetrying(statePath);
  assert.ok(state, `shim state file missing or unreadable: ${statePath}`);
  return state;
}

function readShimLog<T>(statePath: string, name: ShimLogName): T[] {
  try {
    return readFileSync(`${statePath}.${name}.ndjson`, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

function appendShimEvent(statePath: string, ev: Record<string, unknown>): void {
  appendFileSync(`${statePath}.events.ndjson`, `${JSON.stringify(ev)}\n`);
}

function readWatcherBeat(statePath: string): { pid: number; at: number } | null {
  try {
    return JSON.parse(readFileSync(`${statePath}.beat`, "utf8")) as { pid: number; at: number };
  } catch {
    return null;
  }
}

function mutateShimState(statePath: string, mutate: (s: ShimState) => void): void {
  // Same lock + atomic replace the shim uses: a plain write here races every
  // concurrent shim process and used to clobber panes/watchers mid-test.
  withStateLock(statePath, () => {
    const s = loadStateRetrying(statePath);
    assert.ok(s, `shim state file missing or unreadable: ${statePath}`);
    mutate(s);
    saveStateAtomic(statePath, s);
  });
}

async function pollUntil(
  cond: () => boolean,
  opts: { timeoutMs?: number; label?: string; detail?: () => string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const started = Date.now();
  for (;;) {
    if (cond()) return;
    if (Date.now() - started > timeoutMs) {
      const detail = opts.detail ? `; ${opts.detail()}` : "";
      throw new Error(`pollUntil timeout: ${opts.label ?? "condition"}${detail}`);
    }
    await sleep(60);
  }
}

function jsonPost(baseUrl: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("mica routes degrade gracefully when the CLI is missing", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-missing-"));
  const { app, baseUrl } = await startServer(
    dataDir,
    createDefaultMicaRunner(join(dataDir, "missing", "mica.exe")),
  );
  try {
    const status = (await fetch(`${baseUrl}/mica/status`).then((r) => r.json())) as {
      available: boolean;
      running: boolean;
      panes: unknown[];
    };
    assert.equal(status.available, false);
    assert.equal(status.running, false);
    assert.deepEqual(status.panes, []);
    const panes = (await fetch(`${baseUrl}/mica/panes`).then((r) => r.json())) as {
      running: boolean;
      panes: unknown[];
    };
    assert.equal(panes.running, false);
    assert.deepEqual(panes.panes, []);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("mica status reports installed-but-not-running when no instance exists", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-idle-"));
  // State file intentionally absent: the shim treats that as "no GUI running".
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(join(dataDir, "state.json")));
  try {
    const status = (await fetch(`${baseUrl}/mica/status`).then((r) => r.json())) as {
      available: boolean;
      running: boolean;
      panes: unknown[];
    };
    assert.equal(status.available, true);
    assert.equal(status.running, false);
    assert.deepEqual(status.panes, []);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("a wedged mica list surfaces a timeout (504), never a silent not-running", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-hang-"));
  const { app, baseUrl } = await startServer(
    dataDir,
    createShimRunner(join(dataDir, "state.json"), ["list"]),
  );
  const savedListTimeout = MICA_TIMEOUTS.list;
  (MICA_TIMEOUTS as { list: number }).list = 150;
  try {
    const res = await fetch(`${baseUrl}/mica/status`);
    assert.equal(res.status, 504);
    const panesRes = await fetch(`${baseUrl}/mica/panes`);
    assert.equal(panesRes.status, 504);
  } finally {
    (MICA_TIMEOUTS as { list: number }).list = savedListTimeout;
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("mica open binds thread with cwd+env, reuse focuses, attach/unbind/send/read/badge, bad_target cleanup, watch unbind and badge auto-sync", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-flow-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-mica-flow-repo-"));
  const statePath = join(dataDir, "state.json");
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));

  const sseAbort = new AbortController();
  const sseChunks: string[] = [];
  const sseRes = await fetch(`${baseUrl}/live/events`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  const sseDrain = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // aborted on teardown
    }
  })();

  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });
  const thread = insertThread(db, {
    project_id: null,
    name: "mica-agent 测试线程",
    kind: "external",
    runtime: "claude",
    workdir: repoDir,
  });

  const badgeSyncTick = (state: ThreadState) => {
    updateThread(db, thread.id, { state });
    publishLiveEvent({ type: "thread.updated", thread_id: thread.id, payload: { action: "test" } });
  };

  try {
    // ---- open: exact cwd + session env, binding persisted
    let res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, { mode: "tab" });
    assert.equal(res.status, 200);
    const opened = (await res.json()) as {
      pane: MicaPaneInfo;
      thread: { mica_pane_id: number | null };
      reused: boolean;
    };
    assert.equal(opened.reused, false);
    const paneA = opened.pane.pane_id;
    assert.ok(paneA > 0);
    assert.equal(opened.thread.mica_pane_id, paneA);
    assert.equal(getThread(db, thread.id)?.mica_pane_id, paneA);
    const opens = readShimLog<ShimOpenRecord>(statePath, "opens");
    assert.equal(opens.length, 1);
    assert.equal(opens[0].mode, "new-tab");
    assert.equal(opens[0].cwd, repoDir);
    assert.equal(opens[0].env.CONFLUX_SESSION_ID, thread.id);
    assert.equal(opens[0].env.CONFLUX_THREAD_NAME, thread.name);

    // ---- repeat open without force_new reuses and focuses the bound pane
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, {});
    assert.equal(res.status, 200);
    const reused = (await res.json()) as { reused: boolean; pane: MicaPaneInfo };
    assert.equal(reused.reused, true);
    assert.equal(reused.pane.pane_id, paneA);
    assert.equal(readShimLog(statePath, "focuses").length, 1);
    assert.equal(readShimState(statePath).panes.length, 1);

    // ---- attach an existing pane; reject unknown panes
    mutateShimState(statePath, (s) => {
      s.panes.push({
        window_id: 1,
        tab_index: 9,
        pane_id: 777,
        pid: null,
        cwd: repoDir,
        title: "external",
        is_active: false,
        is_focused: false,
        is_quick_terminal: false,
        prompt_state: "idle",
        last_exit_code: null,
        badge: null,
      });
    });
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/attach`, { pane_id: 777 });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { thread: { mica_pane_id: number | null } }).thread.mica_pane_id, 777);
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/attach`, { pane_id: 99999 });
    assert.equal(res.status, 404);

    // ---- unbind keeps the terminal alive
    res = await fetch(`${baseUrl}/threads/${thread.id}/mica`, { method: "DELETE" });
    assert.equal(res.status, 200);
    assert.equal(getThread(db, thread.id)?.mica_pane_id, null);
    assert.equal(readShimState(statePath).panes.length, 2);

    // ---- re-open, then send (escape Enter + literal modes)
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, { mode: "window" });
    assert.equal(res.status, 200);
    const paneB = ((await res.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    assert.equal(readShimLog<ShimOpenRecord>(statePath, "opens").at(-1)?.mode, "new-window");

    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/send`, {
      text: "npm test",
      submit: true,
    });
    assert.equal(res.status, 200);
    let sent = readShimLog<ShimSentRecord>(statePath, "sent");
    assert.deepEqual(sent.at(-1), { pane_id: paneB, text: "npm test\\r", literal: false });

    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/send`, {
      text: "pwd",
      submit: true,
      literal: true,
    });
    assert.equal(res.status, 200);
    sent = readShimLog<ShimSentRecord>(statePath, "sent");
    assert.deepEqual(sent.slice(-2), [
      { pane_id: paneB, text: "pwd", literal: true },
      { pane_id: paneB, text: "\\r", literal: false },
    ]);

    // ---- read returns a side-effect-free snapshot
    const readRes = (await fetch(
      `${baseUrl}/threads/${thread.id}/mica/read?scrollback=1&lines=80`,
    ).then((r) => r.json())) as MicaReadResult;
    assert.equal(readRes.pane_id, paneB);
    assert.ok(readRes.cols > 0);
    assert.ok(readRes.text.includes("simulated screen"));

    // ---- explicit badge round trip
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/badge`, {
      state: "attention",
      text: "hi",
      sticky: true,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(readShimLog<ShimBadgeRecord>(statePath, "badges").at(-1), {
      pane_id: paneB,
      state: "attention",
      text: "hi",
      sticky: true,
    });

    // ---- bad_target on focus clears the stale binding
    mutateShimState(statePath, (s) => {
      s.panes = s.panes.filter((p) => p.pane_id !== paneB);
    });
    res = await fetch(`${baseUrl}/threads/${thread.id}/mica/focus`, { method: "POST" });
    assert.equal(res.status, 404);
    await pollUntil(() => getThread(db, thread.id)?.mica_pane_id == null, {
      label: "bad_target unbind",
    });

    // ---- watch stream: pane_closed unbinds and broadcasts mica.updated
    // Wait for the previous watcher to wind down first, then for a watcher
    // whose heartbeat postdates this reopen AND has a fresh pid — that closes
    // the cursor-snapshot race between spawning the watcher and appending the
    // event (a stalled machine could otherwise let the old pid masquerade).
    let staleWatcherPid: number | null = null;
    await pollUntil(() => {
      const beat = readWatcherBeat(statePath);
      if (!beat || Date.now() - beat.at > 600) return true;
      staleWatcherPid = beat.pid;
      return false;
    }, { label: "previous watcher wound down" });
    const reopenAt = Date.now();
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, {});
    const paneC = ((await res.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    await pollUntil(() => {
      const beat = readWatcherBeat(statePath);
      return Boolean(beat && beat.at >= reopenAt && beat.pid !== staleWatcherPid);
    }, { label: "live watcher after reopen" });
    appendShimEvent(statePath, { type: "pane_closed", pane_id: paneC });
    await pollUntil(() => getThread(db, thread.id)?.mica_pane_id == null, {
      label: "pane_closed unbind",
    });
    await sleep(200);
    assert.ok(sseChunks.join("").includes("mica.updated"), "mica.updated must reach SSE");

    // ---- thread state changes mirror onto the Mica badge
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, {});
    const paneD = ((await res.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    const lastBadgeFor = (paneId: number) =>
      readShimLog<ShimBadgeRecord>(statePath, "badges")
        .filter((b) => b.pane_id === paneId)
        .at(-1);

    badgeSyncTick("waiting_approval");
    await pollUntil(
      () =>
        lastBadgeFor(paneD)?.state === "attention" && lastBadgeFor(paneD)?.text === "等待审批",
      { label: "attention badge on waiting_approval", detail: () => JSON.stringify(lastBadgeFor(paneD)) },
    );

    badgeSyncTick("running");
    await pollUntil(
      () =>
        lastBadgeFor(paneD)?.state === "running" &&
        lastBadgeFor(paneD)?.text === thread.name.slice(0, 32),
      { label: "running badge", detail: () => JSON.stringify(lastBadgeFor(paneD)) },
    );

    badgeSyncTick("stopped");
    await pollUntil(() => lastBadgeFor(paneD)?.state === "none", {
      label: "cleared badge on stopped",
      detail: () => JSON.stringify(lastBadgeFor(paneD)),
    });
  } finally {
    sseAbort.abort();
    await sseDrain;
    await app.close();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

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

test("Streamable HTTP /mcp exposes read_mica_snapshot for bound threads, explicit pane_id, and bad_target cleanup", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-mcp-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-mica-mcp-repo-"));
  const statePath = join(dataDir, "state.json");
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));

  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });

  try {
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Conflux-Session-Id": "mcp-mica-caller",
        "X-Conflux-Host": "win-dev",
        "X-Conflux-Cwd": repoDir,
        "X-Conflux-Name": encodeURIComponent("MCP Mica Caller"),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "mica-mcp-test", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get("mcp-session-id");
    assert.ok(sid, "MCP session id must be returned");

    const mcpCall = async (id: number, method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sid!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      assert.equal(res.status, 200);
      return parseMcpSseOrJson(await res.text());
    };

    // 1. tools/list exposes read_mica_snapshot alongside golden tools
    const listed = await mcpCall(2, "tools/list", {});
    assert.ok(JSON.stringify(listed).includes("read_mica_snapshot"));

    // 2. Calling read_mica_snapshot before binding returns a clear isError tool result
    const unbound = await mcpCall(3, "tools/call", {
      name: "read_mica_snapshot",
      arguments: {},
    });
    const unboundResult = unbound.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(unboundResult.isError, true);
    assert.match(unboundResult.content[0].text, /not bound/i);

    // 3. Open a Mica pane for this thread, send a command, and read via MCP
    const openRes = await jsonPost(baseUrl, `/threads/mcp-mica-caller/mica/open`, { mode: "tab" });
    assert.equal(openRes.status, 200);
    const opened = (await openRes.json()) as { pane: MicaPaneInfo };
    const paneId = opened.pane.pane_id;
    await jsonPost(baseUrl, `/threads/mcp-mica-caller/mica/send`, {
      text: "echo MCP_SNAPSHOT_OK",
      submit: true,
      literal: true,
    });

    // list_peers surfaces mica_pane_id so peers can discover bound terminals
    const peersMsg = await mcpCall(4, "tools/call", {
      name: "list_peers",
      arguments: { include_offline: true },
    });
    const peersBody = JSON.parse(
      ((peersMsg.result as { content: Array<{ text: string }> }).content[0]).text,
    ) as { peers: Array<{ id: string; mica_pane_id: number | null }> };
    const selfPeer = peersBody.peers.find((p) => p.id === "mcp-mica-caller");
    assert.equal(selfPeer?.mica_pane_id, paneId);

    const snapMsg = await mcpCall(5, "tools/call", {
      name: "read_mica_snapshot",
      arguments: { scrollback: true, lines: 42 },
    });
    const snapResult = snapMsg.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!snapResult.isError, `expected clean snapshot, got: ${JSON.stringify(snapResult)}`);
    const snapPayload = JSON.parse(snapResult.content[0].text) as MicaReadResult & {
      thread_id: string | null;
    };
    assert.equal(snapPayload.thread_id, "mcp-mica-caller");
    assert.equal(snapPayload.pane_id, paneId);
    assert.match(snapPayload.text, /simulated screen for pane/);
    assert.match(snapPayload.text, /\(scrollback\)/);
    assert.match(snapPayload.text, /\(lines=42\)/);

    // 4. Explicit pane_id works without thread_id lookup
    const directMsg = await mcpCall(6, "tools/call", {
      name: "read_mica_snapshot",
      arguments: { pane_id: paneId, scrollback: false, lines: 15 },
    });
    const directPayload = JSON.parse(
      ((directMsg.result as { content: Array<{ text: string }> }).content[0]).text,
    ) as MicaReadResult & { thread_id: string | null };
    assert.equal(directPayload.thread_id, null);
    assert.equal(directPayload.pane_id, paneId);
    assert.ok(!directPayload.text.includes("(scrollback)"));
    assert.match(directPayload.text, /\(lines=15\)/);

    // 5. bad_target clears the stale thread binding automatically
    mutateShimState(statePath, (s) => {
      s.panes = s.panes.filter((p) => p.pane_id !== paneId);
    });
    const staleMsg = await mcpCall(7, "tools/call", {
      name: "read_mica_snapshot",
      arguments: {},
    });
    const staleResult = staleMsg.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(staleResult.isError, true);
    assert.match(staleResult.content[0].text, /stale binding cleared/i);
    assert.equal(getThread(db, "mcp-mica-caller")?.mica_pane_id, null);
  } finally {
    await app.close();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("Hook heartbeat and Streamable HTTP bind local Mica panes with one watch", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-autobind-"));
  const statePath = join(dataDir, "state.json");
  const localHost = hostname() || "localhost";
  writeFileSync(statePath, JSON.stringify({
    panes: [7, 8, 9].map((pane_id) => ({ pane_id, cwd: dataDir })),
    watchers: [],
  }));
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));
  const db = openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db"), scope: "global" });
  const savedPaneId = process.env.MICA_PANE_ID;
  try {
    const heartbeat = async (fields: Record<string, unknown>) => {
      const res = await jsonPost(baseUrl, "/mesh/peers/heartbeat", {
        session_id: "mica-hook-peer", host: localHost, cwd: dataDir, runtime: "codex", ...fields,
      });
      assert.equal(res.status, 200);
      return (await res.json()).peer;
    };
    assert.equal((await heartbeat({ mica_pane_id: 7 })).mica_pane_id, 7);
    await pollUntil(() => readShimState(statePath).watchers.length > 0, { label: "auto-bind watch" });
    await pollUntil(() => {
      try {
        return readShimLog<ShimBadgeRecord>(statePath, "badges").some((badge) => badge.pane_id === 7);
      } catch {
        return false;
      }
    }, { label: "auto-bind badge" });

    process.env.MICA_PANE_ID = "9";
    assert.equal((await heartbeat({})).mica_pane_id, 7);
    for (const mica_pane_id of [null, 0, -3, 1.5, Number.MAX_SAFE_INTEGER + 1, "0x8", true]) {
      assert.equal((await heartbeat({ mica_pane_id })).mica_pane_id, 7);
    }
    assert.equal((await heartbeat({ mica_pane_id: 8 })).mica_pane_id, 8);
    const remoteHost = "remote-fixture.invalid";
    const remote = { session_id: "mica-remote-peer", host: remoteHost };
    assert.equal((await heartbeat(remote)).mica_pane_id, null);
    assert.equal((await heartbeat({ ...remote, mica_pane_id: 8 })).mica_pane_id, null);
    assert.equal(getThread(db, await ensureMcpThread(db, {
      id: "mcp-remote", project_dir: dataDir, host: remoteHost,
    }))?.mica_pane_id, null);
    assert.equal(getThread(db, await ensureMcpThread(db, {
      id: "mcp-local", project_dir: dataDir, host: localHost,
    }))?.mica_pane_id, 9);

    const hookEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "MICA_PANE_ID"),
    );
    const hook = spawn(process.execPath, [
      "--import", "tsx", fileURLToPath(new URL("../index.ts", import.meta.url)),
      "hook", "check", "--hub", baseUrl, "--runtime", "codex",
      "--session-id", "mica-cli-peer", "--cwd", dataDir,
    ], { stdio: "ignore", windowsHide: true, env: { ...hookEnv, mica_pane_id: "7" } });
    const exit = await new Promise((resolve, reject) => {
      hook.once("error", reject);
      hook.once("exit", resolve);
    });
    assert.equal(exit, 0);
    assert.equal(getThread(db, "mica-cli-peer")?.mica_pane_id, 7);

    const mcp = (id: number, method: string, params: object, headers: Record<string, string>) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
    const init = await mcp(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mica-autobind-test", version: "1.0.0" },
    }, {
      "X-Conflux-Host": localHost,
      "X-Conflux-Cwd": encodeURIComponent(dataDir),
      "X-Conflux-Session-Id": "mica-http-peer",
      "X-Conflux-Mica-Pane-Id": "8",
    });
    assert.equal(init.status, 200);
    const sessionId = init.headers.get("mcp-session-id");
    assert.ok(sessionId);
    await init.text();
    assert.equal(getThread(db, "mica-http-peer")?.mica_pane_id, 8);
    const snapshot = await mcp(2, "tools/call", {
      name: "read_mica_snapshot",
      arguments: {},
    }, { "mcp-session-id": sessionId });
    assert.equal(snapshot.status, 200);
    const result = parseMcpSseOrJson(await snapshot.text()).result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assert.ok(!result.isError, result.content[0].text);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.pane_id, 8);
    assert.equal(payload.thread_id, "mica-http-peer");
    assert.match(payload.text, /simulated screen for pane #8/);
    assert.equal(readShimState(statePath).watchers.length, 1);
  } finally {
    if (savedPaneId === undefined) delete process.env.MICA_PANE_ID;
    else process.env.MICA_PANE_ID = savedPaneId;
    await app.close();
    stopWalCheckpoint(db);
    db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("mica open mode=split anchors beside the binding with direction, env and cwd", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-split-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-mica-split-repo-"));
  const statePath = join(dataDir, "state.json");
  // Split anchors to a live instance; seed one running pane like a real
  // "Mica already open" machine.
  saveStateAtomic(statePath, { panes: [{ pane_id: 1, cwd: dataDir }], watchers: [] });
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));
  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });
  const thread = insertThread(db, {
    project_id: null,
    name: "split 测试线程",
    kind: "external",
    runtime: "claude",
    workdir: repoDir,
  });
  try {
    // Unbound: split anchors to the focused pane (no --target) and binds.
    let res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, {
      mode: "split",
      direction: "down",
    });
    assert.equal(res.status, 200);
    const paneA = ((await res.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    const first = readShimLog<ShimOpenRecord & { direction?: string; target?: number | null }>(
      statePath,
      "opens",
    ).at(-1)!;
    assert.equal(first.mode, "split");
    assert.equal(first.direction, "down");
    assert.equal(first.target, null);
    assert.equal(first.cwd, repoDir);
    assert.equal(first.env.CONFLUX_SESSION_ID, thread.id);
    assert.equal(getThread(db, thread.id)?.mica_pane_id, paneA);

    // Bound: split re-anchors beside the current binding and rebinds to the
    // freshly created pane.
    res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, { mode: "split" });
    assert.equal(res.status, 200);
    const opened = (await res.json()) as { pane: MicaPaneInfo; reused: boolean };
    const paneB = opened.pane.pane_id;
    assert.notEqual(paneB, paneA);
    assert.equal(opened.reused, false);
    const second = readShimLog<ShimOpenRecord & { direction?: string; target?: number | null }>(
      statePath,
      "opens",
    ).at(-1)!;
    assert.equal(second.direction, "right", "omitted direction defaults to right");
    assert.equal(second.target, paneA);
    assert.equal(getThread(db, thread.id)?.mica_pane_id, paneB);

    // The pane_created stream event flows for split panes too.
    await pollUntil(
      () =>
        readShimLog<{ type: string; pane_id: number }>(statePath, "events").some(
          (ev) => ev.type === "pane_created" && ev.pane_id === paneB,
        ),
      { label: "split pane_created logged" },
    );
  } finally {
    await app.close();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("mica open mode=split degrades to a plain tab when no instance runs yet", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-split-cold-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-mica-split-cold-repo-"));
  const statePath = join(dataDir, "state.json");
  // No state file: no running Mica instance.
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));
  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });
  const thread = insertThread(db, {
    project_id: null,
    name: "split 冷启动线程",
    kind: "external",
    runtime: "claude",
    workdir: repoDir,
  });
  try {
    const res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, {
      mode: "split",
      direction: "down",
    });
    assert.equal(res.status, 200);
    const pane = (await res.json()) as { pane: MicaPaneInfo; reused: boolean };
    assert.ok(pane.pane.pane_id > 0);
    assert.equal(pane.reused, false);
    assert.equal(getThread(db, thread.id)?.mica_pane_id, pane.pane.pane_id);
    const opens = readShimLog<ShimOpenRecord>(statePath, "opens");
    assert.equal(opens.at(-1)?.mode, "new-tab", "cold split falls back to a tab open");
  } finally {
    await app.close();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("session.lock_changed run-lock state mirrors onto the bound pane badge", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-lock-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-mica-lock-repo-"));
  const statePath = join(dataDir, "state.json");
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));
  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });
  const thread = insertThread(db, {
    project_id: null,
    name: "lock 徽标线程",
    kind: "external",
    runtime: "claude",
    workdir: repoDir,
  });
  const lockTick = (locked: boolean) => {
    // Published by the local discovery coordinator when the unified run-lock
    // engages/releases; matched as a plain string by the bridge.
    publishLiveEvent({
      type: "session.lock_changed" as LiveEventType,
      thread_id: thread.id,
      payload: { lock: { locked, reason: locked ? "test" : "" } },
    });
  };
  try {
    const res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, { mode: "tab" });
    assert.equal(res.status, 200);
    const paneId = ((await res.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    const lastBadge = () =>
      readShimLog<ShimBadgeRecord>(statePath, "badges")
        .filter((b) => b.pane_id === paneId)
        .at(-1);

    // Locked while the thread state stays idle: the lock is the truth.
    lockTick(true);
    await pollUntil(
      () => lastBadge()?.state === "running" && lastBadge()?.text === thread.name.slice(0, 32),
      { label: "running badge on lock engaged", detail: () => JSON.stringify(lastBadge()) },
    );

    // Released: falls back to idle even though the thread state never moved.
    lockTick(false);
    await pollUntil(() => lastBadge()?.state === "idle", {
      label: "idle badge on lock released",
      detail: () => JSON.stringify(lastBadge()),
    });

    // Pending approval outranks the lock.
    updateThread(db, thread.id, { state: "waiting_approval" });
    publishLiveEvent({
      type: "thread.updated",
      thread_id: thread.id,
      payload: { action: "test" },
    });
    await pollUntil(
      () => lastBadge()?.state === "attention" && lastBadge()?.text === "等待审批",
      { label: "attention badge outranks lock", detail: () => JSON.stringify(lastBadge()) },
    );

    // Stopping a thread after a lock release must clear the badge to "none"
    // rather than staying pinned to "idle" by the previous lock hint.
    updateThread(db, thread.id, { state: "stopped" });
    publishLiveEvent({
      type: "thread.updated",
      thread_id: thread.id,
      payload: { action: "test" },
    });
    await pollUntil(() => lastBadge()?.state === "none", {
      label: "stopped thread clears badge even after lock release",
      detail: () => JSON.stringify(lastBadge()),
    });
  } finally {
    await app.close();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("mica open mode=split recovers when the bound pane disappeared", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-split-stale-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-mica-split-stale-repo-"));
  const statePath = join(dataDir, "state.json");
  saveStateAtomic(statePath, { panes: [{ pane_id: 1, cwd: dataDir }], watchers: [] });
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));
  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });
  const thread = insertThread(db, {
    project_id: null,
    name: "split 过期绑定自愈",
    kind: "external",
    runtime: "claude",
    workdir: repoDir,
  });
  // Point the thread at a pane that no longer exists in Mica.
  updateThread(db, thread.id, { mica_pane_id: 999 });
  try {
    const res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, {
      mode: "split",
      direction: "right",
    });
    assert.equal(res.status, 200);
    const opened = (await res.json()) as { pane: MicaPaneInfo; reused: boolean };
    assert.ok(opened.pane.pane_id > 0 && opened.pane.pane_id !== 999);
    assert.equal(opened.reused, false);
    assert.equal(getThread(db, thread.id)?.mica_pane_id, opened.pane.pane_id);
    const lastOpen = readShimLog<ShimOpenRecord & { target?: number | null }>(
      statePath,
      "opens",
    ).at(-1)!;
    assert.equal(lastOpen.mode, "split");
    assert.equal(lastOpen.target, null, "retries split against focused pane after stale target");
  } finally {
    await app.close();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("remote federated thread IDs return 400 on every local Mica route", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-remote-"));
  const statePath = join(dataDir, "state.json");
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));
  const remoteId = encodeURIComponent("remote::node-mac::thread-42");
  try {
    const postChecks: Array<[string, Record<string, unknown>]> = [
      [`/threads/${remoteId}/mica/open`, { mode: "tab" }],
      [`/threads/${remoteId}/mica/attach`, { pane_id: 1 }],
      [`/threads/${remoteId}/mica/focus`, {}],
      [`/threads/${remoteId}/mica/send`, { text: "ls" }],
      [`/threads/${remoteId}/mica/badge`, { state: "idle" }],
    ];
    for (const [path, body] of postChecks) {
      const res = await jsonPost(baseUrl, path, body);
      assert.equal(res.status, 400, `${path} should reject remote thread with 400`);
    }
    const readRes = await fetch(`${baseUrl}/threads/${remoteId}/mica/read`);
    assert.equal(readRes.status, 400);
    const delRes = await fetch(`${baseUrl}/threads/${remoteId}/mica`, { method: "DELETE" });
    assert.equal(delRes.status, 400);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("binding syncs the thread name onto the Mica tab; unbind and thread delete can close the pane", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-close-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-mica-close-repo-"));
  const statePath = join(dataDir, "state.json");
  const { app, baseUrl } = await startServer(dataDir, createShimRunner(statePath));
  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });
  const thread = insertThread(db, {
    project_id: null,
    name: "关闭联动线程",
    kind: "external",
    runtime: "claude",
    workdir: repoDir,
  });
  try {
    // ---- bind: the thread name lands on the Mica tab (not just badge.text)
    const res = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, { mode: "tab" });
    assert.equal(res.status, 200);
    const pane = ((await res.json()) as { pane: MicaPaneInfo }).pane;
    await pollUntil(
      () =>
        readShimLog<{ pane_id: number; clear: boolean; title: string }>(statePath, "titles").some(
          (t) => t.pane_id === pane.pane_id && !t.clear && t.title === thread.name,
        ),
      { label: "bind-time title sync" },
    );

    // ---- unbind with close_pane: the terminal pane closes too
    const closed = await fetch(`${baseUrl}/threads/${thread.id}/mica?close_pane=1`, {
      method: "DELETE",
    });
    assert.equal(closed.status, 200);
    const body = (await closed.json()) as { thread: { mica_pane_id: number | null }; pane_closed?: boolean };
    assert.equal(body.thread.mica_pane_id, null);
    assert.equal(body.pane_closed, true);
    assert.equal(readShimState(statePath).panes.find((p) => p.pane_id === pane.pane_id), undefined);
    assert.ok(
      readShimLog<{ pane_id: number | null; closed: number[] }>(statePath, "closes").some(
        (c) => c.closed.includes(pane.pane_id),
      ),
    );

    // ---- rebind, then thread deletion with close_mica closes the pane
    const reopen = await jsonPost(baseUrl, `/threads/${thread.id}/mica/open`, { mode: "tab" });
    assert.equal(reopen.status, 200);
    const pane2 = ((await reopen.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    const removed = await fetch(`${baseUrl}/threads/${thread.id}?close_mica=1`, {
      method: "DELETE",
    });
    assert.equal(removed.status, 200);
    assert.equal(((await removed.json()) as { pane_closed?: boolean }).pane_closed, true);
    assert.equal(getThread(db, thread.id), null, "thread deleted");
    assert.equal(readShimState(statePath).panes.find((p) => p.pane_id === pane2), undefined);

    // ---- plain unbind keeps the pane alive (default unchanged)
    const keeper = insertThread(db, {
      project_id: null,
      name: "保留终端线程",
      kind: "external",
      runtime: "claude",
      workdir: repoDir,
    });
    const open3 = await jsonPost(baseUrl, `/threads/${keeper.id}/mica/open`, { mode: "tab" });
    const pane3 = ((await open3.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    const plain = await fetch(`${baseUrl}/threads/${keeper.id}/mica`, { method: "DELETE" });
    assert.equal(plain.status, 200);
    assert.equal(
      readShimState(statePath).panes.find((p) => p.pane_id === pane3) != null,
      true,
      "默认解绑不动终端",
    );
  } finally {
    await app.close();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("MicaBridgeService.stop awaits in-flight list and badge children before resolving", async () => {
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-mica-stop-drain-"));
  const db: DB = openDb({
    dataDir,
    dbPath: join(dataDir, "conflux-v2.db"),
    scope: "global",
  });
  const thread = insertThread(db, {
    project_id: null,
    name: "停机排空线程",
    kind: "external",
    runtime: "claude",
    workdir: dataDir,
  });
  updateThread(db, thread.id, { mica_pane_id: 7 });

  let listStarted = false;
  let listFinished = false;
  let badgeStarted = false;
  let badgeFinished = false;
  let badgeCalls = 0;
  let releaseList!: () => void;
  let releaseBadge!: () => void;
  const listGate = new Promise<void>((r) => {
    releaseList = r;
  });
  const badgeGate = new Promise<void>((r) => {
    releaseBadge = r;
  });

  const runner: MicaRunner = {
    async exec(args): Promise<MicaRunResult> {
      if (args[0] === "list") {
        listStarted = true;
        await listGate;
        listFinished = true;
        return { exitCode: 0, stdout: "[]\n", stderr: "" };
      }
      if (args[0] === "badge") {
        badgeStarted = true;
        badgeCalls += 1;
        await badgeGate;
        badgeFinished = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    spawn() {
      throw new Error("watch must not spawn once stop() is in progress");
    },
  };

  const bridge = new MicaBridgeService(db, {
    createRunner: () => runner,
    badgeDebounceMs: 5,
  });
  try {
    // Trigger both startWatch (list) and syncBadge (badge) in flight.
    publishLiveEvent({
      type: "thread.updated",
      thread_id: thread.id,
      payload: { action: "test" },
    });
    await pollUntil(() => listStarted && badgeStarted, { label: "list and badge in flight" });

    // Queue a second update while the first badge is still running to ensure
    // stop() drops pending dirty reruns.
    publishLiveEvent({
      type: "thread.updated",
      thread_id: thread.id,
      payload: { action: "dirty-while-stopping" },
    });

    let stopResolved = false;
    const stopPromise = bridge.stop().then(() => {
      stopResolved = true;
    });
    await sleep(30);
    assert.equal(stopResolved, false, "stop() must wait for in-flight list and badge calls");

    releaseList();
    await sleep(20);
    assert.equal(stopResolved, false, "stop() must still wait for in-flight badge call");

    releaseBadge();
    await stopPromise;
    assert.equal(listFinished, true);
    assert.equal(badgeFinished, true);
    assert.equal(badgeCalls, 1, "dirty badge rerun must not fire after stop()");
  } finally {
    await bridge.stop();
    stopWalCheckpoint(db);
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("mica bridge registry is per-DB: co-hosted bridges stay independent across start and stop", async () => {
  resetLiveEventBusForTest();
  const dataA = mkdtempSync(join(tmpdir(), "conflux-mica-registry-a-"));
  const dataB = mkdtempSync(join(tmpdir(), "conflux-mica-registry-b-"));
  const dbA: DB = openDb({ dataDir: dataA, dbPath: join(dataA, "conflux-v2.db"), scope: "global" });
  const dbB: DB = openDb({ dataDir: dataB, dbPath: join(dataB, "conflux-v2.db"), scope: "global" });
  const threadA = insertThread(dbA, {
    project_id: null,
    name: "注册表隔离线程A",
    kind: "external",
    runtime: "claude",
    workdir: dataA,
  });
  updateThread(dbA, threadA.id, { mica_pane_id: 7 });

  // A badge-path-only runner: every invocation is recorded so bridge liveness
  // is observable without touching a real GUI.
  const recordingRunner = (sink: string[]): MicaRunner => ({
    async exec(args): Promise<MicaRunResult> {
      sink.push(args[0]);
      return { stdout: "", stderr: "", code: 1 };
    },
    spawn() {
      throw new Error("watch spawn is not exercised by this runner");
    },
  });
  const callsA: string[] = [];
  const callsB: string[] = [];
  const tickA = () => {
    updateThread(dbA, threadA.id, { state: "waiting_approval" });
    publishLiveEvent({
      type: "thread.updated",
      thread_id: threadA.id,
      payload: { action: "test" },
    });
  };

  try {
    const bridgeA = startMicaBridge(dbA, {
      createRunner: () => recordingRunner(callsA),
      badgeDebounceMs: 5,
      notRunningRetryMs: 60_000,
    });
    assert.equal(getMicaBridge(dbA), bridgeA);
    assert.equal(getMicaBridge(), bridgeA, "legacy no-arg getter returns the latest started bridge");

    tickA();
    await pollUntil(() => callsA.includes("badge"), { label: "bridge A mirrors badges before B starts" });
    callsA.length = 0;

    // The regression this guards: starting server B's bridge used to stop
    // server A's outright (process-global singleton).
    const bridgeB = startMicaBridge(dbB, {
      createRunner: () => recordingRunner(callsB),
      badgeDebounceMs: 5,
      notRunningRetryMs: 60_000,
    });
    assert.notEqual(bridgeA, bridgeB);
    assert.equal(getMicaBridge(dbA), bridgeA, "starting B never displaces A's registry slot");
    assert.equal(getMicaBridge(dbB), bridgeB);
    assert.equal(getMicaBridge(), bridgeB);

    tickA();
    await pollUntil(() => callsA.includes("badge"), { label: "bridge A survives bridge B starting" });

    // Stopping B (server B closing) must leave A fully intact.
    await stopMicaBridge(dbB);
    assert.equal(getMicaBridge(dbB), null);
    assert.equal(getMicaBridge(), null, "legacy getter drops the stopped latest bridge");
    assert.equal(getMicaBridge(dbA), bridgeA, "A's registry slot survives B's stop");

    callsA.length = 0;
    tickA();
    await pollUntil(() => callsA.includes("badge"), { label: "bridge A still mirrors badges after B stopped" });
    assert.ok(!callsB.includes("badge"), "bridge B never mirrors A's threads");

    // Restarting A's own DB slot must stop the previous A bridge (no double
    // mirroring) while the registry keeps pointing at the fresh instance.
    const callsA2: string[] = [];
    const bridgeA2 = startMicaBridge(dbA, {
      createRunner: () => recordingRunner(callsA2),
      badgeDebounceMs: 5,
      notRunningRetryMs: 60_000,
    });
    assert.notEqual(bridgeA2, bridgeA, "same-DB restart replaces the slot");
    assert.equal(getMicaBridge(dbA), bridgeA2);
    callsA.length = 0;
    tickA();
    await pollUntil(() => callsA2.includes("badge"), { label: "restarted bridge mirrors badges" });
    assert.ok(!callsA.includes("badge"), "the replaced bridge stopped mirroring");
  } finally {
    await stopMicaBridge(dbA);
    await stopMicaBridge(dbB);
    stopWalCheckpoint(dbA);
    stopWalCheckpoint(dbB);
    if (dbA.open) dbA.close();
    if (dbB.open) dbB.close();
    rmSync(dataA, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(dataB, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("dual co-hosted HTTP servers keep independent Mica bridges; closing one leaves the other intact", async () => {
  resetLiveEventBusForTest();
  const dataA = mkdtempSync(join(tmpdir(), "conflux-mica-dual-a-"));
  const repoA = mkdtempSync(join(tmpdir(), "conflux-mica-dual-repo-a-"));
  const dataB = mkdtempSync(join(tmpdir(), "conflux-mica-dual-b-"));
  const repoB = mkdtempSync(join(tmpdir(), "conflux-mica-dual-repo-b-"));
  const stateA = join(dataA, "state.json");
  const stateB = join(dataB, "state.json");
  const serverA = await startServer(dataA, createShimRunner(stateA));
  const dbA: DB = openDb({ dataDir: dataA, dbPath: join(dataA, "conflux-v2.db"), scope: "global" });
  const threadA = insertThread(dbA, {
    project_id: null,
    name: "双服务器线程A",
    kind: "external",
    runtime: "claude",
    workdir: repoA,
  });

  const lastBadgeFor = (statePath: string, paneId: number) =>
    readShimLog<ShimBadgeRecord>(statePath, "badges")
      .filter((b) => b.pane_id === paneId)
      .at(-1);
  const tick = (db: DB, threadId: string, state: ThreadState) => {
    updateThread(db, threadId, { state });
    publishLiveEvent({ type: "thread.updated", thread_id: threadId, payload: { action: "test" } });
  };

  let serverB: Awaited<ReturnType<typeof startServer>> | null = null;
  let dbB: DB | null = null;
  try {
    // 1. Server A owns a live bridge: binding a pane opens it through A's shim.
    const openA = await jsonPost(serverA.baseUrl, `/threads/${threadA.id}/mica/open`, { mode: "tab" });
    assert.equal(openA.status, 200);
    const paneA = ((await openA.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    tick(dbA, threadA.id, "waiting_approval");
    await pollUntil(
      () => lastBadgeFor(stateA, paneA)?.state === "attention",
      { label: "server A badge mirror before server B starts", detail: () => JSON.stringify(lastBadgeFor(stateA, paneA)) },
    );

    // 2. Server B joins the process: its bridge start must not stop A's, and
    //    B's own mirror comes up against ITS shim state file.
    serverB = await startServer(dataB, createShimRunner(stateB));
    dbB = openDb({ dataDir: dataB, dbPath: join(dataB, "conflux-v2.db"), scope: "global" });
    const threadB = insertThread(dbB, {
      project_id: null,
      name: "双服务器线程B",
      kind: "external",
      runtime: "claude",
      workdir: repoB,
    });
    const openB = await jsonPost(serverB.baseUrl, `/threads/${threadB.id}/mica/open`, { mode: "tab" });
    assert.equal(openB.status, 200);
    const paneB = ((await openB.json()) as { pane: MicaPaneInfo }).pane.pane_id;
    tick(dbA, threadA.id, "running");
    tick(dbB, threadB.id, "waiting_approval");
    await pollUntil(
      () => lastBadgeFor(stateA, paneA)?.state === "running",
      { label: "server A badge mirror survives server B starting", detail: () => JSON.stringify(lastBadgeFor(stateA, paneA)) },
    );
    await pollUntil(
      () => lastBadgeFor(stateB, paneB)?.state === "attention",
      { label: "server B badge mirror works on its own shim", detail: () => JSON.stringify(lastBadgeFor(stateB, paneB)) },
    );

    // 3. Close server A — the FIRST-started one. A no-arg stop would kill the
    //    most recently started bridge (B's); the per-DB stop must leave B intact.
    await serverA.app.close();
    tick(dbB, threadB.id, "running");
    await pollUntil(
      () => lastBadgeFor(stateB, paneB)?.state === "running",
      { label: "server B badge mirror survives server A closing", detail: () => JSON.stringify(lastBadgeFor(stateB, paneB)) },
    );
    const statusB = (await (await fetch(`${serverB.baseUrl}/mica/status`)).json()) as {
      available: boolean;
      running: boolean;
    };
    assert.equal(statusB.available, true, "server B routes keep talking to B's bridge");
    const focusB = await fetch(`${serverB.baseUrl}/threads/${threadB.id}/mica/focus`, { method: "POST" });
    assert.equal(focusB.status, 200, "server B mica routes stay healthy after A closed");
  } finally {
    try {
      await serverA.app.close();
    } catch {
      // already closed by the close-A-first leg
    }
    if (serverB) await serverB.app.close();
    stopWalCheckpoint(dbA);
    if (dbB) {
      stopWalCheckpoint(dbB);
      if (dbB.open) dbB.close();
    }
    if (dbA.open) dbA.close();
    rmSync(dataA, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoA, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(dataB, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoB, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
