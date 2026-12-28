const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const root = resolve(__dirname, "../..");
const {
  openDb,
  closeDb,
  EVENT_WRITE_WINDOW_MAX_OPS,
  EVENT_WRITE_WINDOW_MS,
  flushDeferredWriteWindow,
} = require(join(root, "apps/server/dist/core/db.js"));
const { resolveConfig } = require(join(root, "apps/server/dist/config.js"));
const {
  appendThreadEvent,
  insertThread,
  listThreadEvents,
} = require(join(root, "apps/server/dist/core/threads/store.js"));
const {
  searchTranscripts,
} = require(join(root, "apps/server/dist/core/discovery/transcript-index.js"));
const {
  publishLiveEvent,
  replayLiveEventsAfter,
  resetLiveEventBusForTest,
  subscribeLiveEventFrames,
  subscribeLiveEvents,
} = require(join(root, "apps/server/dist/core/event-bus.js"));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withStormDb(fn) {
  const directory = mkdtempSync(join(tmpdir(), "conflux-storm-selftest-"));
  const previousLogFile = process.env.CONFLUX_LOG_FILE;
  process.env.CONFLUX_LOG_FILE = join(directory, "selftest.log");
  let db;
  try {
    db = openDb(resolveConfig("global", directory));
    return fn(db, directory);
  } finally {
    if (db) closeDb(db);
    if (previousLogFile === undefined) delete process.env.CONFLUX_LOG_FILE;
    else process.env.CONFLUX_LOG_FILE = previousLogFile;
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("trigram FTS retrieval answers CJK and English queries through the incremental top-k plan", () => {
  withStormDb((db) => {
    const ins = db.prepare(
      `INSERT INTO transcript_entries (thread_id, item_id, role, kind, text, timestamp, raw_offset)
       VALUES (?, ?, 'assistant', 'text', ?, ?, 0)`,
    );
    for (const [threadId, text] of [
      ["fts-a", "数据库连接池死锁排查记录 filler padding"],
      ["fts-b", "network timeout retry filler padding"],
      ["fts-c", "database pool deadlock audit filler"],
    ]) {
      insertThread(db, {
        id: threadId,
        name: threadId,
        kind: "external",
        origin: "observed",
        runtime: "claude",
        workdir: "/repo",
        external_session_id: threadId,
      });
      ins.run(threadId, "i-1", text, new Date().toISOString());
    }

    const cjk = searchTranscripts(db, "数据库连接池死锁", { warmUnindexed: false });
    assert.equal(cjk.hits.length, 1);
    assert.equal(cjk.hits[0].thread_id, "fts-a");

    const en = searchTranscripts(db, "deadlock audit", { warmUnindexed: false });
    assert.equal(en.hits.length, 1);
    assert.equal(en.hits[0].thread_id, "fts-c");

    const shortCjk = searchTranscripts(db, "死锁", { warmUnindexed: false });
    assert.equal(shortCjk.hits.length, 1, "2-char CJK falls back to LIKE and still matches");
    assert.equal(shortCjk.hits[0].thread_id, "fts-a");

    const sql = `
      SELECT e.thread_id FROM transcript_entries_fts f
      JOIN transcript_entries e ON e.id = f.rowid
      JOIN agent_threads t ON t.id = e.thread_id
      WHERE transcript_entries_fts MATCH ?
        AND t.dismissed_at IS NULL AND t.archived = 0
      ORDER BY rank
      LIMIT ?`;
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(`"deadlock"`, 10)
      .map((row) => row.detail)
      .join(" | ");
    assert.match(plan, /VIRTUAL TABLE INDEX/);
    assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/);
  });
});

test("event storm broadcasts one serialized frame to every subscriber and keeps transient deltas out of the replay buffer", () => {
  withStormDb(() => {
    resetLiveEventBusForTest();
    const all = [];
    const scoped = [];
    const objects = [];
    const unsubs = [
      subscribeLiveEventFrames((frame) => all.push(frame)),
      subscribeLiveEventFrames((frame) => all.push(frame)),
      subscribeLiveEventFrames((frame) => scoped.push(frame), { thread_id: "t-match" }),
      subscribeLiveEvents((ev) => objects.push(ev)),
    ];
    try {
      const originalStringify = JSON.stringify;
      let stringifyCalls = 0;
      JSON.stringify = (...args) => {
        stringifyCalls += 1;
        return originalStringify(...args);
      };
      try {
        for (let i = 0; i < 200; i++) {
          publishLiveEvent({
            type: "thread.event",
            thread_id: i % 2 === 0 ? "t-match" : "t-other",
            payload: { n: i },
          });
        }
        for (let i = 0; i < 50; i++) {
          publishLiveEvent({
            type: "transcript.delta",
            thread_id: "t-match",
            payload: { items: [{ text: "x".repeat(4096) }] },
            transient: true,
          });
        }
      } finally {
        JSON.stringify = originalStringify;
      }

      assert.equal(
        all.length,
        500,
        "both unfiltered subscribers received every frame (durable + transient)",
      );
      assert.equal(scoped.length, 150, "filtered subscriber received only its thread's frames");
      assert.equal(objects.length, 250, "object subscribers received every envelope");
      assert.equal(stringifyCalls, 250, "each publish serialized exactly one frame");
      assert.ok(all.every((f) => f.startsWith("id: ") && f.endsWith("\n\n")));

      const replayed = replayLiveEventsAfter(0);
      assert.equal(replayed.length, 200, "only durable events occupy the replay buffer");
      assert.equal(
        replayed.filter((ev) => ev.type === "transcript.delta").length,
        0,
        "transient deltas never enter the replay buffer",
      );
    } finally {
      for (const u of unsubs) u();
      resetLiveEventBusForTest();
    }
  });
});

test("deferred event writes are visible immediately, survive closeDb, and respect the window timer", async () => {
  const directory = mkdtempSync(join(tmpdir(), "conflux-storm-batch-"));
  const previousLogFile = process.env.CONFLUX_LOG_FILE;
  process.env.CONFLUX_LOG_FILE = join(directory, "batch.log");
  let db;
  try {
    db = openDb(resolveConfig("global", directory));
    const thread = insertThread(db, {
      id: "batch-thread",
      name: "Batch",
      kind: "managed",
      runtime: "claude",
      workdir: "/repo",
    });
    for (let i = 0; i < 500; i++) {
      appendThreadEvent(
        db,
        { threadId: thread.id, runId: null, type: "text", payload: { text: `e${i}` } },
        { deferred: true },
      );
    }
    assert.equal(
      listThreadEvents(db, thread.id, 0, 1000).length,
      500,
      "same-connection reads see the batch before commit",
    );
    await sleep(EVENT_WRITE_WINDOW_MS + 80);
    assert.equal(db.inTransaction, false, "the window timer commits on its own");

    for (let i = 0; i < EVENT_WRITE_WINDOW_MAX_OPS; i++) {
      appendThreadEvent(
        db,
        { threadId: thread.id, runId: null, type: "text", payload: { text: `c${i}` } },
        { deferred: true },
      );
    }
    assert.equal(db.inTransaction, false, "hitting the op cap commits immediately");
    // A trailing burst after the cap opens a fresh window; closeDb must
    // commit it before the handle goes away.
    for (let i = 0; i < 5; i++) {
      appendThreadEvent(
        db,
        { threadId: thread.id, runId: null, type: "text", payload: { text: `t${i}` } },
        { deferred: true },
      );
    }
    assert.equal(db.inTransaction, true, "post-cap events open a new window");
    assert.equal(listThreadEvents(db, thread.id, 0, 2000).length, 500 + EVENT_WRITE_WINDOW_MAX_OPS + 5);
    flushDeferredWriteWindow(db);
    closeDb(db);
    db = null;

    const reopened = openDb(resolveConfig("global", directory));
    try {
      assert.equal(
        reopened.prepare(`SELECT COUNT(*) AS n FROM thread_events WHERE thread_id = ?`).get("batch-thread").n,
        500 + EVENT_WRITE_WINDOW_MAX_OPS + 5,
        "every deferred event is durable after closeDb and reopen",
      );
    } finally {
      closeDb(reopened);
    }
  } finally {
    if (db) closeDb(db);
    if (previousLogFile === undefined) delete process.env.CONFLUX_LOG_FILE;
    else process.env.CONFLUX_LOG_FILE = previousLogFile;
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
