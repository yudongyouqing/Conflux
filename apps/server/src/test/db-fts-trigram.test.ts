import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, SCHEMA_VERSION, type DB } from "../core/db.js";
import { resolveConfig } from "../config.js";
import { deleteThreadRow, insertThread } from "../core/threads/store.js";
import { syncThreadTranscriptIndex, searchTranscripts } from "../core/discovery/transcript-index.js";
import { makeDb } from "./helpers.js";

/**
 * Issue #691 — external-content trigram FTS5 index:
 * schema shape, v38 → v41 migration with zero search loss, CJK 1/2/≥3-char
 * accuracy on both the FTS and LIKE fallback paths, trigger sync on
 * insert/update/delete, and the `ORDER BY rank` incremental top-k query plan.
 */

function ftsTableSql(db: DB): string {
  return (
    db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transcript_entries_fts'`)
      .get() as { sql: string }
  ).sql;
}

function ftsIntegrity(db: DB): void {
  db.prepare(`INSERT INTO transcript_entries_fts(transcript_entries_fts) VALUES('integrity-check')`).run();
}

function ftsThreadCount(db: DB, threadId: string): number {
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM transcript_entries_fts WHERE thread_id = ?`).get(threadId) as {
      n: number;
    }
  ).n;
}

function seedLegacyV38Database(config: ReturnType<typeof resolveConfig>): void {
  // Build a realistic v38 database: create the current schema, populate real
  // transcript rows, then rewind the FTS table to the pre-v41 standalone
  // unicode61 shape and pin user_version back to 38.
  const seed = openDb(config);
  try {
    seed
      .prepare(
        `INSERT INTO agent_threads (id, name, kind, runtime, state, approval_mode, workdir, last_seen_at, created_at, updated_at)
         VALUES ('legacy-fts-1', 'Legacy Session', 'external', 'claude', 'idle', 'ask', '/repo', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      )
      .run();
    seed
      .prepare(
        `INSERT INTO transcript_entries (thread_id, item_id, role, kind, text, tool_name, tool_input, timestamp, raw_offset)
         VALUES ('legacy-fts-1', 'i-1', 'user', 'text', '数据库连接池死锁排查 legacy payload', NULL, NULL, '2026-01-01T00:00:01Z', 0)`,
      )
      .run();
    seed
      .prepare(
        `INSERT INTO transcript_entries (thread_id, item_id, role, kind, text, tool_name, tool_input, timestamp, raw_offset)
         VALUES ('legacy-fts-1', 'i-2', 'assistant', 'tool_use', 'scanning pool', 'grep_search', '{"query":"pool_wait"}', '2026-01-01T00:00:02Z', 1)`,
      )
      .run();
    seed.exec(`
      DROP TRIGGER transcript_entries_fts_ai;
      DROP TRIGGER transcript_entries_fts_ad;
      DROP TRIGGER transcript_entries_fts_au;
      DROP TABLE transcript_entries_fts;
      CREATE VIRTUAL TABLE transcript_entries_fts
        USING fts5(thread_id UNINDEXED, entry_id UNINDEXED, text, tokenize='unicode61');
      INSERT INTO transcript_entries_fts (thread_id, entry_id, text)
        VALUES ('legacy-fts-1', 1, '数据库连接池死锁排查 legacy payload');
      INSERT INTO transcript_entries_fts (thread_id, entry_id, text)
        VALUES ('legacy-fts-1', 2, 'grep_search
scanning pool
{"query":"pool_wait"}');
    `);
    seed.pragma(`user_version = 38`);
  } finally {
    seed.close();
  }
}

