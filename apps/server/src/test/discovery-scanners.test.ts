import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LiveEventEnvelope } from "@conflux/shared";
import { ensureAgySummary, ensureAgySummaryMeta, makeDb } from "./helpers.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import {
  DiscoveryCoordinator,
  isAntigravityIdeSession,
} from "../core/discovery/coordinator.js";
import type { ThreadManager } from "../core/threads/executor.js";
import { createClaudeScanner } from "../core/discovery/claude-scanner.js";
import { createCodexScanner } from "../core/discovery/codex-scanner.js";
import {
  filterInteractiveCodexProcesses,
  matchCodexProcessesToRollouts,
  type CodexProcessInfo,
  type CodexProcessProbe,
} from "../core/discovery/codex-process-probe.js";
import { classifyAgySourceVariant, createAgyScanner, parseAgyWorkspaceUris } from "../core/discovery/agy-scanner.js";
import { isPidAlive } from "../core/discovery/types.js";
import {
  backfillLegacySourceVariants,
  pruneObservedSubagentThreads,
} from "../core/discovery/source-backfill.js";
import { isThreadCurrentlyLive } from "../core/graph.js";
import {
  findByRuntimeExternalSession,
  insertThread,
  listThreads,
  pruneStaleEmptyExternalShells,
  updateThread,
} from "../core/threads/store.js";
import { listProjects } from "../core/projects.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function ensureFile(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

/** Bump mtime deterministically so probe caches see each fixture change. */
function touch(path: string, atMs = Date.now()): void {
  const t = new Date(atMs);
  utimesSync(path, t, t);
}

