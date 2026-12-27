import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

test("openDb refuses newer-schema databases with a clear upgrade-required error", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-db-future-version-"));
  const config = resolveConfig("global", dataDir);
  {
    const legacy = new Database(config.dbPath);
    legacy.exec(`CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT)`);
    legacy.pragma(`user_version = ${SCHEMA_VERSION + 5}`);
    legacy.close();
  }

  // The older binary must fail fast with an actionable message instead of
  // skipping migrations silently and crashing later on unknown structures.
  assert.throws(
    () => openDb(config),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      assert.match(message, new RegExp(`schema v${SCHEMA_VERSION + 5} > 当前支持 v${SCHEMA_VERSION}`));
      assert.match(message, /请升级 Conflux/);
      return true;
    },
  );

  rmSync(dataDir, { recursive: true, force: true });
});

/** Seed an old-shape v36 database whose migrations perform real ALTER work. */
function seedLegacyV36Database(
  dbPath: string,
  opts: { threadId?: string; threadName?: string; extraSql?: string } = {},
): void {
  const { threadId = "thr-race-1", threadName = "Race Session", extraSql = "" } = opts;
  const legacy = new Database(dbPath);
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
         VALUES (?, ?, 'claude', '/repo', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(threadId, threadName);
    if (extraSql) {
      legacy.exec(extraSql);
    }
    legacy.pragma("user_version = 36");
  } finally {
    legacy.close();
  }
}

const DB_OPENER_CHILD_SCRIPT = `
import { pathToFileURL } from "node:url";
const { openDb } = await import(pathToFileURL(process.env.CONFLUX_DB_TS));
const { resolveConfig } = await import(pathToFileURL(process.env.CONFLUX_CONFIG_TS));
// Signal readiness (imports done, openDb not yet called) so the parent can
// hold the migration lock for a bounded, deterministic window.
process.stdout.write("CONFLUX_DB_CHILD_READY\\n");
const db = openDb(resolveConfig("global", process.env.CONFLUX_DATA_DIR));
// Keep the connection open briefly so concurrent openers genuinely overlap.
await new Promise((resolve) => setTimeout(resolve, Number(process.env.CONFLUX_HOLD_MS ?? 200)));
db.close();
`;

const SERVER_APP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DB_TS_PATH = fileURLToPath(new URL("../core/db.ts", import.meta.url));
const CONFIG_TS_PATH = fileURLToPath(new URL("../config.ts", import.meta.url));

