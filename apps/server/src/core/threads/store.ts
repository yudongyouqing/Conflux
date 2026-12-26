import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { resolve } from "node:path";
import type {
  AgentThread,
  ApprovalDecision,
  ApprovalMode,
  ApprovalState,
  IncomingCallMode,
  ManagedApprovalKind,
  RuntimeId,
  ThinkingDisplayMode,
  ThreadApproval,
  ThreadCheckpoint,
  ThreadEvent,
  ThreadEventType,
  ThreadKind,
  ThreadOrigin,
  ThreadRun,
  ThreadRunState,
  ThreadSdkConfig,
  ThreadState,
} from "@conflux/shared";
import { nowIso, type DB } from "../db.js";
import { publishLiveEvent } from "../event-bus.js";
import { normalizePathKey } from "../git-worktree.js";
import { findExistingProjectForDir, invalidateProjectCache } from "../projects.js";
import type { ApprovalResponseExtra } from "../managed-codex/approvals.js";

const VALID_RUNTIMES = new Set<RuntimeId>(["claude", "codex", "antigravity", "acp"]);
const VALID_ORIGINS = new Set<ThreadOrigin>([
  "managed",
  "observed",
  "hook_mcp",
  "remote",
  "delegated",
]);
const LOCAL_HOST = hostname() || "localhost";

export function isValidIncomingCallMode(v: unknown): v is IncomingCallMode {
  return v === "auto" || v === "ask" || v === "dnd";
}

function toThreadOrigin(v: string | null | undefined): ThreadOrigin {
  return v && VALID_ORIGINS.has(v as ThreadOrigin) ? (v as ThreadOrigin) : "managed";
}

export function isThinkingDisplayMode(v: unknown): v is ThinkingDisplayMode {
  return v === "summarized" || v === "omitted" || v === "highlights";
}

/** Decode the persisted additional-dirs list; malformed rows read as "none". */
function parseAdditionalDirs(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const dirs = parsed.filter((d): d is string => typeof d === "string" && d.trim().length > 0);
    return dirs.length > 0 ? dirs : null;
  } catch {
    return null;
  }
}

/** Decode the persisted JSON Schema; malformed rows read as "unset". */
function parseOutputSchema(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface ThreadRow {
  id: string;
  project_id: number | null;
  name: string;
  kind: string;
  runtime: string;
  state: string;
  approval_mode: string;
  incoming_call_mode: string | null;
  host: string | null;
  workdir: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  base_branch: string | null;
  pr_url: string | null;
  preview_url: string | null;
  external_session_id: string | null;
  origin: string | null;
  dismissed_at: string | null;
  imported_at: string | null;
  transcript_path: string | null;
  source_variant: string | null;
  model: string | null;
  instructions: string | null;
  extra_env: string | null;
  provider_thread_id: string | null;
  owner_token: string | null;
  active_turn_id: string | null;
  pid: number | null;
  mica_pane_id: number | null;
  agent: string | null;
  tag: string | null;
  archived: number;
  max_budget_usd: number | null;
  max_turns: number | null;
  fallback_model: string | null;
  thinking_display: string | null;
  additional_dirs_json: string | null;
  sandbox_enabled: number;
  output_schema_json: string | null;
  sdk_config_json: string | null;
  parent_thread_id: string | null;
  last_synced_context_id: number;
  last_seen_at: string;
  heartbeat_at: string | null;
  presence_owner: string | null;
  created_at: string;
  updated_at: string;
  project_name?: string | null;
}

interface RunRow {
  id: number;
  thread_id: string;
  message_id: number | null;
  room_id: number | null;
  prompt: string;
  state: string;
  turn_id: string | null;
  final_text: string | null;
  error_code: string | null;
  checkpoint_id: number | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  seq: number;
  thread_id: string;
  run_id: number | null;
  type: string;
  payload_json: string;
  created_at: string;
}

interface ApprovalRow {
  id: number;
  thread_id: string;
  run_id: number;
  rpc_request_id: string;
  kind: string;
  payload_json: string;
  state: string;
  decision: string | null;
  response_json: string | null;
  created_at: string;
  resolved_at: string | null;
  thread_name?: string;
  runtime?: string;
  project_id?: number | null;
  room_id?: number | null;
}

interface CheckpointRow {
  id: number;
  thread_id: string;
  run_id: number | null;
  ref_name: string;
  tree_sha: string;
  commit_sha: string;
  summary: string | null;
  provider_message_id: string | null;
  created_at: string;
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseSdkConfig(raw: string | null | undefined): ThreadSdkConfig | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ThreadSdkConfig)
      : null;
  } catch {
    return null;
  }
}

export function isValidRuntime(v: unknown): v is RuntimeId {
  return typeof v === "string" && VALID_RUNTIMES.has(v as RuntimeId);
}

function rowToThread(
  row: ThreadRow,
  pendingCount: number,
  roomIds: number[],
): AgentThread {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    kind: (row.kind === "external" ? "external" : "managed") as ThreadKind,
    runtime: (isValidRuntime(row.runtime) ? row.runtime : "claude") as RuntimeId,
    state: row.state as ThreadState,
    approval_mode: (row.approval_mode?.trim() || "ask") as ApprovalMode,
    incoming_call_mode: isValidIncomingCallMode(row.incoming_call_mode)
      ? row.incoming_call_mode
      : "auto",
    host: row.host?.trim() || LOCAL_HOST,
    workdir: row.workdir,
    worktree_path: row.worktree_path,
    worktree_branch: row.worktree_branch,
    base_branch: row.base_branch,
    pr_url: row.pr_url ?? null,
    preview_url: row.preview_url ?? null,
    external_session_id: row.external_session_id ?? null,
    origin: toThreadOrigin(row.origin),
    imported_at: row.imported_at ?? null,
    transcript_path: row.transcript_path ?? null,
    source_variant: row.source_variant ?? null,
    model: row.model,
    instructions: row.instructions,
    extra_env: row.extra_env,
    provider_thread_id: row.provider_thread_id,
    active_turn_id: row.active_turn_id,
    pid: row.pid,
    mica_pane_id: row.mica_pane_id ?? null,
    agent: row.agent ?? null,
    tag: row.tag ?? null,
    archived: row.archived === 1,
    max_budget_usd: row.max_budget_usd ?? null,
    max_turns: row.max_turns ?? null,
    fallback_model: row.fallback_model?.trim() || null,
    thinking_display: isThinkingDisplayMode(row.thinking_display) ? row.thinking_display : null,
    additional_dirs: parseAdditionalDirs(row.additional_dirs_json),
    sandbox_enabled: row.sandbox_enabled === 1,
    output_schema: parseOutputSchema(row.output_schema_json),
    sdk_config: parseSdkConfig(row.sdk_config_json),
    parent_thread_id: row.parent_thread_id,
    last_synced_context_id: row.last_synced_context_id ?? 0,
    last_seen_at: row.last_seen_at,
    heartbeat_at: row.heartbeat_at ?? null,
    presence_owner: row.presence_owner ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    pending_approvals: pendingCount,
    project_name: row.project_name ?? null,
    room_ids: roomIds,
  };
}

