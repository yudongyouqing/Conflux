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

export const SCHEMA_VERSION = 38;
export const BUSY_TIMEOUT_MS = 5000;
export const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;
export const WAL_CHECKPOINT_THRESHOLD_BYTES = 10 * 1024 * 1024;

const checkpointTimers = new WeakMap<DB, NodeJS.Timeout>();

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
      // `await` also settles async ops (write-wrapped async work) so their
      // lock rejections retry on the same budget as synchronous ones.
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
  USING fts5(thread_id UNINDEXED, entry_id UNINDEXED, text, tokenize='unicode61');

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
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);

  const initialVersion = (db.pragma("user_version", { simple: true }) as number) ?? 0;
  if (initialVersion > SCHEMA_VERSION) {
    // Never open a newer database with an older binary: the schema below it
    // may have shapes we cannot read, so surface a clear upgrade-required
    // error instead of crashing later on missing/renamed structures. Close
    // the handle first so callers (and tests on Windows) never keep the file
    // locked by a dead connection.
    db.close();
    throw new Error(
      `数据目录由更新版本的 Conflux 创建（schema v${initialVersion} > 当前支持 v${SCHEMA_VERSION}），请升级 Conflux 后重试`,
    );
  }
  if (initialVersion < SCHEMA_VERSION) {
    // The whole upgrade runs as one BEGIN IMMEDIATE transaction: two
    // processes opening an older DB simultaneously (desktop server + stdio
    // `conflux mcp`) serialize on the write lock instead of racing ALTER
    // TABLE into `duplicate column name` crashes, and a crash mid-upgrade
    // rolls back to the intact old schema instead of a half-migrated one.
    try {
      db.exec(`BEGIN IMMEDIATE`);
      // Re-read AFTER acquiring the write lock: a concurrent process may
      // have completed the same migration while we waited — for this run
      // the block below is a no-op then.
      const current = (db.pragma("user_version", { simple: true }) as number) ?? 0;
      if (current < SCHEMA_VERSION) {
        runSchemaMigrations(db, config);
      }
      db.exec(`COMMIT`);
    } catch (err) {
      try {
        db.exec(`ROLLBACK`);
      } catch (rollbackErr) {
        const rollbackMessage =
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        if (!/no transaction is active/i.test(rollbackMessage)) {
          // A ROLLBACK that failed for a real reason (BUSY/IOERR) leaves an
          // open write transaction behind — never swallow that silently.
          logger.error({ err: rollbackErr, dbPath: config.dbPath }, "db migration rollback failed");
          db.close();
          const original = err instanceof Error ? err.message : String(err);
          throw new Error(`${original}；此外迁移回滚失败：${rollbackMessage}`, {
            cause: rollbackErr,
          });
        }
        // The transaction was already closed (e.g. the failure was the
        // COMMIT itself, or BEGIN never acquired the lock).
      }
      logger.error({ err, dbPath: config.dbPath }, "db migration failed");
      db.close();
      throw err;
    }
  }

  scheduleWalCheckpoint(db, config.dbPath);
  return db;
}

function runSchemaMigrations(db: DB, config: Config): void {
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
    // Separates "a trusted component vouched this session is alive" from any
    // observed activity signal (transcript mtime), which may lag or regress.
    if (!threadCols.has("heartbeat_at")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN heartbeat_at TEXT`);
    }
    // Registration generation token: each MCP registration mints a fresh one
    // so a late close from a superseded connection is a conditional no-op.
    if (!threadCols.has("presence_owner")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN presence_owner TEXT`);
    }
    // Soft-dismiss tombstone: keeps the row (and the transcript on disk) while
    // hiding the session from lists so passive polling cannot resurrect it.
    if (!threadCols.has("dismissed_at")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN dismissed_at TEXT`);
    }
    // Explicit user import timestamp distinguishing curated imports from
    // passive observations in the curated sidebar.
    if (!threadCols.has("imported_at")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN imported_at TEXT`);
    }
    // Main agent the thread runs as (Claude options.agent / agy acp --agent).
    if (!threadCols.has("agent")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN agent TEXT`);
    }
    // Free-form user tag surfaced as a badge and synced to the SDK session.
    if (!threadCols.has("tag")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN tag TEXT`);
    }
    // Soft archive: the row and transcript stay on disk but lists hide it.
    if (!threadCols.has("archived")) {
      db.exec(`ALTER TABLE agent_threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
    }
    // Session guardrails (budget/turns/fallback/thinking display), extra
    // workspace directories, runtime sandboxing and the optional structured-
    // output schema — all nullable so pre-existing rows keep runtime defaults.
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
    // Deterministic tool steps: namespaced tool + interpolated JSON input.
    if (!workflowStepCols.has("tool_name")) {
      db.exec(`ALTER TABLE workflow_steps ADD COLUMN tool_name TEXT`);
    }
    if (!workflowStepCols.has("tool_input_json")) {
      db.exec(`ALTER TABLE workflow_steps ADD COLUMN tool_input_json TEXT`);
    }
    // Agent steps may pin a JSON Schema their final output is constrained to.
    if (!workflowStepCols.has("output_schema_json")) {
      db.exec(`ALTER TABLE workflow_steps ADD COLUMN output_schema_json TEXT`);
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
    // v37 -> v38: `plugin_states` had a single-column PK on plugin_id, so a
    // toggle/trust in one project overwrote the only row and silently reset
    // every other scope's state. Rebuild it with the composite PK; legacy
    // NULL project_id rows map to the 0 sentinel (the old PK guaranteed one
    // row per plugin_id, so the mapping can never collide). The rebuild runs
    // inside the caller's BEGIN IMMEDIATE migration transaction (SQLite DDL
    // is transactional): a crash mid-upgrade rolls back to the intact v37
    // table instead of leaving a half-renamed schema or silently wiped state
    // behind — and no nested BEGIN is possible or needed.
    const pluginStateCols = db.pragma("table_info(plugin_states)") as Array<{
      name: string;
      pk: number;
    }>;
    // SCHEMA_SQL just ran `CREATE TABLE IF NOT EXISTS`, so the table exists;
    // only its PK shape decides whether the v37 rebuild is still needed.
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
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    logger.info({ from: fromVersion, to: SCHEMA_VERSION, dbPath: config.dbPath }, "conflux v2 db initialized");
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
  }, opts.intervalMs ?? WAL_CHECKPOINT_INTERVAL_MS);
  timer.unref();
  checkpointTimers.set(db, timer);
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
