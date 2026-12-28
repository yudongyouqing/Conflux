import Database from "better-sqlite3";
import { existsSync, statSync } from "node:fs";
import type { Config } from "../config.js";
import { logger } from "../log.js";

export type DB = Database.Database;

export type PublicErrorCode =
  | "DATA_LOCKED"
  | "DATA_CORRUPT"
  | "PORT_IN_USE"
  | "NOT_FOUND"
  | "CONFLICT"
  | "FORBIDDEN"
  | "BAD_REQUEST"
  | "TOO_MANY_REQUESTS"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface PublicError {
  code: PublicErrorCode;
  message: string;
}

export interface PublicErrorContext {
  dataDir?: string;
  port?: number;
}

export const SCHEMA_VERSION = 41;
export const BUSY_TIMEOUT_MS = 5000;
export const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;
export const WAL_CHECKPOINT_THRESHOLD_BYTES = 10 * 1024 * 1024;
// Read-ahead mapping for hot pages; released again in closeDb() so Windows
// temp directories never hit EBUSY from lingering file mappings.
const MMAP_SIZE_BYTES = 128 * 1024 * 1024;
// Low-frequency maintenance (FTS optimize + bounded incremental_vacuum +
// PRAGMA optimize) piggybacks on the WAL checkpoint timer.
export const DB_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
export const DB_MAINTENANCE_VACUUM_PAGES = 256;
// Deferred event-write window: high-frequency thread_event inserts join one
// shared transaction that commits on this cadence (or when the op cap hits).
export const EVENT_WRITE_WINDOW_MS = 35;
export const EVENT_WRITE_WINDOW_MAX_OPS = 256;
// One-time legacy compaction only fires when the freelist is both large in
// absolute terms (>= 1MiB at 4KiB pages) and a meaningful share of the file.
const LEGACY_VACUUM_MIN_FREELIST_PAGES = 256;
const LEGACY_VACUUM_MIN_FREELIST_RATIO = 0.1;

const checkpointTimers = new WeakMap<DB, NodeJS.Timeout>();
const maintenanceState = new WeakMap<DB, { lastAt: number }>();

interface DeferredWriteState {
  timer: NodeJS.Timeout | null;
  ops: number;
  active: boolean;
}
const deferredWrites = new WeakMap<DB, DeferredWriteState>();

export function runInDeferredWriteWindow<T>(db: DB, op: () => T): T {
  if (!db.open) return op();
  let st = deferredWrites.get(db);
  // Inside a transaction we did not open (a caller's db.transaction() block):
  // the insert simply joins it and commits with the caller.
  if (!st?.active && db.inTransaction) return op();
  if (!st) {
    st = { timer: null, ops: 0, active: false };
    deferredWrites.set(db, st);
  }
  if (!st.active) {
    db.exec("BEGIN");
    st.active = true;
    st.ops = 0;
  }
  let result: T;
  try {
    result = op();
  } catch (err) {
    if (st.ops === 0) {
      // Nothing else joined the window yet — roll it back instead of holding
      // the write lock for a transaction that only carries a failed insert.
      st.active = false;
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      try {
        db.exec("ROLLBACK");
      } catch { /* ignore */ }
    }
    throw err;
  }
  st.ops += 1;
  if (st.ops >= EVENT_WRITE_WINDOW_MAX_OPS) {
    flushDeferredWriteWindow(db);
    return result;
  }
  if (!st.timer) {
    st.timer = setTimeout(() => {
      st.timer = null;
      flushDeferredWriteWindow(db);
    }, EVENT_WRITE_WINDOW_MS);
    st.timer.unref?.();
  }
  return result;
}

// Commit the shared deferred write window (reads on the same connection
// already see the rows; this only bounds durability and lock hold time).
export function flushDeferredWriteWindow(db: DB): void {
  const st = deferredWrites.get(db);
  if (!st || !st.active) return;
  if (st.timer) {
    clearTimeout(st.timer);
    st.timer = null;
  }
  const ops = st.ops;
  st.active = false;
  st.ops = 0;
  if (!db.open) return;
  try {
    db.exec("COMMIT");
  } catch (err) {
    logger.warn({ err, ops }, "deferred event write window commit failed");
    try {
      db.exec("ROLLBACK");
    } catch { /* ignore */ }
  }
}

