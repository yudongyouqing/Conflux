import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, SCHEMA_VERSION } from "../core/db.js";
import { resolveConfig } from "../config.js";

test("openDb upgrades legacy pre-v37 SQLite databases without remote_node_id or external_session_id", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-db-upgrade-v36-"));
  const config = resolveConfig("global", dataDir);

  // Seed a realistic pre-v37 database: `messages` lacks remote_* columns and
  // `agent_threads` lacks `external_session_id`. Previously, SCHEMA_SQL tried
  // to create indexes on those columns before the ALTER TABLE block ran.
  const legacy = new Database(config.dbPath);
  try {
    legacy.exec(`
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        default_branch TEXT,
        is_git_repo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE agent_threads (
        id TEXT PRIMARY KEY,
        project_id INTEGER,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'managed',
        runtime TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'idle',
        approval_mode TEXT NOT NULL DEFAULT 'ask',
        workdir TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        edge_id INTEGER,
        from_thread TEXT NOT NULL,
        to_thread TEXT NOT NULL,
        question TEXT NOT NULL,
        reply TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        room_id INTEGER,
        hop_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        replied_at TEXT
      );
    `);
    legacy
      .prepare(
        `INSERT INTO agent_threads (id, name, runtime, workdir, last_seen_at, created_at, updated_at)
         VALUES ('thr-legacy-1', 'Legacy Session', 'claude', '/repo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO messages (from_thread, to_thread, question, status, created_at)
         VALUES ('thr-legacy-1', 'thr-legacy-2', 'hello legacy', 'pending', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    legacy.pragma("user_version = 36");
  } finally {
    legacy.close();
  }

  const db = openDb(config);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);

    const msgCols = new Set(
      (db.pragma("table_info(messages)") as Array<{ name: string }>).map((c) => c.name),
    );
    for (const col of [
      "remote_node_id",
      "remote_message_id",
      "remote_from_name",
      "remote_from_host",
      "remote_to_name",
      "remote_to_host",
    ]) {
      assert.ok(msgCols.has(col), `messages should have migrated column ${col}`);
    }

    const threadCols = new Set(
      (db.pragma("table_info(agent_threads)") as Array<{ name: string }>).map((c) => c.name),
    );
    assert.ok(threadCols.has("external_session_id"));

    const indexes = new Set(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    assert.ok(indexes.has("idx_messages_remote_ref"));
    assert.ok(indexes.has("idx_threads_runtime_ext"));

    const threadRow = db
      .prepare(`SELECT name FROM agent_threads WHERE id = 'thr-legacy-1'`)
      .get() as { name: string } | undefined;
    assert.equal(threadRow?.name, "Legacy Session");

    const msgRow = db
      .prepare(`SELECT question FROM messages WHERE from_thread = 'thr-legacy-1'`)
      .get() as { question: string } | undefined;
    assert.equal(msgRow?.question, "hello legacy");
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
