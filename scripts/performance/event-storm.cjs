const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir, platform, release, cpus } = require("node:os");
const { join, resolve, dirname } = require("node:path");
const { performance } = require("node:perf_hooks");
const root = resolve(__dirname, "../..");
const {
  openDb,
  closeDb,
  flushDeferredWriteWindow,
  EVENT_WRITE_WINDOW_MS,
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
  subscribeLiveEventFrames,
  subscribeLiveEvents,
  replayLiveEventsAfter,
  resetLiveEventBusForTest,
} = require(join(root, "apps/server/dist/core/event-bus.js"));

/**
 * Issue #691 — reproducible multi-agent event storm + FTS retrieval benchmark.
 *
 * Phases:
 *   1. fts        — trigram external-content FTS retrieval latency (CJK and
 *                   English) plus EXPLAIN QUERY PLAN guards proving the query
 *                   rides the FTS5 incremental top-k (`ORDER BY rank`), with
 *                   no `USE TEMP B-TREE FOR ORDER BY`.
 *   2. storm      — concurrent event publish storm with multiple SSE frame
 *                   subscribers (single-serialization broadcast) and
 *                   transient transcript.delta ring-buffer residency checks.
 *   3. batching   — deferred (batched transaction) vs immediate event writes.
 *
 * Usage: node scripts/performance/event-storm.cjs
 * Env: PERF_STORM_EVENTS (default 4000), PERF_STORM_SUBSCRIBERS (default 5),
 *      PERF_STORM_FTS_SAMPLES (default 200).
 */

function readInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  assert.ok(Number.isInteger(value) && value >= min && value <= max, `${name} must be ${min}..${max}`);
  return value;
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  return {
    count: sorted.length,
    p50Ms: Number(pick(50).toFixed(3)),
    p95Ms: Number(pick(95).toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

function seedFtsCorpus(db, threadCount, entriesPerThread) {
  const ins = db.prepare(
    `INSERT INTO transcript_entries (thread_id, item_id, role, kind, text, tool_name, tool_input, timestamp, raw_offset)
     VALUES (?, ?, 'assistant', 'text', ?, NULL, NULL, ?, ?)`,
  );
  const seedTx = db.transaction(() => {
    for (let t = 0; t < threadCount; t++) {
      const thread = insertThread(db, {
        id: `storm-fts-${t}`,
        name: `Storm FTS ${t}`,
        kind: "external",
        origin: "observed",
        runtime: "claude",
        workdir: "/repo",
        external_session_id: `storm-fts-${t}`,
      });
      for (let i = 0; i < entriesPerThread; i++) {
        const filler = `ordinary discussion ${i} ${"filler ".repeat(30)}`;
        const text =
          i % 5 === t % 5
            ? `数据库连接池死锁排查记录 number ${i} thread ${t} ${filler}`
            : i % 7 === t % 7
              ? `database pool deadlock audit trail ${i} thread ${t} ${filler}`
              : filler;
        ins.run(thread.id, `i-${i}`, text, new Date(Date.now() - i * 1000).toISOString(), i);
      }
    }
  });
  seedTx();
}

function ftsPhase(db) {
  const samples = readInt("PERF_STORM_FTS_SAMPLES", 200, 10, 5000);
  const measure = (query) => {
    // Warm-up once (statement cache), then sample.
    searchTranscripts(db, query, { warmUnindexed: false });
    const latencies = [];
    const started = performance.now();
    for (let i = 0; i < samples; i++) {
      const t0 = performance.now();
      const hits = searchTranscripts(db, query, { warmUnindexed: false }).hits;
      latencies.push(performance.now() - t0);
      assert.ok(hits.length > 0, `query "${query}" must keep matching seeded rows`);
    }
    return {
      samples,
      totalMs: Number((performance.now() - started).toFixed(1)),
      summary: summarize(latencies),
    };
  };

  const sql = `
    SELECT e.thread_id, e.text
    FROM transcript_entries_fts f
    JOIN transcript_entries e ON e.id = f.rowid
    JOIN agent_threads t ON t.id = e.thread_id
    WHERE transcript_entries_fts MATCH ?
      AND t.dismissed_at IS NULL AND t.archived = 0
    ORDER BY rank
    LIMIT ?`;
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(`"数据库连接池死锁"`, 30)
    .map((row) => row.detail)
    .join(" | ");
  assert.match(plan, /VIRTUAL TABLE INDEX/, "FTS query must use the virtual table index");
  assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/, "ORDER BY rank must avoid the temp b-tree");

  const entries = db.prepare(`SELECT COUNT(*) AS n FROM transcript_entries`).get().n;
  const pageSize = db.pragma("page_size", { simple: true });
  let ftsIndexBytes = null;
  try {
    ftsIndexBytes = db
      .prepare(`SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name LIKE 'transcript_entries_fts%'`)
      .get().bytes;
  } catch {
    // dbstat is not compiled into this SQLite build; page totals still cover it.
  }
  return {
    entries,
    pageSize,
    ftsIndexBytes,
    queryPlan: plan,
    cjkTrigram: measure("数据库连接池死锁"),
    englishTrigram: measure("deadlock audit"),
    cjkLikeFallback: measure("死锁"),
  };
}

function stormPhase(db, config) {
  const eventCount = config.events;
  const subscriberCount = config.subscribers;
  resetLiveEventBusForTest();

  const framesBySubscriber = Array.from({ length: subscriberCount }, () => []);
  const unsubs = framesBySubscriber.map((bucket, idx) =>
    idx === subscriberCount - 1
      ? subscribeLiveEventFrames((frame) => bucket.push(frame), { thread_id: "storm-thread-0" })
      : subscribeLiveEventFrames((frame) => bucket.push(frame)),
  );
  const liveEnvelopes = [];
  const unsubObjects = subscribeLiveEvents((ev) => liveEnvelopes.push(ev));

  const threads = [];
  for (let t = 0; t < 4; t++) {
    threads.push(
      insertThread(db, {
        id: `storm-thread-${t}`,
        name: `Storm Thread ${t}`,
        kind: "managed",
        runtime: "claude",
        workdir: "/repo",
      }),
    );
  }

  const deltaPayload = { items: [{ text: "x".repeat(2048) }], next_cursor: 42 };
  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = (...args) => {
    stringifyCalls += 1;
    return originalStringify(...args);
  };
  const t0 = performance.now();
  try {
    for (let i = 0; i < eventCount; i++) {
      const thread = threads[i % threads.length];
      if (i % 4 === 3) {
        publishLiveEvent({
          type: "transcript.delta",
          thread_id: thread.id,
          payload: deltaPayload,
          transient: true,
        });
      } else {
        publishLiveEvent({
          type: "thread.event",
          thread_id: thread.id,
          payload: { event: { seq: i, type: "text", payload: { text: `storm event ${i}` } } },
        });
      }
    }
  } finally {
    JSON.stringify = originalStringify;
  }
  const elapsedMs = performance.now() - t0;

  const replayed = replayLiveEventsAfter(0);
  const result = {
    events: eventCount,
    subscribers: subscriberCount,
    publishMs: Number(elapsedMs.toFixed(1)),
    eventsPerSec: Math.round(eventCount / (elapsedMs / 1000)),
    serializeCallsPerEvent: Number((stringifyCalls / eventCount).toFixed(3)),
    liveEnvelopeDeliveries: liveEnvelopes.length,
    frameDeliveries: framesBySubscriber.map((b) => b.length),
    replayedDurable: replayed.length,
    replayedTransientDeltas: replayed.filter((ev) => ev.type === "transcript.delta").length,
    replayRetainedBytesEstimate: replayed.reduce(
      (sum, ev) => sum + originalStringify(ev.payload).length,
      0,
    ),
  };
  for (const u of unsubs) u();
  unsubObjects();

  assert.equal(
    result.replayedTransientDeltas,
    0,
    "transient transcript.delta must never occupy replay buffer slots",
  );
  assert.ok(
    result.serializeCallsPerEvent <= 1 + 1 / eventCount,
    "SSE frames serialize at most once per published event",
  );
  return result;
}

function batchingPhase(db, config) {
  const deferredThread = insertThread(db, {
    id: "storm-batch-deferred",
    name: "Deferred",
    kind: "managed",
    runtime: "claude",
    workdir: "/repo",
  });
  const immediateThread = insertThread(db, {
    id: "storm-batch-immediate",
    name: "Immediate",
    kind: "managed",
    runtime: "claude",
    workdir: "/repo",
  });

  const payload = { text: `batched storm event ${"z".repeat(256)}` };
  const deferredStart = performance.now();
  for (let i = 0; i < config.events; i++) {
    appendThreadEvent(
      db,
      { threadId: deferredThread.id, runId: null, type: "text", payload },
      { deferred: true },
    );
  }
  const deferredMs = performance.now() - deferredStart;
  const visibleWhileOpen = listThreadEvents(db, deferredThread.id, 0, config.events + 10).length;
  const flushStart = performance.now();
  flushDeferredWriteWindow(db);
  const flushMs = performance.now() - flushStart;

  const immediateStart = performance.now();
  for (let i = 0; i < config.events; i++) {
    appendThreadEvent(db, {
      threadId: immediateThread.id,
      runId: null,
      type: "text",
      payload,
    });
  }
  const immediateMs = performance.now() - immediateStart;

  return {
    events: config.events,
    windowMs: EVENT_WRITE_WINDOW_MS,
    deferredWriteMs: Number(deferredMs.toFixed(1)),
    deferredFlushMs: Number(flushMs.toFixed(1)),
    deferredEventsPerSec: Math.round(config.events / (deferredMs / 1000)),
    immediateWriteMs: Number(immediateMs.toFixed(1)),
    immediateEventsPerSec: Math.round(config.events / (immediateMs / 1000)),
    speedup: Number((immediateMs / (deferredMs + flushMs)).toFixed(2)),
    visibleWhileOpen,
  };
}

async function main() {
  const directory = mkdtempSync(join(tmpdir(), "conflux-storm-perf-"));
  const config = {
    events: readInt("PERF_STORM_EVENTS", 4000, 100, 200000),
    subscribers: readInt("PERF_STORM_SUBSCRIBERS", 5, 1, 64),
  };
  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    source: {
      commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    },
    environment: {
      node: process.version,
      platform: platform(),
      release: release(),
      cpu: cpus()[0]?.model,
    },
    config,
    phases: {},
  };
  let db;
  try {
    process.env.CONFLUX_LOG_FILE = join(directory, "storm.log");
    const resolved = resolveConfig("global", directory);
    db = openDb(resolved);
    seedFtsCorpus(
      db,
      readInt("PERF_STORM_FTS_THREADS", 8, 1, 64),
      readInt("PERF_STORM_FTS_ENTRIES", 500, 20, 20000),
    );
    report.phases.fts = ftsPhase(db);
    report.phases.storm = stormPhase(db, config);
    report.phases.batching = batchingPhase(db, config);

    const deferredCount = db
      .prepare(`SELECT COUNT(*) AS n FROM thread_events WHERE thread_id = ?`)
      .get("storm-batch-deferred").n;
    const immediateCount = db
      .prepare(`SELECT COUNT(*) AS n FROM thread_events WHERE thread_id = ?`)
      .get("storm-batch-immediate").n;
    assert.equal(deferredCount, config.events, "deferred writes must all be durable after flush");
    assert.equal(immediateCount, config.events, "immediate writes must all be durable");

    report.storage = {
      entries: db.prepare(`SELECT COUNT(*) AS n FROM transcript_entries`).get().n,
      threadEvents: db.prepare(`SELECT COUNT(*) AS n FROM thread_events`).get().n,
      pageBytes: db.pragma("page_count", { simple: true }) * db.pragma("page_size", { simple: true }),
      freelistPages: db.pragma("freelist_count", { simple: true }),
      autoVacuum: db.pragma("auto_vacuum", { simple: true }),
    };
    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.error = error.message;
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    if (db) closeDb(db);
    const output = resolve(
      process.env.PERF_STORM_OUTPUT ?? join(root, "test-results/performance/event-storm.json"),
    );
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
    console.log(`Report: ${output} (${report.status})`);
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  console.log(`event-storm ${report.status}`);
  console.log(
    `  fts     cjk>=3 p50=${report.phases.fts.cjkTrigram.summary.p50Ms}ms p95=${report.phases.fts.cjkTrigram.summary.p95Ms}ms | en p50=${report.phases.fts.englishTrigram.summary.p50Ms}ms | cjk2(LIKE) p50=${report.phases.fts.cjkLikeFallback.summary.p50Ms}ms over ${report.phases.fts.cjkTrigram.samples} samples / ${report.phases.fts.entries} entries`,
  );
  console.log(
    `  storm   ${report.phases.storm.eventsPerSec} events/s to ${report.phases.storm.subscribers} subscribers; serialize/event=${report.phases.storm.serializeCallsPerEvent}; replay deltas retained=${report.phases.storm.replayedTransientDeltas}; replay bytes≈${report.phases.storm.replayRetainedBytesEstimate}`,
  );
  console.log(
    `  batch   deferred ${report.phases.batching.deferredEventsPerSec}/s vs immediate ${report.phases.batching.immediateEventsPerSec}/s (speedup ${report.phases.batching.speedup}x incl. flush)`,
  );
}

if (require.main === module)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = { seedFtsCorpus, summarize };
