import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveEventEnvelope } from "@conflux/shared";
import { makeDb } from "./helpers.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import { DiscoveryCoordinator } from "../core/discovery/coordinator.js";
import { createClaudeScanner } from "../core/discovery/claude-scanner.js";
import { createCodexScanner } from "../core/discovery/codex-scanner.js";
import { createAgyScanner } from "../core/discovery/agy-scanner.js";
import { isPidAlive } from "../core/discovery/types.js";
import { isThreadCurrentlyLive } from "../core/graph.js";
import { findByRuntimeExternalSession, listThreads, updateThread } from "../core/threads/store.js";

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
  }
});

test("agy dead-pid presence lock releases immediately and opaque stale locks expire by silence", () => {
  const root = tempDir("cfx-agy-root2-");
  const dead = spawnSync(process.execPath, ["-e", ""]);
  try {
    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });

    // Dead pid inside the lock file: unlock immediately, no 5-minute wait.
    const convDead = "conv-dead-1";
    const t1 = join(root, "brain", convDead, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(t1, `${JSON.stringify({ type: "user", content: "进行中", timestamp: new Date().toISOString() })}\n`);
    ensureFile(join(root, "presence", `${convDead}.lock`), JSON.stringify({ pid: dead.pid }));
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

    const archived = coordinator.searchArchivedSessions("两天前");
    assert.ok(
      archived.some((s) => s.external_session_id === oldId),
      "old session must be searchable in the archive",
    );
    const imported = coordinator.importArchivedSession({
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
      assert.ok(dead, "dead-pid session is still promoted as browsable history");
      assert.equal(dead.heartbeat_at ?? null, null, "a dead pid must never vouch liveness");
      assert.equal(isThreadCurrentlyLive(dead), false);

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
