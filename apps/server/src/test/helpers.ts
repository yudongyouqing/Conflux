import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { resolveGitBinary } from "../core/git-worktree.js";

/**
 * Fresh isolated v2 database (`conflux-v2.db`) per test file.
 */
export function makeDb(): { db: DB; dataDir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "conflux-v2-test-"));
  const db = openDb({
    dataDir: dir,
    dbPath: join(dir, "conflux-v2.db"),
    scope: "global",
  });
  return {
    db,
    dataDir: dir,
    cleanup: () => {
      try {
        stopWalCheckpoint(db);
        if (db.open) db.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows WAL locks can linger briefly; temp dir is disposable.
      }
    },
  };
}

/** Real Git workdir fixture: imports with ensure_project must register
 * genuine project directories, while noise dirs never mint rows. */
export function initGitDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync(resolveGitBinary(), ["init", "-b", "main"], {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Seed an AGY `conversation_summaries.db` row carrying a real workspace cwd.
 * Since conversations without a summary cwd are skipped (no tool-root
 * fallback), every fixture conversation needs one to be discovered.
 */
export function ensureAgySummary(root: string, id: string, cwd: string, title = ""): void {
  const db = new Database(join(root, "conversation_summaries.db"));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]'
      );
    `);
    db.prepare(
      `INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)`,
    ).run(id, title, JSON.stringify([pathToFileURL(cwd).href]));
  } finally {
    db.close();
  }
}

// Seed a summary row on the newer schema carrying source/app_data_dir metadata.
export function ensureAgySummaryMeta(
  root: string,
  id: string,
  cwd: string,
  meta: { title?: string; source?: string | null; appDataDir?: string | null },
): void {
  const db = new Database(join(root, "conversation_summaries.db"));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]'
      );
    `);
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(conversation_summaries)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!cols.has("source")) db.exec(`ALTER TABLE conversation_summaries ADD COLUMN source TEXT`);
    if (!cols.has("app_data_dir")) {
      db.exec(`ALTER TABLE conversation_summaries ADD COLUMN app_data_dir TEXT`);
    }
    db.prepare(
      `INSERT OR REPLACE INTO conversation_summaries
       (conversation_id, title, workspace_uris, source, app_data_dir) VALUES (?, ?, ?, ?, ?)`,
    ).run(id, meta.title ?? "", JSON.stringify([pathToFileURL(cwd).href]), meta.source ?? null, meta.appDataDir ?? null);
  } finally {
    db.close();
  }
}
