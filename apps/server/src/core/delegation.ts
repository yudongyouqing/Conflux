import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type {
  ApprovalMode,
  DelegationMode,
  DelegationResult,
  DelegationStatus,
  Message,
  RuntimeId,
  ThreadRun,
} from "@conflux/shared";
import { nowIso, type DB } from "./db.js";
import { isRelativeEscape } from "./path-confine.js";
import { getGitDiff, getGitStatus, isGitRepo } from "./git-worktree.js";
import { publishLiveEvent } from "./event-bus.js";
import { logger } from "../log.js";
import type { ThreadManager } from "./threads/executor.js";
import {
  assertDirectoryWritable,
  expireThreadApprovals,
  getDelegationByRun,
  getDelegationRow,
  getLatestDelegationForThread,
  getThread,
  getThreadRun,
  insertDelegation,
  isValidRuntime,
  listPendingThreadApprovals,
  listThreadRuns,
  updateDelegationRow,
  updateThreadRun,
  type DelegationRow,
} from "./threads/store.js";

/** Hard cap on synchronous wait inside `delegate_task` (5 minutes). */
export const MAX_DELEGATION_WAIT_SECONDS = 300;
/** Unified diff payload cap returned by `get_delegation_result`. */
export const MAX_DELEGATION_DIFF_CHARS = 64 * 1024;
/**
 * Hard cap on delegation recursion depth (audit F7-03). A user/root thread
 * sits at depth 0, its delegated workers at depth 1, and one nested level of
 * sub-workers at depth 2 (lead worker -> specialist). Deeper attempts are
 * refused with 429 BEFORE any worker process, worktree, or delegation row is
 * created: `use_worktree` bypasses the single-writer directory lock, so an
 * uncapped worker whose brief tells it to delegate could otherwise fan out
 * unbounded processes and LLM token spend.
 */
export const MAX_DELEGATION_DEPTH = 2;
/** Graph message question cap (the full guarded prompt lives in the run). */
const BRIEF_MESSAGE_CAP = 4000;
/** Baseline marker for a path that was already deleted before the audit. */
const DELETED_MARKER = "<deleted>";

export interface DelegateTaskInput {
  runtime: RuntimeId;
  cwd: string;
  brief: string;
  mode?: DelegationMode;
  use_worktree?: boolean;
  approval_mode?: ApprovalMode;
  /** Reuse an existing delegated worker thread for a delta rework turn. */
  thread_id?: string;
  name?: string;
  model?: string | null;
  wait_seconds?: number;
}

export interface DelegateTaskImmediateResult {
  thread_id: string;
  run_id: number | null;
  status: DelegationStatus;
  worktree_path: string | null;
  worktree_branch: string | null;
  mode: DelegationMode;
  approval_mode: ApprovalMode;
  message_id: number | null;
}

export interface DelegateTaskWaitResult extends DelegationResult {
  message_id: number | null;
  timed_out: boolean;
}

function dirLeaf(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  return basename(cleaned) || "workspace";
}

function toPosixRel(root: string, target: string): string {
  return relative(resolve(root), resolve(target)).replace(/\\/g, "/");
}

function hashFileBytes(fullPath: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(fullPath)).digest("hex");
  } catch {
    return null;
  }
}

interface BaselineSnapshot {
  kind: "git" | "fs";
  files: Record<string, string>;
}

/**
 * Capture a working-tree baseline so read-only audits can distinguish worker
 * mutations from pre-existing dirt:
 *  - Git repos: `git status --porcelain` + SHA-256 of each already-dirty file
 *    (a pre-existing dirty file whose bytes stay identical is NOT a violation).
 *  - Plain directories: recursive mtime+size manifest skipping `.git` /
 *    `node_modules`.
 */