function claudeUserLine(text: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { content: text },
    timestamp: new Date().toISOString(),
  })}\n`;
}

function claudeAssistantClosedLine(text: string): string {
  return `${JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text }], stop_reason: "end_turn" },
    timestamp: new Date().toISOString(),
  })}\n`;
}

test("claude scanner locks on live pid + open turn, unlocks on closed turn, and releases dead-pid locks", () => {
  const home = tempDir("cfx-claude-home-");
  const repo = tempDir("cfx-claude-repo-");
  const sessionId = "sess-live-1111";
  const encoded = "C--encoded-repo";
  try {
    const transcript = join(home, "projects", encoded, `${sessionId}.jsonl`);
    ensureFile(transcript, claudeAssistantClosedLine("好的，我先看下结构。"));
    ensureFile(
      join(home, "sessions", `${sessionId}.json`),
      JSON.stringify({ pid: process.pid, sessionId, cwd: repo, startedAt: new Date().toISOString() }),
    );
    touch(transcript);

    const scanner = createClaudeScanner({ claudeHome: home });
    const idle = scanner.scan().find((s) => s.external_session_id === sessionId)!;
    assert.ok(idle, "session must be discovered");
    assert.equal(idle.lock.locked, false, "closed turn with idle transcript starts unlocked");

    // A fresh user prompt opens a new turn -> lock engages.
    writeFileSync(transcript, claudeUserLine("帮我把模块重构一下"), { flag: "a" });
    touch(transcript, Date.now() + 1000);
    const locked = scanner.scan().find((s) => s.external_session_id === sessionId)!;
    assert.equal(locked.lock.locked, true, "open user turn + live pid must lock");
    assert.equal(locked.lock.reason, "external_busy");
    assert.equal(locked.pid, process.pid);

    // Turn closes with a final assistant text reply -> immediate unlock.
    writeFileSync(transcript, claudeAssistantClosedLine("重构完成，共改动 3 个文件。"), { flag: "a" });
    touch(transcript, Date.now() + 2000);
    const unlocked = scanner.scan().find((s) => s.external_session_id === sessionId)!;
    assert.equal(unlocked.lock.locked, false, "closed end_turn assistant reply must unlock");

    // Dead PID: even with a trailing open user turn the lock must release.
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(dead.pid && dead.pid > 0);
    assert.equal(isPidAlive(dead.pid), false);
    const deadId = "sess-dead-2222";
    const deadTranscript = join(home, "projects", encoded, `${deadId}.jsonl`);
    ensureFile(deadTranscript, claudeUserLine("还没跑完就崩了"));
    ensureFile(
      join(home, "sessions", `${deadId}.json`),
      JSON.stringify({ pid: dead.pid, sessionId: deadId, cwd: repo }),
    );
    touch(deadTranscript, Date.now() - 10 * 60 * 1000);
    const scanned = scanner.scan().find((s) => s.external_session_id === deadId)!;
    assert.ok(scanned);
    assert.equal(scanned.lock.locked, false, "dead pid must never hold the lock");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("codex scanner locks on open rollout turn within freshness window and unlocks on task_complete / timeout", () => {
  const home = tempDir("cfx-codex-home-");
  const repo = tempDir("cfx-codex-repo-");
  const now = new Date();
  const dayDir = join(
    home,
    "sessions",
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  );
  const sessionId = "9f1c2d34-aaaa-4bbb-8ccc-ddddeeeeffff";
  try {
    const rollout = join(dayDir, `rollout-2026-12-01T10-00-00-${sessionId}.jsonl`);
    ensureFile(
      rollout,
      [
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "session_meta",
          payload: { id: sessionId, cwd: repo },
        }),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "turn_context",
          payload: { cwd: repo },
        }),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "event_msg",
          payload: { type: "user_message", message: "跑一下回归测试" },
        }),
      ].join("\n") + "\n",
    );
    touch(rollout);

    const scanner = createCodexScanner({ codexHome: home });
    const locked = scanner.scan().find((s) => s.external_session_id === sessionId)!;
    assert.ok(locked, "rollout must be discovered");
    assert.equal(locked.cwd, repo);
    assert.equal(locked.lock.locked, true, "open turn_context/user_message within window locks");

    writeFileSync(
      rollout,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "event_msg",
        payload: { type: "task_complete" },
      })}\n`,
      { flag: "a" },
    );
    touch(rollout, Date.now() + 1000);
    assert.equal(
      scanner.scan().find((s) => s.external_session_id === sessionId)!.lock.locked,
      false,
      "task_complete must unlock immediately",
    );

    // Silence beyond the 2-minute window also forces unlock even if open.
    writeFileSync(
      rollout,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "event_msg",
        payload: { type: "user_message", message: "再次开始" },
      })}\n`,
      { flag: "a" },
    );
    touch(rollout, Date.now() - 3 * 60 * 1000);
    assert.equal(
      scanner.scan().find((s) => s.external_session_id === sessionId)!.lock.locked,
      false,
      "stale rollout older than the freshness window unlocks",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("agy scanner locks via presence lock + active transcript and unlocks when presence disappears", () => {
  const root = tempDir("cfx-agy-root-");
  const repo = tempDir("cfx-agy-repo0-");
  const convId = "conv-77xx";
  try {
    const transcript = join(root, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(
      transcript,
      [
        JSON.stringify({ type: "user", content: "帮我检查构建", timestamp: new Date().toISOString() }),
      ].join("\n") + "\n",
    );
    ensureFile(join(root, "presence", `${convId}.lock`), "{}");
    ensureAgySummary(root, convId, repo);
    touch(transcript);

    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });
    const locked = scanner.scan().find((s) => s.external_session_id === convId)!;
    assert.ok(locked, "conversation must be discovered");
    assert.equal(locked.source_variant, "antigravity-cli");
    assert.equal(locked.lock.locked, true, "presence lock + open user record locks");

    unlinkSync(join(root, "presence", `${convId}.lock`));
    touch(transcript, Date.now() + 1000);
    assert.equal(
      scanner.scan().find((s) => s.external_session_id === convId)!.lock.locked,
      false,
      "disappearing presence lock unlocks",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("agy dead-pid presence lock releases immediately and opaque stale locks expire by silence", () => {
  const root = tempDir("cfx-agy-root2-");
  const repo = tempDir("cfx-agy-repo2-");
  const dead = spawnSync(process.execPath, ["-e", ""]);
  try {
    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });

    // Dead pid inside the lock file: unlock immediately, no 5-minute wait.
    const convDead = "conv-dead-1";
    const t1 = join(root, "brain", convDead, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(t1, `${JSON.stringify({ type: "user", content: "进行中", timestamp: new Date().toISOString() })}\n`);
    ensureFile(join(root, "presence", `${convDead}.lock`), JSON.stringify({ pid: dead.pid }));
    ensureAgySummary(root, convDead, repo);
    touch(t1);
    assert.equal(
      scanner.scan().find((s) => s.external_session_id === convDead)!.lock.locked,
      false,
      "dead presence pid unlocks at once",
    );

    // Opaque lock (no pid): a crash-left .lock expires once the transcript has
    // been silent beyond the stale window instead of locking forever.
    const convOpaque = "conv-opaque-2";
    const t2 = join(root, "brain", convOpaque, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(t2, `${JSON.stringify({ type: "user", content: "卡住的会话", timestamp: new Date().toISOString() })}\n`);
    ensureFile(join(root, "presence", `${convOpaque}.lock`), "{}");
    ensureAgySummary(root, convOpaque, repo);
    touch(t2, Date.now() - 6 * 60 * 1000);
    assert.equal(
      scanner.scan().find((s) => s.external_session_id === convOpaque)!.lock.locked,
      false,
      "opaque lock past the stale window unlocks",
    );

    // The same opaque lock with a recent transcript stays locked.
    touch(t2, Date.now());
    assert.equal(
      scanner.scan().find((s) => s.external_session_id === convOpaque)!.lock.locked,
      true,
      "fresh opaque lock with unclosed tail still locks",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("codex long rollout keeps its real cwd via head-parsed session_meta beyond the tail window", () => {
  const home = tempDir("cfx-codex-long-");
  const repo = tempDir("cfx-codex-longrepo-");
  const now = new Date();
  const dayDir = join(
    home,
    "sessions",
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  );
  const sessionId = "aaaabbbb-cccc-4ddd-8eee-ffff00001111";
  try {
    const lines: string[] = [
      JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "session_meta",
        payload: { id: sessionId, cwd: repo },
      }),
      JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "event_msg",
        payload: { type: "user_message", message: "长会话的第一条消息" },
      }),
    ];
    // 130 filler events push session_meta far beyond any tail window.
    for (let i = 0; i < 130; i++) {
      lines.push(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "event_msg",
          payload: { type: "agent_message", message: `filler ${i}` },
        }),
      );
    }
    // Open turn at the very end keeps the session live.
    lines.push(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "event_msg",
        payload: { type: "user_message", message: "还没结束的一轮" },
      }),
    );
    const rollout = join(dayDir, `rollout-2026-12-01T12-00-00-${sessionId}.jsonl`);
    ensureFile(rollout, `${lines.join("\n")}\n`);
    touch(rollout);

    const scanner = createCodexScanner({ codexHome: home });
    const session = scanner.scan().find((s) => s.external_session_id === sessionId);
    assert.ok(session, "long rollout must be discovered");
    assert.equal(session.cwd, repo, "cwd must come from the head session_meta, not the tail");
    // Titles derive from the most recent tail-visible user message.
    assert.equal(session.title, "还没结束的一轮");
    assert.equal(session.lock.locked, true, "open trailing user_message within freshness locks");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("claude session without sessions/*.json still resolves the real cwd from transcript records", () => {
  const home = tempDir("cfx-claude-noreg-");
  const repo = tempDir("cfx-claude-noregrepo-");
  const sessionId = "sess-noreg-8888";
  try {
    const transcript = join(home, "projects", "C--encoded-legacy", `${sessionId}.jsonl`);
    // No sessions/<id>.json registry entry at all — records carry the truth.
    ensureFile(
      transcript,
      [
        JSON.stringify({
          type: "user",
          message: { content: "历史会话" },
          cwd: repo,
          timestamp: new Date().toISOString(),
        }),
        ...Array.from({ length: 65 }, () => JSON.stringify({ type: "system", message: "tail" })),
      ].join("\n") + "\n",
    );
    touch(transcript);

    const scanner = createClaudeScanner({ claudeHome: home });
    const session = scanner.scan().find((s) => s.external_session_id === sessionId);
    assert.ok(session, "session without a registry entry must still be discovered");
    assert.equal(session.cwd, repo, "cwd falls back to the transcript record's real cwd");
    assert.equal(session.pid, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("coordinator layers 24h sessions into agent_threads, archives older ones, and dedupes hook threads", async () => {
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-coord-home-");
  const repo = tempDir("cfx-coord-repo-");
  resetLiveEventBusForTest();
  const events: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => {
    if (ev.type === "session.lock_changed") events.push(ev);
  });
  try {
    const freshId = "sess-fresh-3333";
    const oldId = "sess-old-4444";
    const freshTranscript = join(home, "projects", "C--repo", `${freshId}.jsonl`);
    const oldTranscript = join(home, "projects", "C--repo", `${oldId}.jsonl`);
    ensureFile(freshTranscript, claudeUserLine("活跃会话"));
    ensureFile(oldTranscript, claudeUserLine("两天前的会话"));
    ensureFile(
      join(home, "sessions", `${freshId}.json`),
      JSON.stringify({ pid: process.pid, sessionId: freshId, cwd: repo }),
    );
    touch(freshTranscript);
    touch(oldTranscript, Date.now() - 2 * 24 * 3600 * 1000);

    const coordinator = new DiscoveryCoordinator(db, {
      enabled: true,
      claudeHome: home,
      // Empty stubs: unit tests must never touch the real ~/.codex / ~/.gemini.
      codexHome: join(home, "codex-empty"),
      agyHomes: [],
    });
    await coordinator.scanOnce();

    const fresh = findByRuntimeExternalSession(db, "claude", freshId);
    assert.ok(fresh, "24h-active session must be promoted into agent_threads");
    assert.equal(fresh.kind, "external");
    assert.equal(fresh.origin, "observed");
    assert.equal(fresh.transcript_path, freshTranscript);
    assert.equal(fresh.state, "running", "locked discovery marks thread running");
    assert.equal(
      findByRuntimeExternalSession(db, "claude", oldId),
      null,
      "sessions older than 24h stay out of the main list",
    );

    const catalog = (
      await coordinator.searchArchivedSessionsPage("", undefined, 12, { includeRecent: true, catalog: true })
    ).sessions;
    const passive = catalog.find(s => s.external_session_id === freshId);
    assert.equal(passive?.already_imported, false, "passively observed sessions can still be imported");
    assert.equal(passive?.online, true);
    const archived = (await coordinator.searchArchivedSessionsPage("两天前")).sessions;
    assert.ok(
      archived.some((s) => s.external_session_id === oldId),
      "old session must be searchable in the archive",
    );
    const imported = await coordinator.importArchivedSession({
      runtime: "claude",
      external_session_id: oldId,
    });
    assert.ok(imported, "archive import creates the thread on demand");
    assert.equal(imported.external_session_id, oldId);

    // Lock lifecycle events were published for the fresh locked session.
    assert.ok(
      events.some(
        (ev) => ev.thread_id === fresh.id && (ev.payload as { lock?: { locked?: boolean } }).lock?.locked === true,
      ),
      "lock engagement must be broadcast",
    );

    // Turn closes -> thread state returns to idle and the unlock broadcasts.
    writeFileSync(freshTranscript, claudeAssistantClosedLine("完成了"), { flag: "a" });
    touch(freshTranscript, Date.now() + 1000);
    await coordinator.scanOnce();
    const refreshed = findByRuntimeExternalSession(db, "claude", freshId)!;
    assert.equal(refreshed.state, "idle");
    assert.ok(
      events.some(
        (ev) => ev.thread_id === fresh.id && (ev.payload as { lock?: { locked?: boolean } }).lock?.locked === false,
      ),
      "lock release must be broadcast",
    );

    // Dedupe: a pre-existing hook/MCP thread with the same (runtime, session id)
    // is enriched in place — no duplicate card, origin never demoted.
    writeFileSync(freshTranscript, claudeUserLine("又一轮"), { flag: "a" });
    touch(freshTranscript, Date.now() + 2000);
    db.prepare(
      `UPDATE agent_threads SET origin = 'hook_mcp', transcript_path = NULL WHERE id = ?`,
    ).run(fresh.id);
    await coordinator.scanOnce();
    const merged = listThreads(db).filter((t) => t.external_session_id === freshId);
    assert.equal(merged.length, 1, "scanner must merge into the existing hook thread");
    assert.equal(merged[0].origin, "hook_mcp", "hook origin must never be demoted");
    assert.equal(merged[0].transcript_path, freshTranscript);
  } finally {
    unsubscribe();
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("presence: scanner process evidence vouches liveness; dead pids and stopped threads never do", async () => {
  const home = tempDir("cfx-claude-home-");
  const repo = tempDir("cfx-claude-repo-");
  const encoded = "C--repo";
  // A child that exits immediately gives us a PID that is verifiably gone.
  const gonePid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
  try {
    const liveId = "sess-live-presence";
    const deadId = "sess-dead-presence";
    const liveTranscript = join(home, "projects", encoded, `${liveId}.jsonl`);
    const deadTranscript = join(home, "projects", encoded, `${deadId}.jsonl`);
    ensureFile(liveTranscript, claudeAssistantClosedLine("活着"));
    ensureFile(deadTranscript, claudeAssistantClosedLine("已退出"));
    ensureFile(
      join(home, "sessions", `${liveId}.json`),
      JSON.stringify({ pid: process.pid, sessionId: liveId, cwd: repo }),
    );
    ensureFile(
      join(home, "sessions", `${deadId}.json`),
      JSON.stringify({ pid: gonePid, sessionId: deadId, cwd: repo }),
    );
    touch(liveTranscript);
    touch(deadTranscript);

    const { db, cleanup } = makeDb();
    try {
      const coordinator = new DiscoveryCoordinator(db, {
        enabled: true,
        claudeHome: home,
        codexHome: join(home, "codex-empty"),
        agyHomes: [],
      });
      await coordinator.scanOnce();

      const live = findByRuntimeExternalSession(db, "claude", liveId);
      assert.ok(live, "live-pid session must be promoted");
      assert.ok(
        live.heartbeat_at,
        "a live owning pid verified by the current scan must vouch liveness",
      );
      assert.ok(isThreadCurrentlyLive(live));

      const dead = findByRuntimeExternalSession(db, "claude", deadId);
      assert.equal(dead, null, "dead-pid closed session must not auto-promote into workspace threads");
      const archived = await coordinator.searchArchivedSessionsPage(deadId, "claude", 10, {
        includeRecent: true,
        catalog: true,
      });
      assert.ok(
        archived.sessions.some((s) => s.external_session_id === deadId),
        "dead-pid closed session stays available in archive catalog for explicit import",
      );

      // An explicitly stopped session stays stopped even when a delayed scan
      // reports it locked with a live owning pid.
      updateThread(db, live.id, { state: "stopped" });
      writeFileSync(liveTranscript, claudeUserLine("再跑一轮"), { flag: "a" });
      touch(liveTranscript, Date.now() + 5000);
      await coordinator.scanOnce();
      const stopped = findByRuntimeExternalSession(db, "claude", liveId)!;
      assert.equal(stopped.state, "stopped", "delayed scan must not resurrect a stopped session");
      assert.equal(isThreadCurrentlyLive(stopped), false);
    } finally {
      cleanup();
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("presence: a verified-alive PID is honored before the archive window drops the session", async () => {
  const home = tempDir("cfx-claude-home-");
  const repo = tempDir("cfx-claude-repo-");
  const encoded = "C--repo";
  const gonePid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
  try {
    // Two sessions whose transcripts are both far older than the 24h window:
    // one still owned by a live process, one whose process exited long ago.
    const aliveId = "sess-alive-old";
    const deadId = "sess-dead-old";
    const aliveTranscript = join(home, "projects", encoded, `${aliveId}.jsonl`);
    const deadTranscript = join(home, "projects", encoded, `${deadId}.jsonl`);
    ensureFile(aliveTranscript, claudeAssistantClosedLine("很早的回合"));
    ensureFile(deadTranscript, claudeAssistantClosedLine("早已退出"));
    ensureFile(
      join(home, "sessions", `${aliveId}.json`),
      JSON.stringify({ pid: process.pid, sessionId: aliveId, cwd: repo }),
    );
    ensureFile(
      join(home, "sessions", `${deadId}.json`),
      JSON.stringify({ pid: gonePid, sessionId: deadId, cwd: repo }),
    );
    const ancient = Date.now() - 3 * 24 * 3600 * 1000;
    touch(aliveTranscript, ancient);
    touch(deadTranscript, ancient);

    const { db, cleanup } = makeDb();
    try {
      const coordinator = new DiscoveryCoordinator(db, {
        enabled: true,
        claudeHome: home,
        codexHome: join(home, "codex-empty"),
        agyHomes: [],
      });
      await coordinator.scanOnce();

      // The live owner keeps the session promoted and online even though its
      // transcript is outside the archive window.
      const alive = findByRuntimeExternalSession(db, "claude", aliveId);
      assert.ok(alive, "verified-alive PID must be honored before the window decision");
      assert.ok(alive.heartbeat_at, "scan keeps heartbeating the idle-but-alive session");
      assert.ok(isThreadCurrentlyLive(alive));

      // The dead one is neither promoted nor heartbeated.
      assert.equal(
        findByRuntimeExternalSession(db, "claude", deadId),
        null,
        "stale transcript with a dead PID stays archived",
      );
    } finally {
      cleanup();
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("claude scanner ignores trailing non-turn metadata records and reads title from head on >256KB files", () => {
  const home = tempDir("cfx-claude-meta-");
  const repo = tempDir("cfx-claude-metarepo-");
  const sessionId = "sess-meta-9999";
  try {
    const transcript = join(home, "projects", "C--meta-repo", `${sessionId}.jsonl`);
    const filler = "a".repeat(2048);
    const lines: string[] = [
      "{broken-first-line\n",
      claudeUserLine("最初的需求标题"),
    ];
    // Push the initial user prompt well beyond the 256KB tail window.
    for (let i = 0; i < 150; i++) {
      lines.push(claudeAssistantClosedLine(`Chunk ${i}: ${filler}`));
    }
    // Trailing non-turn metadata written after end_turn must NOT trigger a false lock.
    lines.push(`${JSON.stringify({ type: "file-history-snapshot", snapshot: {} })}\n`);
    lines.push(`${JSON.stringify({ type: "summary", summary: "阶段总结" })}\n`);
    lines.push(`${JSON.stringify({ type: "progress", data: { pct: 100 } })}\n`);
    lines.push(`${JSON.stringify({ type: "user", isMeta: true, message: { content: "meta" } })}\n`);

    ensureFile(transcript, lines.join(""));
    ensureFile(
      join(home, "sessions", `${sessionId}.json`),
      JSON.stringify({ pid: process.pid, sessionId, cwd: repo }),
    );
    touch(transcript);

    const scanner = createClaudeScanner({ claudeHome: home });
    const session = scanner.scan().find((s) => s.external_session_id === sessionId);
    assert.ok(session, "large transcript must be discovered");
    assert.equal(session.lock.locked, false, "trailing metadata after end_turn must stay unlocked");
    assert.equal(session.title, "最初的需求标题", "title must come from head and tolerate malformed lines");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("codex scanner discovers active resumed rollouts from older (>2d) date buckets and locks on local_shell_call", () => {
  const home = tempDir("cfx-codex-oldbucket-");
  const repo = tempDir("cfx-codex-oldrepo-");
  const oldDate = new Date(Date.now() - 5 * 24 * 3600 * 1000);
  const oldDayDir = join(
    home,
    "sessions",
    String(oldDate.getFullYear()),
    String(oldDate.getMonth() + 1).padStart(2, "0"),
    String(oldDate.getDate()).padStart(2, "0"),
  );
  const sessionId = "55556666-7777-4888-9999-aaaabbbbcccc";
  try {
    const rollout = join(oldDayDir, `rollout-old-${sessionId}.jsonl`);
    ensureFile(
      rollout,
      [
        JSON.stringify({
          timestamp: oldDate.toISOString(),
          type: "session_meta",
          payload: { id: sessionId, cwd: repo },
        }),
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "response_item",
          payload: { type: "local_shell_call", name: "shell", arguments: "{\"cmd\":\"npm test\"}" },
        }),
      ].join("\n") + "\n",
    );
    touch(rollout, Date.now() - 1000);

    const scanner = createCodexScanner({ codexHome: home });
    const found = scanner
      .scan({ windowMs: 24 * 3600 * 1000 })
      .find((s) => s.external_session_id === sessionId);
    assert.ok(found, "recently modified rollout in a 5-day-old bucket must be discovered");
    assert.equal(found.cwd, repo);
    assert.equal(found.lock.locked, true, "open local_shell_call within freshness window must lock");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("agy scanner understands native PLANNER_RESPONSE tool_calls and strips USER_REQUEST tags in head titles", () => {
  const root = tempDir("cfx-agy-native-");
  const repo = tempDir("cfx-agy-nativerepo-");
  const convId = "conv-native-1";
  try {
    const transcript = join(root, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
    const filler = "b".repeat(2048);
    const lines: string[] = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date().toISOString(),
        content: "<USER_REQUEST>\n优化探测性能\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
      }),
    ];
    for (let i = 0; i < 20; i++) {
      lines.push(
        JSON.stringify({
          step_index: i + 1,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          content: filler,
        }),
      );
    }
    // Mid-turn PLANNER_RESPONSE with pending tool_calls must keep the session locked.
    lines.push(
      JSON.stringify({
        step_index: 30,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Checking files",
        tool_calls: [{ name: "read_file", args: { Path: "a.ts" } }],
      }),
    );
    ensureFile(transcript, `${lines.join("\n")}\n`);
    ensureFile(join(root, "presence", `${convId}.lock`), JSON.stringify({ pid: process.pid }));
    ensureAgySummary(root, convId, repo);
    touch(transcript, Date.now() - 30_000);

    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });
    const midTurn = scanner.scan().find((s) => s.external_session_id === convId)!;
    assert.ok(midTurn);
    assert.equal(midTurn.title, "优化探测性能", "head title strips <USER_REQUEST> wrapper");
    assert.equal(midTurn.lock.locked, true, "PLANNER_RESPONSE with tool_calls must stay locked");

    // Final PLANNER_RESPONSE without tool_calls closes the turn.
    writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 31,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        response: "全部优化完成。",
      })}\n${JSON.stringify({
        step_index: 32,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "reminder",
      })}\n`,
      { flag: "a" },
    );
    // Keep mtime outside the 15s active-write window to test pure turn-closure.
    touch(transcript, Date.now() - 25_000);
    const closed = scanner.scan().find((s) => s.external_session_id === convId)!;
    assert.equal(closed.lock.locked, false, "final PLANNER_RESPONSE without tool_calls unlocks even with trailing SYSTEM_MESSAGE");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("steady-state coordinator scan performs zero SQLite writes, preserves updated_at, and avoids startup lock_released storm", async () => {
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-steady-home-");
  const repo = tempDir("cfx-steady-repo-");
  resetLiveEventBusForTest();
  const lockEvents: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => {
    if (ev.type === "session.lock_changed") lockEvents.push(ev);
  });
  try {
    const idleId = "sess-steady-idle";
    const activeId = "sess-steady-active";
    const idlePath = join(home, "projects", "C--repo", `${idleId}.jsonl`);
    const activePath = join(home, "projects", "C--repo", `${activeId}.jsonl`);
    ensureFile(idlePath, claudeAssistantClosedLine("已结束"));
    ensureFile(activePath, claudeUserLine("正在处理"));
    ensureFile(
      join(home, "sessions", `${activeId}.json`),
      JSON.stringify({ pid: process.pid, sessionId: activeId, cwd: repo }),
    );
    touch(idlePath, Date.now() - 60_000);
    touch(activePath, Date.now() - 1_000);

    const coordinator = new DiscoveryCoordinator(db, {
      enabled: true,
      claudeHome: home,
      codexHome: join(home, "codex-empty"),
      agyHomes: [],
    });
    await coordinator.scanOnce();

    assert.equal(
      findByRuntimeExternalSession(db, "claude", idleId),
      null,
      "closed offline session must not auto-promote on scan",
    );
    await coordinator.importArchivedSession({
      runtime: "claude",
      external_session_id: idleId,
    });
    const idleBefore = findByRuntimeExternalSession(db, "claude", idleId)!;
    const activeBefore = findByRuntimeExternalSession(db, "claude", activeId)!;
    assert.ok(idleBefore && activeBefore);
    assert.ok(lockEvents.some((e) => e.thread_id === activeBefore.id));
    assert.ok(
      !lockEvents.some((e) => e.thread_id === idleBefore.id),
      "already-idle unlocked session must not emit a bogus startup lock_changed event",
    );

    // Count SQLite writes during a steady-state re-scan when nothing changed.
    let writes = 0;
    const origPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith("INSERT") || upper.startsWith("UPDATE") || upper.startsWith("DELETE")) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) => {
          writes++;
          return origRun(...args);
        }) as typeof stmt.run;
      }
      return stmt;
    }) as typeof db.prepare;

    await new Promise((r) => setTimeout(r, 20));
    await coordinator.scanOnce();

    assert.equal(writes, 0, "unchanged steady-state scan must execute zero SQLite writes");
    const idleAfter = findByRuntimeExternalSession(db, "claude", idleId)!;
    assert.equal(
      idleAfter.updated_at,
      idleBefore.updated_at,
      "unchanged idle thread updated_at must not be churned by discovery polls",
    );
  } finally {
    unsubscribe();
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("agy scanner probes conversation_summaries.db read-only for real workspace cwd and fallback title", () => {
  const root = tempDir("cfx-agy-db-");
  const repo = join(root, "项目", "my-app");
  const convId = "conv-db-100";
  try {
    mkdirSync(repo, { recursive: true });
    const transcript = join(root, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
    // Transcript has only a planner step (no user title) so summary title fills in.
    ensureFile(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        response: "Done.",
      })}\n`,
    );
    touch(transcript);

    const dbPath = join(root, "conversation_summaries.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL
      );
    `);
    const fileUri = pathToFileURL(repo).href;
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)`,
    ).run(convId, "AGY Summary Title", JSON.stringify([fileUri]));
    db.close();

    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });
    const found = scanner.scan().find((s) => s.external_session_id === convId);
    assert.ok(found, "conversation must be discovered");
    assert.equal(found.cwd, repo, "cwd must come from conversation_summaries.db workspace_uris");
    assert.equal(found.title, "AGY Summary Title", "summary title serves as fallback when transcript lacks a user prompt");

    // Cross-platform URI decoder check
    assert.equal(parseAgyWorkspaceUris('["file:///Users/dev/demo%20repo"]')?.endsWith("demo repo"), true);
    assert.equal(parseAgyWorkspaceUris("[]"), null);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("classifyAgySourceVariant maps cli/app/ide metadata with root fallback", () => {
  assert.equal(
    classifyAgySourceVariant({
      rootVariant: "antigravity-ide",
      source: "CORTEX_TRAJECTORY_SOURCE_CLI",
      appDataDir: "antigravity",
    }),
    "antigravity-cli",
  );
  assert.equal(
    classifyAgySourceVariant({ rootVariant: "antigravity-ide", appDataDir: "/home/dev/.gemini/antigravity-cli" }),
    "antigravity-cli",
  );
  assert.equal(
    classifyAgySourceVariant({
      rootVariant: "antigravity-ide",
      appDataDir: "C:\\Users\\dev\\.gemini\\antigravity-cli",
    }),
    "antigravity-cli",
  );
  assert.equal(
    classifyAgySourceVariant({ rootVariant: "antigravity-ide", source: "cortex_trajectory_source_cli" }),
    "antigravity-cli",
  );
  assert.equal(
    classifyAgySourceVariant({
      rootVariant: "antigravity-ide",
      source: "CORTEX_TRAJECTORY_SOURCE_APP",
      appDataDir: "antigravity-app",
    }),
    "antigravity-app",
  );
  assert.equal(
    classifyAgySourceVariant({ rootVariant: "antigravity-ide", appDataDir: "antigravity-desktop" }),
    "antigravity-app",
  );
  assert.equal(
    classifyAgySourceVariant({
      rootVariant: "antigravity-ide",
      appDataDir: "C:\\Users\\dev\\.gemini\\antigravity-app",
    }),
    "antigravity-app",
  );
  assert.equal(
    classifyAgySourceVariant({ rootVariant: "antigravity-ide", source: "cortex_trajectory_source_desktop" }),
    "antigravity-app",
  );
  assert.equal(
    classifyAgySourceVariant({ rootVariant: "antigravity-ide", source: "cortex_trajectory_source_ide" }),
    "antigravity-ide",
  );
  assert.equal(
    classifyAgySourceVariant({
      rootVariant: "antigravity-ide",
      source: "  Cortex_Trajectory_Source_Ide  ",
      appDataDir: "  Antigravity ",
    }),
    "antigravity-ide",
  );
  assert.equal(classifyAgySourceVariant({ rootVariant: "antigravity-ide" }), "antigravity-ide");
  assert.equal(classifyAgySourceVariant({ rootVariant: "antigravity-cli" }), "antigravity-cli");
  assert.equal(classifyAgySourceVariant({ rootVariant: "antigravity-app" }), "antigravity-app");
  assert.equal(
    classifyAgySourceVariant({ rootVariant: "antigravity-ide", source: null, appDataDir: null }),
    "antigravity-ide",
  );
});

test("agy scanner classifies cli/app conversations from summary source and app_data_dir metadata", async () => {
  const ideRoot = tempDir("cfx-agy-variants-");
  const legacyRoot = tempDir("cfx-agy-legacydb-");
  const repo = join(ideRoot, "repo");
  const legacyRepo = join(legacyRoot, "repo");
  const doneLine = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "done", status: "DONE" })}\n`;
  const convPath = (root: string, id: string): string =>
    join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  try {
    mkdirSync(repo, { recursive: true });
    mkdirSync(legacyRepo, { recursive: true });
    ensureFile(convPath(ideRoot, "var-cli-1"), doneLine);
    ensureFile(convPath(ideRoot, "var-app-1"), doneLine);
    ensureFile(convPath(ideRoot, "var-ide-1"), doneLine);
    ensureAgySummaryMeta(ideRoot, "var-cli-1", repo, {
      source: "CORTEX_TRAJECTORY_SOURCE_CLI",
      appDataDir: "antigravity-cli",
    });
    ensureAgySummaryMeta(ideRoot, "var-app-1", repo, {
      source: "CORTEX_TRAJECTORY_SOURCE_DESKTOP",
      appDataDir: "antigravity-desktop",
    });
    ensureAgySummaryMeta(ideRoot, "var-ide-1", repo, {
      source: "CORTEX_TRAJECTORY_SOURCE_IDE",
      appDataDir: "antigravity",
    });

    const scanner = createAgyScanner({ agyHomes: [{ root: ideRoot, variant: "antigravity-ide" }] });
    const live = new Map(scanner.scan().map((s) => [s.external_session_id, s.source_variant]));
    assert.equal(live.get("var-cli-1"), "antigravity-cli", "CLI row inside the ide root must classify as cli");
    assert.equal(live.get("var-app-1"), "antigravity-app", "App row must classify as antigravity-app");
    assert.equal(live.get("var-ide-1"), "antigravity-ide");

    const archive = await scanner.searchArchive("", 10);
    const archived = new Map(archive.sessions.map((s) => [s.external_session_id, s.source_variant]));
    assert.equal(archived.get("var-cli-1"), "antigravity-cli", "archive search must keep metadata classification");
    assert.equal(archived.get("var-app-1"), "antigravity-app");
    assert.equal(archived.get("var-ide-1"), "antigravity-ide");
    assert.equal(archive.has_more, false);

    ensureFile(convPath(legacyRoot, "legacy-1"), doneLine);
    ensureAgySummary(legacyRoot, "legacy-1", legacyRepo);
    const legacyScanner = createAgyScanner({ agyHomes: [{ root: legacyRoot, variant: "antigravity-ide" }] });
    const legacy = legacyScanner.scan().find((s) => s.external_session_id === "legacy-1");
    assert.ok(legacy, "legacy db without source/app_data_dir columns still scans cleanly");
    assert.equal(legacy.source_variant, "antigravity-ide");
    const legacyArchive = await legacyScanner.searchArchive("", 10);
    assert.equal(legacyArchive.sessions.length, 1);
    assert.equal(legacyArchive.sessions[0].source_variant, "antigravity-ide");
  } finally {
    rmSync(ideRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(legacyRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("codex process probe filters daemons, deduplicates node wrappers, and vouches live idle sessions", async () => {
  const filtered = filterInteractiveCodexProcesses([
    {
      pid: 100,
      ppid: 1,
      name: "codex.exe",
      cmdline: "codex.exe app-server --listen unix:// --managed-daemon",
      startedAtMs: 1000,
    },
    {
      pid: 101,
      ppid: 100,
      name: "codex.exe",
      cmdline: "codex.exe app-server daemon pid-update-loop",
      startedAtMs: 1000,
    },
    {
      pid: 102,
      ppid: 1,
      name: "codex-windows-sandbox-service.exe",
      cmdline: "",
      startedAtMs: 1000,
    },
    {
      pid: 200,
      ppid: 1,
      name: "node.exe",
      cmdline: "node.exe C:\\nvm\\node_modules\\@openai\\codex\\bin\\codex.js resume 11111111-2222-4333-8444-555566667777",
      startedAtMs: 2000,
    },
    {
      pid: 201,
      ppid: 200,
      name: "codex.exe",
      cmdline: "codex.exe resume 11111111-2222-4333-8444-555566667777 -C \"C:\\Projects\\demo\"",
      startedAtMs: 2000,
    },
  ]);
  assert.equal(filtered.length, 1, "daemons excluded and node wrapper deduplicated to native codex child");
  assert.equal(filtered[0].pid, 201);
  assert.equal(filtered[0].sessionId, "11111111-2222-4333-8444-555566667777");
  assert.equal(filtered[0].cwd, "C:\\Projects\\demo");

  // Conservative matching: bare process must NOT claim historical rollouts predating launch.
  const now = Date.now();
  const matched = matchCodexProcessesToRollouts(
    [
      { sessionId: "old-hist", cwd: "C:\\Projects\\demo", mtimeMs: now - 3600_000 },
      { sessionId: "active-one", cwd: "C:\\Projects\\demo", mtimeMs: now - 10_000 },
    ],
    [
      { pid: 300, ppid: 1, startedAtMs: now - 60_000, cmdline: "codex", sessionId: null, cwd: null },
    ],
  );
  assert.equal(matched.get("active-one"), 300);
  assert.equal(matched.has("old-hist"), false, "bare process must never claim historical rollouts");

  // End-to-end: an idle Codex session with a live probed PID stays ONLINE and UNLOCKED.
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-codex-proc-");
  const repo = tempDir("cfx-codex-procrepo-");
  const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const oldDate = new Date(now - 3 * 24 * 3600 * 1000);
  const oldDayDir = join(
    home,
    "sessions",
    String(oldDate.getFullYear()),
    String(oldDate.getMonth() + 1).padStart(2, "0"),
    String(oldDate.getDate()).padStart(2, "0"),
  );
  try {
    const rollout = join(oldDayDir, `rollout-old-${sid}.jsonl`);
    ensureFile(
      rollout,
      [
        JSON.stringify({ timestamp: oldDate.toISOString(), type: "session_meta", payload: { id: sid, cwd: repo } }),
        JSON.stringify({ timestamp: oldDate.toISOString(), type: "event_msg", payload: { type: "task_complete" } }),
      ].join("\n") + "\n",
    );
    touch(rollout, oldDate.getTime());

    let procs: CodexProcessInfo[] = [
      {
        pid: process.pid,
        ppid: 1,
        startedAtMs: now - 30_000,
        cmdline: `codex resume ${sid}`,
        sessionId: sid,
        cwd: repo,
      },
    ];
    const probe: CodexProcessProbe = {
      getSnapshot: () => procs,
      refreshIfStale: () => {},
    };

    const coordinator = new DiscoveryCoordinator(db, {
      enabled: true,
      claudeHome: join(home, "claude-empty"),
      codexHome: home,
      agyHomes: [],
      codexProcessProbe: probe,
    });
    await coordinator.scanOnce();

    const thread = findByRuntimeExternalSession(db, "codex", sid);
    assert.ok(thread, "live-probed Codex session must be promoted even if transcript is older than 24h");
    assert.equal(thread.pid, process.pid);
    assert.ok(thread.heartbeat_at, "live Codex process vouches online heartbeat");
    assert.equal(isThreadCurrentlyLive(thread), true);
    assert.equal(coordinator.computeEffectiveLock(thread).locked, false, "idle Codex session stays unlocked");

    // Once the Codex process exits, pid clears on the next scan.
    procs = [];
    await coordinator.scanOnce();
    const afterExit = findByRuntimeExternalSession(db, "codex", sid)!;
    assert.equal(afterExit.pid, null);
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("idle background CLI/IDE sessions stay unlocked; lock engages only during active reply generation", () => {
  const claudeHome = tempDir("cfx-claude-idle-");
  const agyRoot = tempDir("cfx-agy-idle-");
  const repo = tempDir("cfx-idle-repo-");
  try {
    // 1. Claude CLI open in background with trailing cost-state / permission-mode metadata after end_turn.
    const claudeId = "sess-claude-idle-meta";
    const claudeTranscript = join(claudeHome, "projects", "C--repo", `${claudeId}.jsonl`);
    ensureFile(
      claudeTranscript,
      [
        claudeUserLine("帮我看下代码").trim(),
        claudeAssistantClosedLine("已经看完了。").trim(),
        JSON.stringify({ type: "cost-state", totalCostUsd: 0.12 }),
        JSON.stringify({ type: "permission-mode", mode: "default" }),
      ].join("\n") + "\n",
    );
    ensureFile(
      join(claudeHome, "sessions", `${claudeId}.json`),
      JSON.stringify({ pid: process.pid, sessionId: claudeId, cwd: repo }),
    );
    touch(claudeTranscript);

    const claudeScanner = createClaudeScanner({ claudeHome });
    const claudeIdle = claudeScanner.scan().find((s) => s.external_session_id === claudeId)!;
    assert.equal(
      claudeIdle.lock.locked,
      false,
      "Claude trailing cost-state/permission-mode metadata after end_turn must not lock idle CLI",
    );

    // Claude interrupted by user (Esc/Ctrl+C) while CLI stays open -> unlocked.
    writeFileSync(
      claudeTranscript,
      `${claudeUserLine("[Request interrupted by user]")}`,
      { flag: "a" },
    );
    touch(claudeTranscript, Date.now() + 1000);
    assert.equal(
      claudeScanner.scan().find((s) => s.external_session_id === claudeId)!.lock.locked,
      false,
      "Claude interrupted prompt must not keep the session locked",
    );

    // Claude with live PID but silent > 5min on an abandoned open turn -> unlocked.
    writeFileSync(claudeTranscript, claudeUserLine("卡住未结束"), { flag: "a" });
    touch(claudeTranscript, Date.now() - 6 * 60 * 1000);
    assert.equal(
      claudeScanner.scan().find((s) => s.external_session_id === claudeId)!.lock.locked,
      false,
      "live background CLI silent beyond STALE_LOCK_TIMEOUT_MS must unlock",
    );

    // 2. AGY CLI/IDE open in background (live PID in presence lock + fresh mtime) after finished PLANNER_RESPONSE.
    const agyId = "conv-agy-idle-bg";
    const agyTranscript = join(agyRoot, "brain", agyId, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(
      agyTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "优化性能" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "已完成优化。" }),
      ].join("\n") + "\n",
    );
    ensureFile(join(agyRoot, "presence", `${agyId}.lock`), JSON.stringify({ pid: process.pid }));
    ensureAgySummary(agyRoot, agyId, repo);
    touch(agyTranscript);

    const agyScanner = createAgyScanner({ agyHomes: [{ root: agyRoot, variant: "antigravity-ide" }] });
    const agyIdle = agyScanner.scan().find((s) => s.external_session_id === agyId)!;
    assert.equal(agyIdle.presence_live, true, "live presence PID still keeps AGY session online");
    assert.equal(
      agyIdle.lock.locked,
      false,
      "finished PLANNER_RESPONSE unlocks immediately even with fresh mtime and background presence lock",
    );

    // Trailing CHECKPOINT or ERROR_MESSAGE metadata keeps AGY unlocked.
    writeFileSync(
      agyTranscript,
      `${JSON.stringify({ type: "CHECKPOINT", status: "DONE" })}\n`,
      { flag: "a" },
    );
    touch(agyTranscript, Date.now() + 1000);
    assert.equal(
      agyScanner.scan().find((s) => s.external_session_id === agyId)!.lock.locked,
      false,
      "trailing CHECKPOINT after closed reply must not lock",
    );

    // Active tool_calls turn DOES lock while generating.
    writeFileSync(
      agyTranscript,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read_file" }] })}\n`,
      { flag: "a" },
    );
    touch(agyTranscript, Date.now() + 2000);
    assert.equal(
      agyScanner.scan().find((s) => s.external_session_id === agyId)!.lock.locked,
      true,
      "PLANNER_RESPONSE with pending tool_calls must lock while executing",
    );

    // ERROR_MESSAGE ends the turn and unlocks immediately.
    writeFileSync(
      agyTranscript,
      `${JSON.stringify({ type: "ERROR_MESSAGE", status: "DONE", content: "cancelled" })}\n`,
      { flag: "a" },
    );
    touch(agyTranscript, Date.now() + 3000);
    assert.equal(
      agyScanner.scan().find((s) => s.external_session_id === agyId)!.lock.locked,
      false,
      "ERROR_MESSAGE must unlock immediately",
    );

    // Live PID + silent > 5min on an abandoned open turn also unlocks.
    writeFileSync(
      agyTranscript,
      `${JSON.stringify({ type: "USER_INPUT", status: "DONE", content: "中断的任务" })}\n`,
      { flag: "a" },
    );
    touch(agyTranscript, Date.now() - 6 * 60 * 1000);
    assert.equal(
      agyScanner.scan().find((s) => s.external_session_id === agyId)!.lock.locked,
      false,
      "live background AGY IDE silent beyond STALE_LOCK_TIMEOUT_MS must unlock",
    );
  } finally {
    rmSync(claudeHome, { recursive: true, force: true });
    rmSync(agyRoot, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("pruneStaleEmptyExternalShells removes old empty MCP ghosts & orphan non-Git dirs while preserving real history", () => {
  const { db, cleanup } = makeDb();
  const nonGitDir = tempDir("cfx-nongit-ghost-");
  const gitDir = tempDir("cfx-git-keep-");
  try {
    const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const now = new Date().toISOString();

    // Seed one non-Git orphan project and one real Git project.
    const nonGitProjId = Number(
      db
        .prepare(
          `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
           VALUES ('x20', ?, NULL, 0, ?, ?)`,
        )
        .run(nonGitDir, oldIso, oldIso).lastInsertRowid,
    );
    const gitProjId = Number(
      db
        .prepare(
          `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
           VALUES ('real-repo', ?, 'main', 1, ?, ?)`,
        )
        .run(gitDir, oldIso, oldIso).lastInsertRowid,
    );

    // 1. Stale empty external ghost shell -> MUST be pruned.
    const ghost = insertThread(db, {
      id: "ext-dead-ghost-1",
      project_id: nonGitProjId,
      name: "claude-x20",
      kind: "external",
      origin: "hook_mcp",
      runtime: "claude",
      workdir: nonGitDir,
      transcript_path: null,
    });
    db.prepare(`UPDATE agent_threads SET last_seen_at = ?, heartbeat_at = NULL WHERE id = ?`).run(
      oldIso,
      ghost.id,
    );

    // 2. Stale external session WITH a real transcript -> MUST stay.
    const withTranscript = insertThread(db, {
      id: "real-transcript-1",
      project_id: gitProjId,
      name: "real session",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      workdir: gitDir,
      transcript_path: join(gitDir, "session.jsonl"),
    });
    db.prepare(`UPDATE agent_threads SET last_seen_at = ?, heartbeat_at = NULL WHERE id = ?`).run(
      oldIso,
      withTranscript.id,
    );

    // 3. Recent empty external session (< 24h) -> MUST stay.
    const recentEmpty = insertThread(db, {
      id: "ext-recent-1",
      project_id: gitProjId,
      name: "claude-live",
      kind: "external",
      origin: "hook_mcp",
      runtime: "claude",
      workdir: gitDir,
      transcript_path: null,
    });
    db.prepare(`UPDATE agent_threads SET last_seen_at = ? WHERE id = ?`).run(now, recentEmpty.id);

    // 4. Managed thread with no transcript -> MUST stay.
    const managed = insertThread(db, {
      id: "managed-keep-1",
      project_id: gitProjId,
      name: "managed",
      kind: "managed",
      origin: "managed",
      runtime: "codex",
      workdir: gitDir,
    });
    db.prepare(`UPDATE agent_threads SET last_seen_at = ? WHERE id = ?`).run(oldIso, managed.id);

    const res = pruneStaleEmptyExternalShells(db);
    assert.equal(res.prunedThreads, 1, "only stale empty external ghost shell is pruned");
    assert.equal(res.prunedProjects, 1, "orphan non-Git project with 0 remaining threads is pruned");

    const remainingIds = new Set(listThreads(db).map((t) => t.id));
    assert.equal(remainingIds.has(ghost.id), false);
    assert.equal(remainingIds.has(withTranscript.id), true);
    assert.equal(remainingIds.has(recentEmpty.id), true);
    assert.equal(remainingIds.has(managed.id), true);

    const remainingProjNames = listProjects(db).map((p) => p.name);
    assert.deepEqual(remainingProjNames, ["real-repo"], "real Git project stays intact");
  } finally {
    cleanup();
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(gitDir, { recursive: true, force: true });
  }
});

test("scanners extract CLI/App/IDE provenance and keep lock active while waiting on interactive choices", () => {
  const claudeHome = tempDir("cfx-claude-choice-");
  const codexHome = tempDir("cfx-codex-choice-");
  const agyHome = tempDir("cfx-agy-choice-");
  const repo = tempDir("cfx-choice-repo-");
  const tenMinAgo = Date.now() - 10 * 60_000;

  try {
    // 1. Claude: AskUserQuestion stays locked past 5-minute stale guard while PID is alive,
    //    and provenance detects claude-app vs claude-cli.
    const claudeId = "claude-choice-1";
    const claudeFile = join(claudeHome, "projects", "encoded", `${claudeId}.jsonl`);
    ensureFile(
      claudeFile,
      JSON.stringify({
        type: "assistant",
        entrypoint: "claude-desktop",
        cwd: repo,
        message: {
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "AskUserQuestion",
              input: { questions: [{ question: "Pick one", options: [{ label: "A" }, { label: "B" }] }] },
            },
          ],
        },
        timestamp: new Date(tenMinAgo).toISOString(),
      }) + "\n",
    );
    ensureFile(
      join(claudeHome, "sessions", `${claudeId}.json`),
      JSON.stringify({ pid: process.pid, sessionId: claudeId, cwd: repo, entrypoint: "claude-desktop" }),
    );
    touch(claudeFile, tenMinAgo);

    const claudeScanner = createClaudeScanner({ claudeHome });
    const cWaiting = claudeScanner.scan().find((s) => s.external_session_id === claudeId)!;
    assert.equal(cWaiting.source_variant, "claude-app");
    assert.equal(cWaiting.lock.locked, true, "alive Claude blocked on AskUserQuestion must stay locked past 5m");
    assert.equal(cWaiting.lock.reason, "waiting_user_input");

    // Once user answers and assistant closes turn, lock releases immediately.
    writeFileSync(
      claudeFile,
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "A" }] } }) +
        "\n" +
        claudeAssistantClosedLine("好的，按 A 执行。"),
      { flag: "a" },
    );
    touch(claudeFile, Date.now());
    const cDone = claudeScanner.scan().find((s) => s.external_session_id === claudeId)!;
    assert.equal(cDone.lock.locked, false, "answering choice + closing turn must unlock Claude");

    // 2. Codex: Desktop App provenance + request_user_input stays locked past 2m (even with trailing agent_message).
    const codexAppId = "11111111-2222-3333-4444-555555555555";
    const codexCliId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const codexAppFile = join(codexHome, "sessions", "2026", "12", "07", `rollout-2026-12-07T00-00-00-${codexAppId}.jsonl`);
    const codexCliFile = join(codexHome, "sessions", "2026", "12", "07", `rollout-2026-12-07T00-00-00-${codexCliId}.jsonl`);
    ensureFile(
      codexAppFile,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: codexAppId, cwd: repo, originator: "Codex Desktop", source: "vscode" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "request_user_input",
            arguments: JSON.stringify({ questions: [{ id: "q1", question: "部署环境？" }] }),
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "agent_message", message: "请选择一个选项" },
        }),
      ].join("\n") + "\n",
    );
    ensureFile(
      codexCliFile,
      JSON.stringify({
        type: "session_meta",
        payload: { id: codexCliId, cwd: repo, originator: "codex-tui", source: "cli" },
      }) + "\n",
    );
    touch(codexAppFile, tenMinAgo);
    touch(codexCliFile, tenMinAgo);

    const codexScanner = createCodexScanner({ codexHome });
    const codexSessions = codexScanner.scan();
    const cxApp = codexSessions.find((s) => s.external_session_id === codexAppId)!;
    const cxCli = codexSessions.find((s) => s.external_session_id === codexCliId)!;
    assert.equal(cxApp.source_variant, "codex-app");
    assert.equal(cxCli.source_variant, "codex-cli");
    assert.equal(cxApp.lock.locked, true, "Codex Desktop waiting on request_user_input must stay locked past 2m");
    assert.equal(cxApp.lock.reason, "waiting_user_input");

    // Answering + task_complete unlocks immediately.
    writeFileSync(
      codexAppFile,
      [
        JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "prod" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
      ].join("\n") + "\n",
      { flag: "a" },
    );
    touch(codexAppFile, Date.now());
    const cxDone = codexScanner.scan().find((s) => s.external_session_id === codexAppId)!;
    assert.equal(cxDone.lock.locked, false, "completing Codex choice must unlock");

    // 3. Antigravity: ask_question stays locked past 5-minute stale timeout while presence lock is held.
    const agyId = "agy-choice-1";
    const agyTranscript = join(agyHome, "brain", agyId, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(
      agyTranscript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "default_api:ask_question", args: { questions: [{ question: "Next?" }] } }],
      }) + "\n",
    );
    ensureFile(join(agyHome, "presence", `${agyId}.lock`), JSON.stringify({ pid: process.pid }));
    ensureAgySummary(agyHome, agyId, repo);
    touch(agyTranscript, tenMinAgo);

    const agyScanner = createAgyScanner({
      agyHomes: [{ root: agyHome, variant: "antigravity-ide" }],
    });
    const agySess = agyScanner.scan().find((s) => s.external_session_id === agyId)!;
    assert.equal(agySess.source_variant, "antigravity-ide");
    assert.equal(agySess.lock.locked, true, "Antigravity blocked on ask_question must stay locked past 5m");
    assert.equal(agySess.lock.reason, "waiting_user_input");
  } finally {
    rmSync(claudeHome, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
    rmSync(agyHome, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("backfillLegacySourceVariants populates source_variant for older external threads with NULL variant", () => {
  const { db, cleanup } = makeDb();
  const dir = tempDir("cfx-backfill-");
  try {
    const claudeFile = join(dir, "claude-old.jsonl");
    const codexFile = join(dir, "rollout-old.jsonl");
    ensureFile(claudeFile, JSON.stringify({ type: "user", entrypoint: "cli", message: { content: "hi" } }) + "\n");
    ensureFile(
      codexFile,
      JSON.stringify({
        type: "session_meta",
        payload: { id: "cx-1", cwd: dir, originator: "Codex Desktop", source: "vscode" },
      }) + "\n",
    );

    const t1 = insertThread(db, {
      id: "legacy-claude-1",
      name: "Old Claude",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      workdir: dir,
      transcript_path: claudeFile,
    });
    const t2 = insertThread(db, {
      id: "legacy-codex-1",
      name: "Old Codex",
      kind: "external",
      origin: "observed",
      runtime: "codex",
      workdir: dir,
      transcript_path: codexFile,
    });
    const t3 = insertThread(db, {
      id: "legacy-agy-1",
      name: "Old AGY",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      workdir: dir,
      transcript_path: join(dir, ".gemini", "antigravity-cli", "brain", "abc", "transcript.jsonl"),
    });

    const count = backfillLegacySourceVariants(db);
    assert.equal(count, 3);

    const byId = new Map(listThreads(db).map((t) => [t.id, t]));
    assert.equal(byId.get(t1.id)?.source_variant, "claude-cli");
    assert.equal(byId.get(t2.id)?.source_variant, "codex-app");
    assert.equal(byId.get(t3.id)?.source_variant, "antigravity-cli");

    // Idempotent second run does zero updates
    assert.equal(backfillLegacySourceVariants(db), 0);
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy scanner excludes subagent conversations marked by parent_conversation_id, nesting_depth, or conversation_parents", async () => {
  const root = tempDir("cfx-agy-sub-");
  const repo = join(root, "repo");
  try {
    mkdirSync(repo, { recursive: true });
    const makeTranscript = (id: string, text: string) => {
      const p = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      ensureFile(p, JSON.stringify({ type: "USER_INPUT", content: text }) + "\n");
      touch(p);
      return p;
    };

    makeTranscript("conv-top-1", "Main user conversation");
    makeTranscript("conv-sub-parent", "You are an impartial senior reviewer");
    makeTranscript("conv-sub-depth", "Nested worker task");
    makeTranscript("conv-sub-agent", "Workflow research agent");
    makeTranscript("conv-sub-table", "Listed only in conversation_parents");

    const dbPath = join(root, "conversation_summaries.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        agent_name TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    const uri = JSON.stringify([pathToFileURL(repo).href]);
    const ins = db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth, agent_name) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    ins.run("conv-top-1", "Main user conversation", uri, "", 0, "");
    ins.run("conv-sub-parent", "Subagent by parent col", uri, "conv-top-1", 0, "");
    ins.run("conv-sub-depth", "Subagent by depth", uri, "", 1, "");
    ins.run("conv-sub-agent", "", uri, "", 0, "research");
    db.prepare(`INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)`).run(
      "conv-sub-table",
      "conv-top-1",
    );
    db.close();

    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });
    const scannedIds = scanner.scan().map((s) => s.external_session_id);
    assert.deepEqual(scannedIds, ["conv-top-1"]);

    const archived = await scanner.searchArchive("", 20);
    assert.deepEqual(archived.sessions.map((s) => s.external_session_id), ["conv-top-1"]);
    assert.equal(archived.has_more, false, "small archive must not claim truncation");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("codex scanner excludes subagent rollouts while keeping top-level rollouts", async () => {
  const codexHome = tempDir("cfx-codex-sub-");
  const repo = tempDir("cfx-codex-sub-repo-");
  try {
    const dayDir = join(codexHome, "sessions", "2026", "12", "07");
    const mainId = "11111111-2222-4333-8444-555566667777";
    const subId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const mainFile = join(dayDir, `rollout-2026-12-07T01-00-00-${mainId}.jsonl`);
    const subFile = join(dayDir, `rollout-2026-12-07T01-05-00-${subId}.jsonl`);

    ensureFile(
      mainFile,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: mainId, cwd: repo, originator: "Codex Desktop", source: "vscode" },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Top-level prompt" } }),
      ].join("\n") + "\n",
    );
    ensureFile(
      subFile,
      [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: subId,
            cwd: repo,
            originator: "Codex Desktop",
            source: { subagent: { thread_spawn: { parent_thread_id: mainId, depth: 1 } } },
          },
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Subagent prompt" } }),
      ].join("\n") + "\n",
    );
    touch(mainFile);
    touch(subFile);

    const scanner = createCodexScanner({ codexHome });
    assert.deepEqual(
      scanner.scan().map((s) => s.external_session_id),
      [mainId],
    );
    const archived = await scanner.searchArchive("", 20);
    assert.deepEqual(
      archived.sessions.map((s) => s.external_session_id),
      [mainId],
    );
    assert.equal(archived.has_more, false, "small archive must not claim truncation");
  } finally {
    rmSync(codexHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("pruneObservedSubagentThreads cleans previously-imported observed subagent rows and FTS entries", () => {
  const { db, cleanup } = makeDb();
  const root = tempDir("cfx-prune-sub-");
  try {
    const agyHome = join(root, "antigravity-cli");
    mkdirSync(agyHome, { recursive: true });
    const summaryDb = new Database(join(agyHome, "conversation_summaries.db"));
    summaryDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `);
    summaryDb
      .prepare(
        `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?)`,
      )
      .run("agy-main", "Top AGY", "[]", "", 0);
    summaryDb
      .prepare(
        `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?)`,
      )
      .run("agy-sub", "Sub AGY", "[]", "agy-main", 1);
    summaryDb.close();

    const codexSubFile = join(root, "rollout-sub.jsonl");
    const codexMainFile = join(root, "rollout-main.jsonl");
    ensureFile(
      codexSubFile,
      JSON.stringify({
        type: "session_meta",
        payload: { id: "cx-sub", cwd: root, originator: "Codex Desktop", source: { subagent: "review" } },
      }) + "\n",
    );
    ensureFile(
      codexMainFile,
      JSON.stringify({
        type: "session_meta",
        payload: { id: "cx-main", cwd: root, originator: "codex_cli_rs", source: "cli" },
      }) + "\n",
    );

    const agyMain = insertThread(db, {
      id: "t-agy-main",
      name: "Top AGY",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      workdir: root,
      external_session_id: "agy-main",
    });
    const agySub = insertThread(db, {
      id: "t-agy-sub",
      name: "Sub AGY",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      workdir: root,
      external_session_id: "agy-sub",
    });
    const cxMain = insertThread(db, {
      id: "t-cx-main",
      name: "Top Codex",
      kind: "external",
      origin: "observed",
      runtime: "codex",
      workdir: root,
      external_session_id: "cx-main",
      transcript_path: codexMainFile,
    });
    insertThread(db, {
      id: "t-cx-sub",
      name: "Sub Codex",
      kind: "external",
      origin: "observed",
      runtime: "codex",
      workdir: root,
      external_session_id: "cx-sub",
      transcript_path: codexSubFile,
    });
    const managedKeep = insertThread(db, {
      id: "t-managed-keep",
      name: "Managed",
      kind: "managed",
      origin: "managed",
      runtime: "codex",
      workdir: root,
      external_session_id: "cx-sub",
      transcript_path: codexSubFile,
    });

    // Seed a real indexed transcript row for the subagent shell: the
    // external-content FTS index follows transcript_entries via triggers, so
    // writing the content row is what populates the index.
    db.prepare(
      `INSERT INTO transcript_entries (thread_id, item_id, role, kind, text, timestamp, raw_offset)
       VALUES (?, 'sub-seed', 'user', 'text', 'subagent secret text', ?, 0)`,
    ).run(agySub.id, new Date().toISOString());

    const res = pruneObservedSubagentThreads(db, { agyHomes: [{ root: agyHome }] });
    assert.equal(res.prunedThreads, 2);

    const remainingIds = listThreads(db).map((t) => t.id).sort();
    assert.deepEqual(remainingIds, [agyMain.id, cxMain.id, managedKeep.id].sort());

    const ftsLeft = db
      .prepare(`SELECT COUNT(*) AS n FROM transcript_entries_fts WHERE thread_id = ?`)
      .get(agySub.id) as { n: number };
    assert.equal(ftsLeft.n, 0, "pruned subagent FTS entries must also be removed");

    // Idempotent second run
    assert.equal(pruneObservedSubagentThreads(db, { agyHomes: [{ root: agyHome }] }).prunedThreads, 0);
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("antigravity-ide/app takeover falls back to in-directory managed handoff while respecting locks and keeping antigravity-cli resume", async () => {
  const { db, cleanup } = makeDb();
  const root = tempDir("cfx-agy-takeover-");
  const workdir = join(root, "repo");
  const ideHome = join(root, ".gemini", "antigravity");
  const cliHome = join(root, ".gemini", "antigravity-cli");

  assert.equal(
    isAntigravityIdeSession({ runtime: "antigravity", source_variant: "antigravity-ide", transcript_path: null }),
    true,
  );
  assert.equal(
    isAntigravityIdeSession({ runtime: "antigravity", source_variant: "antigravity-app", transcript_path: null }),
    true,
  );
  assert.equal(
    isAntigravityIdeSession({
      runtime: "antigravity",
      source_variant: null,
      transcript_path: "C:\\Users\\demo\\.gemini\\antigravity\\brain\\conv-1\\.system_generated\\logs\\transcript.jsonl",
    }),
    true,
  );
  assert.equal(
    isAntigravityIdeSession({ runtime: "antigravity", source_variant: "antigravity-cli", transcript_path: null }),
    false,
  );
  assert.equal(
    isAntigravityIdeSession({ runtime: "claude", source_variant: "antigravity-ide", transcript_path: null }),
    false,
  );

  try {
    mkdirSync(workdir, { recursive: true });
    const ideTranscript = join(ideHome, "brain", "ide-conv-1", ".system_generated", "logs", "transcript.jsonl");
    ensureFile(
      ideTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "先排查登录回调超时问题", created_at: new Date().toISOString() }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "已定位到 token 刷新竞态，准备修复", status: "DONE", created_at: new Date().toISOString() }),
      ].join("\n") + "\n",
    );
    const cliTranscript = join(cliHome, "brain", "cli-conv-1", ".system_generated", "logs", "transcript.jsonl");
    ensureFile(
      cliTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "CLI ready", status: "DONE", created_at: new Date().toISOString() }) + "\n",
    );
    const appTranscript = join(ideHome, "brain", "app-conv-1", ".system_generated", "logs", "transcript.jsonl");
    ensureFile(
      appTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "App 会话里排查样式错乱", created_at: new Date().toISOString() }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "已定位主题变量泄漏", status: "DONE", created_at: new Date().toISOString() }),
      ].join("\n") + "\n",
    );
    ensureAgySummary(ideHome, "ide-conv-1", workdir);
    ensureAgySummary(cliHome, "cli-conv-1", workdir);
    ensureAgySummaryMeta(ideHome, "app-conv-1", workdir, {
      source: "CORTEX_TRAJECTORY_SOURCE_APP",
      appDataDir: "antigravity-app",
    });

    const ideThread = insertThread(db, {
      id: "t-agy-ide-1",
      name: "IDE Chat",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      source_variant: "antigravity-ide",
      external_session_id: "ide-conv-1",
      workdir,
      transcript_path: ideTranscript,
    });
    const appThread = insertThread(db, {
      id: "t-agy-app-1",
      name: "App Chat",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      source_variant: "antigravity-app",
      external_session_id: "app-conv-1",
      workdir,
      transcript_path: appTranscript,
    });
    const cliThread = insertThread(db, {
      id: "t-agy-cli-1",
      name: "CLI Chat",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      source_variant: "antigravity-cli",
      external_session_id: "cli-conv-1",
      workdir,
      transcript_path: cliTranscript,
    });

    const createdCalls: Array<Record<string, unknown>> = [];
    const fakeManager = {
      decorateThread: (t: unknown) => t,
      createAndStartThread: async (opts: Record<string, unknown>) => {
        createdCalls.push(opts);
        return insertThread(db, {
          id: `t-managed-handoff-${createdCalls.length}`,
          name: String(opts.name ?? "Managed"),
          kind: "managed",
          origin: "managed",
          runtime: "antigravity",
          workdir: String(opts.workdir ?? workdir),
        });
      },
    } as unknown as ThreadManager;

    const coordinator = new DiscoveryCoordinator(db, {
      enabled: false,
      claudeHome: join(root, ".claude"),
      codexHome: join(root, ".codex"),
      agyHomes: [
        { root: ideHome, variant: "antigravity-ide" },
        { root: cliHome, variant: "antigravity-cli" },
      ],
      threadManager: fakeManager,
      execOverrides: { antigravity: process.execPath },
    });

    // 1. Unlocked antigravity-ide thread falls back to in-directory managed handoff
    const fallbackRes = await coordinator.takeover(ideThread.id, {
      prompt: "继续完成修复并补单测",
      mode: "resume_wait",
    });
    assert.equal(fallbackRes.ok, true);
    if (fallbackRes.ok) {
      assert.equal(fallbackRes.mode, "resume_wait");
      assert.equal(fallbackRes.fallback, "managed_handoff");
      assert.match(fallbackRes.fallback_reason ?? "", /Antigravity IDE/);
      assert.equal(fallbackRes.thread.id, "t-managed-handoff-1");
    }
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].use_worktree, false);
    assert.equal(createdCalls[0].runtime, "antigravity");
    assert.equal(createdCalls[0].workdir, workdir);
    assert.match(String(createdCalls[0].initial_prompt ?? ""), /先排查登录回调超时问题/);
    assert.match(String(createdCalls[0].initial_prompt ?? ""), /继续完成修复并补单测/);

    // 2. Locked antigravity-ide thread (live turn in progress) must still refuse with 409
    ensureFile(
      join(ideHome, "presence", "ide-conv-1.lock"),
      JSON.stringify({ pid: process.pid }),
    );
    ensureFile(
      ideTranscript,
      JSON.stringify({ type: "USER_INPUT", content: "running turn", created_at: new Date().toISOString() }) + "\n",
    );
    await coordinator.scanOnce();
    const lockedRes = await coordinator.takeover(ideThread.id, {
      prompt: "不要打断运行中的会话",
      mode: "resume_wait",
    });
    assert.equal(lockedRes.ok, false);
    if (!lockedRes.ok) {
      assert.equal(lockedRes.status, 409);
      assert.equal(lockedRes.lock?.locked, true);
    }
    assert.equal(createdCalls.length, 1, "locked IDE thread must never spawn a handoff thread");

    // 3. antigravity-cli thread keeps native in-place CLI resume (no fallback)
    const cliRes = await coordinator.takeover(cliThread.id, {
      prompt: "hi cli",
      mode: "resume_wait",
    });
    assert.equal(cliRes.ok, true);
    if (cliRes.ok) {
      assert.equal(cliRes.fallback, undefined);
      assert.equal(cliRes.thread.id, cliThread.id);
      if (cliRes.pid) {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && isPidAlive(cliRes.pid)) {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    }
    assert.equal(createdCalls.length, 1, "antigravity-cli must not create a new managed thread");

    const appDiscovered = coordinator.getSessionForThread({
      runtime: "antigravity",
      external_session_id: "app-conv-1",
    });
    assert.equal(
      appDiscovered?.source_variant,
      "antigravity-app",
      "app row inside the ide root must be discovered as antigravity-app",
    );

    const appRes = await coordinator.takeover(appThread.id, {
      prompt: "继续修复样式问题",
      mode: "resume_wait",
    });
    assert.equal(appRes.ok, true, "antigravity-app must hand off to a managed thread like antigravity-ide");
    if (appRes.ok) {
      assert.equal(appRes.mode, "resume_wait");
      assert.equal(appRes.fallback, "managed_handoff");
      assert.match(appRes.fallback_reason ?? "", /Antigravity App/);
      assert.equal(appRes.thread.id, "t-managed-handoff-2");
    }
    assert.equal(createdCalls.length, 2);
    assert.equal(createdCalls[1].use_worktree, false);
    assert.equal(createdCalls[1].workdir, workdir);
    assert.match(String(createdCalls[1].initial_prompt ?? ""), /App 会话里排查样式错乱/);
    assert.match(String(createdCalls[1].initial_prompt ?? ""), /继续修复样式问题/);
    await coordinator.stop();
  } finally {
    cleanup();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Best-effort temp cleanup on Windows if an external handle lingers briefly.
    }
  }
});