// Flush pending deferred writes, drop the mmap mapping, run PRAGMA optimize,
// and close. Use this instead of raw db.close() on every shutdown path.
export function closeDb(db: DB): void {
  if (!db.open) return;
  stopWalCheckpoint(db);
  flushDeferredWriteWindow(db);
  try {
    db.pragma("mmap_size = 0");
  } catch { /* ignore */ }
  try {
    db.pragma("optimize");
  } catch { /* ignore */ }
  db.close();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safePublicMessage(value: string, fallback: string): string {
  const message = value.trim();
  if (!message || message.length > 500) return fallback;
  return message;
}

export function isLockError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const rawCode = typeof error.code === "string" ? error.code : "";
  if (/^SQLITE_(BUSY|LOCKED)/.test(rawCode)) return true;
  const rawMessage = typeof error.message === "string" ? error.message : "";
  return /\bdatabase is locked\b/i.test(rawMessage);
}

export async function retryOnBusy<T>(
  _db: DB,
  op: () => T | Promise<T>,
  opts: { budgetMs?: number; pauseMs?: number } = {},
): Promise<T> {
  const budgetMs = opts.budgetMs ?? BUSY_TIMEOUT_MS;
  const pauseMs = opts.pauseMs ?? 25;
  const startedAt = Date.now();
  for (;;) {
    try {
      return await op();
    } catch (error) {
      if (!isLockError(error) || Date.now() - startedAt >= budgetMs) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
}

export function publicError(error: unknown, context: PublicErrorContext = {}): PublicError {
  const value = isRecord(error) ? error : {};
  const rawCode = typeof value.code === "string" ? value.code : "";
  const rawStatus = typeof value.statusCode === "number" ? value.statusCode : undefined;
  const rawMessage = typeof value.message === "string" ? value.message : String(error ?? "");
  const code = rawCode || (rawMessage.match(/\b(SQLITE_[A-Z_]+|EADDRINUSE)\b/)?.[1] ?? "");

  if (/^SQLITE_(BUSY|LOCKED)/.test(code)) {
    return {
      code: "DATA_LOCKED",
      message: "数据库正在被另一个进程使用，请稍后重试或关闭重复的 Conflux 实例。",
    };
  }
  if (/^SQLITE_(CORRUPT|NOTADB)/.test(code)) {
    return {
      code: "DATA_CORRUPT",
      message:
        "数据库文件可能已损坏，请先停止 Conflux 并检查数据目录。" +
        (context.dataDir ? ` 数据目录：${context.dataDir}` : ""),
    };
  }
  if (code === "EADDRINUSE") {
    return {
      code: "PORT_IN_USE",
      message: `端口 ${context.port ?? "9527"} 已被其他进程占用，请关闭重复的 Conflux 实例后重试。`,
    };
  }
  if (rawStatus === 429) {
    return {
      code: "TOO_MANY_REQUESTS",
      message: safePublicMessage(rawMessage, "触发自主协作护栏限制，请稍候或由人工确认。"),
    };
  }
  if (rawStatus === 404 || /\bnot found\b/i.test(rawMessage)) {
    return { code: "NOT_FOUND", message: safePublicMessage(rawMessage, "请求的资源不存在。") };
  }
  if (rawStatus === 409 || /^SQLITE_CONSTRAINT/.test(code)) {
    return { code: "CONFLICT", message: safePublicMessage(rawMessage, "请求与现有数据冲突。") };
  }
  if (rawStatus === 403 || /not owner|not the addressee/i.test(rawMessage)) {
    return { code: "FORBIDDEN", message: safePublicMessage(rawMessage, "无权执行此操作。") };
  }
  if (value.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
    return {
      code: "BAD_REQUEST",
      message: "请求体过大：请缩小内容后重试（图片单张不超过 10MB）。",
    };
  }
  if (
    rawStatus === 400 ||
    rawStatus === 413 ||
    rawStatus === 422 ||
    /\bmissing\b|cannot ask yourself|must be /i.test(rawMessage)
  ) {
    return { code: "BAD_REQUEST", message: safePublicMessage(rawMessage, "请求参数无效。") };
  }
  if (rawStatus === 503) {
    return {
      code: "SERVICE_UNAVAILABLE",
      message: safePublicMessage(rawMessage, "服务暂时不可用，请稍后重试。"),
    };
  }
  return { code: "INTERNAL_ERROR", message: "服务器内部错误，请查看日志。" };
}

// Triggers keep the external-content FTS5 index in lockstep with
// transcript_entries for every write path (appends, cascaded deletes,
// resets). 'delete' must be fed the pre-update row values, hence the
// old.* payloads in the update/delete triggers.
const FTS_SYNC_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS transcript_entries_fts_ai AFTER INSERT ON transcript_entries BEGIN
  INSERT INTO transcript_entries_fts(rowid, thread_id, tool_name, tool_input, text)
  VALUES (new.id, new.thread_id, new.tool_name, new.tool_input, new.text);
END;
CREATE TRIGGER IF NOT EXISTS transcript_entries_fts_ad AFTER DELETE ON transcript_entries BEGIN
  INSERT INTO transcript_entries_fts(transcript_entries_fts, rowid, thread_id, tool_name, tool_input, text)
  VALUES ('delete', old.id, old.thread_id, old.tool_name, old.tool_input, old.text);
END;
CREATE TRIGGER IF NOT EXISTS transcript_entries_fts_au AFTER UPDATE ON transcript_entries BEGIN
  INSERT INTO transcript_entries_fts(transcript_entries_fts, rowid, thread_id, tool_name, tool_input, text)
  VALUES ('delete', old.id, old.thread_id, old.tool_name, old.tool_input, old.text);
  INSERT INTO transcript_entries_fts(rowid, thread_id, tool_name, tool_input, text)
  VALUES (new.id, new.thread_id, new.tool_name, new.tool_input, new.text);
END;
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  root_path      TEXT NOT NULL UNIQUE,
  default_branch TEXT,
  is_git_repo    INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_threads (
  id                     TEXT PRIMARY KEY,
  project_id             INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  name                   TEXT NOT NULL,
  kind                   TEXT NOT NULL DEFAULT 'managed',
  runtime                TEXT NOT NULL,
  state                  TEXT NOT NULL DEFAULT 'idle',
  approval_mode          TEXT NOT NULL DEFAULT 'ask',
  incoming_call_mode     TEXT NOT NULL DEFAULT 'auto',
  host                   TEXT NOT NULL DEFAULT 'localhost',
  workdir                TEXT NOT NULL,
  worktree_path          TEXT,
  worktree_branch        TEXT,
  base_branch            TEXT,
  pr_url                 TEXT,
  preview_url            TEXT,
  external_session_id    TEXT,
  origin                 TEXT NOT NULL DEFAULT 'managed',
  dismissed_at           TEXT,
  imported_at            TEXT,
  transcript_path        TEXT,
  source_variant         TEXT,
  model                  TEXT,
  instructions           TEXT,
  extra_env              TEXT,
  provider_thread_id     TEXT,
  owner_token            TEXT,
  active_turn_id         TEXT,
  pid                    INTEGER,
  mica_pane_id           INTEGER,
  agent                  TEXT,
  tag                    TEXT,
  archived               INTEGER NOT NULL DEFAULT 0,
  -- Session guardrails & workspace scope (Claude options + ACP flags).
  max_budget_usd         REAL,
  max_turns              INTEGER,
  fallback_model         TEXT,
  thinking_display       TEXT,
  additional_dirs_json   TEXT,
  sandbox_enabled        INTEGER NOT NULL DEFAULT 0,
  output_schema_json     TEXT,
  sdk_config_json        TEXT,
  parent_thread_id       TEXT REFERENCES agent_threads(id) ON DELETE SET NULL,
  last_synced_context_id INTEGER NOT NULL DEFAULT 0,
  last_seen_at           TEXT NOT NULL,
  heartbeat_at           TEXT,
  presence_owner         TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_project ON agent_threads(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_workdir ON agent_threads(workdir, state);
CREATE INDEX IF NOT EXISTS idx_threads_kind_state ON agent_threads(kind, state);

CREATE TABLE IF NOT EXISTS agent_templates (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  runtime       TEXT NOT NULL,
  model         TEXT,
  instructions  TEXT,
  extra_env     TEXT,
  approval_mode TEXT NOT NULL DEFAULT 'ask',
  use_worktree  INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_checkpoints (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  run_id     INTEGER,
  ref_name   TEXT NOT NULL,
  tree_sha   TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  summary    TEXT,
  -- Runtime-assigned id of the user message that opened the turn; anchors file-level rewind.
  provider_message_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_thread ON thread_checkpoints(thread_id, id DESC);

CREATE TABLE IF NOT EXISTS rooms (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  name        TEXT NOT NULL,
  description TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rooms_project ON rooms(project_id, id DESC);

CREATE TABLE IF NOT EXISTS room_members (
  room_id   INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (room_id, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_room_members_thread ON room_members(thread_id);

CREATE TABLE IF NOT EXISTS edges (
  from_thread      TEXT NOT NULL,
  to_thread        TEXT NOT NULL,
  weight           INTEGER NOT NULL DEFAULT 1,
  last_interact_at TEXT NOT NULL,
  last_message_id  INTEGER,
  PRIMARY KEY (from_thread, to_thread)
);
CREATE INDEX IF NOT EXISTS idx_edges_last_interact ON edges(last_interact_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  edge_id           INTEGER,
  from_thread       TEXT NOT NULL,
  to_thread         TEXT NOT NULL,
  question          TEXT NOT NULL,
  context           TEXT,
  reply             TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  room_id           INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  trace_id          TEXT,
  hop_count         INTEGER NOT NULL DEFAULT 0,
  remote_node_id    TEXT,
  remote_message_id INTEGER,
  remote_from_name  TEXT,
  remote_from_host  TEXT,
  remote_to_name    TEXT,
  remote_to_host    TEXT,
  created_at        TEXT NOT NULL,
  replied_at        TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_thread, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_thread, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_pair_id ON messages(from_thread, to_thread, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_status_id ON messages(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id ASC);

CREATE TABLE IF NOT EXISTS room_tasks (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id             INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  initiator_thread_id TEXT NOT NULL,
  executor_thread_id  TEXT NOT NULL,
  prompt              TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending',
  summary             TEXT,
  message_id          INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_tasks_room ON room_tasks(room_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_room_tasks_message ON room_tasks(message_id);

CREATE TABLE IF NOT EXISTS thread_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id     TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  message_id    INTEGER UNIQUE REFERENCES messages(id) ON DELETE SET NULL,
  room_id       INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  prompt        TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'queued',
  turn_id       TEXT,
  final_text    TEXT,
  error_code    TEXT,
  checkpoint_id INTEGER REFERENCES thread_checkpoints(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_runs_thread_state ON thread_runs(thread_id, state, id);

CREATE TABLE IF NOT EXISTS thread_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id    TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  run_id       INTEGER REFERENCES thread_runs(id) ON DELETE SET NULL,
  type         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_events_thread ON thread_events(thread_id, seq);

CREATE TABLE IF NOT EXISTS thread_approvals (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id      TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  run_id         INTEGER NOT NULL REFERENCES thread_runs(id) ON DELETE CASCADE,
  rpc_request_id TEXT NOT NULL,
  kind           TEXT NOT NULL,
  payload_json   TEXT NOT NULL,
  state          TEXT NOT NULL DEFAULT 'pending',
  decision       TEXT,
  response_json  TEXT,
  created_at     TEXT NOT NULL,
  resolved_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_thread_approvals_state ON thread_approvals(state, id);
CREATE INDEX IF NOT EXISTS idx_thread_approvals_thread_state ON thread_approvals(thread_id, state);
CREATE INDEX IF NOT EXISTS idx_thread_approvals_run ON thread_approvals(run_id, state);

CREATE TABLE IF NOT EXISTS context_entries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  room_id    INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  kind       TEXT NOT NULL DEFAULT 'note',
  pinned     INTEGER NOT NULL DEFAULT 0,
  title      TEXT NOT NULL,
  content    TEXT NOT NULL,
  tags       TEXT,
  version    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_project ON context_entries(project_id, pinned DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_context_room ON context_entries(room_id, pinned DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_context_thread ON context_entries(thread_id, id DESC);

CREATE TABLE IF NOT EXISTS workflows (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  description TEXT,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  room_id     INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  steps_json  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflows_project ON workflows(project_id, id DESC);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id  INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  project_id   INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  room_id      INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'running',
  input        TEXT,
  initiated_by TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf ON workflow_runs(workflow_id, id DESC);

CREATE TABLE IF NOT EXISTS workflow_steps (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          INTEGER NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_key        TEXT NOT NULL,
  title           TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'agent',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  target_thread_id TEXT,
  prompt_template TEXT NOT NULL DEFAULT '',
  include_handoff INTEGER NOT NULL DEFAULT 0,
  tool_name       TEXT,
  tool_input_json TEXT,
  output_schema_json TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  message_id      INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  output          TEXT,
  error           TEXT,
  started_at      TEXT,
  completed_at    TEXT,
  UNIQUE(run_id, step_key)
);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_run ON workflow_steps(run_id, id);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_msg ON workflow_steps(message_id);

CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts             TEXT NOT NULL,
  caller_session TEXT,
  interface      TEXT NOT NULL,
  action         TEXT NOT NULL,
  args           TEXT,
  result         TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);

CREATE TABLE IF NOT EXISTS transcript_index_state (
  thread_id       TEXT PRIMARY KEY REFERENCES agent_threads(id) ON DELETE CASCADE,
  transcript_path TEXT NOT NULL,
  runtime         TEXT NOT NULL,
  file_size       INTEGER NOT NULL DEFAULT 0,
  file_mtime_ms   REAL NOT NULL DEFAULT 0,
  indexed_offset  INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transcript_entries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  item_id    TEXT NOT NULL,
  role       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  tool_name  TEXT,
  tool_input TEXT,
  is_error   INTEGER NOT NULL DEFAULT 0,
  timestamp  TEXT NOT NULL,
  raw_offset INTEGER NOT NULL,
  UNIQUE(thread_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_transcript_entries_thread_offset
  ON transcript_entries(thread_id, raw_offset DESC, id DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS transcript_entries_fts
  USING fts5(thread_id UNINDEXED, tool_name, tool_input, text,
             content='transcript_entries', content_rowid='id', tokenize='trigram');

${FTS_SYNC_TRIGGERS_SQL}

CREATE TABLE IF NOT EXISTS delegations (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id            TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  run_id               INTEGER REFERENCES thread_runs(id) ON DELETE SET NULL,
  parent_thread_id     TEXT NOT NULL,
  runtime              TEXT NOT NULL,
  cwd                  TEXT NOT NULL,
  mode                 TEXT NOT NULL DEFAULT 'implement',
  approval_mode        TEXT NOT NULL DEFAULT 'ask',
  use_worktree         INTEGER NOT NULL DEFAULT 0,
  brief                TEXT NOT NULL,
  baseline_fingerprint TEXT,
  baseline_files       TEXT,
  status               TEXT NOT NULL DEFAULT 'queued',
  read_only_violation  INTEGER,
  unexpected_files     TEXT,
  message_id           INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  ui_context           TEXT,
  created_at           TEXT NOT NULL,
  finished_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_delegations_thread_run ON delegations(thread_id, run_id);
CREATE INDEX IF NOT EXISTS idx_delegations_parent_created ON delegations(parent_thread_id, created_at DESC);

-- Composite PK: state is per (plugin, scope, project). project_id uses the
-- NOT NULL sentinel 0 for scope-less rows because SQLite treats NULLs as
-- distinct in composite PKs, which would defeat ON CONFLICT deduplication.
CREATE TABLE IF NOT EXISTS plugin_states (
  plugin_id TEXT NOT NULL,
  scope     TEXT NOT NULL,
  project_id INTEGER NOT NULL DEFAULT 0,
  enabled   INTEGER NOT NULL DEFAULT 1,
  trusted   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, scope, project_id)
);

CREATE TABLE IF NOT EXISTS plugin_settings (
  plugin_id  TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  is_secret  INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

-- 卸载的预装外观包：只记录标记，禁止后续扫描时自动重新落盘；
-- 插件市场里的恢复安装会清掉该标记并重新物化。
CREATE TABLE IF NOT EXISTS preinstalled_uninstalls (
  plugin_id      TEXT PRIMARY KEY,
  uninstalled_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_policies (
  tool_name      TEXT PRIMARY KEY,
  enabled        INTEGER NOT NULL DEFAULT 1,
  expose_to_mcp  INTEGER NOT NULL DEFAULT 1,
  always_trusted INTEGER NOT NULL DEFAULT 0,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_invocations (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tool_name      TEXT NOT NULL,
  caller_kind    TEXT NOT NULL,
  thread_id      TEXT,
  status         TEXT NOT NULL,
  decision        TEXT,
  input_summary  TEXT,
  output_summary TEXT,
  error_message  TEXT,
  error_code     TEXT,
  duration_ms    INTEGER,
  created_at     TEXT NOT NULL,
  completed_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_tool_invocations_tool ON tool_invocations(tool_name, id DESC);
CREATE INDEX IF NOT EXISTS idx_tool_invocations_status ON tool_invocations(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_tool_invocations_thread ON tool_invocations(thread_id, id DESC);
`;

export function openDb(config: Config): DB {
  const db = new Database(config.dbPath);
  const initialVersion = (db.pragma("user_version", { simple: true }) as number) ?? 0;
  // Fresh empty database: switch to incremental auto-vacuum before anything
  // else materializes the database header (journal_mode = WAL would fix the
  // old flag in place), so maintenance can hand pages back to the filesystem.
  if (initialVersion === 0 && countUserTables(db) === 0) {
    try {
      db.pragma("auto_vacuum = INCREMENTAL");
    } catch { /* ignore */ }
  }
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.pragma("temp_store = MEMORY");
  if (config.dbPath !== ":memory:") {
    db.pragma(`mmap_size = ${MMAP_SIZE_BYTES}`);
  }

  if (initialVersion > SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `数据目录由更新版本的 Conflux 创建（schema v${initialVersion} > 当前支持 v${SCHEMA_VERSION}），请升级 Conflux 后重试`,
    );
  }
  if (initialVersion < SCHEMA_VERSION) {
    let vacuumRecommended = false;
    try {
      db.exec(`BEGIN IMMEDIATE`);
      const current = (db.pragma("user_version", { simple: true }) as number) ?? 0;
      if (current < SCHEMA_VERSION) {
        vacuumRecommended = runSchemaMigrations(db, config);
      }
      db.exec(`COMMIT`);
    } catch (err) {
      try {
        db.exec(`ROLLBACK`);
      } catch (rollbackErr) {
        const rollbackMessage =
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        if (!/no transaction is active/i.test(rollbackMessage)) {
          logger.error({ err: rollbackErr, dbPath: config.dbPath }, "db migration rollback failed");
          db.close();
          const original = err instanceof Error ? err.message : String(err);
          throw new Error(`${original}；此外迁移回滚失败：${rollbackMessage}`, {
            cause: rollbackErr,
          });
        }
      }
      logger.error({ err, dbPath: config.dbPath }, "db migration failed");
      db.close();
      throw err;
    }
    // VACUUM cannot run inside a transaction — compact legacy databases with
    // a bloated freelist once, after the migration commit.
    if (vacuumRecommended && config.dbPath !== ":memory:") {
      try {
        compactLegacyDatabase(db);
        logger.info({ dbPath: config.dbPath }, "legacy database compacted to incremental auto-vacuum");
      } catch (err) {
        logger.warn({ err, dbPath: config.dbPath }, "legacy database compaction skipped");
      }
    }
  }

  scheduleWalCheckpoint(db, config.dbPath);
  return db;
}

function countUserTables(db: DB): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .get() as { n: number }
  ).n;
}

// Convert a legacy database to incremental auto-vacuum and reclaim the
// freelist in one pass. Only ever called right after a schema migration and
// only when the freelist is provably bloated.
function compactLegacyDatabase(db: DB): void {
  db.pragma("auto_vacuum = INCREMENTAL");
  db.exec(`VACUUM`);
}

function runSchemaMigrations(db: DB, config: Config): boolean {
  const fromVersion = (db.pragma("user_version", { simple: true }) as number) ?? 0;
  {
    db.exec(SCHEMA_SQL);
    const threadCols = new Set(
      (db.pragma("table_info(agent_threads)") as Array<{ name: string }>).map((c) => c.name),
    );
    if (!threadCols.has("pr_url")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN pr_url TEXT`);
    }
    if (!threadCols.has("incoming_call_mode")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN incoming_call_mode TEXT NOT NULL DEFAULT 'auto'`);
    }
    if (!threadCols.has("host")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN host TEXT NOT NULL DEFAULT 'localhost'`);
    }
    if (!threadCols.has("preview_url")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN preview_url TEXT`);
    }
    if (!threadCols.has("external_session_id")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN external_session_id TEXT`);
    }
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_threads_runtime_ext ON agent_threads(runtime, external_session_id)`,
    );
    if (!threadCols.has("mica_pane_id")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN mica_pane_id INTEGER`);
    }
    if (!threadCols.has("origin")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN origin TEXT NOT NULL DEFAULT 'managed'`);
    }
    if (!threadCols.has("transcript_path")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN transcript_path TEXT`);
    }
    if (!threadCols.has("source_variant")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN source_variant TEXT`);
    }
    if (!threadCols.has("heartbeat_at")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN heartbeat_at TEXT`);
    }
    if (!threadCols.has("presence_owner")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN presence_owner TEXT`);
    }
    if (!threadCols.has("dismissed_at")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN dismissed_at TEXT`);
    }
    if (!threadCols.has("imported_at")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN imported_at TEXT`);
    }
    if (!threadCols.has("agent")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN agent TEXT`);
    }
    if (!threadCols.has("tag")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN tag TEXT`);
    }
    if (!threadCols.has("archived")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
    }
    if (!threadCols.has("max_budget_usd")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN max_budget_usd REAL`);
    }
    if (!threadCols.has("max_turns")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN max_turns INTEGER`);
    }
    if (!threadCols.has("fallback_model")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN fallback_model TEXT`);
    }
    if (!threadCols.has("thinking_display")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN thinking_display TEXT`);
    }
    if (!threadCols.has("additional_dirs_json")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN additional_dirs_json TEXT`);
    }
    if (!threadCols.has("sandbox_enabled")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN sandbox_enabled INTEGER NOT NULL DEFAULT 0`);
    }
    if (!threadCols.has("output_schema_json")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN output_schema_json TEXT`);
    }
    if (!threadCols.has("sdk_config_json")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN sdk_config_json TEXT`);
    }
    const checkpointCols = new Set(
      (db.pragma("table_info(thread_checkpoints)") as Array<{ name: string }>).map((c) => c.name),
    );
    if (!checkpointCols.has("provider_message_id")) {
      db.exec(`ALTER TABLE thread_checkpoints ADD COLUMN provider_message_id TEXT`);
    }
    const msgCols = new Set(
      (db.pragma("table_info(messages)") as Array<{ name: string }>).map((c) => c.name),
    );
    if (!msgCols.has("context")) {
      db.exec(`ALTER TABLE messages ADD COLUMN context TEXT`);
    }
    if (!msgCols.has("trace_id")) {
      db.exec(`ALTER TABLE messages ADD COLUMN trace_id TEXT`);
    }
    if (!msgCols.has("remote_node_id")) {
      db.exec(`ALTER TABLE messages ADD COLUMN remote_node_id TEXT`);
    }
    if (!msgCols.has("remote_message_id")) {
      db.exec(`ALTER TABLE messages ADD COLUMN remote_message_id INTEGER`);
    }
    if (!msgCols.has("remote_from_name")) {
      db.exec(`ALTER TABLE messages ADD COLUMN remote_from_name TEXT`);
    }
    if (!msgCols.has("remote_from_host")) {
      db.exec(`ALTER TABLE messages ADD COLUMN remote_from_host TEXT`);
    }
    if (!msgCols.has("remote_to_name")) {
      db.exec(`ALTER TABLE messages ADD COLUMN remote_to_name TEXT`);
    }
    if (!msgCols.has("remote_to_host")) {
      db.exec(`ALTER TABLE messages ADD COLUMN remote_to_host TEXT`);
    }
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_messages_remote_ref ON messages(remote_node_id, remote_message_id)`,
    );
    const workflowStepCols = new Set(
      (db.pragma("table_info(workflow_steps)") as Array<{ name: string }>).map((c) => c.name),
    );
    if (!workflowStepCols.has("tool_name")) {
      db.exec(`ALTER TABLE workflow_steps ADD COLUMN tool_name TEXT`);
    }
    if (!workflowStepCols.has("tool_input_json")) {
      db.exec(`ALTER TABLE workflow_steps ADD COLUMN tool_input_json TEXT`);
    }
    if (!workflowStepCols.has("output_schema_json")) {
      db.exec(`ALTER TABLE workflow_steps ADD COLUMN output_schema_json TEXT`);
    }
    const delegationCols = new Set(
      (db.pragma("table_info(delegations)") as Array<{ name: string }>).map((c) => c.name),
    );
    if (!delegationCols.has("ui_context")) {
      db.exec(`ALTER TABLE delegations ADD COLUMN ui_context TEXT`);
    }
    const edgeCols = new Set(
      (db.pragma("table_info(edges)") as Array<{ name: string }>).map((c) => c.name),
    );
    if (!edgeCols.has("last_message_id")) {
      db.exec(`ALTER TABLE edges ADD COLUMN last_message_id INTEGER`);
      db.exec(`
        UPDATE edges
        SET last_message_id = (
          SELECT MAX(m.id) FROM messages m
          WHERE m.from_thread = edges.from_thread AND m.to_thread = edges.to_thread
        )
        WHERE last_message_id IS NULL
      `);
    }
    const pluginStateCols = db.pragma("table_info(plugin_states)") as Array<{
      name: string;
      pk: number;
    }>;
    const hasCompositePk = (pluginStateCols.find((c) => c.name === "scope")?.pk ?? 0) > 0;
    if (!hasCompositePk) {
      db.exec(`
        CREATE TABLE plugin_states_v38 (
          plugin_id TEXT NOT NULL,
          scope     TEXT NOT NULL,
          project_id INTEGER NOT NULL DEFAULT 0,
          enabled   INTEGER NOT NULL DEFAULT 1,
          trusted   INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (plugin_id, scope, project_id)
        );
        INSERT INTO plugin_states_v38 (plugin_id, scope, project_id, enabled, trusted, last_error, updated_at)
          SELECT plugin_id, scope, COALESCE(project_id, 0), enabled, trusted, last_error, updated_at
          FROM plugin_states
          -- Orphaned project slots (their project was deleted before the
          -- composite-PK era, which never cleaned plugin_states) are dropped:
          -- keeping them would block same-id plugins from ever cleaning
          -- their settings and resurrect stale state on project-id reuse.
          WHERE NOT (
            scope = 'project'
            AND COALESCE(project_id, 0) NOT IN (SELECT id FROM projects)
          );
        DROP TABLE plugin_states;
        ALTER TABLE plugin_states_v38 RENAME TO plugin_states;
      `);
    }
    // v41: replace the standalone unicode61 FTS5 mirror with an
    // external-content trigram index over transcript_entries. Content lives
    // once (in the row table), CJK substrings enter the index, and triggers
    // keep row and index in sync for every insert/update/delete path.
    const ftsRow = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transcript_entries_fts'`)
      .get() as { sql: string } | undefined;
    if (ftsRow?.sql && !/content\s*=\s*'transcript_entries'/.test(ftsRow.sql)) {
      db.exec(`
        DROP TRIGGER IF EXISTS transcript_entries_fts_ai;
        DROP TRIGGER IF EXISTS transcript_entries_fts_ad;
        DROP TRIGGER IF EXISTS transcript_entries_fts_au;
        DROP TABLE transcript_entries_fts;
      `);
      db.exec(`
        CREATE VIRTUAL TABLE transcript_entries_fts
        USING fts5(thread_id UNINDEXED, tool_name, tool_input, text,
                   content='transcript_entries', content_rowid='id', tokenize='trigram')
      `);
      db.exec(FTS_SYNC_TRIGGERS_SQL);
      // Repopulate the index from the surviving content rows so no search
      // results are lost in the cutover.
      db.prepare(`INSERT INTO transcript_entries_fts(transcript_entries_fts) VALUES('rebuild')`).run();
      logger.info({ dbPath: config.dbPath }, "transcript_entries_fts rebuilt as external-content trigram index");
    }

    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    logger.info({ from: fromVersion, to: SCHEMA_VERSION, dbPath: config.dbPath }, "conflux v2 db initialized");

    // Legacy databases accumulate free pages over years of churn; compact
    // once during the v41 cutover when the freelist is provably bloated.
    const pageCount = (db.pragma("page_count", { simple: true }) as number) ?? 0;
    const freelistPages = (db.pragma("freelist_count", { simple: true }) as number) ?? 0;
    return (
      pageCount > 0 &&
      freelistPages >= LEGACY_VACUUM_MIN_FREELIST_PAGES &&
      freelistPages / pageCount >= LEGACY_VACUUM_MIN_FREELIST_RATIO
    );
  }
}

export function walFileSize(dbPath: string): number {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) return 0;
  try {
    return statSync(walPath).size;
  } catch {
    return 0;
  }
}

export function maybeCheckpointWal(
  db: DB,
  dbPath: string,
  thresholdBytes = WAL_CHECKPOINT_THRESHOLD_BYTES,
): boolean {
  if (!db.open || dbPath === ":memory:") return false;
  const walBytes = walFileSize(dbPath);
  if (walBytes < thresholdBytes) return false;
  try {
    const result = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{
      busy: number;
      log: number;
      checkpointed: number;
    }>;
    logger.info({ walBytes, result: result[0] ?? null }, "wal checkpointed");
    return true;
  } catch (err) {
    logger.warn({ err, walBytes }, "wal checkpoint skipped");
    return false;
  }
}

export function scheduleWalCheckpoint(
  db: DB,
  dbPath: string,
  opts: { intervalMs?: number; thresholdBytes?: number } = {},
): void {
  if (dbPath === ":memory:") return;
  stopWalCheckpoint(db);
  const timer = setInterval(() => {
    if (!db.open) {
      stopWalCheckpoint(db);
      return;
    }
    maybeCheckpointWal(db, dbPath, opts.thresholdBytes);
    runDatabaseMaintenance(db);
  }, opts.intervalMs ?? WAL_CHECKPOINT_INTERVAL_MS);
  timer.unref();
  checkpointTimers.set(db, timer);
}

// Periodic upkeep that must not slow the checkpoint itself: merge FTS5
// segments, hand a bounded number of free pages back to the OS on
// incremental-auto-vacuum databases, and refresh query-planner statistics.
export function runDatabaseMaintenance(db: DB, force = false): void {
  if (!db.open || db.inTransaction) return;
  let st = maintenanceState.get(db);
  if (!st) {
    st = { lastAt: 0 };
    maintenanceState.set(db, st);
  }
  const now = Date.now();
  if (!force && now - st.lastAt < DB_MAINTENANCE_INTERVAL_MS) return;
  st.lastAt = now;
  try {
    db.prepare(`INSERT INTO transcript_entries_fts(transcript_entries_fts) VALUES('optimize')`).run();
  } catch (err) {
    logger.debug({ err }, "fts optimize maintenance skipped");
  }
  try {
    if ((db.pragma("auto_vacuum", { simple: true }) as number) === 2 /* INCREMENTAL */) {
      db.pragma(`incremental_vacuum(${DB_MAINTENANCE_VACUUM_PAGES})`);
    }
  } catch (err) {
    logger.debug({ err }, "incremental_vacuum maintenance skipped");
  }
  try {
    db.pragma("optimize");
  } catch (err) {
    logger.debug({ err }, "pragma optimize maintenance skipped");
  }
}

export function stopWalCheckpoint(db: DB): void {
  const timer = checkpointTimers.get(db);
  if (timer) {
    clearInterval(timer);
    checkpointTimers.delete(db);
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
