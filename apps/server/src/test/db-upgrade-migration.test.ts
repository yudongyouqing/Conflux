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

test("openDb rebuilds v37 plugin_states single-PK table into the composite PK without losing rows", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-db-upgrade-plugin-states-"));
  const config = resolveConfig("global", dataDir);

  // Seed a v37 database carrying the old single-column-PK plugin_states shape.
  const legacy = new Database(config.dbPath);
  try {
    legacy.exec(`
      CREATE TABLE projects (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        name           TEXT NOT NULL,
        root_path      TEXT NOT NULL UNIQUE,
        default_branch TEXT,
        is_git_repo    INTEGER NOT NULL DEFAULT 0,
        created_at     TEXT NOT NULL,
        updated_at     TEXT NOT NULL
      );
      CREATE TABLE plugin_states (
        plugin_id TEXT PRIMARY KEY,
        scope     TEXT NOT NULL,
        project_id INTEGER,
        enabled   INTEGER NOT NULL DEFAULT 1,
        trusted   INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    legacy
      .prepare(
        `INSERT INTO projects (id, name, root_path, default_branch, is_git_repo, created_at, updated_at)
         VALUES (5, 'live-repo', '/repo/live', 'main', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    const seed = legacy.prepare(
      `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, trusted, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    // Global plugin disabled by the user (NULL project_id must map to 0).
    seed.run("user.accent", "global", null, 0, 0, null, "2026-01-01T00:00:00.000Z");
    // Project-scoped trusted row for project 5.
    seed.run("team.toolbelt", "project", 5, 1, 1, "boom", "2026-01-02T00:00:00.000Z");
    // Legacy general row written by pre-scope builds (empty scope).
    seed.run("legacy.general", "", null, 0, 1, null, "2026-01-03T00:00:00.000Z");
    // Orphaned project slot: its project (id 777) never existed / was deleted
    // before the composite-PK era — the rebuild must drop it.
    seed.run("orphan.tool", "project", 777, 1, 1, null, "2026-01-04T00:00:00.000Z");
    legacy.pragma("user_version = 37");
  } finally {
    legacy.close();
  }

  const db = openDb(config);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);

    // Composite PK in the declared column order (plugin_id, scope, project_id).
    const cols = db.pragma("table_info(plugin_states)") as Array<{
      name: string;
      pk: number;
      "notnull": number;
    }>;
    const pkCols = cols
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    assert.deepEqual(pkCols, ["plugin_id", "scope", "project_id"]);
    const projectCol = cols.find((c) => c.name === "project_id")!;
    assert.equal(projectCol.notnull, 1, "project_id must be NOT NULL (NULL PK values never dedup in ON CONFLICT)");

    // All live rows survive with NULL project_id mapped to the 0 sentinel;
    // the orphaned project slot is dropped.
    const rows = db
      .prepare(`SELECT plugin_id, scope, project_id, enabled, trusted, last_error FROM plugin_states ORDER BY plugin_id`)
      .all() as Array<{
      plugin_id: string;
      scope: string;
      project_id: number;
      enabled: number;
      trusted: number;
      last_error: string | null;
    }>;
    assert.deepEqual(
      rows,
      [
        {
          plugin_id: "legacy.general",
          scope: "",
          project_id: 0,
          enabled: 0,
          trusted: 1,
          last_error: null,
        },
        {
          plugin_id: "team.toolbelt",
          scope: "project",
          project_id: 5,
          enabled: 1,
          trusted: 1,
          last_error: "boom",
        },
        {
          plugin_id: "user.accent",
          scope: "global",
          project_id: 0,
          enabled: 0,
          trusted: 0,
          last_error: null,
        },
      ],
    );
    assert.equal(
      rows.some((r) => r.plugin_id === "orphan.tool"),
      false,
      "orphaned project slot (dead project id) must be purged by the rebuild",
    );

    // Per-scope rows for one plugin id coexist now (the old PK clobbered them).
    const insert = db.prepare(
      `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, trusted, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insert.run("user.accent", "project", 5, 0, 0, "2026-02-01T00:00:00.000Z");
    insert.run("user.accent", "project", 9, 1, 0, "2026-02-01T00:00:00.000Z");
    const accentRows = db
      .prepare(`SELECT scope, project_id, enabled FROM plugin_states WHERE plugin_id = 'user.accent' ORDER BY project_id`)
      .all() as Array<{ scope: string; project_id: number; enabled: number }>;
    assert.deepEqual(accentRows, [
      { scope: "global", project_id: 0, enabled: 0 },
      { scope: "project", project_id: 5, enabled: 0 },
      { scope: "project", project_id: 9, enabled: 1 },
    ]);

    // Reopening the upgraded database is a no-op: same version, same rows,
    // no second rebuild attempt.
    db.close();
    const reopened = openDb(config);
    try {
      assert.equal(reopened.pragma("user_version", { simple: true }), SCHEMA_VERSION);
      const reopenedRows = reopened
        .prepare(`SELECT plugin_id, scope, project_id FROM plugin_states ORDER BY plugin_id, project_id`)
        .all() as Array<{ plugin_id: string; scope: string; project_id: number }>;
      assert.equal(reopenedRows.length, 5);
      assert.ok(reopenedRows.some((r) => r.plugin_id === "user.accent" && r.scope === "project" && r.project_id === 9));
    } finally {
      reopened.close();
    }
  } finally {
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("fresh databases create plugin_states with the composite PK directly", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-db-fresh-plugin-states-"));
  const config = resolveConfig("global", dataDir);
  const db = openDb(config);
  try {
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    const pkCols = (
      db.pragma("table_info(plugin_states)") as Array<{ name: string; pk: number }>
    )
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    assert.deepEqual(pkCols, ["plugin_id", "scope", "project_id"]);
    // Reopening a v38 database must not attempt the rebuild again.
    db.close();
    const reopened = openDb(config);
    try {
      assert.equal(reopened.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    } finally {
      reopened.close();
    }
  } finally {
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