test("fresh databases create the external-content trigram FTS index and incremental auto-vacuum", () => {
  const { db, cleanup } = makeDb();
  try {
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    const sql = ftsTableSql(db);
    assert.match(sql, /content='transcript_entries'/, "FTS5 table is external-content");
    assert.match(sql, /content_rowid='id'/, "rowid linkage is the content table primary key");
    assert.match(sql, /tokenize='trigram'/, "trigram tokenizer puts CJK into the index");
    assert.doesNotMatch(sql, /detail='none'/, "detail=none would break phrase queries");

    const triggers = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'transcript_entries'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const name of [
      "transcript_entries_fts_ai",
      "transcript_entries_fts_ad",
      "transcript_entries_fts_au",
    ]) {
      assert.ok(triggers.includes(name), `sync trigger ${name} exists`);
    }

    assert.equal(
      db.pragma("auto_vacuum", { simple: true }),
      2,
      "fresh databases start in incremental auto-vacuum mode",
    );
    assert.ok((db.pragma("mmap_size", { simple: true }) as number) > 0, "mmap enabled for file databases");
    assert.equal(db.pragma("temp_store", { simple: true }), 2, "temp_store=MEMORY");
  } finally {
    cleanup();
  }
});

test("openDb migrates v38 unicode61 FTS to external-content trigram with zero search loss and passes integrity-check", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-fts-mig-"));
  const config = resolveConfig("global", dataDir);
  seedLegacyV38Database(config);

  const db = openDb(config);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    assert.match(ftsTableSql(db), /content='transcript_entries'/);

    // The rebuild re-indexes the surviving content rows.
    assert.equal(ftsThreadCount(db, "legacy-fts-1"), 2);
    ftsIntegrity(db);

    const cjk = searchTranscripts(db, "数据库连接池死锁", { warmUnindexed: false });
    assert.equal(cjk.hits.length, 1, "CJK phrase migrated into the trigram index");
    assert.equal(cjk.hits[0].thread_id, "legacy-fts-1");

    const toolName = searchTranscripts(db, "grep_search", { warmUnindexed: false });
    assert.equal(toolName.hits.length, 1, "tool names stay searchable after migration");

    const toolInput = searchTranscripts(db, "pool_wait", { warmUnindexed: false });
    assert.equal(toolInput.hits.length, 1, "tool inputs stay searchable after migration");

    const likeFallback = searchTranscripts(db, "死锁", { warmUnindexed: false });
    assert.equal(likeFallback.hits.length, 1, "2-char CJK still matches via LIKE fallback");

    // Reopening the migrated database is a no-op (idempotent migration).
    db.close();
    const reopened = openDb(config);
    try {
      assert.equal(reopened.pragma("user_version", { simple: true }), SCHEMA_VERSION);
      assert.equal(
        (searchTranscripts(reopened, "数据库连接池死锁", { warmUnindexed: false }).hits.length),
        1,
      );
      ftsIntegrity(reopened);
    } finally {
      reopened.close();
    }
  } finally {
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("CJK 1-char, 2-char, and ≥3-char searches all return accurate matches (FTS trigram + LIKE fallback)", () => {
  const { db, cleanup } = makeDb();
  const dir = mkdtempSync(join(tmpdir(), "cfx-fts-cjk-"));
  try {
    const transcripts: Array<{ threadId: string; file: string; text: string }> = [
      { threadId: "fts-cjk-a", file: "a.jsonl", text: "USER_MARKER 数据库连接池死锁问题需要排查 alpha" },
      { threadId: "fts-cjk-b", file: "b.jsonl", text: "USER_MARKER 网络超时重试逻辑有问题 beta" },
      { threadId: "fts-cjk-c", file: "c.jsonl", text: "USER_MARKER 数据库索引重建完成 gamma" },
    ];
    for (const t of transcripts) {
      const file = join(dir, t.file);
      writeFileSync(
        file,
        `${JSON.stringify({
          type: "user",
          message: { content: t.text },
          timestamp: "2026-12-01T00:00:00Z",
        })}\n`,
        "utf8",
      );
      const thread = insertThread(db, {
        id: t.threadId,
        name: t.threadId,
        kind: "external",
        origin: "observed",
        runtime: "claude",
        workdir: dir,
        transcript_path: file,
        external_session_id: t.threadId,
      });
      syncThreadTranscriptIndex(db, { thread_id: thread.id, runtime: "claude", transcript_path: file });
    }

    // ≥3 char CJK substring rides the trigram FTS index.
    const full = searchTranscripts(db, "数据库连接池死锁", { warmUnindexed: false });
    assert.deepEqual(
      full.hits.map((h) => h.thread_id),
      ["fts-cjk-a"],
      "exact ≥3-char CJK phrase matches only the thread containing it",
    );
    const shared = searchTranscripts(db, "数据库", { warmUnindexed: false });
    assert.equal(shared.hits.length, 2, "3-char CJK prefix matches both threads mentioning 数据库");

    // 1–2 char CJK falls back to LIKE and stays accurate.
    assert.deepEqual(
      searchTranscripts(db, "死锁", { warmUnindexed: false }).hits.map((h) => h.thread_id),
      ["fts-cjk-a"],
    );
    assert.deepEqual(
      searchTranscripts(db, "超时", { warmUnindexed: false }).hits.map((h) => h.thread_id),
      ["fts-cjk-b"],
    );
    assert.equal(searchTranscripts(db, "库", { warmUnindexed: false }).hits.length, 2);
    assert.equal(searchTranscripts(db, "不存在的词", { warmUnindexed: false }).hits.length, 0);

    // Short ASCII tokens also fall back to LIKE instead of erroring.
    assert.deepEqual(
      searchTranscripts(db, "alpha", { warmUnindexed: false }).hits.map((h) => h.thread_id),
      ["fts-cjk-a"],
    );

    // Multi-token AND across the trigram index.
    assert.deepEqual(
      searchTranscripts(db, "USER_MARKER gamma", { warmUnindexed: false }).hits.map((h) => h.thread_id),
      ["fts-cjk-c"],
    );
    assert.deepEqual(
      searchTranscripts(db, "数据库索引重建", { warmUnindexed: false }).hits.map((h) => h.thread_id),
      ["fts-cjk-c"],
    );
    ftsIntegrity(db);
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("insert/update/delete on transcript_entries keep the external-content index in sync (integrity-check clean)", () => {
  const { db, cleanup } = makeDb();
  try {
    const thread = insertThread(db, {
      id: "fts-sync-1",
      name: "Sync",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      workdir: "/repo",
    });
    const ins = db.prepare(
      `INSERT INTO transcript_entries (thread_id, item_id, role, kind, text, tool_name, tool_input, timestamp, raw_offset)
       VALUES (?, ?, 'assistant', 'text', ?, NULL, NULL, ?, 0)`,
    );
    ins.run(thread.id, "i-1", "original searchable sentence", "2026-12-01T00:00:00Z");
    ins.run(thread.id, "i-2", "第二句中文内容", "2026-12-01T00:00:01Z");
    assert.equal(ftsThreadCount(db, thread.id), 2);
    ftsIntegrity(db);

    // UPDATE path drives the au trigger.
    db.prepare(`UPDATE transcript_entries SET text = 'rewritten completely' WHERE item_id = 'i-1'`).run();
    assert.equal(searchTranscripts(db, "original searchable", { warmUnindexed: false }).hits.length, 0);
    assert.equal(searchTranscripts(db, "rewritten completely", { warmUnindexed: false }).hits.length, 1);
    assert.equal(searchTranscripts(db, "第二句中文内容", { warmUnindexed: false }).hits.length, 1);
    ftsIntegrity(db);

    // Direct row delete drives the ad trigger.
    db.prepare(`DELETE FROM transcript_entries WHERE item_id = 'i-2'`).run();
    assert.equal(searchTranscripts(db, "第二句中文内容", { warmUnindexed: false }).hits.length, 0);
    assert.equal(ftsThreadCount(db, thread.id), 1);
    ftsIntegrity(db);

    // Hard thread delete cascades rows and the index together.
    assert.equal(deleteThreadRow(db, thread.id), true);
    assert.equal(ftsThreadCount(db, thread.id), 0);
    assert.equal(searchTranscripts(db, "rewritten completely", { warmUnindexed: false }).hits.length, 0);
    ftsIntegrity(db);
  } finally {
    cleanup();
  }
});

test("trigram search uses FTS5 incremental top-k: EXPLAIN QUERY PLAN shows no temp b-tree for ORDER BY", () => {
  const { db, cleanup } = makeDb();
  try {
    const thread = insertThread(db, {
      id: "fts-eqp-1",
      name: "EQP",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      workdir: "/repo",
    });
    const ins = db.prepare(
      `INSERT INTO transcript_entries (thread_id, item_id, role, kind, text, timestamp, raw_offset)
       VALUES (?, ?, 'assistant', 'text', ?, ?, 0)`,
    );
    for (let i = 0; i < 50; i++) {
      ins.run(thread.id, `i-${i}`, `payload sentence number ${i} with shared needle token`, `2026-12-01T00:00:0${i % 10}Z`);
    }

    const sql = `
      SELECT e.thread_id, e.text
      FROM transcript_entries_fts f
      JOIN transcript_entries e ON e.id = f.rowid
      JOIN agent_threads t ON t.id = e.thread_id
      WHERE transcript_entries_fts MATCH ?
        AND t.dismissed_at IS NULL AND t.archived = 0
      ORDER BY rank
      LIMIT ?`;
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(`"needle"`, 30) as Array<{ detail: string }>).map(
      (r) => r.detail,
    );
    const joined = plan.join(" | ");
    assert.match(joined, /VIRTUAL TABLE INDEX/, "query is answered by the FTS5 virtual table index");
    assert.doesNotMatch(
      joined,
      /USE TEMP B-TREE FOR ORDER BY/,
      "ORDER BY rank must stream top-k instead of materializing + sorting every match",
    );

    const rows = db.prepare(sql).all(`"needle"`, 30) as Array<{ thread_id: string }>;
    assert.equal(rows.length, 30, "LIMIT is honored through the ranked scan");
  } finally {
    cleanup();
  }
});

test("legacy v38 databases with a bloated freelist get compacted to incremental auto-vacuum once", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-fts-vacuum-"));
  const config = resolveConfig("global", dataDir);
  seedLegacyV38Database(config);

  // Bloat the file well past the freelist thresholds, then free the pages so
  // the migration's one-time compaction has something to reclaim.
  const bloat = new Database(config.dbPath);
  try {
    bloat.pragma("user_version = 38");
    bloat.exec(`
      CREATE TABLE bloat (id INTEGER PRIMARY KEY, filler TEXT);
      INSERT INTO bloat (filler) VALUES (printf('%.*c', 4000, 'x'));
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
      INSERT INTO bloat (filler) SELECT filler FROM bloat;
    `);
    const beforePages = bloat.pragma("page_count", { simple: true }) as number;
    bloat.exec(`DROP TABLE bloat`);
    const freelist = bloat.pragma("freelist_count", { simple: true }) as number;
    assert.ok(
      freelist >= 256 && freelist / beforePages >= 0.1,
      `fixture must be bloated enough (freelist=${freelist}, pages=${beforePages})`,
    );
  } finally {
    bloat.close();
  }

  const db = openDb(config);
  try {
    assert.equal(db.pragma("auto_vacuum", { simple: true }), 2, "compaction converted the legacy database");
    const freelistAfter = db.pragma("freelist_count", { simple: true }) as number;
    assert.equal(freelistAfter, 0, "vacuum reclaimed every free page");
    assert.equal(
      searchTranscripts(db, "数据库连接池死锁", { warmUnindexed: false }).hits.length,
      1,
      "search data survives compaction",
    );
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
