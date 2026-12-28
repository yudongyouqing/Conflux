import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  EVENT_WRITE_WINDOW_MAX_OPS,
  EVENT_WRITE_WINDOW_MS,
  flushDeferredWriteWindow,
  runInDeferredWriteWindow,
} from "../core/db.js";
import {
  publishLiveEvent,
  replayLiveEventsAfter,
  resetLiveEventBusForTest,
  subscribeLiveEventFrames,
  subscribeLiveEvents,
} from "../core/event-bus.js";
import { appendThreadEvent, insertThread, listThreadEvents } from "../core/threads/store.js";
import { DiscoveryCoordinator } from "../core/discovery/coordinator.js";
import { readTranscript } from "../core/discovery/transcript-reader.js";
import { makeDb } from "./helpers.js";

/**
 * Issue #691 — event-storm hot paths:
 * single-serialization SSE frame broadcast, transient transcript.delta ring
 * residency, deferred batched event writes (visibility, durability, caps),
 * and watch-triggered discovery scans staying on the hot-only path.
 */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mkdirRecursive(path: string): void {
  mkdirSync(path, { recursive: true });
}

test("publishLiveEvent serializes the SSE frame once for any number of frame subscribers", () => {
  resetLiveEventBusForTest();
  const frames: string[] = [];
  const envelopes: number[] = [];
  const unsubs = [
    subscribeLiveEventFrames((f) => frames.push(f)),
    subscribeLiveEventFrames((f) => frames.push(f)),
    subscribeLiveEventFrames((f) => frames.push(f), { thread_id: "other" }),
  ];
  const unsubObjects = subscribeLiveEvents((ev) => envelopes.push(ev.id));

  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = (...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls += 1;
    return originalStringify(...args);
  };
  try {
    publishLiveEvent({ type: "thread.updated", thread_id: "t-1", payload: { hello: "world" } });
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(
    stringifyCalls,
    1,
    "one publish must JSON.stringify exactly once regardless of subscriber count",
  );
  const delivered = frames.filter((f) => f.length > 0);
  assert.equal(delivered.length, 2, "both matching subscribers got the frame, filtered one did not");
  assert.ok(delivered.every((f) => f === delivered[0]), "every subscriber receives the identical frame string");
  assert.match(delivered[0], /^id: \d+\ndata: \{.*"hello":"world".*\}\n\n$/);
  assert.equal(envelopes.length, 1, "object subscribers keep receiving envelopes");

  for (const u of unsubs) u();
  unsubObjects();
  resetLiveEventBusForTest();
});

test("transcript.delta is transient: live subscribers get full items while the replay buffer keeps nothing", async () => {
  resetLiveEventBusForTest();
  const dir = mkdtempSync(join(tmpdir(), "cfx-storm-delta-"));
  const { db, cleanup } = makeDb();
  const coordinator = new DiscoveryCoordinator(db, {
    enabled: false,
    pollIntervalMs: 60_000,
    claudeHome: join(dir, "claude-absent"),
    codexHome: join(dir, "codex-absent"),
    agyHomes: [{ root: join(dir, "agy-absent"), variant: "antigravity-cli" }],
  });
  const live: Array<{ type: string; items: unknown }> = [];
  const unsub = subscribeLiveEvents((ev) => {
    if (ev.type === "transcript.delta") live.push({ type: ev.type, items: ev.payload.items });
  });
  try {
    const transcriptPath = join(dir, "session.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "user",
        uuid: "u-1",
        timestamp: "2026-12-20T00:00:00.000Z",
        message: { role: "user", content: "storm seed" },
      })}\n`,
      "utf8",
    );
    const thread = insertThread(db, {
      id: "storm-delta-1",
      runtime: "claude",
      kind: "external",
      origin: "observed",
      name: "Storm",
      workdir: dir,
      transcript_path: transcriptPath,
    });
    const initial = readTranscript(
      { thread_id: thread.id, runtime: "claude", transcript_path: transcriptPath },
      { cursor: 0, limit: 100 },
    );
    coordinator.markThreadActive(thread.id, initial.next_cursor);
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-12-20T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "storm reply" }] },
      })}\n`,
      "utf8",
    );

    await coordinator.scanOnce();
    assert.equal(live.length, 1, "live subscriber received the transcript.delta");
    assert.ok(
      (live[0].items as Array<{ text?: string }>).some((it) => it.text?.includes("storm reply")),
      "live delta carries the full items payload",
    );

    const replayed = replayLiveEventsAfter(0);
    assert.equal(
      replayed.filter((ev) => ev.type === "transcript.delta").length,
      0,
      "transient deltas never occupy replay ring buffer slots",
    );
  } finally {
    unsub();
    coordinator.stop();
    cleanup();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("deferred thread event writes are readable immediately, durable after flush, and never lost", async () => {
  const { db, cleanup } = makeDb();
  try {
    const thread = insertThread(db, {
      id: "storm-batch-1",
      name: "Batched",
      kind: "managed",
      runtime: "claude",
      workdir: "/repo",
    });

    // Events appended inside the deferred window are visible to reads on the
    // same connection before the commit lands.
    const ev1 = appendThreadEvent(
      db,
      { threadId: thread.id, runId: null, type: "text", payload: { text: "one" } },
      { deferred: true },
    );
    assert.ok(db.inTransaction, "deferred append opens the shared write window");
    appendThreadEvent(
      db,
      { threadId: thread.id, runId: null, type: "text", payload: { text: "two" } },
      { deferred: true },
    );
    const visible = listThreadEvents(db, thread.id, 0, 100);
    assert.equal(visible.length, 2, "same-connection reads see uncommitted window rows");
    assert.equal(visible[0].seq, ev1.seq, "AUTOINCREMENT seqs are real at insert time");

    // Explicit flush commits the batch.
    flushDeferredWriteWindow(db);
    assert.equal(db.inTransaction, false, "flush closes the window");

    // The 35ms window timer also commits on its own.
    appendThreadEvent(
      db,
      { threadId: thread.id, runId: null, type: "text", payload: { text: "three" } },
      { deferred: true },
    );
    await sleep(EVENT_WRITE_WINDOW_MS + 60);
    assert.equal(db.inTransaction, false, "window timer committed without an explicit flush");

    // Reaching the op cap commits eagerly instead of buffering unbounded.
    for (let i = 0; i < EVENT_WRITE_WINDOW_MAX_OPS; i++) {
      appendThreadEvent(
        db,
        { threadId: thread.id, runId: null, type: "text", payload: { text: `bulk ${i}` } },
        { deferred: true },
      );
    }
    assert.equal(db.inTransaction, false, "op cap forces an immediate commit");
    // Events after the cap land in a fresh window until it fills or flushes.
    for (let i = 0; i < 10; i++) {
      appendThreadEvent(
        db,
        { threadId: thread.id, runId: null, type: "text", payload: { text: `tail ${i}` } },
        { deferred: true },
      );
    }
    const all = listThreadEvents(db, thread.id, 0, 2000);
    assert.equal(all.length, 3 + EVENT_WRITE_WINDOW_MAX_OPS + 10, "zero events lost across all windows");

    // Immediate (non-deferred) appends keep autocommit semantics once no
    // window is open (they join an open window rather than fighting it).
    flushDeferredWriteWindow(db);
    appendThreadEvent(db, { threadId: thread.id, runId: null, type: "user", payload: { text: "sync" } });
    assert.equal(db.inTransaction, false);
    assert.equal(listThreadEvents(db, thread.id, 0, 2000).length, all.length + 1);
  } finally {
    cleanup();
  }
});

test("runInDeferredWriteWindow rolls back an empty window when the op fails", () => {
  const { db, cleanup } = makeDb();
  try {
    const before = db.inTransaction;
    assert.equal(before, false);
    assert.throws(
      () =>
        runInDeferredWriteWindow(db, () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(db.inTransaction, false, "failed first op leaves no open transaction");
    // The window still works afterwards.
    runInDeferredWriteWindow(db, () => {
      db.prepare(`SELECT 1`).get();
    });
    assert.equal(db.inTransaction, true);
    flushDeferredWriteWindow(db);
    assert.equal(db.inTransaction, false);
  } finally {
    cleanup();
  }
});

test("watch steady-state appends keep discovery on the hot-only path; unknown-file changes still invalidate", async () => {
  const { db, cleanup } = makeDb();
  const dir = mkdtempSync(join(tmpdir(), "cfx-storm-watch-"));
  const claudeHome = join(dir, "claude-home");
  const projectsDir = join(claudeHome, "projects");
  const hotFile = join(projectsDir, "enc-a", "sess-hot.jsonl");
  const coldFile = join(projectsDir, "enc-b", "sess-cold.jsonl");
  mkdirRecursive(dirname(hotFile));
  mkdirRecursive(dirname(coldFile));
  const record = () =>
    `${JSON.stringify({
      type: "user",
      uuid: `u-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "watch probe" },
      cwd: "/repo",
    })}\n`;
  writeFileSync(hotFile, record(), "utf8");
  writeFileSync(coldFile, record(), "utf8");
  // Park the cold file outside the discovery window: the initial full scan
  // must skip it, and only a fresh full rescan (triggered by invalidation)
  // may ever pick it up.
  const stale = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  utimesSync(coldFile, stale, stale);

  const coordinator = new DiscoveryCoordinator(db, {
    enabled: false,
    pollIntervalMs: 60_000,
    claudeHome,
    codexHome: join(dir, "codex-absent"),
    agyHomes: [{ root: join(dir, "agy-absent"), variant: "antigravity-cli" }],
  });
  const inScanCache = (sessionId: string): boolean =>
    coordinator.getSessionForThread({ runtime: "claude", external_session_id: sessionId }) !== null;
  coordinator.start();
  try {
    await coordinator.scanOnce();
    assert.ok(inScanCache("sess-hot"), "initial full scan discovers the hot session");
    assert.equal(
      inScanCache("sess-cold"),
      false,
      "stale cold file stays outside the discovery window",
    );

    // Steady-state append to the tracked transcript: the watch event must NOT
    // invalidate the scanner, so the debounced rescan stats only hot files
    // and the cold file remains invisible.
    appendFileSync(hotFile, record(), "utf8");
    await sleep(900);
    assert.equal(
      inScanCache("sess-cold"),
      false,
      "appends to hot transcripts keep scans on the hot-only path (no directory re-list)",
    );

    // A resumed session (fresh write to an untracked file) is a change the
    // scanner is not tracking: it must invalidate and run a full scan.
    appendFileSync(coldFile, record(), "utf8");
    await sleep(900);
    assert.ok(
      inScanCache("sess-cold"),
      "changes to untracked files invalidate and trigger a full rescan",
    );
  } finally {
    coordinator.stop();
    cleanup();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