async function captureBaseline(cwd: string): Promise<{ snapshot: BaselineSnapshot; fingerprint: string }> {
  if (await isGitRepo(cwd)) {
    const files: Record<string, string> = {};
    for (const f of (await getGitStatus(cwd)).files) {
      files[f.path] = hashFileBytes(resolve(cwd, f.path)) ?? DELETED_MARKER;
    }
    const snapshot: BaselineSnapshot = { kind: "git", files };
    return { snapshot, fingerprint: fingerprintOf(snapshot) };
  }
  const files: Record<string, string> = {};
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === ".git" || name === "node_modules") continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full, depth + 1);
      else if (st.isFile()) {
        const rel = toPosixRel(cwd, full);
        if (!rel || isRelativeEscape(rel)) continue;
        files[rel] = `${Math.trunc(st.mtimeMs)}:${st.size}`;
      }
    }
  };
  walk(cwd, 0);
  const snapshot: BaselineSnapshot = { kind: "fs", files };
  return { snapshot, fingerprint: fingerprintOf(snapshot) };
}

function fingerprintOf(snapshot: BaselineSnapshot): string {
  const serialized = Object.keys(snapshot.files)
    .sort()
    .map((k) => `${k}\u0000${snapshot.files[k]}`)
    .join("\u0001");
  return createHash("sha256").update(`${snapshot.kind}\u0002${serialized}`).digest("hex");
}

function parseBaseline(row: DelegationRow): BaselineSnapshot | null {
  if (!row.baseline_files) return null;
  try {
    const parsed = JSON.parse(row.baseline_files) as BaselineSnapshot;
    if (parsed && (parsed.kind === "git" || parsed.kind === "fs") && typeof parsed.files === "object") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Diff the current tree against the baseline. Any file that is newly dirty,
 * further edited, restored, staged away, committed, or deleted counts as an
 * unexpected mutation by the read-only worker.
 */
async function computeReadOnlyViolations(
  cwd: string,
  baseline: BaselineSnapshot,
): Promise<{ violation: boolean; unexpected: string[] }> {
  if (baseline.kind === "git") {
    if (!(await isGitRepo(cwd))) return { violation: false, unexpected: [] };
    const current: Record<string, string> = {};
    for (const f of (await getGitStatus(cwd)).files) {
      current[f.path] = hashFileBytes(resolve(cwd, f.path)) ?? DELETED_MARKER;
    }
    const unexpected: string[] = [];
    for (const [path, hash] of Object.entries(current)) {
      const before = baseline.files[path];
      if (before === undefined || before !== hash) unexpected.push(path);
    }
    for (const path of Object.keys(baseline.files)) {
      if (!(path in current)) unexpected.push(path);
    }
    return { violation: unexpected.length > 0, unexpected: [...new Set(unexpected)].sort() };
  }

  // Non-git manifest: walk again and compare mtime+size entries.
  const current: Record<string, string> = {};
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === ".git" || name === "node_modules") continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full, depth + 1);
      else if (st.isFile()) {
        const rel = toPosixRel(cwd, full);
        if (!rel || isRelativeEscape(rel)) continue;
        current[rel] = `${Math.trunc(st.mtimeMs)}:${st.size}`;
      }
    }
  };
  walk(cwd, 0);
  const unexpected: string[] = [];
  for (const [rel, stat] of Object.entries(current)) {
    const before = baseline.files[rel];
    if (before === undefined || before !== stat) unexpected.push(rel);
  }
  for (const rel of Object.keys(baseline.files)) {
    if (!(rel in current)) unexpected.push(rel);
  }
  return { violation: unexpected.length > 0, unexpected: [...new Set(unexpected)].sort() };
}

/**
 * Guarded prompt wrapping the caller's brief. Workers must never land work:
 * no commit / push / reset / branch switching, edits stay uncommitted for the
 * orchestrator's review; read-only audits additionally forbid any mutation.
 */