interface StoreStatements {
  getThread: Database.Statement<[string]>;
  pendingByThread: Database.Statement<[]>;
  roomsByThread: Database.Statement<[]>;
  pendingForOne: Database.Statement<[string]>;
  roomsForOne: Database.Statement<[string]>;
  listAllThreads: Database.Statement<[]>;
}

const storeStmtCache = new WeakMap<DB, StoreStatements>();

function getStoreStmts(db: DB): StoreStatements {
  let cached = storeStmtCache.get(db);
  if (!cached) {
    cached = {
      getThread: db.prepare<[string]>(
        `SELECT t.*, p.name AS project_name,
                (SELECT COUNT(*) FROM thread_approvals a WHERE a.thread_id = t.id AND a.state = 'pending') AS pending_count,
                (SELECT GROUP_CONCAT(room_id) FROM (SELECT room_id FROM room_members rm WHERE rm.thread_id = t.id ORDER BY room_id ASC)) AS room_ids_csv
         FROM agent_threads t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.id = ?`,
      ),
      pendingByThread: db.prepare<[]>(
        `SELECT thread_id, COUNT(*) AS n FROM thread_approvals WHERE state = 'pending' GROUP BY thread_id`,
      ),
      roomsByThread: db.prepare<[]>(
        `SELECT thread_id, room_id FROM room_members ORDER BY room_id ASC`,
      ),
      pendingForOne: db.prepare<[string]>(
        `SELECT COUNT(*) AS n FROM thread_approvals WHERE thread_id = ? AND state = 'pending'`,
      ),
      roomsForOne: db.prepare<[string]>(
        `SELECT room_id FROM room_members WHERE thread_id = ? ORDER BY room_id ASC`,
      ),
      listAllThreads: db.prepare<[]>(
        `SELECT t.*, p.name AS project_name
         FROM agent_threads t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.dismissed_at IS NULL AND t.archived = 0
         ORDER BY CASE WHEN t.state IN ('waiting_approval','running','idle') THEN 0 ELSE 1 END, t.updated_at DESC`,
      ),
    };
    storeStmtCache.set(db, cached);
  }
  return cached;
}

function toThread(db: DB, row: ThreadRow): AgentThread {
  const stmts = getStoreStmts(db);
  const pendingCount = (stmts.pendingForOne.get(row.id) as { n: number }).n;
  const roomRows = stmts.roomsForOne.all(row.id) as Array<{ room_id: number }>;
  return rowToThread(
    row,
    pendingCount,
    roomRows.map((r) => r.room_id),
  );
}

/**
 * Batch-hydrate thread rows in O(1) SQL queries (3 total instead of 1 + 2N),
 * avoiding N+1 approval-count and room-membership lookups on list endpoints.
 */
function hydrateThreads(db: DB, rows: ThreadRow[]): AgentThread[] {
  if (rows.length === 0) return [];
  if (rows.length === 1) return [toThread(db, rows[0])];

  const stmts = getStoreStmts(db);
  const pendingByThread = new Map<string, number>();
  for (const r of stmts.pendingByThread.all() as Array<{ thread_id: string; n: number }>) {
    pendingByThread.set(r.thread_id, r.n);
  }

  const roomsByThread = new Map<string, number[]>();
  for (const r of stmts.roomsByThread.all() as Array<{ thread_id: string; room_id: number }>) {
    const list = roomsByThread.get(r.thread_id);
    if (list) list.push(r.room_id);
    else roomsByThread.set(r.thread_id, [r.room_id]);
  }

  return rows.map((row) =>
    rowToThread(row, pendingByThread.get(row.id) ?? 0, roomsByThread.get(row.id) ?? []),
  );
}