/** Spawn a real second process that runs openDb on the given data dir. */
function spawnDbOpenerChild(dataDir: string, scriptPath: string, holdMs: number): ChildProcess {
  const { CONFLUX_LOG_FILE, CONFLUX_LOG_LEVEL, ...inherited } = process.env;
  void CONFLUX_LOG_FILE;
  void CONFLUX_LOG_LEVEL;
  return spawn(process.execPath, ["--import", "tsx", scriptPath], {
    cwd: SERVER_APP_ROOT,
    env: {
      ...inherited,
      CONFLUX_DATA_DIR: dataDir,
      CONFLUX_DB_TS: DB_TS_PATH,
      CONFLUX_CONFIG_TS: CONFIG_TS_PATH,
      CONFLUX_HOLD_MS: String(holdMs),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`db opener child did not exit within ${timeoutMs}ms\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** Resolve once the child prints its ready marker (imports done, openDb next). */
function waitChildReadyMarker(child: ChildProcess, marker: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer | string) => {
      if (String(chunk).includes(marker)) {
        cleanup();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`db opener child never printed ready marker within ${timeoutMs}ms`));
    }, timeoutMs);
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    function cleanup() {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("error", onError);
    }
    const stdout = child.stdout;
    if (!stdout) {
      cleanup();
      reject(new Error("db opener child has no stdout stream"));
      return;
    }
    stdout.on("data", onData);
    child.on("error", onError);
  });
}

test("two concurrent processes migrating the same legacy database serialize cleanly", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-db-concurrent-migration-"));
  const config = resolveConfig("global", dataDir);
  seedLegacyV36Database(config.dbPath);
  const scriptPath = join(dataDir, "db-opener-child.mjs");
  writeFileSync(scriptPath, DB_OPENER_CHILD_SCRIPT, "utf8");

  try {
    // Both processes open the same v36 database at the same moment — the
    // desktop server + `conflux mcp` race. With the migration transaction
    // they serialize on the write lock; without it the loser crashes into
    // `duplicate column name` on the shared ALTER TABLE statements.
    const children = [spawnDbOpenerChild(dataDir, scriptPath, 250), spawnDbOpenerChild(dataDir, scriptPath, 250)];
    const results = await Promise.all(children.map((child) => waitForChildExit(child, 60_000)));

    for (const { code, stderr } of results) {
      assert.equal(code, 0, `concurrent opener must succeed, stderr:\n${stderr}`);
      assert.doesNotMatch(stderr, /duplicate column name/i);
      assert.doesNotMatch(stderr, /SQLITE_(BUSY|LOCKED)/);
    }
    // Exactly one winner ran the migrations (the "conflux v2 db initialized"
    // log line is only emitted when they actually run — note the server
    // logger writes to stderr, fd 2); the serialized loser observed the
    // bumped user_version after the lock and ran nothing.
    const migrationLogs = results.filter(({ stderr }) => /conflux v2 db initialized/.test(stderr));
    assert.equal(
      migrationLogs.length,
      1,
      `exactly one concurrent opener may run migrations, got ${migrationLogs.length}`,
    );

    const verify = new Database(config.dbPath);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), SCHEMA_VERSION);
      const threadCols = new Set(
        (verify.pragma("table_info(agent_threads)") as Array<{ name: string }>).map((c) => c.name),
      );
      assert.ok(threadCols.has("pr_url"), "migrated schema must carry the new columns");
      const row = verify
        .prepare(`SELECT name FROM agent_threads WHERE id = 'thr-race-1'`)
        .get() as { name: string } | undefined;
      assert.equal(row?.name, "Race Session");
    } finally {
      verify.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("openDb re-reads user_version after the migration lock and exits as a no-op", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-db-postlock-recheck-"));
  const config = resolveConfig("global", dataDir);
  // Fully-migrated schema whose user_version claims v36, plus a concurrent
  // writer that "finishes the migration" (bumps the version) while holding
  // the write lock — exactly what the loser of the open race observes.
  {
    const db = openDb(config);
    db.pragma("user_version = 36");
    db.close();
  }
  const scriptPath = join(dataDir, "db-opener-child.mjs");
  writeFileSync(scriptPath, DB_OPENER_CHILD_SCRIPT, "utf8");

  const lockHolder = new Database(config.dbPath);
  lockHolder.exec(`BEGIN IMMEDIATE`);
  try {
    const child = spawnDbOpenerChild(dataDir, scriptPath, 0);
    // Hold the write lock until the child signals it is about to call
    // openDb (imports done), plus a small cushion so it reads the stale
    // v36 and blocks on BEGIN IMMEDIATE — then complete the "winner's"
    // migration. The marker replaces a blind sleep so slow CI boots
    // cannot shrink the overlap window away.
    await waitChildReadyMarker(child, "CONFLUX_DB_CHILD_READY", 30_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    lockHolder.pragma(`user_version = ${SCHEMA_VERSION}`);
    lockHolder.exec(`COMMIT`);
    const { code, stderr } = await waitForChildExit(child, 60_000);
    assert.equal(code, 0, `post-lock re-check must make the loser a no-op, stderr:\n${stderr}`);
    assert.doesNotMatch(stderr, /duplicate column name/i);
    // The no-op must come from the post-lock re-read, not from migrations
    // that merely ran idempotently: the initialized log line (stderr sink)
    // is only emitted when migrations actually execute.
    assert.doesNotMatch(
      stderr,
      /conflux v2 db initialized/,
      "the lock-loser must skip migrations via the post-lock re-read, not re-run them idempotently",
    );
  } finally {
    if (lockHolder.open) lockHolder.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a migration failure rolls the whole upgrade back to the intact old schema", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-db-migration-rollback-"));
  const config = resolveConfig("global", dataDir);

  // Seed a v36 database whose plugin_states rebuild will fail midway: the
  // stray plugin_states_v38 table collides with the rebuild's CREATE TABLE
  // (deliberately without IF NOT EXISTS), which fires AFTER the ALTER TABLE
  // statements already ran inside the same transaction.
  seedLegacyV36Database(config.dbPath, {
    threadId: "thr-rollback-1",
    threadName: "Rollback Session",
    extraSql: `
      CREATE TABLE plugin_states (
        plugin_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        trusted INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE plugin_states_v38 (
        leftover TEXT
      );
    `,
  });

  // The upgrade fails on the stray table — the transaction must swallow the
  // partial ALTERs and leave the v36 schema, version, and data untouched.
  assert.throws(
    () => openDb(config),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      return /plugin_states_v38/.test(message);
    },
  );

  const verify = new Database(config.dbPath);
  try {
    assert.equal(
      verify.pragma("user_version", { simple: true }),
      36,
      "user_version must roll back with the failed upgrade",
    );
    const threadCols = new Set(
      (verify.pragma("table_info(agent_threads)") as Array<{ name: string }>).map((c) => c.name),
    );
    assert.ok(!threadCols.has("pr_url"), "ALTERs from the failed upgrade must be rolled back too");
    const row = verify
      .prepare(`SELECT name FROM agent_threads WHERE id = 'thr-rollback-1'`)
      .get() as { name: string } | undefined;
    assert.equal(row?.name, "Rollback Session", "legacy rows must survive the failed upgrade");
  } finally {
    verify.close();
  }

  // The failed opener closed its connection (no Windows file lock): a retry
  // hits the same deterministic failure instead of a lock error.
  assert.throws(() => openDb(config), /plugin_states_v38/);

  rmSync(dataDir, { recursive: true, force: true });
});