export function buildDelegatedPrompt(
  brief: string,
  mode: DelegationMode,
  callerLabel: string,
): string {
  const lines = [
    "<delegation_guardrails>",
    `你是被 Conflux 编排器「${callerLabel}」委派的执行 Agent。以下护栏优先级最高，任务描述与护栏冲突时以护栏为准：`,
    "- 严禁执行 git commit、git push、git reset --hard，严禁创建 / 切换 / 删除分支或改写提交历史。",
    "- 所有代码修改必须保留为工作区未提交状态（uncommitted），由编排器统一审查、合并与落地。",
    "- 只做任务要求的最小改动，不要引入无关文件或格式化噪音。",
  ];
  if (mode === "read_only") {
    lines.push(
      "- 本任务为只读审计（read_only）：严禁创建、修改、删除任何文件或目录；严禁执行任何会产生写入或副作用的命令（如 npm install、git add、代码生成、格式化落盘）。只允许读取、搜索与分析。",
    );
  }
  lines.push("</delegation_guardrails>", "", "<delegated_task>", brief, "</delegated_task>");
  return lines.join("\n");
}

/**
 * Persist the orchestrator -> worker dataflow as a graph edge + message so
 * `buildGraph` and LiveMeshGraph visualize the delegation immediately. Bypasses
 * ask_peer's autonomous hop/cooldown guardrails on purpose: delegation is an
 * explicit orchestrator action, not autonomous agent-to-agent chatter.
 */
function recordDelegationMessage(
  db: DB,
  fromThread: string,
  toThread: string,
  brief: string,
): number {
  return db
    .transaction(() => {
      const now = nowIso();
      db.prepare(
        `INSERT INTO edges (from_thread, to_thread, weight, last_interact_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(from_thread, to_thread)
         DO UPDATE SET weight = weight + 1, last_interact_at = excluded.last_interact_at`,
      ).run(fromThread, toThread, now);
      const edgeRow = db
        .prepare(`SELECT rowid AS id FROM edges WHERE from_thread = ? AND to_thread = ?`)
        .get(fromThread, toThread) as { id: number };
      const question = brief.length > BRIEF_MESSAGE_CAP ? `${brief.slice(0, BRIEF_MESSAGE_CAP)}…` : brief;
      const res = db
        .prepare(
          `INSERT INTO messages (edge_id, from_thread, to_thread, question, status, trace_id, hop_count, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?, 0, ?)`,
        )
        .run(edgeRow.id, fromThread, toThread, question, `tr_del_${Date.now().toString(36)}`, now);
      const msgId = Number(res.lastInsertRowid);
      db.prepare(`UPDATE edges SET last_message_id = ? WHERE rowid = ?`).run(msgId, edgeRow.id);
      return msgId;
    })
    .immediate();
}

function readMessage(db: DB, id: number): Message | null {
  const row = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id) as
    | {
        id: number;
        status: string;
        reply: string | null;
      }
    | undefined;
  return row ? ({ id: row.id, status: row.status, reply: row.reply } as Message) : null;
}

function terminalizeDelegationMessage(
  db: DB,
  messageId: number | null,
  status: DelegationStatus,
  finalMessage: string | null,
  errorCode: string | null,
): void {
  if (messageId === null) return;
  const reply =
    status === "completed"
      ? finalMessage?.trim() || "（委派任务完成，无文本输出）"
      : status === "failed"
        ? `委派任务失败：${errorCode ?? "unknown error"}`
        : "委派任务已由编排器取消";
  const msgStatus = status === "cancelled" ? "cancelled" : "replied";
  const res = db
    .prepare(
      `UPDATE messages SET reply = ?, status = ?, replied_at = ?
       WHERE id = ? AND status IN ('pending', 'seen', 'awaiting_approval')`,
    )
    .run(reply, msgStatus, nowIso(), messageId);
  if (res.changes > 0) {
    publishLiveEvent({
      type: "peer.message",
      thread_id: null,
      payload: {
        phase: msgStatus,
        message: { id: messageId, status: msgStatus, reply },
        delegation: true,
      },
    });
  }
}