function toRun(row: RunRow): ThreadRun {
  return {
    id: row.id,
    thread_id: row.thread_id,
    message_id: row.message_id,
    room_id: row.room_id,
    prompt: row.prompt,
    state: row.state as ThreadRunState,
    turn_id: row.turn_id,
    final_text: row.final_text,
    error_code: row.error_code,
    checkpoint_id: row.checkpoint_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toEvent(row: EventRow): ThreadEvent {
  return {
    seq: row.seq,
    thread_id: row.thread_id,
    run_id: row.run_id,
    type: row.type as ThreadEventType,
    payload: safeJsonParse(row.payload_json),
    created_at: row.created_at,
  };
}

function toApproval(row: ApprovalRow): ThreadApproval {
  return {
    id: row.id,
    thread_id: row.thread_id,
    run_id: row.run_id,
    kind: row.kind as ManagedApprovalKind,
    payload: safeJsonParse(row.payload_json),
    state: row.state as ApprovalState,
    decision: (row.decision as ApprovalDecision | null) ?? null,
    response_json: row.response_json,
    created_at: row.created_at,
    resolved_at: row.resolved_at,
    ...(row.thread_name !== undefined ? { thread_name: row.thread_name } : {}),
    ...(row.runtime !== undefined ? { runtime: row.runtime as RuntimeId } : {}),
    ...(row.project_id !== undefined ? { project_id: row.project_id } : {}),
    ...(row.room_id !== undefined ? { room_id: row.room_id } : {}),
  };
}

function toCheckpoint(row: CheckpointRow): ThreadCheckpoint {
  return {
    id: row.id,
    thread_id: row.thread_id,
    run_id: row.run_id,
    ref_name: row.ref_name,
    tree_sha: row.tree_sha,
    commit_sha: row.commit_sha,
    summary: row.summary,
    provider_message_id: row.provider_message_id ?? null,
    created_at: row.created_at,
  };
}

export function getThread(db: DB, id: string): AgentThread | null {
  const row = getStoreStmts(db).getThread.get(id) as
    | (ThreadRow & { pending_count?: number; room_ids_csv?: string | null })
    | undefined;
  if (!row) return null;
  const roomIds = row.room_ids_csv
    ? row.room_ids_csv.split(",").map((s) => Number(s))
    : [];
  return rowToThread(row, row.pending_count ?? 0, roomIds);
}

export function getThreadOwnerToken(db: DB, id: string): string | null {
  const row = db.prepare(`SELECT owner_token FROM agent_threads WHERE id = ?`).get(id) as
    | { owner_token: string | null }
    | undefined;
  return row?.owner_token ?? null;
}

export function listThreads(
  db: DB,
  opts: { project_id?: number; kind?: ThreadKind; includeArchived?: boolean } = {},
): AgentThread[] {
  if (opts.project_id === undefined && !opts.kind && !opts.includeArchived) {
    const rows = getStoreStmts(db).listAllThreads.all() as ThreadRow[];
    return hydrateThreads(db, rows);
  }
  const clauses: string[] = [];
  const params: unknown[] = [];
  // Soft-dismissed rows stay on disk (transcript + tombstone) but never show
  // up in list endpoints again until the user re-imports them.
  clauses.push("t.dismissed_at IS NULL");
  // Archived rows are likewise hidden until the caller explicitly opts in.
  if (!opts.includeArchived) {
    clauses.push("t.archived = 0");
  }
  if (opts.project_id !== undefined) {
    clauses.push("t.project_id = ?");
    params.push(opts.project_id);
  }
  if (opts.kind) {
    clauses.push("t.kind = ?");
    params.push(opts.kind);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT t.*, p.name AS project_name
       FROM agent_threads t
       LEFT JOIN projects p ON p.id = t.project_id
       ${where}
       ORDER BY CASE WHEN t.state IN ('waiting_approval','running','idle') THEN 0 ELSE 1 END, t.updated_at DESC`,
    )
    .all(...params) as ThreadRow[];
  return hydrateThreads(db, rows);
}

/**
 * Lightweight snapshot of external/observed/hook threads for discovery sync
 * and lock evaluation in a single SQL query (skips approvals/rooms hydration).
 */
export interface ExternalThreadSnapshot {
  id: string;
  project_id: number | null;
  name: string;
  kind: ThreadKind;
  runtime: RuntimeId;
  state: ThreadState;
  host: string;
  workdir: string;
  external_session_id: string | null;
  origin: ThreadOrigin;
  dismissed_at: string | null;
  imported_at: string | null;
  transcript_path: string | null;
  source_variant: string | null;
  pid: number | null;
  mica_pane_id: number | null;
  last_seen_at: string;
  heartbeat_at: string | null;
}

export function listExternalThreadSnapshots(db: DB): ExternalThreadSnapshot[] {
  const rows = db
    .prepare(
      `SELECT id, project_id, name, kind, runtime, state, host, workdir,
              external_session_id, origin, dismissed_at, imported_at,
              transcript_path, source_variant,
              pid, mica_pane_id, last_seen_at, heartbeat_at
       FROM agent_threads
       WHERE kind = 'external' OR origin IN ('observed', 'hook_mcp')`,
    )
    .all() as Array<{
    id: string;
    project_id: number | null;
    name: string;
    kind: string;
    runtime: string;
    state: string;
    host: string | null;
    workdir: string;
    external_session_id: string | null;
    origin: string | null;
    dismissed_at: string | null;
    imported_at: string | null;
    transcript_path: string | null;
    source_variant: string | null;
    pid: number | null;
    mica_pane_id: number | null;
    last_seen_at: string;
    heartbeat_at: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    kind: (row.kind === "external" ? "external" : "managed") as ThreadKind,
    runtime: (isValidRuntime(row.runtime) ? row.runtime : "claude") as RuntimeId,
    state: row.state as ThreadState,
    host: row.host?.trim() || LOCAL_HOST,
    workdir: row.workdir,
    external_session_id: row.external_session_id ?? null,
    origin: toThreadOrigin(row.origin),
    dismissed_at: row.dismissed_at ?? null,
    imported_at: row.imported_at ?? null,
    transcript_path: row.transcript_path ?? null,
    source_variant: row.source_variant ?? null,
    pid: row.pid,
    mica_pane_id: row.mica_pane_id ?? null,
    last_seen_at: row.last_seen_at,
    heartbeat_at: row.heartbeat_at ?? null,
  }));
}

export function insertThread(
  db: DB,
  input: {
    id?: string;
    project_id: number | null;
    name: string;
    kind: ThreadKind;
    runtime: RuntimeId;
    state?: ThreadState;
    approval_mode?: ApprovalMode;
    incoming_call_mode?: IncomingCallMode;
    host?: string;
    workdir: string;
    worktree_path?: string | null;
    worktree_branch?: string | null;
    base_branch?: string | null;
    pr_url?: string | null;
    preview_url?: string | null;
    external_session_id?: string | null;
    origin?: ThreadOrigin;
    transcript_path?: string | null;
    source_variant?: string | null;
    model?: string | null;
    instructions?: string | null;
    extra_env?: string | null;
    provider_thread_id?: string | null;
    owner_token?: string | null;
    pid?: number | null;
    mica_pane_id?: number | null;
    agent?: string | null;
    tag?: string | null;
    archived?: boolean;
    max_budget_usd?: number | null;
    max_turns?: number | null;
    fallback_model?: string | null;
    thinking_display?: ThinkingDisplayMode | null;
    additional_dirs?: string[] | null;
    sandbox_enabled?: boolean;
    output_schema?: Record<string, unknown> | null;
    sdk_config?: ThreadSdkConfig | null;
    parent_thread_id?: string | null;
    last_synced_context_id?: number;
    last_seen_at?: string;
    heartbeat_at?: string | null;
    presence_owner?: string | null;
  },
): AgentThread {
  const id = input.id ?? randomUUID();
  const now = nowIso();
  const host = input.host?.trim() || LOCAL_HOST;
  const incomingCallMode: IncomingCallMode = isValidIncomingCallMode(input.incoming_call_mode)
    ? input.incoming_call_mode
    : "auto";
  // Preserve remote POSIX paths verbatim instead of resolving them against a local Windows drive.
  const isRemoteHost = host.toLowerCase() !== LOCAL_HOST.toLowerCase();
  const storedWorkdir = isRemoteHost ? input.workdir.trim() : resolve(input.workdir);
  db.prepare(
    `INSERT INTO agent_threads (
       id, project_id, name, kind, runtime, state, approval_mode, incoming_call_mode, host, workdir,
       worktree_path, worktree_branch, base_branch, pr_url, preview_url, external_session_id,
       origin, transcript_path, source_variant,
       model, instructions, extra_env,
       provider_thread_id, owner_token, active_turn_id, pid, mica_pane_id,
       agent, tag, archived, parent_thread_id,
       max_budget_usd, max_turns, fallback_model, thinking_display,
       additional_dirs_json, sandbox_enabled, output_schema_json, sdk_config_json,
       last_synced_context_id, last_seen_at, heartbeat_at, presence_owner, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.project_id,
    input.name.trim(),
    input.kind,
    input.runtime,
    input.state ?? "idle",
    input.approval_mode ?? "ask",
    incomingCallMode,
    host,
    storedWorkdir,
    input.worktree_path ?? null,
    input.worktree_branch ?? null,
    input.base_branch ?? null,
    input.pr_url ?? null,
    input.preview_url ?? null,
    input.external_session_id ?? null,
    toThreadOrigin(input.origin ?? (input.kind === "external" ? "hook_mcp" : "managed")),
    input.transcript_path ?? null,
    input.source_variant ?? null,
    input.model?.trim() || null,
    input.instructions?.trim() || null,
    input.extra_env?.trim() || null,
    input.provider_thread_id ?? null,
    input.owner_token ?? null,
    input.pid ?? null,
    input.mica_pane_id ?? null,
    input.agent?.trim() || null,
    input.tag ?? null,
    input.archived === true ? 1 : 0,
    input.parent_thread_id ?? null,
    input.max_budget_usd ?? null,
    input.max_turns ?? null,
    input.fallback_model?.trim() || null,
    input.thinking_display ?? null,
    input.additional_dirs && input.additional_dirs.length > 0
      ? JSON.stringify(input.additional_dirs)
      : null,
    input.sandbox_enabled === true ? 1 : 0,
    input.output_schema ? JSON.stringify(input.output_schema) : null,
    input.sdk_config ? JSON.stringify(input.sdk_config) : null,
    input.last_synced_context_id ?? 0,
    input.last_seen_at ?? now,
    input.heartbeat_at ?? null,
    input.presence_owner ?? null,
    now,
    now,
  );
  return getThread(db, id)!;
}

export function updateThread(
  db: DB,
  id: string,
  patch: Partial<{
    project_id: number | null;
    name: string;
    runtime: RuntimeId;
    state: ThreadState;
    approval_mode: ApprovalMode;
    incoming_call_mode: IncomingCallMode;
    host: string;
    workdir: string;
    worktree_path: string | null;
    worktree_branch: string | null;
    base_branch: string | null;
    pr_url: string | null;
    preview_url: string | null;
    external_session_id: string | null;
    origin: ThreadOrigin;
    transcript_path: string | null;
    source_variant: string | null;
    model: string | null;
    instructions: string | null;
    provider_thread_id: string | null;
    owner_token: string | null;
    active_turn_id: string | null;
    pid: number | null;
    mica_pane_id: number | null;
    agent: string | null;
    tag: string | null;
    archived: boolean;
    max_budget_usd: number | null;
    max_turns: number | null;
    fallback_model: string | null;
    thinking_display: ThinkingDisplayMode | null;
    additional_dirs: string[] | null;
    sandbox_enabled: boolean;
    output_schema: Record<string, unknown> | null;
    sdk_config: ThreadSdkConfig | null;
    last_synced_context_id: number;
    last_seen_at: string;
    presence_owner: string | null;
  }>,
): AgentThread | null {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) continue;
    // The two list/object-typed fields persist as JSON columns.
    if (key === "additional_dirs") {
      sets.push(`additional_dirs_json = ?`);
      params.push(
        Array.isArray(val) && val.length > 0
          ? JSON.stringify(val as string[])
          : null,
      );
      continue;
    }
    if (key === "output_schema") {
      sets.push(`output_schema_json = ?`);
      params.push(
        val && typeof val === "object" ? JSON.stringify(val) : null,
      );
      continue;
    }
    if (key === "sdk_config") {
      sets.push(`sdk_config_json = ?`);
      params.push(
        val && typeof val === "object" ? JSON.stringify(val) : null,
      );
      continue;
    }
    sets.push(`${key} = ?`);
    // SQLite has no boolean affinity; the flag columns are stored as 0/1.
    params.push(typeof val === "boolean" ? (val ? 1 : 0) : val);
  }
  if (sets.length === 0) return getThread(db, id);
  sets.push("updated_at = ?");
  params.push(nowIso(), id);
  db.prepare(`UPDATE agent_threads SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  return getThread(db, id);
}

export function heartbeatThread(db: DB, id: string): void {
  const now = nowIso();
  // Atomic monotonic update: ISO-8601 strings compare chronologically, so a
  // concurrently committed observation (or a delayed heartbeat) can never
  // rewind what a fresher write already recorded.
  db.prepare(
    `UPDATE agent_threads
     SET heartbeat_at = MAX(COALESCE(heartbeat_at, ''), ?),
         last_seen_at = MAX(last_seen_at, ?),
         updated_at = ?
     WHERE id = ?`,
  ).run(now, now, now, id);
}

/**
 * Bind the latest registration generation to its connection. Every
 * registration mints a fresh token, so a superseded connection's close is
 * distinguishable from the current owner's.
 */
export function setPresenceOwner(db: DB, id: string, owner: string): void {
  db.prepare(`UPDATE agent_threads SET presence_owner = ?, updated_at = ? WHERE id = ?`).run(
    owner,
    nowIso(),
    id,
  );
}

/**
 * Conditionally mark a session stopped: succeeds only when the caller still
 * owns the latest registration generation. A late close from a superseded
 * connection (reconnect race) is an atomic no-op.
 */
export function stopThreadIfPresenceOwner(db: DB, id: string, owner: string): boolean {
  const res = db
    .prepare(
      `UPDATE agent_threads SET state = 'stopped', updated_at = ?
       WHERE id = ? AND presence_owner = ?`,
    )
    .run(nowIso(), id, owner);
  return res.changes > 0;
}

/**
 * Locate a thread by (runtime, external_session_id). Falls back to matching on
 * `id === external_session_id` because hook/MCP threads historically reuse the
 * CLI session id as the thread primary key.
 */
export function findByRuntimeExternalSession(
  db: DB,
  runtime: RuntimeId,
  externalSessionId: string,
): AgentThread | null {
  const row = db
    .prepare(
      `SELECT t.*, p.name AS project_name
       FROM agent_threads t
       LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.runtime = ? AND t.external_session_id = ?
       LIMIT 1`,
    )
    .get(runtime, externalSessionId) as ThreadRow | undefined;
  if (row) return toThread(db, row);
  const byId = getThread(db, externalSessionId);
  if (byId && byId.runtime === runtime) return byId;
  return null;
}

/**
 * Merge a locally discovered external session into `agent_threads` keyed by
 * (runtime, external_session_id). Existing hook/MCP/managed threads are
 * enriched in place (transcript path, liveness, pid, variant) — a `managed`
 * origin is never demoted to `observed`, so ownership stays authoritative.
 */
export function upsertObservedThread(
  db: DB,
  input: {
    runtime: RuntimeId;
    external_session_id: string;
    workdir: string;
    title?: string | null;
    transcript_path?: string | null;
    source_variant?: string | null;
    pid?: number | null;
    state?: ThreadState;
    last_seen_at?: string;
    /**
     * True only on the explicit archive-import path: clears any dismiss
     * tombstone and stamps `imported_at` (once). Passive scans never
     * un-dismiss a row and never fabricate import provenance.
     */
    explicitImport?: boolean;
  },
): AgentThread {
  const resolvedWorkdir = input.workdir?.trim() ? resolve(input.workdir.trim()) : "";
  const explicitImport = input.explicitImport === true;
  const existing = findByRuntimeExternalSession(db, input.runtime, input.external_session_id);
  if (existing) {
    const patch: Parameters<typeof updateThread>[2] = {
      ...(input.transcript_path && existing.transcript_path !== input.transcript_path
        ? { transcript_path: input.transcript_path }
        : {}),
      ...(input.source_variant && existing.source_variant !== input.source_variant
        ? { source_variant: input.source_variant }
        : {}),
      ...(input.pid !== undefined && existing.pid !== input.pid ? { pid: input.pid } : {}),
      // An explicitly stopped session stays stopped: only a fresh registration
      // by the session's client (or a user action) may revive it, never a
      // delayed scan result.
      ...(input.state &&
      existing.state !== "stopped" &&
      existing.state !== input.state
        ? { state: input.state }
        : {}),
      ...(input.title?.trim() &&
      existing.kind === "external" &&
      existing.name !== input.title.trim()
        ? { name: input.title.trim() }
        : {}),
      ...(resolvedWorkdir && existing.workdir !== resolvedWorkdir
        ? { workdir: resolvedWorkdir }
        : {}),
    };
    if (!existing.project_id && resolvedWorkdir) {
      // Passive discovery only links to already-registered projects.
      const project = findExistingProjectForDir(db, resolvedWorkdir);
      if (project?.id) patch.project_id = project.id;
    }
    const nextLastSeen = input.last_seen_at ?? nowIso();
    const lastSeenAdvances = nextLastSeen > existing.last_seen_at;
    const patchEntries = Object.entries(patch).filter(([, v]) => v !== undefined);
    // Zero-write fast path: when neither metadata nor last_seen_at advanced,
    // leave the row untouched so periodic scans never churn SQLite WAL or
    // scramble `updated_at` recency ordering. Explicit imports always write
    // so they can clear the dismiss tombstone and stamp imported_at.
    if (patchEntries.length === 0 && !lastSeenAdvances && !explicitImport) {
      return existing;
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, val] of patchEntries) {
      sets.push(`${key} = ?`);
      params.push(val);
    }
    if (explicitImport) {
      sets.push("dismissed_at = NULL", "imported_at = COALESCE(imported_at, ?)");
      params.push(nowIso());
    }
    // Transcript activity only ever advances history ordering, atomically:
    // it must not rewind a heartbeat that arrived first, and it never
    // vouches liveness (that is heartbeat_at's job, written by trusted
    // components only).
    if (lastSeenAdvances) {
      sets.push("last_seen_at = MAX(last_seen_at, ?)");
      params.push(nextLastSeen);
    }
    sets.push("updated_at = ?");
    params.push(nowIso(), existing.id);
    db.prepare(`UPDATE agent_threads SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return getThread(db, existing.id) ?? existing;
  }

  const resolvedDir = resolve(input.workdir.trim());
  // Reuse an already-registered project when the cwd maps to one; never invent
  // junk project rows for directories the user never registered.
  const project = findExistingProjectForDir(db, resolvedDir);
  const created = insertThread(db, {
    project_id: project?.id ?? null,
    name: input.title?.trim() || `${input.runtime}-${resolvedDir.split(/[\\/]/).filter(Boolean).pop() || "session"}`,
    kind: "external",
    origin: "observed",
    runtime: input.runtime,
    state: input.state ?? "idle",
    host: LOCAL_HOST,
    workdir: resolvedDir,
    external_session_id: input.external_session_id,
    transcript_path: input.transcript_path ?? null,
    source_variant: input.source_variant ?? null,
    pid: input.pid ?? null,
    last_seen_at: input.last_seen_at ?? nowIso(),
  });
  if (explicitImport) {
    // Fresh row carries no tombstone; only stamp the import provenance once.
    db.prepare(`UPDATE agent_threads SET imported_at = ?, updated_at = ? WHERE id = ?`).run(
      nowIso(),
      nowIso(),
      created.id,
    );
    return getThread(db, created.id) ?? created;
  }
  return created;
}

export function listThreadsByMicaPane(db: DB, paneId: number): AgentThread[] {
  const rows = db
    .prepare(
      `SELECT t.*, p.name AS project_name
       FROM agent_threads t
       LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.mica_pane_id = ?`,
    )
    .all(paneId) as ThreadRow[];
  return hydrateThreads(db, rows);
}

export function listMicaBoundThreads(db: DB): AgentThread[] {
  const rows = db
    .prepare(
      `SELECT t.*, p.name AS project_name
       FROM agent_threads t
       LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.mica_pane_id IS NOT NULL`,
    )
    .all() as ThreadRow[];
  return hydrateThreads(db, rows);
}

export function deleteThreadRow(db: DB, id: string): boolean {
  // Regular transcript tables cascade via FK, but the FTS5 virtual table
  // cannot carry foreign keys — its mirror rows must die in the same
  // transaction or hard deletes leave orphaned searchable text behind.
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM transcript_entries_fts WHERE thread_id = ?`).run(id);
    return db.prepare(`DELETE FROM agent_threads WHERE id = ?`).run(id).changes > 0;
  });
  return tx();
}

/**
 * Non-destructive soft dismiss: hides the session from all list endpoints
 * while keeping the DB row, the on-disk `.jsonl` transcript, and any git
 * worktree fully intact. The `dismissed_at` tombstone also stops the
 * discovery coordinator's passive polls from resurrecting the session, and
 * the archive search (`searchArchivedSessionsPage`) reports it as
 * not-imported so the archive import flow can bring it back at any time.
 */
export function dismissThread(db: DB, id: string): boolean {
  const res = db
    .prepare(
      `UPDATE agent_threads SET dismissed_at = ?, updated_at = ?
       WHERE id = ? AND dismissed_at IS NULL`,
    )
    .run(nowIso(), nowIso(), id);
  if (res.changes === 0) return false;
  publishLiveEvent({
    type: "thread.updated",
    thread_id: id,
    payload: { action: "dismissed" },
  });
  return true;
}

/**
 * Latest delegation row's mode for a thread (null when never delegated). Delta
 * rework can flip a worker between read_only and implement, so only the newest
 * row decides its current writer posture.
 */
export function getLatestDelegationMode(db: DB, threadId: string): string | null {
  const row = db
    .prepare(
      `SELECT mode FROM delegations WHERE thread_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(threadId) as { mode: string } | undefined;
  return row?.mode ?? null;
}

/** True only for delegated workers whose LATEST delegation is strictly read-only. */
export function isReadOnlyDelegatedThread(db: DB, thread: {
  id: string;
  origin?: string | null;
}): boolean {
  return thread.origin === "delegated" && getLatestDelegationMode(db, thread.id) === "read_only";
}

/**
 * Single-writer directory lock: when a managed thread does NOT use its own isolated
 * worktree, strictly refuse launching or activating a second live managed writer
 * targeting the exact same working directory. Read-only delegated workers never
 * hold the write lock — an orchestrator (or another writer) may share their cwd.
 */
export function findConflictingDirectoryWriter(
  db: DB,
  workdir: string,
  opts: { excludeThreadId?: string; liveThreadIds?: ReadonlySet<string> } = {},
): AgentThread | null {
  const targetKey = normalizePathKey(workdir);
  const rows = db
    .prepare(
      `SELECT t.*, p.name AS project_name
       FROM agent_threads t
       LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.kind = 'managed' AND t.state IN ('idle', 'running', 'waiting_approval')`,
    )
    .all() as ThreadRow[];

  for (const row of rows) {
    if (opts.excludeThreadId && row.id === opts.excludeThreadId) continue;
    if (normalizePathKey(row.workdir) !== targetKey) continue;
    // A strictly read-only delegated audit worker cannot corrupt the directory,
    // so it must not block a real writer (the orchestrator) from the same cwd.
    if (row.origin === "delegated" && getLatestDelegationMode(db, row.id) === "read_only") {
      continue;
    }
    // If liveThreadIds is provided, check whether it's actually held live or actively running in DB.
    if (opts.liveThreadIds && !opts.liveThreadIds.has(row.id) && row.state === "idle") {
      continue;
    }
    return toThread(db, row);
  }
  return null;
}

export function assertDirectoryWritable(
  db: DB,
  workdir: string,
  opts: { excludeThreadId?: string; liveThreadIds?: ReadonlySet<string> } = {},
): void {
  const conflict = findConflictingDirectoryWriter(db, workdir, opts);
  if (conflict) {
    throw Object.assign(
      new Error(
        `目录写锁冲突：Agent「${conflict.name}」正在持有目录 ${workdir} 的写入权。同一目录不允许多个 Agent 并发写入，请先停止该 Agent 或勾选「独立 Worktree」隔离工作区。`,
      ),
      { statusCode: 409 },
    );
  }
}

// ---- Runs ----

export function createThreadRun(
  db: DB,
  input: {
    threadId: string;
    prompt: string;
    messageId?: number | null;
    roomId?: number | null;
  },
): ThreadRun {
  const now = nowIso();
  const res = db
    .prepare(
      `INSERT INTO thread_runs (thread_id, message_id, room_id, prompt, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
    )
    .run(input.threadId, input.messageId ?? null, input.roomId ?? null, input.prompt, now, now);
  return getThreadRun(db, Number(res.lastInsertRowid))!;
}

export function getThreadRun(db: DB, runId: number): ThreadRun | null {
  const row = db.prepare(`SELECT * FROM thread_runs WHERE id = ?`).get(runId) as RunRow | undefined;
  return row ? toRun(row) : null;
}

export function listThreadRuns(db: DB, threadId: string, limit = 30): ThreadRun[] {
  const rows = db
    .prepare(`SELECT * FROM thread_runs WHERE thread_id = ? ORDER BY id DESC LIMIT ?`)
    .all(threadId, Math.max(1, Math.min(limit, 200))) as RunRow[];
  return rows.map(toRun);
}

export function claimNextQueuedRun(db: DB, threadId: string): ThreadRun | null {
  return db
    .transaction(() => {
      const inFlight = db
        .prepare(
          `SELECT id FROM thread_runs
           WHERE thread_id = ? AND state IN ('submitting','running','waiting_approval')
           LIMIT 1`,
        )
        .get(threadId);
      if (inFlight) return null;
      const next = db
        .prepare(
          `SELECT * FROM thread_runs
           WHERE thread_id = ? AND state = 'queued'
           ORDER BY id ASC LIMIT 1`,
        )
        .get(threadId) as RunRow | undefined;
      if (!next) return null;
      db.prepare(`UPDATE thread_runs SET state = 'submitting', updated_at = ? WHERE id = ?`).run(
        nowIso(),
        next.id,
      );
      return getThreadRun(db, next.id);
    })
    .immediate();
}

export function updateThreadRun(
  db: DB,
  runId: number,
  patch: Partial<{
    state: ThreadRunState;
    turn_id: string | null;
    final_text: string | null;
    error_code: string | null;
    checkpoint_id: number | null;
  }>,
  fromStates?: ThreadRunState[],
): ThreadRun | null {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    sets.push(`${k} = ?`);
    params.push(v);
  }
  if (sets.length === 0) return getThreadRun(db, runId);
  sets.push("updated_at = ?");
  params.push(nowIso(), runId);
  const stateClause =
    fromStates && fromStates.length > 0
      ? ` AND state IN (${fromStates.map(() => "?").join(",")})`
      : "";
  const res = db
    .prepare(`UPDATE thread_runs SET ${sets.join(", ")} WHERE id = ?${stateClause}`)
    .run(...params, ...(fromStates ?? []));
  if (!res.changes) return null;
  return getThreadRun(db, runId);
}

export function listQueuedRunIds(db: DB, threadId: string): number[] {
  return (
    db
      .prepare(`SELECT id FROM thread_runs WHERE thread_id = ? AND state = 'queued' ORDER BY id ASC`)
      .all(threadId) as Array<{ id: number }>
  ).map((r) => r.id);
}

// ---- Events ----

export function appendThreadEvent(
  db: DB,
  input: {
    threadId: string;
    runId?: number | null;
    type: ThreadEventType;
    payload: Record<string, unknown>;
  },
): ThreadEvent {
  const now = nowIso();
  const res = db
    .prepare(
      `INSERT INTO thread_events (thread_id, run_id, type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(input.threadId, input.runId ?? null, input.type, JSON.stringify(input.payload), now);
  return {
    seq: Number(res.lastInsertRowid),
    thread_id: input.threadId,
    run_id: input.runId ?? null,
    type: input.type,
    payload: input.payload,
    created_at: now,
  };
}

export function listThreadEvents(
  db: DB,
  threadId: string,
  afterSeq = 0,
  limit = 400,
): ThreadEvent[] {
  const rows = db
    .prepare(
      `SELECT * FROM thread_events
       WHERE thread_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    )
    .all(threadId, afterSeq, Math.max(1, Math.min(limit, 1000))) as EventRow[];
  return rows.map(toEvent);
}

// ---- Approvals ----

export function recordThreadApproval(
  db: DB,
  input: {
    threadId: string;
    runId: number;
    rpcRequestId: string;
    kind: ManagedApprovalKind;
    payload: Record<string, unknown>;
    state?: ApprovalState;
    decision?: ApprovalDecision | null;
    response?: Record<string, unknown> | null;
  },
): ThreadApproval {
  const now = nowIso();
  const state = input.state ?? "pending";
  const resolvedAt = state === "pending" ? null : now;
  const res = db
    .prepare(
      `INSERT INTO thread_approvals
       (thread_id, run_id, rpc_request_id, kind, payload_json, state, decision, response_json, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.threadId,
      input.runId,
      input.rpcRequestId,
      input.kind,
      JSON.stringify(input.payload),
      state,
      input.decision ?? null,
      input.response ? JSON.stringify(input.response) : null,
      now,
      resolvedAt,
    );
  return getThreadApproval(db, Number(res.lastInsertRowid))!;
}

export function getThreadApproval(db: DB, id: number): ThreadApproval | null {
  const row = db
    .prepare(
      `SELECT a.*, t.name AS thread_name, t.runtime AS runtime, t.project_id AS project_id, r.room_id AS room_id
       FROM thread_approvals a
       LEFT JOIN agent_threads t ON t.id = a.thread_id
       LEFT JOIN thread_runs r ON r.id = a.run_id
       WHERE a.id = ?`,
    )
    .get(id) as ApprovalRow | undefined;
  return row ? toApproval(row) : null;
}

export function listPendingThreadApprovals(
  db: DB,
  opts: { threadId?: string; roomId?: number } = {},
): ThreadApproval[] {
  const clauses = ["a.state = 'pending'"];
  const params: unknown[] = [];
  if (opts.threadId) {
    clauses.push("a.thread_id = ?");
    params.push(opts.threadId);
  }
  if (opts.roomId !== undefined) {
    clauses.push("r.room_id = ?");
    params.push(opts.roomId);
  }
  const rows = db
    .prepare(
      `SELECT a.*, t.name AS thread_name, t.runtime AS runtime, t.project_id AS project_id, r.room_id AS room_id
       FROM thread_approvals a
       LEFT JOIN agent_threads t ON t.id = a.thread_id
       LEFT JOIN thread_runs r ON r.id = a.run_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY a.id ASC`,
    )
    .all(...params) as ApprovalRow[];
  return rows.map(toApproval);
}

export function resolveThreadApprovalRow(
  db: DB,
  input: { approvalId: number; decision: ApprovalDecision; extra?: ApprovalResponseExtra },
): { ok: true; row: ThreadApproval } | { ok: false; status: number; reason: string } {
  const existing = getThreadApproval(db, input.approvalId);
  if (!existing) return { ok: false, status: 404, reason: "approval not found" };
  if (existing.state !== "pending") {
    return { ok: false, status: 409, reason: `approval already ${existing.state}` };
  }
  const responseObj = {
    decision: input.decision,
    ...(input.extra?.optionId ? { optionId: input.extra.optionId } : {}),
    ...(input.extra?.answers ? { answers: input.extra.answers } : {}),
  };
  const res = db
    .prepare(
      `UPDATE thread_approvals
       SET state = 'resolved', decision = ?, response_json = ?, resolved_at = ?
       WHERE id = ? AND state = 'pending'`,
    )
    .run(input.decision, JSON.stringify(responseObj), nowIso(), input.approvalId);
  if (!res.changes) return { ok: false, status: 409, reason: "approval already resolved" };
  return { ok: true, row: getThreadApproval(db, input.approvalId)! };
}

export function expireThreadApprovals(db: DB, threadId: string): number {
  const res = db
    .prepare(
      `UPDATE thread_approvals SET state = 'expired', resolved_at = ?
       WHERE thread_id = ? AND state = 'pending'`,
    )
    .run(nowIso(), threadId);
  return res.changes;
}

// ---- Checkpoints ----

export function recordThreadCheckpoint(
  db: DB,
  input: {
    threadId: string;
    runId: number | null;
    refName: string;
    treeSha: string;
    commitSha: string;
    summary?: string | null;
  },
): ThreadCheckpoint {
  const res = db
    .prepare(
      `INSERT INTO thread_checkpoints (thread_id, run_id, ref_name, tree_sha, commit_sha, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.threadId,
      input.runId,
      input.refName,
      input.treeSha,
      input.commitSha,
      input.summary ?? null,
      nowIso(),
    );
  return getThreadCheckpoint(db, Number(res.lastInsertRowid))!;
}

/** Record the runtime's user-message id for a checkpoint once its turn has been submitted. */
export function setThreadCheckpointProviderMessage(
  db: DB,
  checkpointId: number,
  providerMessageId: string,
): ThreadCheckpoint | null {
  const res = db
    .prepare(`UPDATE thread_checkpoints SET provider_message_id = ? WHERE id = ?`)
    .run(providerMessageId, checkpointId);
  return res.changes ? getThreadCheckpoint(db, checkpointId) : null;
}

/** Latest checkpoint of a thread opened by a given runtime user message. */
export function findThreadCheckpointByProviderMessage(
  db: DB,
  threadId: string,
  providerMessageId: string,
): ThreadCheckpoint | null {
  const row = db
    .prepare(
      `SELECT * FROM thread_checkpoints
       WHERE thread_id = ? AND provider_message_id = ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(threadId, providerMessageId) as CheckpointRow | undefined;
  return row ? toCheckpoint(row) : null;
}

export function getThreadCheckpoint(db: DB, id: number): ThreadCheckpoint | null {
  const row = db.prepare(`SELECT * FROM thread_checkpoints WHERE id = ?`).get(id) as
    | CheckpointRow
    | undefined;
  return row ? toCheckpoint(row) : null;
}

export function listThreadCheckpoints(db: DB, threadId: string, limit = 50): ThreadCheckpoint[] {
  const rows = db
    .prepare(`SELECT * FROM thread_checkpoints WHERE thread_id = ? ORDER BY id DESC LIMIT ?`)
    .all(threadId, Math.max(1, Math.min(limit, 200))) as CheckpointRow[];
  return rows.map(toCheckpoint);
}

// ---- Delegations (orchestrator -> worker task records) ----

export interface DelegationRow {
  id: number;
  thread_id: string;
  run_id: number | null;
  parent_thread_id: string;
  runtime: string;
  cwd: string;
  mode: string;
  approval_mode: string;
  use_worktree: number;
  brief: string;
  baseline_fingerprint: string | null;
  baseline_files: string | null;
  status: string;
  read_only_violation: number | null;
  unexpected_files: string | null;
  message_id: number | null;
  created_at: string;
  finished_at: string | null;
}

export function insertDelegation(
  db: DB,
  input: {
    thread_id: string;
    run_id: number | null;
    parent_thread_id: string;
    runtime: string;
    cwd: string;
    mode: string;
    approval_mode: string;
    use_worktree: boolean;
    brief: string;
    baseline_fingerprint?: string | null;
    baseline_files?: string | null;
    status?: string;
    message_id?: number | null;
  },
): DelegationRow {
  const now = nowIso();
  const res = db
    .prepare(
      `INSERT INTO delegations (
         thread_id, run_id, parent_thread_id, runtime, cwd, mode, approval_mode, use_worktree,
         brief, baseline_fingerprint, baseline_files, status, message_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.thread_id,
      input.run_id,
      input.parent_thread_id,
      input.runtime,
      input.cwd,
      input.mode,
      input.approval_mode,
      input.use_worktree ? 1 : 0,
      input.brief,
      input.baseline_fingerprint ?? null,
      input.baseline_files ?? null,
      input.status ?? "queued",
      input.message_id ?? null,
      now,
    );
  return getDelegationRow(db, Number(res.lastInsertRowid))!;
}

export function getDelegationRow(db: DB, id: number): DelegationRow | null {
  return (db.prepare(`SELECT * FROM delegations WHERE id = ?`).get(id) as DelegationRow | undefined) ?? null;
}

export function getDelegationByRun(
  db: DB,
  threadId: string,
  runId: number,
): DelegationRow | null {
  const byRun = db
    .prepare(`SELECT * FROM delegations WHERE thread_id = ? AND run_id = ? ORDER BY id DESC LIMIT 1`)
    .get(threadId, runId) as DelegationRow | undefined;
  if (byRun) return byRun;
  return getLatestDelegationForThread(db, threadId);
}

export function getLatestDelegationForThread(db: DB, threadId: string): DelegationRow | null {
  return (db
    .prepare(`SELECT * FROM delegations WHERE thread_id = ? ORDER BY id DESC LIMIT 1`)
    .get(threadId) as DelegationRow | undefined) ?? null;
}

export function updateDelegationRow(
  db: DB,
  id: number,
  patch: Partial<{
    run_id: number | null;
    status: string;
    read_only_violation: boolean;
    unexpected_files: string[];
    finished_at: string | null;
  }>,
): DelegationRow | null {
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (col: string, val: unknown) => {
    sets.push(`${col} = ?`);
    params.push(val);
  };
  if (patch.run_id !== undefined) add("run_id", patch.run_id);
  if (patch.status !== undefined) add("status", patch.status);
  if (patch.read_only_violation !== undefined) add("read_only_violation", patch.read_only_violation ? 1 : 0);
  if (patch.unexpected_files !== undefined)
    add("unexpected_files", JSON.stringify(patch.unexpected_files));
  if (patch.finished_at !== undefined) add("finished_at", patch.finished_at);
  if (sets.length === 0) return getDelegationRow(db, id);
  params.push(id);
  db.prepare(`UPDATE delegations SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  return getDelegationRow(db, id);
}

/**
 * Safely garbage-collect stale (>24h inactive) disconnected external MCP/hook
 * ghost shells that cannot be resumed in any CLI (no transcript_path and zero
 * events, runs, messages, approvals, context entries, or room memberships),
 * plus orphan non-Git auto-registered projects left with zero references.
 * Never touches real Git projects, managed threads, live/recent sessions, or
 * any session carrying real history.
 */
export function pruneStaleEmptyExternalShells(
  db: DB,
  olderThanMs = 24 * 3600 * 1000,
): { prunedThreads: number; prunedProjects: number } {
  const cutoffIso = new Date(Date.now() - Math.max(0, olderThanMs)).toISOString();
  const tx = db.transaction(() => {
    // Resolve doomed ids inside the transaction first so the FTS mirror rows
    // can be dropped with the thread (the FTS5 table cannot FK-cascade, and a
    // thread indexed before its transcript_path was cleared still owns rows).
    const shellIds = (
      db
        .prepare(
          `SELECT id FROM agent_threads
           WHERE kind = 'external'
             AND (transcript_path IS NULL OR transcript_path = '')
             AND (heartbeat_at IS NULL OR heartbeat_at < ?)
             AND last_seen_at < ?
             AND state NOT IN ('running', 'waiting_approval')
             AND NOT EXISTS (SELECT 1 FROM thread_events e WHERE e.thread_id = agent_threads.id)
             AND NOT EXISTS (SELECT 1 FROM thread_runs r WHERE r.thread_id = agent_threads.id)
             AND NOT EXISTS (SELECT 1 FROM thread_approvals a WHERE a.thread_id = agent_threads.id)
             AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.from_thread = agent_threads.id OR m.to_thread = agent_threads.id)
             AND NOT EXISTS (SELECT 1 FROM context_entries c WHERE c.thread_id = agent_threads.id)
             AND NOT EXISTS (SELECT 1 FROM room_members rm WHERE rm.thread_id = agent_threads.id)`,
        )
        .all(cutoffIso, cutoffIso) as Array<{ id: string }>
    ).map((r) => r.id);

    let prunedThreads = 0;
    const delFts = db.prepare(`DELETE FROM transcript_entries_fts WHERE thread_id = ?`);
    const delThread = db.prepare(`DELETE FROM agent_threads WHERE id = ?`);
    for (const id of shellIds) {
      delFts.run(id);
      prunedThreads += delThread.run(id).changes;
    }

    // The project's plugin enable/trust slots die with it; leaving orphaned
    // rows would resurrect stale state for a future project reusing the id.
    db.prepare(
      `DELETE FROM plugin_states
       WHERE scope = 'project'
         AND project_id IN (
           SELECT id FROM projects
           WHERE is_git_repo = 0
             AND NOT EXISTS (SELECT 1 FROM agent_threads t WHERE t.project_id = projects.id)
             AND NOT EXISTS (SELECT 1 FROM rooms r WHERE r.project_id = projects.id)
             AND NOT EXISTS (SELECT 1 FROM context_entries c WHERE c.project_id = projects.id)
             AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.project_id = projects.id)
         )`,
    ).run();
    const delProjects = db
      .prepare(
        `DELETE FROM projects
         WHERE is_git_repo = 0
           AND NOT EXISTS (SELECT 1 FROM agent_threads t WHERE t.project_id = projects.id)
           AND NOT EXISTS (SELECT 1 FROM rooms r WHERE r.project_id = projects.id)
           AND NOT EXISTS (SELECT 1 FROM context_entries c WHERE c.project_id = projects.id)
           AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.project_id = projects.id)`,
      )
      .run();

    return {
      prunedThreads,
      prunedProjects: delProjects.changes,
    };
  });
  const result = tx();
  if (result.prunedProjects > 0) {
    invalidateProjectCache(db);
  }
  return result;
}
