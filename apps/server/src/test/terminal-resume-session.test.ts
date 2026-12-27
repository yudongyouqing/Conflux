import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import type { FastifyInstance } from "fastify";
import { isPidAlive } from "../core/discovery/types.js";
import { DiscoveryCoordinator } from "../core/discovery/coordinator.js";
import { makeDb, ensureAgySummary } from "./helpers.js";
import { resolveGitBinary } from "../core/git-worktree.js";
import { getThread, insertThread } from "../core/threads/store.js";
import type { ThreadManager } from "../core/threads/executor.js";
import { codexAdapter } from "../core/managed-codex/adapter.js";
import type { ManagedConnection, ManagedProcessLike, RuntimeAdapter } from "../core/managed/adapter.js";
import {
  buildResumeSessionCommand,
  buildSystemTerminalCommandPlans,
  openSystemTerminalWithCommand,
  setSystemTerminalCommandLauncherForTest,
  setSystemTerminalLauncherForTest,
} from "../core/workspace-tools.js";
import { openDb } from "../core/db.js";
import { resolveConfig } from "../config.js";
import { startHttpServer } from "../http/server.js";

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    srv.on("error", reject);
  });
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return dir;
}

function ensureFile(path: string, content: string): void {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function makeGitDir(prefix: string): string {
  const dir = tempDir(prefix);
  execFileSync(resolveGitBinary(), ["init", "-b", "main"], {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return dir;
}

test("buildResumeSessionCommand emits exact native resume argv per runtime and rejects unsafe ids", () => {
  assert.deepEqual(buildResumeSessionCommand("claude", "cc-42"), {
    display: "claude --resume cc-42",
    file: "claude",
    args: ["--resume", "cc-42"],
  });
  assert.deepEqual(buildResumeSessionCommand("codex", "  sess.7f "), {
    display: "codex resume sess.7f",
    file: "codex",
    args: ["resume", "sess.7f"],
  });
  assert.deepEqual(buildResumeSessionCommand("antigravity", "conv-1"), {
    display: "agy --resume conv-1",
    file: "agy",
    args: ["--resume", "conv-1"],
  });
  assert.deepEqual(buildResumeSessionCommand("acp", "conv-2"), {
    display: "agy --resume conv-2",
    file: "agy",
    args: ["--resume", "conv-2"],
  });

  const evil = [
    "",
    "   ",
    "cc 42",
    "cc;rm",
    "cc&&rm",
    "cc|rm",
    "cc$(rm)",
    "cc`rm`",
    "cc>out",
    "cc<in",
    'cc"rm',
    "cc'rm",
    "cc\\rm",
    "cc\nrm",
    "cc\0rm",
    "x".repeat(161),
    "sess#1",
    "sess%PATH%",
    "(demo)",
  ];
  for (const id of evil) {
    assert.throws(
      () => buildResumeSessionCommand("claude", id),
      (err: { statusCode?: number }) => err.statusCode === 400,
      `id ${JSON.stringify(id)} must be rejected`,
    );
  }
});

test("buildSystemTerminalCommandPlans stays deterministic and shell-safe on every platform", () => {
  const spec = { file: "claude", args: ["--resume", "cc-42"] };

  // Windows: wt candidates first, then a hidden PowerShell intermediate that
  // Start-Process'es a visible shell. The raw cwd only travels via `-d` and
  // the CONFLUX_TERM_CWD env var — never through the command line itself.
  const win = buildSystemTerminalCommandPlans("win32", "C:\\work dir", spec, {
    wtCandidates: ["C:\\wt.exe"],
  });
  assert.equal(win.length, 2);
  assert.equal(win[0].cmd, "C:\\wt.exe");
  assert.deepEqual(win[0].args, ["-d", "C:\\work dir", "cmd", "/k", "claude", "--resume", "cc-42"]);
  assert.equal(win[0].label, "Windows Terminal");
  assert.equal(win[1].cmd, "powershell.exe");
  assert.equal(win[1].windowsHide, true);
  assert.equal(win[1].env?.CONFLUX_TERM_CWD, "C:\\work dir");
  const psCommand = win[1].args[win[1].args.length - 1];
  assert.match(psCommand, /'-NoExit','-Command','claude --resume cc-42'/);
  assert.ok(!psCommand.includes("C:\\work dir"), "cwd must not leak into the PS command string");

  // macOS: osascript + AppleScript-escaped do script with a shell-quoted cd.
  const mac = buildSystemTerminalCommandPlans("darwin", '/tmp/we"ird \\path', spec);
  assert.equal(mac.length, 1);
  assert.equal(mac[0].cmd, "osascript");
  assert.equal(mac[0].label, "Terminal");
  const doScript = mac[0].args[mac[0].args.length - 1];
  assert.ok(
    doScript.includes('do script "cd \'/tmp/we\\"ird \\\\path\' && claude --resume cc-42"'),
    `AppleScript line must escape quotes/backslashes: ${doScript}`,
  );

  // Linux: ordered emulator candidates carry the tokens behind execute flags.
  const linux = buildSystemTerminalCommandPlans("linux", "/tmp/repo", spec, {
    envTerminal: "/opt/my-term",
  });
  assert.equal(linux[0].cmd, "/opt/my-term");
  assert.deepEqual(linux[0].args, ["-e", "claude", "--resume", "cc-42"]);
  const gnome = linux.find((p) => p.label === "GNOME Terminal")!;
  assert.deepEqual(gnome.args, ["--working-directory", "/tmp/repo", "--", "claude", "--resume", "cc-42"]);
  const xterm = linux.find((p) => p.label === "xterm")!;
  assert.deepEqual(xterm.args, ["-e", "claude", "--resume", "cc-42"]);
  assert.ok(linux.length >= 8, "full fallback chain must stay intact");

  // Unsafe command tokens are rejected before any plan is ever built.
  for (const bad of [
    { file: "claude;rm", args: [] },
    { file: "claude", args: ["--resume", "a b"] },
    { file: "claude", args: ["--resume", "a;b"] },
    { file: "claude", args: ["--resume", "cc$(rm)"] },
    { file: "", args: [] },
  ]) {
    assert.throws(
      () => buildSystemTerminalCommandPlans("linux", "/tmp", bad),
      (err: { statusCode?: number }) => err.statusCode === 400,
      `spec ${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test("openSystemTerminalWithCommand validates the workdir and honors the command test hook", async () => {
  const missingDir = join(tmpdir(), `conflux-missing-resume-${Date.now()}`);
  await assert.rejects(
    () => openSystemTerminalWithCommand(missingDir, { file: "claude", args: ["--resume", "x"] }),
    (err: { statusCode?: number }) => err.statusCode === 400,
  );

  const dir = tempDir("conflux-resume-term-");
  const seen: Array<{ cwd: string; spec: { file: string; args: string[] } }> = [];
  setSystemTerminalCommandLauncherForTest(async (cwd, spec) => {
    seen.push({ cwd, spec });
    return { ok: true, terminal: "TestShell", cwd, message: "已在系统终端 (TestShell) 中恢复会话" };
  });
  try {
    const res = await openSystemTerminalWithCommand(dir, { file: "codex", args: ["resume", "s-1"] });
    assert.equal(res?.ok, true);
    assert.equal(res?.terminal, "TestShell");
    assert.deepEqual(seen, [{ cwd: resolve(dir), spec: { file: "codex", args: ["resume", "s-1"] } }]);

    // A null from the hook models every candidate failing on a headless host.
    setSystemTerminalCommandLauncherForTest(async () => null);
    assert.equal(await openSystemTerminalWithCommand(dir, { file: "claude", args: ["--resume", "x"] }), null);
  } finally {
    setSystemTerminalCommandLauncherForTest(null);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

function createFakeCodexAdapter() {
  const requests: Array<{ method: string; params: unknown }> = [];
  let killCalls = 0;
  const adapter: RuntimeAdapter = {
    ...codexAdapter,
    spawnProcess(_launch, _handlers): ManagedProcessLike {
      let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
        resolveExit = r;
      });
      const conn: ManagedConnection = {
        generation: 1,
        async request(method: string, params?: unknown) {
          requests.push({ method, params });
          if (method === "initialize") return { userAgent: "codex-test/0.177.4" };
          if (method === "thread/start") return { thread: { id: "codex-thr-1" } };
          return {};
        },
        respond() {},
        respondError() {},
        handleChunk() {},
        handleEnd() {},
        close() {
          resolveExit({ code: 0, signal: null });
        },
      };
      return {
        child: { pid: 23456 },
        conn,
        exited,
        stderrTail: () => "",
        kill: () => {
          killCalls += 1;
          resolveExit({ code: 0, signal: null });
        },
      };
    },
  };
  return { adapter, requests, get killCalls() { return killCalls; } };
}

test("POST /threads/:id/terminal/resume-session: loopback-only, lifecycle-safe native terminal handoff", async () => {
  const workdir = tempDir("conflux-resume-wd-");
  const dataDir = tempDir("conflux-resume-data-");
  const port = await getFreePort();
  const db = openDb(resolveConfig("global", dataDir));
  const fake = createFakeCodexAdapter();
  let app: FastifyInstance;
  try {
    app = await startHttpServer({
      host: "127.0.0.1",
      port,
      overrideDataDir: dataDir,
      discoveryOptions: { enabled: false },
      threadManagerOptions: { adapters: { codex: fake.adapter }, liveFrameIntervalMs: 0 },
    });
  } catch (err) {
    db.close();
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    throw err;
  }
  const baseUrl = `http://127.0.0.1:${port}`;
  const jsonHeaders = { "content-type": "application/json", "x-session-id": "web-console" };

  const commandLaunches: Array<{ cwd: string; file: string; args: string[] }> = [];
  setSystemTerminalCommandLauncherForTest(async (cwd, spec) => {
    commandLaunches.push({ cwd, file: spec.file, args: spec.args });
    return { ok: true, terminal: "TestShell", cwd, message: "已在系统终端 (TestShell) 中恢复会话" };
  });
  const bareLaunches: string[] = [];
  setSystemTerminalLauncherForTest(async (cwd) => {
    bareLaunches.push(cwd);
    return { ok: true, terminal: "PlainShell", cwd, message: "已在系统终端 (PlainShell) 中打开" };
  });

  try {
    // ---- 1. Loopback guard: non-loopback callers get 403 before anything else.
    for (const peer of ["192.168.1.50", "100.101.102.103"]) {
      const res = await app.inject({
        method: "POST",
        url: "/threads/any/terminal/resume-session",
        remoteAddress: peer,
      });
      assert.equal(res.statusCode, 403, `${peer} must be rejected`);
      assert.equal((res.json() as { code?: string }).code, "FORBIDDEN");
    }
    const spoofed = await app.inject({
      method: "POST",
      url: "/threads/any/terminal/resume-session",
      remoteAddress: "192.168.1.50",
      headers: { "x-forwarded-for": "127.0.0.1" },
    });
    assert.equal(spoofed.statusCode, 403, "x-forwarded-for must not bypass the guard");

    // ---- 2. Unknown thread -> 404, remote composite ids -> 400 (local-only).
    assert.equal(
      (await app.inject({ method: "POST", url: "/threads/nonexistent/terminal/resume-session" })).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/threads/remote::node-a::t1/terminal/resume-session",
        })
      ).statusCode,
      400,
    );

    // ---- 3. Live managed codex thread: pauses the runtime FIRST, then hands
    // the same provider session id to the native terminal.
    const created = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ runtime: "codex", workdir }),
    });
    assert.equal(created.status, 201);
    const liveThread = ((await created.json()) as { thread: { id: string } }).thread;
    assert.equal(fake.requests.some((r) => r.method === "thread/start"), true);

    const res = await fetch(`${baseUrl}/threads/${liveThread.id}/terminal/resume-session`, {
      method: "POST",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      launched: boolean;
      terminal: string;
      command: string;
      runtime: string;
      provider_session_id: string | null;
      workdir: string;
      handed_off_to_terminal: boolean;
      fallback_reason: string | null;
    };
    assert.equal(body.ok, true);
    assert.equal(body.launched, true);
    assert.equal(body.handed_off_to_terminal, true);
    assert.equal(body.terminal, "TestShell");
    assert.equal(body.command, "codex resume codex-thr-1");
    assert.equal(body.provider_session_id, "codex-thr-1");
    assert.equal(body.runtime, "codex");
    assert.equal(body.workdir, resolve(workdir));
    assert.equal(body.fallback_reason, null);
    assert.deepEqual(commandLaunches, [
      { cwd: resolve(workdir), file: "codex", args: ["resume", "codex-thr-1"] },
    ]);
    // The managed runtime was cleanly paused (process killed, state stopped)
    // without deleting the thread or its history.
    assert.ok(fake.killCalls >= 1, "the live runtime must be stopped before the terminal launch");
    const after = (await (await fetch(`${baseUrl}/threads/${liveThread.id}`)).json()) as {
      thread: { id: string; state: string; kind: string };
    };
    assert.equal(after.thread.id, liveThread.id);
    assert.equal(after.thread.state, "stopped");
    assert.equal(after.thread.kind, "managed");

    // ---- 4. External hook_mcp claude session: resume command built from its
    // external session id, no managed runtime to pause.
    const ext = insertThread(db, {
      id: "ext-hookmcp-1",
      name: "hook-mcp session",
      kind: "external",
      origin: "hook_mcp",
      runtime: "claude",
      state: "idle",
      workdir,
      external_session_id: "cc-42",
    });
    const extRes = await fetch(`${baseUrl}/threads/${ext.id}/terminal/resume-session`, { method: "POST" });
    assert.equal(extRes.status, 200);
    const extBody = (await extRes.json()) as { launched: boolean; command: string; handed_off_to_terminal: boolean };
    assert.equal(extBody.launched, true);
    assert.equal(extBody.command, "claude --resume cc-42");
    assert.equal(extBody.handed_off_to_terminal, true);
    assert.equal(commandLaunches.length, 2);

    // ---- 5. No resumable session id anywhere: falls back to a bare workspace
    // terminal plus an honest reason; the command stays empty.
    const bare = insertThread(db, {
      id: "managed-nosession",
      name: "no session id",
      kind: "managed",
      runtime: "claude",
      state: "idle",
      workdir,
    });
    const bareRes = await fetch(`${baseUrl}/threads/${bare.id}/terminal/resume-session`, { method: "POST" });
    assert.equal(bareRes.status, 200);
    const bareBody = (await bareRes.json()) as {
      launched: boolean;
      command: string;
      handed_off_to_terminal: boolean;
      fallback_reason: string;
      provider_session_id: string | null;
    };
    assert.equal(bareBody.launched, true);
    assert.equal(bareBody.command, "");
    assert.equal(bareBody.handed_off_to_terminal, false);
    assert.equal(bareBody.provider_session_id, null);
    assert.match(bareBody.fallback_reason, /CLI 会话 ID/);
    assert.deepEqual(bareLaunches, [resolve(workdir)]);

    // ---- 6. Headless host: the command cannot run and no terminal exists —
    // the response still returns the exact copyable command.
    const headless = insertThread(db, {
      id: "ext-headless",
      name: "headless",
      kind: "external",
      origin: "observed",
      runtime: "codex",
      state: "idle",
      workdir,
      external_session_id: "codex-9f",
    });
    setSystemTerminalCommandLauncherForTest(async () => null);
    setSystemTerminalLauncherForTest(async () => {
      throw Object.assign(new Error("无可用显示服务器"), { statusCode: 500 });
    });
    const headlessRes = await fetch(`${baseUrl}/threads/${headless.id}/terminal/resume-session`, {
      method: "POST",
    });
    assert.equal(headlessRes.status, 200);
    const headlessBody = (await headlessRes.json()) as {
      launched: boolean;
      command: string;
      handed_off_to_terminal: boolean;
      fallback_reason: string;
    };
    assert.equal(headlessBody.launched, false);
    assert.equal(headlessBody.command, "codex resume codex-9f");
    assert.equal(headlessBody.handed_off_to_terminal, false);
    assert.match(headlessBody.fallback_reason, /无可用显示服务器/);

    // ---- 7. Unsafe provider session id is rejected cleanly with 400.
    const evil = insertThread(db, {
      id: "ext-evil-id",
      name: "evil id",
      kind: "external",
      origin: "hook_mcp",
      runtime: "claude",
      state: "idle",
      workdir,
      external_session_id: "cc-42; rm -rf /",
    });
    const evilRes = await fetch(`${baseUrl}/threads/${evil.id}/terminal/resume-session`, { method: "POST" });
    assert.equal(evilRes.status, 400);
  } finally {
    setSystemTerminalCommandLauncherForTest(null);
    setSystemTerminalLauncherForTest(null);
    await app.close();
    db.close();
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("coordinator.takeover: hook_mcp external sessions resume by provider id or hand off to a managed session", async () => {
  const { db, cleanup } = makeDb();
  const root = tempDir("cfx-hookmcp-takeover-");
  const workdir = makeGitDir("cfx-hookmcp-repo-");
  const claudeHome = join(root, ".claude");
  const agyHome = join(root, ".gemini", "antigravity-cli");

  const createdCalls: Array<Record<string, unknown>> = [];
  const fakeManager = {
    decorateThread: (t: unknown) => t,
    createAndStartThread: async (opts: Record<string, unknown>) => {
      createdCalls.push(opts);
      return insertThread(db, {
        id: `t-managed-${createdCalls.length}`,
        name: String(opts.name ?? "Managed"),
        kind: "managed",
        origin: "managed",
        runtime: String(opts.runtime ?? "claude"),
        workdir: String(opts.workdir ?? workdir),
      });
    },
  } as unknown as ThreadManager;

  const coordinator = new DiscoveryCoordinator(db, {
    enabled: false,
    claudeHome,
    codexHome: join(root, ".codex"),
    agyHomes: [{ root: agyHome, variant: "antigravity-cli" }],
    threadManager: fakeManager,
    execOverrides: { claude: process.execPath },
  });

  try {
    // 1. hook_mcp session WITH a genuine provider session id and a prompt
    //    keeps the native in-place CLI resume (same session id, no fallback).
    const withId = insertThread(db, {
      id: "t-hookmcp-with-id",
      name: "CLI registered",
      kind: "external",
      origin: "hook_mcp",
      runtime: "claude",
      state: "idle",
      workdir,
      external_session_id: "cc-real-1",
    });
    const resumeRes = await coordinator.takeover(withId.id, {
      prompt: "继续修 bug",
      mode: "resume_wait",
    });
    assert.equal(resumeRes.ok, true, "prompt takeover with a real session id must resume in place");
    if (resumeRes.ok) {
      assert.equal(resumeRes.fallback, undefined);
      assert.equal(resumeRes.thread.id, withId.id);
      if (resumeRes.pid) {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && isPidAlive(resumeRes.pid)) {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    }
    assert.equal(createdCalls.length, 0, "no managed thread is spawned for in-place resume");

    // 2. hook_mcp session whose external_session_id is just its minted row id
    //    (no real provider session) falls back to a structured managed handoff.
    const noId = insertThread(db, {
      id: "t-hookmcp-no-id",
      name: "Mailbox only",
      kind: "external",
      origin: "hook_mcp",
      runtime: "claude",
      state: "idle",
      workdir,
      external_session_id: "t-hookmcp-no-id",
    });
    const handoffRes = await coordinator.takeover(noId.id, {
      prompt: "接着做完",
      mode: "resume_wait",
    });
    assert.equal(handoffRes.ok, true);
    if (handoffRes.ok) {
      assert.equal(handoffRes.fallback, "managed_handoff");
      assert.match(handoffRes.fallback_reason ?? "", /没有可恢复的 CLI 会话 ID/);
      assert.equal(handoffRes.thread.id, "t-managed-1");
    }
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].use_worktree, false);
    assert.equal(createdCalls[0].initial_prompt, "接着做完");

    // 3. Prompt-less one-click takeover (unlocked) also hands off in place.
    const idleExt = insertThread(db, {
      id: "t-hookmcp-idle",
      name: "Idle external",
      kind: "external",
      origin: "hook_mcp",
      runtime: "claude",
      state: "idle",
      workdir,
      external_session_id: "cc-real-2",
    });
    const clickRes = await coordinator.takeover(idleExt.id, { prompt: "", mode: "resume_wait" });
    assert.equal(clickRes.ok, true, "empty-prompt hook_mcp takeover is a safe handoff");
    if (clickRes.ok) {
      assert.equal(clickRes.fallback, "managed_handoff");
      assert.match(clickRes.fallback_reason ?? "", /已接管为托管会话/);
      assert.equal(clickRes.thread.id, "t-managed-2");
    }
    assert.equal(createdCalls.length, 2);
    assert.equal(createdCalls[1].use_worktree, false);

    // 4. Empty prompt is still rejected for every other origin (no regressions).
    const observed = insertThread(db, {
      id: "t-obs-empty",
      name: "Observed",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      state: "idle",
      workdir,
      external_session_id: "cc-obs-1",
    });
    const emptyObserved = await coordinator.takeover(observed.id, { prompt: "", mode: "resume_wait" });
    assert.equal(emptyObserved.ok, false);
    if (!emptyObserved.ok) assert.equal(emptyObserved.status, 400);

    // 5. While the external terminal actively holds the session (agy presence
    //    lock): a prompt takeover keeps the 409 SESSION_LOCKED protection, but
    //    the prompt-less one-click handoff isolates itself in a Worktree.
    const agyTranscript = join(agyHome, "brain", "busy-1", ".system_generated", "logs", "transcript.jsonl");
    ensureFile(
      agyTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "外部 CLI 正在跑", created_at: new Date().toISOString() }),
      ].join("\n") + "\n",
    );
    ensureAgySummary(agyHome, "busy-1", workdir);
    const busy = insertThread(db, {
      id: "t-hookmcp-busy",
      name: "Busy external",
      kind: "external",
      origin: "hook_mcp",
      runtime: "antigravity",
      source_variant: "antigravity-cli",
      state: "idle",
      workdir,
      external_session_id: "busy-1",
      transcript_path: agyTranscript,
    });
    ensureFile(join(agyHome, "presence", "busy-1.lock"), JSON.stringify({ pid: process.pid }));
    ensureFile(
      agyTranscript,
      JSON.stringify({ type: "USER_INPUT", content: "running turn", created_at: new Date().toISOString() }) + "\n",
    );
    await coordinator.scanOnce();

    const lockedPrompt = await coordinator.takeover(busy.id, {
      prompt: "不要打断",
      mode: "resume_wait",
    });
    assert.equal(lockedPrompt.ok, false, "prompt takeover while locked must stay 409");
    if (!lockedPrompt.ok) {
      assert.equal(lockedPrompt.status, 409);
      assert.equal(lockedPrompt.lock?.locked, true);
    }
    assert.equal(createdCalls.length, 2, "locked prompt takeover must not spawn anything");

    const lockedClick = await coordinator.takeover(busy.id, { prompt: "", mode: "resume_wait" });
    assert.equal(lockedClick.ok, true, "one-click takeover bypasses the lock via a safe handoff");
    if (lockedClick.ok) {
      assert.equal(lockedClick.fallback, "managed_handoff");
      assert.match(lockedClick.fallback_reason ?? "", /独立 Worktree/);
      assert.equal(lockedClick.thread.id, "t-managed-3");
    }
    assert.equal(createdCalls.length, 3);
    assert.equal(createdCalls[2].use_worktree, true, "busy session handoff must isolate in a worktree");
    assert.equal(createdCalls[2].workdir, workdir);
    assert.ok(getThread(db, "t-hookmcp-busy"), "the external thread itself is never deleted");

    await coordinator.stop();
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    try {
      rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      // Best-effort temp cleanup on Windows if an external handle lingers.
    }
  }
});