function isTerminalDelegationStatus(status: DelegationStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function deriveDelegationStatus(
  run: ThreadRun | null,
  pendingApprovals: number,
  row: DelegationRow | null,
): DelegationStatus {
  const runState = run?.state ?? null;
  if (row?.status === "cancelled" && runState !== "completed") return "cancelled";
  if (runState === "completed") return "completed";
  if (runState === "interrupted") return "cancelled";
  if (runState === "failed" || runState === "unknown") return "failed";
  if (
    (runState === "waiting_approval" || runState === "running" || runState === "submitting") &&
    pendingApprovals > 0
  ) {
    return "waiting_approval";
  }
  if (runState === "running" || runState === "submitting") return "running";
  return "queued";
}

function extractFinalMessage(db: DB, run: ThreadRun | null): string | null {
  if (run?.final_text?.trim()) return run.final_text;
  if (!run) return null;
  const rows = db
    .prepare(
      `SELECT payload_json FROM thread_events WHERE run_id = ? AND type = 'text' ORDER BY seq ASC`,
    )
    .all(run.id) as Array<{ payload_json: string }>;
  const texts: string[] = [];
  for (const r of rows) {
    try {
      const payload = JSON.parse(r.payload_json) as { text?: unknown };
      if (typeof payload?.text === "string" && payload.text.trim()) texts.push(payload.text);
    } catch {
      // skip malformed payloads
    }
  }
  return texts.length > 0 ? texts.join("\n\n") : null;
}

async function collectWorktreeSummary(
  workdir: string,
  includeDiff: boolean,
): Promise<{
  touched_files: string[];
  diff_stat: string | null;
  diff: string | null;
  diff_truncated: boolean;
}> {
  const status = await getGitStatus(workdir);
  if (!status.is_git_repo) {
    return { touched_files: [], diff_stat: null, diff: null, diff_truncated: false };
  }
  const touched = status.files.map((f) => f.path);
  let additions = 0;
  let deletions = 0;
  for (const f of status.files) {
    additions += f.additions ?? 0;
    deletions += f.deletions ?? 0;
  }
  const diffStat =
    touched.length > 0 ? `${touched.length} files changed, +${additions} -${deletions}` : null;
  if (!includeDiff) {
    return { touched_files: touched, diff_stat: diffStat, diff: null, diff_truncated: false };
  }
  const raw = await getGitDiff(workdir);
  const truncated = raw.truncated || raw.diff.length > MAX_DELEGATION_DIFF_CHARS;
  return {
    touched_files: touched,
    diff_stat: diffStat,
    diff: raw.diff.slice(0, MAX_DELEGATION_DIFF_CHARS),
    diff_truncated: truncated,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Delegation depth of `threadId` (0 = user/root thread). Follows delegation
 * edges only, and the `delegations` ledger is authoritative: its parent link
 * carries no FK and survives parent-row deletion, while `agent_threads`
 * parent links count only when `origin === "delegated"` — fork / handoff
 * lineage (origin stays "managed") is user-driven and must not consume
 * delegation depth. Unresolvable lineage never lowers depth: a delegated
 * worker whose parent link is gone (parent row deleted with the ledger
 * cascade, or a remote-federation worker that never had a local parent)
 * still counts as at least depth 1, and a dangling ancestor mid-walk counts
 * one conservative extra hop, so deleting rows can never reset a chain toward
 * 0. The walk is bounded by the cap itself and a visited set; cyclic /
 * malformed lineage reports over-cap.
 */
export function getDelegationDepth(db: DB, threadId: string): number {
  const threadStmt = db.prepare(
    `SELECT parent_thread_id, origin FROM agent_threads WHERE id = ?`,
  );
  const visited = new Set<string>();
  let depth = 0;
  let current: string | null = threadId;
  while (current !== null && depth <= MAX_DELEGATION_DEPTH) {
    if (visited.has(current)) {
      // Cyclic lineage cannot prove a bounded depth: refuse conservatively.
      return MAX_DELEGATION_DEPTH + 1;
    }
    visited.add(current);
    const thread = threadStmt.get(current) as
      | { parent_thread_id: string | null; origin: string | null }
      | undefined;
    const ledger = getLatestDelegationForThread(db, current);
    const parent =
      ledger?.parent_thread_id ??
      (thread?.origin === "delegated" ? thread.parent_thread_id : null);
    if (parent === null) {
      if (thread?.origin === "delegated") {
        // Delegated worker with no resolvable parent link — still one hop deep.
        depth += 1;
      } else if (thread === undefined && current !== threadId) {
        // Dangling ancestor: its row is gone, so whether it was itself a
        // delegated worker is unknowable — count that hop conservatively so a
        // deleted parent can never silently lower the measured depth.
        depth += 1;
      }
      break;
    }
    depth += 1;
    current = parent;
  }
  return depth;
}

/**
 * Refuse (429) delegation from a thread already at the depth cap. Used by the
 * local `delegateTask` path and by the MCP layer (against the connection's
 * original identity); remote-node dispatch additionally uses the stricter
 * root-only `assertRemoteDelegationAllowed`.
 */
export function assertDelegationDepthAllowed(db: DB, threadId: string): void {
  const depth = getDelegationDepth(db, threadId);
  if (depth < MAX_DELEGATION_DEPTH) return;
  const label = getThread(db, threadId)?.name ?? threadId.slice(0, 8);
  throw Object.assign(
    new Error(
      `委派深度已达上限（最多嵌套 ${MAX_DELEGATION_DEPTH} 层）：会话「${label}」已是第 ${depth} 层委派 Worker，不能再继续向下委派`,
    ),
    { statusCode: 429 },
  );
}

/**
 * Cross-node dispatch is root-only (F7-03). Delegation depth cannot propagate
 * across federation nodes — the peer holds no ledger for this machine's
 * chain, so a remote-dispatched worker lands there as a fresh depth-1 orphan.
 * Allowing already-delegated workers to dispatch remotely would therefore
 * permit unbounded ping-pong fan-out across two peers; a remote worker may
 * still nest locally up to MAX_DELEGATION_DEPTH on its own node.
 */
export function assertRemoteDelegationAllowed(db: DB, threadId: string): void {
  const depth = getDelegationDepth(db, threadId);
  if (depth === 0) return;
  const label = getThread(db, threadId)?.name ?? threadId.slice(0, 8);
  throw Object.assign(
    new Error(
      `远程委派仅允许根编排会话发起：会话「${label}」已是第 ${depth} 层委派 Worker，不能再跨节点继续委派`,
    ),
    { statusCode: 429 },
  );
}

/**
 * Delegate a bounded task to a managed worker thread (optionally reusing an
 * existing delegated worker for delta rework). Creates the child thread, wraps
 * the brief in delegation guardrails, records the graph dataflow, and
 * optionally waits synchronously for a settled outcome.
 */
export async function delegateTask(
  db: DB,
  manager: ThreadManager,
  callerThreadId: string,
  input: DelegateTaskInput,
): Promise<DelegateTaskImmediateResult | DelegateTaskWaitResult> {
  if (!isValidRuntime(input.runtime)) {
    throw Object.assign(new Error(`unsupported runtime: ${input.runtime}`), { statusCode: 400 });
  }
  const brief = input.brief?.trim();
  if (!brief) {
    throw Object.assign(new Error("brief is required"), { statusCode: 400 });
  }
  const cwd = resolve(input.cwd?.trim() || "");
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw Object.assign(new Error(`工作目录不存在或不是目录：${cwd}`), { statusCode: 400 });
  }
  // F7-03: refuse recursion before ANY side effect (worker spawn, worktree,
  // delegation row, graph edge) once the caller already sits at the depth cap.
  assertDelegationDepthAllowed(db, callerThreadId);
  const mode: DelegationMode = input.mode === "read_only" ? "read_only" : "implement";
  const useWorktree = input.use_worktree === true;
  const caller = getThread(db, callerThreadId);
  const approvalMode: ApprovalMode =
    input.approval_mode === "auto" || input.approval_mode === "ask"
      ? input.approval_mode
      : caller?.approval_mode ?? "ask";
  const callerLabel = caller?.name ?? callerThreadId.slice(0, 8);
  const guardedPrompt = buildDelegatedPrompt(brief, mode, callerLabel);

  let threadId: string;
  let isFreshWorker = false;
  let baselineFingerprint: string | null = null;
  let baselineFilesJson: string | null = null;

  if (input.thread_id?.trim()) {
    // Delta rework on an existing worker thread.
    threadId = input.thread_id.trim();
    const thread = getThread(db, threadId);
    if (!thread) {
      throw Object.assign(new Error(`thread not found: ${threadId}`), { statusCode: 404 });
    }
    const existingRow = getLatestDelegationForThread(db, threadId);
    if (existingRow && existingRow.parent_thread_id !== callerThreadId) {
      throw Object.assign(
        new Error("该线程属于其他编排器的委派流程，不能跨编排器复用"),
        { statusCode: 403 },
      );
    }
    if (!existingRow && thread.origin !== "delegated") {
      // F7-N8: without a delegation ledger row the target must at least be a
      // delegated worker — otherwise an orchestrator could hijack an
      // unrelated user primary thread by injecting a guarded prompt into it.
      throw Object.assign(new Error("增量返工只能复用 delegate_task 创建的委派 Worker 线程"), {
        statusCode: 400,
      });
    }
    // Switching a direct-mode worker (e.g. a prior read_only audit) into
    // `implement` mode must enforce the single-writer directory lock BEFORE
    // resuming or enqueuing work, so two live writers can never share cwd.
    if (mode === "implement" && !thread.worktree_path) {
      assertDirectoryWritable(db, thread.workdir, {
        excludeThreadId: thread.id,
        liveThreadIds: manager.getLiveThreadIds(),
      });
    }
    if (input.approval_mode) {
      manager.setApprovalMode(threadId, approvalMode);
    }
    if (!manager.isLive(threadId)) {
      await manager.resumeThread(threadId);
    }
    if (mode === "read_only") {
      const baseline = await captureBaseline(thread.workdir);
      baselineFingerprint = baseline.fingerprint;
      baselineFilesJson = JSON.stringify(baseline.snapshot);
    }
  } else {
    // Fresh delegated worker. Read-only workers may share the caller's cwd;
    // implement workers either take the single-writer lock or an isolated worktree.
    const created = await manager.createAndStartThread({
      runtime: input.runtime,
      workdir: cwd,
      name: input.name?.trim() || `[委派] ${input.runtime}-${dirLeaf(cwd)}`,
      model: input.model ?? null,
      approval_mode: approvalMode,
      use_worktree: useWorktree,
      parent_thread_id: callerThreadId,
      origin: "delegated",
      read_only: mode === "read_only",
    });
    threadId = created.id;
    isFreshWorker = true;
    if (mode === "read_only") {
      // Baseline AFTER worktree materialization but BEFORE the audit run
      // starts, so the snapshot matches the directory the worker will read.
      const baseline = await captureBaseline(created.workdir);
      baselineFingerprint = baseline.fingerprint;
      baselineFilesJson = JSON.stringify(baseline.snapshot);
    }
  }

  const worker = getThread(db, threadId)!;
  const messageId = recordDelegationMessage(db, callerThreadId, threadId, brief);
  publishLiveEvent({
    type: "peer.message",
    project_id: worker.project_id,
    thread_id: threadId,
    payload: { phase: "delegated", message: readMessage(db, messageId), mode, runtime: input.runtime },
  });

  let runId: number | null;
  try {
    const { run } = await manager.enqueuePrompt(threadId, {
      prompt: guardedPrompt,
      messageId,
      senderLabel: callerLabel,
    });
    runId = run?.id ?? null;
  } catch (err) {
    // Never strand a pending graph edge: the worker cannot answer this turn.
    terminalizeDelegationMessage(db, messageId, "cancelled", null, null);
    if (isFreshWorker) {
      try {
        await manager.stopThread(threadId);
      } catch {
        // worker already gone
      }
    }
    throw err;
  }

  const delegationRow = insertDelegation(db, {
    thread_id: threadId,
    run_id: runId,
    parent_thread_id: callerThreadId,
    runtime: input.runtime,
    cwd,
    mode,
    approval_mode: approvalMode,
    use_worktree: useWorktree,
    brief,
    baseline_fingerprint: baselineFingerprint,
    baseline_files: baselineFilesJson,
    status: "queued",
    message_id: messageId,
  });

  const waitSeconds = Math.max(0, Math.min(input.wait_seconds ?? 0, MAX_DELEGATION_WAIT_SECONDS));
  const immediate: DelegateTaskImmediateResult = {
    thread_id: threadId,
    run_id: runId,
    status: "queued",
    worktree_path: worker.worktree_path,
    worktree_branch: worker.worktree_branch,
    mode,
    approval_mode: approvalMode,
    message_id: messageId,
  };
  if (waitSeconds <= 0) {
    return immediate;
  }

  const deadline = Date.now() + waitSeconds * 1000;
  let settled = false;
  for (;;) {
    const runRow = runId !== null ? getThreadRun(db, runId) : null;
    const latestRow = getDelegationRow(db, delegationRow.id) ?? delegationRow;
    const pending = listPendingThreadApprovals(db, { threadId }).length;
    const status = deriveDelegationStatus(runRow, pending, latestRow);
    if (isTerminalDelegationStatus(status) || status === "waiting_approval") {
      settled = true;
      break;
    }
    if (Date.now() >= deadline) break;
    await sleep(200);
  }

  const freshRow = getDelegationRow(db, delegationRow.id) ?? delegationRow;
  const result = await getDelegationResultInternal(db, threadId, runId, true, freshRow);
  const waitResult: DelegateTaskWaitResult = {
    ...result,
    message_id: messageId,
    timed_out: !settled,
  };
  logger.info(
    { threadId, runId, status: waitResult.status, timedOut: waitResult.timed_out },
    "delegated task wait settled",
  );
  return waitResult;
}

async function getDelegationResultInternal(
  db: DB,
  threadId: string,
  runId: number | null,
  includeDiff: boolean,
  preloadedRow?: DelegationRow | null,
): Promise<DelegationResult> {
  const thread = getThread(db, threadId);
  if (!thread) {
    throw Object.assign(new Error(`thread not found: ${threadId}`), { statusCode: 404 });
  }
  const row =
    preloadedRow ??
    (runId !== null
      ? getDelegationByRun(db, threadId, runId)
      : getLatestDelegationForThread(db, threadId));
  const effectiveRunId = runId ?? row?.run_id ?? listThreadRuns(db, threadId, 1)[0]?.id ?? null;
  const run = effectiveRunId !== null ? getThreadRun(db, effectiveRunId) : null;
  const pendingApprovals = listPendingThreadApprovals(db, { threadId }).length;
  const status = deriveDelegationStatus(run, pendingApprovals, row);
  const finalMessage = extractFinalMessage(db, run);
  const workdir = thread.workdir;
  const summary = await collectWorktreeSummary(workdir, includeDiff);

  const mode: DelegationMode = row?.mode === "read_only" ? "read_only" : "implement";
  let readOnlyViolation = false;
  let unexpectedFiles: string[] = [];
  if (mode === "read_only") {
    const baseline = row ? parseBaseline(row) : null;
    const verdict = baseline
      ? await computeReadOnlyViolations(workdir, baseline)
      : { violation: false, unexpected: [] };
    readOnlyViolation = verdict.violation;
    unexpectedFiles = verdict.unexpected;
  }

  // Persist terminal outcomes on the delegation row + linked graph message.
  if (row && isTerminalDelegationStatus(status)) {
    updateDelegationRow(db, row.id, {
      status,
      read_only_violation: readOnlyViolation,
      unexpected_files: unexpectedFiles,
      finished_at: row.finished_at ?? nowIso(),
    });
    terminalizeDelegationMessage(db, row.message_id, status, finalMessage, run?.error_code ?? null);
  }

  return {
    thread_id: threadId,
    run_id: effectiveRunId,
    parent_thread_id: row?.parent_thread_id ?? thread.parent_thread_id ?? null,
    runtime: thread.runtime,
    cwd: row?.cwd ?? workdir,
    worktree_path: thread.worktree_path,
    worktree_branch: thread.worktree_branch,
    mode,
    approval_mode: (row?.approval_mode === "auto" || row?.approval_mode === "ask"
      ? row.approval_mode
      : thread.approval_mode) as ApprovalMode,
    use_worktree: Boolean(row?.use_worktree) || Boolean(thread.worktree_path),
    status,
    final_message: finalMessage,
    touched_files: summary.touched_files,
    diff_stat: summary.diff_stat,
    diff: summary.diff,
    diff_truncated: summary.diff_truncated,
    read_only_violation: readOnlyViolation,
    unexpected_files: unexpectedFiles,
    error_code: run?.error_code ?? null,
    created_at: row?.created_at ?? null,
    finished_at: row?.finished_at ?? (isTerminalDelegationStatus(status) ? nowIso() : null),
  };
}

/** Inspect a delegation's live outcome: status, final message, diff, violations. */
export async function getDelegationResult(
  db: DB,
  _manager: ThreadManager | null,
  input: { thread_id: string; run_id?: number | null; include_diff?: boolean },
): Promise<DelegationResult> {
  return getDelegationResultInternal(
    db,
    input.thread_id,
    input.run_id ?? null,
    input.include_diff !== false,
  );
}

/**
 * Abort an active delegated run. Never deletes files or reverts the git
 * working tree — the orchestrator (or the user) reviews whatever landed.
 */
export async function cancelDelegation(
  db: DB,
  manager: ThreadManager,
  input: { thread_id: string; run_id?: number | null },
): Promise<{
  ok: true;
  thread_id: string;
  run_id: number | null;
  status: "cancelled";
  worktree_preserved: true;
}> {
  const thread = getThread(db, input.thread_id);
  if (!thread) {
    throw Object.assign(new Error(`thread not found: ${input.thread_id}`), { statusCode: 404 });
  }
  const row =
    input.run_id != null
      ? getDelegationByRun(db, thread.id, input.run_id)
      : getLatestDelegationForThread(db, thread.id);
  const run =
    input.run_id != null
      ? getThreadRun(db, input.run_id)
      : listThreadRuns(db, thread.id, 1)[0] ?? null;
  const runTerminal =
    run !== null && ["completed", "failed", "interrupted", "unknown"].includes(run.state);
  // Only submitting/running/waiting_approval runs are the thread's single
  // in-flight turn. A queued target must NOT interrupt the live process —
  // that would kill an unrelated sibling run currently executing.
  const targetIsActiveRun =
    run !== null && ["submitting", "running", "waiting_approval"].includes(run.state);

  if (targetIsActiveRun || run === null) {
    if (manager.isLive(thread.id)) {
      let interrupted = false;
      try {
        const res = await manager.interrupt(thread.id);
        interrupted = res.accepted;
      } catch {
        // interrupt unavailable (thread torn down mid-cancel): fall through to stop
      }
      if (!interrupted) {
        await manager.stopThread(thread.id);
      }
    }
    // Live approvals belong to the aborted active turn; expire them so the
    // worker never lingers in waiting_approval after cancellation.
    expireThreadApprovals(db, thread.id);
  }
  // Guarantee the target run reflects cancellation even when it was still
  // queued / awaiting approval when the process was torn down.
  if (run && !runTerminal && ["queued", "submitting", "running", "waiting_approval"].includes(run.state)) {
    updateThreadRun(db, run.id, {
      state: "interrupted",
      error_code: run.error_code ?? "cancelled by orchestrator",
    });
  }

  if (row && !runTerminal) {
    updateDelegationRow(db, row.id, { status: "cancelled", finished_at: nowIso() });
    terminalizeDelegationMessage(db, row.message_id, "cancelled", null, null);
  }
  publishLiveEvent({
    type: "thread.updated",
    project_id: thread.project_id,
    thread_id: thread.id,
    payload: { action: "delegation_cancelled", thread_id: thread.id, run_id: run?.id ?? null },
  });
  return {
    ok: true,
    thread_id: thread.id,
    run_id: run?.id ?? null,
    status: "cancelled",
    worktree_preserved: true,
  };
}
