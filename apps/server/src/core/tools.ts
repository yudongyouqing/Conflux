import type {
  PendingToolApproval,
  ToolApprovalDecision,
  ToolCallerKind,
  ToolDescriptor,
  ToolInvocationRecord,
  ToolInvocationStatus,
  ToolInvokeResponse,
  ToolPolicyUpdateRequest,
  ToolRiskLevel,
  ToolSource,
} from "@conflux/shared";
import type { DB } from "./db.js";
import { nowIso } from "./db.js";
import { publishLiveEvent } from "./event-bus.js";
import { logger } from "../log.js";
import { getThread } from "./threads/store.js";
import {
  execWorkspaceCommand,
  listWorkspaceDirectory,
  readWorkspaceFile,
} from "./workspace-tools.js";

// ---------------------------------------------------------------------------
// Constants & small helpers
// ---------------------------------------------------------------------------

export const TOOL_NAME_MAX_LENGTH = 128;
/** Dotted namespace identifier; `__` itself is banned so the MCP name mapping stays reversible. */
const TOOL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9][a-zA-Z0-9_-]*)+$/;
const VALID_DECISIONS: ToolApprovalDecision[] = [
  "allow_once",
  "allow_session",
  "allow_always",
  "deny",
];
const VALID_RISK_LEVELS: ToolRiskLevel[] = ["read", "write", "destructive"];
const VALID_CALLER_KINDS: ToolCallerKind[] = ["mcp", "workflow", "ui", "command", "plugin"];
const VALID_STATUSES: ToolInvocationStatus[] = [
  "pending_approval",
  "running",
  "succeeded",
  "failed",
  "denied",
  "timed_out",
];

/** Hard ceiling for tool output payloads carried through the gateway. */
export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;
/** Row-level summary caps (audit-friendly, never the full payload). */
export const TOOL_INPUT_SUMMARY_CHARS = 2000;
export const TOOL_OUTPUT_SUMMARY_CHARS = 4000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_TOOL_APPROVAL_TIMEOUT_MS = 5 * 60_000;

/**
 * Namespaced MCP identifier: `conflux_tool__<sanitized_name>` with every
 * dot/slash run collapsed into `__`, so Conflux tools can never collide with
 * tools exposed by the user's own external MCP servers.
 */
export function toMcpToolName(name: string): string {
  return `conflux_tool__${name.replace(/[./\\]+/g, "__")}`;
}

function makeHttpErr(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeJson(value: unknown, maxChars: number): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "null";
  } catch {
    text = String(value);
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** Truncate any tool output to the 64 KB byte ceiling, flagging truncation. */
function capToolOutput(value: unknown): {
  output: unknown;
  summary: string;
  truncated: boolean;
} {
  let json: string;
  try {
    json = JSON.stringify(value) ?? "null";
  } catch {
    json = String(value);
  }
  const buf = Buffer.from(json, "utf8");
  if (buf.byteLength <= MAX_TOOL_OUTPUT_BYTES) {
    return {
      output: value,
      summary: json.slice(0, TOOL_OUTPUT_SUMMARY_CHARS),
      truncated: false,
    };
  }
  const sliced = buf.subarray(0, MAX_TOOL_OUTPUT_BYTES).toString("utf8");
  return {
    output: sliced,
    summary: sliced.slice(0, TOOL_OUTPUT_SUMMARY_CHARS),
    truncated: true,
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency JSON Schema validator
// ---------------------------------------------------------------------------

export interface JsonSchemaIssue {
  path: string;
  message: string;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function jsonTypeMatches(declared: string, value: unknown): boolean {
  const actual = jsonTypeOf(value);
  if (declared === "number") return actual === "number" || actual === "integer";
  if (declared === "integer") return actual === "integer";
  return declared === actual;
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => jsonDeepEqual(item, b[idx]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((k) => k in b && jsonDeepEqual(a[k], b[k]))
    );
  }
  return false;
}

/**
 * Minimal recursive JSON Schema validator covering the keywords the Tool
 * System contracts rely on: `type`, `required`, `properties`, `enum`,
 * `minimum`/`maximum` (+ exclusive bounds), `minLength`/`maxLength`,
 * `minItems`/`maxItems`, `items`, and `additionalProperties`.
 * Unknown keywords are ignored (never a validation failure).
 */
export function validateJsonSchemaValue(
  schema: unknown,
  value: unknown,
  path = "$",
  issues: JsonSchemaIssue[] = [],
): JsonSchemaIssue[] {
  if (!isRecord(schema)) return issues;

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some((candidate) => jsonDeepEqual(candidate, value))) {
      issues.push({ path, message: `必须等于枚举值之一（实际：${summarizeJson(value, 80)}）` });
    }
  }

  if (typeof schema.type === "string") {
    if (!jsonTypeMatches(schema.type, value)) {
      issues.push({ path, message: `类型必须是 ${schema.type}，实际是 ${jsonTypeOf(value)}` });
    }
  } else if (Array.isArray(schema.type)) {
    const options = schema.type.filter((t): t is string => typeof t === "string");
    if (options.length > 0 && !options.some((t) => jsonTypeMatches(t, value))) {
      issues.push({ path, message: `类型必须是 [${options.join(", ")}] 之一，实际是 ${jsonTypeOf(value)}` });
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push({ path, message: `必须 >= ${schema.minimum}，实际为 ${value}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push({ path, message: `必须 <= ${schema.maximum}，实际为 ${value}` });
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      issues.push({ path, message: `必须 > ${schema.exclusiveMinimum}（排他下界），实际为 ${value}` });
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      issues.push({ path, message: `必须 < ${schema.exclusiveMaximum}（排他上界），实际为 ${value}` });
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push({ path, message: `长度必须 >= ${schema.minLength}，实际为 ${value.length}` });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push({ path, message: `长度必须 <= ${schema.maxLength}，实际为 ${value.length}` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push({ path, message: `数组长度必须 >= ${schema.minItems}，实际为 ${value.length}` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issues.push({ path, message: `数组长度必须 <= ${schema.maxItems}，实际为 ${value.length}` });
    }
    if (isRecord(schema.items) || Array.isArray(schema.items)) {
      if (Array.isArray(schema.items)) {
        value.forEach((item, idx) => {
          const subSchema = (schema.items as unknown[])[idx];
          if (subSchema !== undefined) {
            validateJsonSchemaValue(subSchema, item, `${path}[${idx}]`, issues);
          }
        });
      } else {
        value.forEach((item, idx) => {
          validateJsonSchemaValue(schema.items, item, `${path}[${idx}]`, issues);
        });
      }
    }
  }

  if (isRecord(value)) {
    const props = isRecord(schema.properties) ? schema.properties : null;
    if (props) {
      const required = Array.isArray(schema.required)
        ? schema.required.filter((k): k is string => typeof k === "string")
        : [];
      for (const key of required) {
        if (!(key in value)) {
          issues.push({ path: `${path}.${key}`, message: `缺少必填字段 ${key}` });
        }
      }
      for (const [key, subSchema] of Object.entries(props)) {
        const child = value[key];
        if (child !== undefined) {
          validateJsonSchemaValue(subSchema, child, `${path}.${key}`, issues);
        }
      }
      const extraKeys = Object.keys(value).filter((k) => !(k in props));
      if (schema.additionalProperties === false && extraKeys.length > 0) {
        issues.push({ path, message: `存在未声明的额外字段：${extraKeys.join(", ")}` });
      } else if (isRecord(schema.additionalProperties)) {
        for (const key of extraKeys) {
          validateJsonSchemaValue(schema.additionalProperties, value[key], `${path}.${key}`, issues);
        }
      }
    } else if (Array.isArray(schema.required)) {
      // Object schemas may declare `required` without `properties`; keys are just presence checks.
      for (const key of schema.required) {
        if (typeof key === "string" && !(key in value)) {
          issues.push({ path: `${path}.${key}`, message: `缺少必填字段 ${key}` });
        }
      }
    }
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/** Runtime context handed to tool handlers (core-owned; never serialized). */
export interface ToolHandlerContext {
  db: DB;
  threadId: string | null;
  /** Resolved calling thread workdir; built-in workspace tools require it. */
  workdir: string | null;
  callerKind: ToolCallerKind;
  /** Aborted when the gateway execution timeout fires. */
  signal?: AbortSignal;
}

export type ToolHandler = (
  input: Record<string, unknown>,
  ctx: ToolHandlerContext,
) => unknown | Promise<unknown>;

export interface ToolRegistration {
  name: string;
  title: string;
  description: string;
  risk_level: ToolRiskLevel;
  /** JSON Schema (object) validated before the handler runs. */
  input_schema: Record<string, unknown>;
  handler: ToolHandler;
  source?: ToolSource;
  plugin_id?: string | null;
  /** Registration-time defaults; persisted policy overrides win. */
  defaults?: {
    enabled?: boolean;
    expose_to_mcp?: boolean;
    always_trusted?: boolean;
  };
  /** Per-tool execution timeout override (ms). */
  timeoutMs?: number;
  /** True when the handler needs the calling thread's workdir (built-in workspace tools). */
  requiresWorkdir?: boolean;
}

export interface ToolInvokeOptions {
  callerKind?: ToolCallerKind;
  threadId?: string | null;
  /**
   * Explicit workdir override used when no thread scopes the call (e.g.
   * workflow tool steps resolve the project root). Ignored when threadId
   * resolves a thread of its own.
   */
  workdir?: string | null;
  /** Bounded execution timeout override (default 30s). */
  timeoutMs?: number;
  /** How long to wait for a human approval decision before failing closed (default 5 min). */
  approvalTimeoutMs?: number;
  /**
   * `detach` (async_approval): resolve with `pending_approval` immediately after
   * publishing the approval request; the invocation finishes in the background
   * once a human decides.
   */
  approvalMode?: "wait" | "detach";
}

export interface ToolRegistryOptions {
  defaultTimeoutMs?: number;
  defaultApprovalTimeoutMs?: number;
}

export interface ToolInvocationFilter {
  tool_name?: string;
  status?: ToolInvocationStatus;
  limit?: number;
}

interface ApprovalWaiter {
  resolve: (decision: ToolApprovalDecision | "timeout") => void;
  timer: ReturnType<typeof setTimeout>;
}

const EXECUTION_TIMEOUT_SENTINEL = Symbol("conflux.tool.execution.timeout");

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(EXECUTION_TIMEOUT_SENTINEL),
      Math.max(1, ms),
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function sessionAllowanceKey(threadId: string | null, toolName: string): string {
  return `${threadId ?? "global"}::${toolName}`;
}

/**
 * Unified tool registry & execution gateway: JSON Schema validation,
 * 3-tier approval governance, timeout + 64 KB output caps, SQLite auditing,
 * and live-events publication for the web console and MCP bridge.
 */
export class ToolRegistry {
  readonly db: DB;
  private readonly registrations = new Map<string, ToolRegistration>();
  private readonly changedListeners = new Set<() => void>();
  /** `${threadId ?? "global"}::${toolName}` grants scoped by allow_session. */
  private readonly sessionAllowed = new Set<string>();
  /** invocationId -> live approval waiter (only while status = pending_approval). */
  private readonly approvalWaiters = new Map<number, ApprovalWaiter>();
  private readonly defaultTimeoutMs: number;
  private readonly defaultApprovalTimeoutMs: number;

  constructor(db: DB, opts: ToolRegistryOptions = {}) {
    this.db = db;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.defaultApprovalTimeoutMs =
      opts.defaultApprovalTimeoutMs ?? DEFAULT_TOOL_APPROVAL_TIMEOUT_MS;
  }

  // -- registration & inventory --------------------------------------------

  register(input: ToolRegistration): ToolDescriptor {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (
      !name ||
      name.length > TOOL_NAME_MAX_LENGTH ||
      !TOOL_NAME_RE.test(name) ||
      name.includes("__")
    ) {
      throw makeHttpErr(400, `工具名必须是带命名空间的点分标识符（不允许 “__”）：${name}`);
    }
    if (this.registrations.has(name)) {
      throw makeHttpErr(409, `工具已注册：${name}（如需更新请先 unregister）`);
    }
    if (!input.title?.trim()) throw makeHttpErr(400, "工具 title 不能为空");
    if (!VALID_RISK_LEVELS.includes(input.risk_level)) {
      throw makeHttpErr(400, `risk_level 必须是 ${VALID_RISK_LEVELS.join(" / ")}`);
    }
    if (!isRecord(input.input_schema)) {
      throw makeHttpErr(400, "input_schema 必须是 JSON Schema 对象");
    }
    if (typeof input.handler !== "function") {
      throw makeHttpErr(400, "工具 handler 必须是函数");
    }
    this.registrations.set(name, input);
    this.notifyToolsChanged();
    return this.getDescriptor(name)!;
  }

  unregister(name: string): { deleted: string } {
    const existed = this.registrations.delete(name);
    if (!existed) throw makeHttpErr(404, `TOOL_NOT_FOUND: 未注册的工具：${name}`);
    for (const key of [...this.sessionAllowed]) {
      if (key.endsWith(`::${name}`)) this.sessionAllowed.delete(key);
    }
    this.notifyToolsChanged();
    return { deleted: name };
  }

  getDescriptor(name: string): ToolDescriptor | null {
    const reg = this.registrations.get(name);
    if (!reg) return null;
    const defaults = {
      enabled: reg.defaults?.enabled ?? true,
      expose_to_mcp: reg.defaults?.expose_to_mcp ?? true,
      always_trusted: reg.defaults?.always_trusted ?? false,
    };
    const policy = this.db
      .prepare(
        `SELECT enabled, expose_to_mcp, always_trusted FROM tool_policies WHERE tool_name = ?`,
      )
      .get(name) as { enabled: number; expose_to_mcp: number; always_trusted: number } | undefined;
    return {
      name,
      mcp_name: toMcpToolName(name),
      title: reg.title,
      description: reg.description,
      source: reg.source ?? "builtin",
      plugin_id: reg.plugin_id ?? null,
      risk_level: reg.risk_level,
      input_schema: reg.input_schema,
      expose_to_mcp: policy ? policy.expose_to_mcp === 1 : defaults.expose_to_mcp,
      enabled: policy ? policy.enabled === 1 : defaults.enabled,
      always_trusted: policy ? policy.always_trusted === 1 : defaults.always_trusted,
    };
  }

  listTools(): ToolDescriptor[] {
    return [...this.registrations.keys()]
      .sort()
      .map((name) => this.getDescriptor(name))
      .filter((t): t is ToolDescriptor => t !== null);
  }

  onToolsChanged(fn: () => void): () => void {
    this.changedListeners.add(fn);
    return () => {
      this.changedListeners.delete(fn);
    };
  }

  /** Live change-listener count — leak diagnostics for the MCP tool bridge. */
  get toolsChangedListenerCount(): number {
    return this.changedListeners.size;
  }

  private notifyToolsChanged(): void {
    for (const fn of this.changedListeners) {
      try {
        fn();
      } catch (err) {
        logger.warn({ err }, "tool registry change listener failed");
      }
    }
  }

  // -- policy governance -----------------------------------------------------

  updateToolPolicy(name: string, req: ToolPolicyUpdateRequest): ToolDescriptor {
    const body = isRecord(req) ? req : {};
    const patch: Array<[keyof ToolPolicyUpdateRequest, number]> = [];
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") throw makeHttpErr(400, "enabled 必须是布尔值");
      patch.push(["enabled", body.enabled ? 1 : 0]);
    }
    if (body.expose_to_mcp !== undefined) {
      if (typeof body.expose_to_mcp !== "boolean") {
        throw makeHttpErr(400, "expose_to_mcp 必须是布尔值");
      }
      patch.push(["expose_to_mcp", body.expose_to_mcp ? 1 : 0]);
    }
    if (body.always_trusted !== undefined) {
      if (typeof body.always_trusted !== "boolean") {
        throw makeHttpErr(400, "always_trusted 必须是布尔值");
      }
      patch.push(["always_trusted", body.always_trusted ? 1 : 0]);
    }
    if (patch.length === 0) {
      throw makeHttpErr(400, "至少需要设置 enabled / expose_to_mcp / always_trusted 之一");
    }
    const descriptor = this.getDescriptor(name);
    if (!descriptor) throw makeHttpErr(404, `TOOL_NOT_FOUND: 未注册的工具：${name}`);

    // Insert carries the *final* merged values; on conflict only the patched
    // columns are taken from the insert, so untouched overrides survive.
    const finalValues = {
      enabled: body.enabled ?? descriptor.enabled,
      expose_to_mcp: body.expose_to_mcp ?? descriptor.expose_to_mcp,
      always_trusted: body.always_trusted ?? descriptor.always_trusted,
    };
    this.db
      .prepare(
        `INSERT INTO tool_policies (tool_name, enabled, expose_to_mcp, always_trusted, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(tool_name) DO UPDATE SET
           ${patch.map(([key]) => `${key} = excluded.${key}`).join(", ")},
           updated_at = excluded.updated_at`,
      )
      .run(
        name,
        finalValues.enabled ? 1 : 0,
        finalValues.expose_to_mcp ? 1 : 0,
        finalValues.always_trusted ? 1 : 0,
        nowIso(),
      );

    const updated = this.getDescriptor(name)!;
    publishLiveEvent({
      type: "tool.updated",
      payload: { action: "policy_updated", tool_name: name, tool: updated },
    });
    this.notifyToolsChanged();
    return updated;
  }

  // -- approval inbox ---------------------------------------------------------

  listPendingApprovals(): PendingToolApproval[] {
    const rows = this.db
      .prepare(
        `SELECT i.id, i.tool_name, i.caller_kind, i.thread_id, i.input_summary, i.created_at,
                t.name AS thread_name
         FROM tool_invocations i
         LEFT JOIN agent_threads t ON t.id = i.thread_id
         WHERE i.status = 'pending_approval'
         ORDER BY i.id DESC`,
      )
      .all() as Array<{
      id: number;
      tool_name: string;
      caller_kind: string;
      thread_id: string | null;
      input_summary: string | null;
      created_at: string;
      thread_name: string | null;
    }>;
    return rows.map((row) => {
      const reg = this.registrations.get(row.tool_name);
      return {
        invocation_id: row.id,
        tool_name: row.tool_name,
        mcp_name: toMcpToolName(row.tool_name),
        title: reg?.title ?? row.tool_name,
        description: reg?.description ?? "",
        risk_level: reg?.risk_level ?? null,
        caller_kind: row.caller_kind as ToolCallerKind,
        thread_id: (row.thread_id as string | null) ?? null,
        thread_name: row.thread_name,
        input_summary: row.input_summary,
        created_at: row.created_at,
      };
    });
  }

  /**
   * Resolve a pending tool approval. Allow decisions unblock the waiting
   * invocation (which then executes through the normal pipeline); deny (and
   * timeouts) fail closed. Stale rows without a live waiter fail closed too.
   */
  async resolveToolApproval(
    invocationId: number,
    decision: ToolApprovalDecision,
  ): Promise<{
    invocation_id: number;
    tool_name: string;
    decision: ToolApprovalDecision;
    status: ToolInvocationStatus;
  }> {
    if (!VALID_DECISIONS.includes(decision)) {
      throw makeHttpErr(400, `decision 必须是 ${VALID_DECISIONS.join(" / ")}`);
    }
    const row = this.getInvocationRow(invocationId);
    if (!row) {
      throw makeHttpErr(404, `TOOL_NOT_FOUND: 审批请求不存在：${invocationId}`);
    }
    if (row.status !== "pending_approval") {
      throw makeHttpErr(409, `该审批已被处理（当前状态：${row.status}）`);
    }
    const waiter = this.approvalWaiters.get(invocationId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.approvalWaiters.delete(invocationId);
      waiter.resolve(decision);
      return {
        invocation_id: invocationId,
        tool_name: String(row.tool_name ?? ""),
        decision,
        status: decision === "deny" ? "denied" : "running",
      };
    }
    // No live waiter (e.g. waiting process exited): fail closed so nothing
    // silently executes off a resurrected approval.
    const closed = decision === "deny" ? "APPROVAL_DENIED" : "APPROVAL_CONTEXT_LOST";
    const completedAt = nowIso();
    this.db
      .prepare(
        `UPDATE tool_invocations
         SET status = 'denied', decision = ?, error_code = ?,
             error_message = ?, completed_at = ?, duration_ms = 0
         WHERE id = ? AND status = 'pending_approval'`,
      )
      .run(
        decision,
        closed,
        decision === "deny"
          ? "审批已拒绝（等待方已不在本进程，未执行工具）"
          : "审批等待进程已退出，本次放行未生效；请重新调用工具",
        completedAt,
        invocationId,
      );
    publishLiveEvent({
      type: "tool.approval.resolved",
      thread_id: (row.thread_id as string | null) ?? null,
      payload: { invocation_id: invocationId, tool_name: row.tool_name, decision, stale: true },
    });
    publishLiveEvent({
      type: "tool.executed",
      thread_id: (row.thread_id as string | null) ?? null,
      payload: {
        invocation_id: invocationId,
        tool_name: row.tool_name,
        status: "denied",
        error_code: closed,
        duration_ms: 0,
        caller_kind: row.caller_kind,
      },
    });
    return {
      invocation_id: invocationId,
      tool_name: String(row.tool_name ?? ""),
      decision,
      status: "denied",
    };
  }

  /** Drop session-scoped approvals (e.g. when a thread goes offline). */
  clearSessionAllowance(threadId?: string | null): void {
    if (threadId === undefined) {
      this.sessionAllowed.clear();
      return;
    }
    const prefix = `${threadId ?? "global"}::`;
    for (const key of [...this.sessionAllowed]) {
      if (key.startsWith(prefix)) this.sessionAllowed.delete(key);
    }
  }

  // -- audit log ---------------------------------------------------------------

  listInvocations(filter: ToolInvocationFilter = {}): {
    invocations: ToolInvocationRecord[];
    more: boolean;
  } {
    if (filter.tool_name !== undefined && typeof filter.tool_name !== "string") {
      throw makeHttpErr(400, "tool_name 必须是字符串");
    }
    if (filter.status !== undefined && !VALID_STATUSES.includes(filter.status)) {
      throw makeHttpErr(400, `status 必须是 ${VALID_STATUSES.join(" / ")}`);
    }
    const limit = Math.min(Math.max(1, Number(filter.limit ?? 50) || 50), 500);
    const conditions: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.tool_name !== undefined) {
      conditions.push("tool_name = @tool_name");
      params.tool_name = filter.tool_name;
    }
    if (filter.status !== undefined) {
      conditions.push("status = @status");
      params.status = filter.status;
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM tool_invocations ${where} ORDER BY id DESC LIMIT @limit`,
      )
      .all({ ...params, limit: limit + 1 }) as Array<Record<string, unknown>>;
    const more = rows.length > limit;
    const page = (more ? rows.slice(0, limit) : rows).map((row) =>
      this.rowToInvocationRecord(row),
    );
    return { invocations: page, more };
  }

  getInvocation(id: number): ToolInvocationRecord | null {
    const row = this.getInvocationRow(id);
    return row ? this.rowToInvocationRecord(row) : null;
  }

  private getInvocationRow(id: number): Record<string, unknown> | null {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const row = this.db
      .prepare(`SELECT * FROM tool_invocations WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  private rowToInvocationRecord(row: Record<string, unknown>): ToolInvocationRecord {
    return {
      id: Number(row.id),
      tool_name: String(row.tool_name ?? ""),
      mcp_name: toMcpToolName(String(row.tool_name ?? "")),
      caller_kind: (VALID_CALLER_KINDS.includes(row.caller_kind as ToolCallerKind)
        ? row.caller_kind
        : "ui") as ToolCallerKind,
      thread_id: (row.thread_id as string | null) ?? null,
      status: VALID_STATUSES.includes(row.status as ToolInvocationStatus)
        ? (row.status as ToolInvocationStatus)
        : "failed",
      decision: (VALID_DECISIONS.includes(row.decision as ToolApprovalDecision)
        ? row.decision
        : null) as ToolApprovalDecision | null,
      input_summary: (row.input_summary as string | null) ?? null,
      output_summary: (row.output_summary as string | null) ?? null,
      error_message: (row.error_message as string | null) ?? null,
      error_code: (row.error_code as string | null) ?? null,
      duration_ms: row.duration_ms == null ? null : Number(row.duration_ms),
      created_at: String(row.created_at ?? ""),
      completed_at: (row.completed_at as string | null) ?? null,
    };
  }

  // -- execution gateway --------------------------------------------------------

  async invoke(
    name: string,
    input: Record<string, unknown>,
    opts: ToolInvokeOptions = {},
  ): Promise<ToolInvokeResponse> {
    const callerKind: ToolCallerKind = opts.callerKind ?? "ui";
    if (!VALID_CALLER_KINDS.includes(callerKind)) {
      throw makeHttpErr(400, `caller_kind 必须是 ${VALID_CALLER_KINDS.join(" / ")}`);
    }
    const registration = this.registrations.get(name);
    if (!registration) {
      throw makeHttpErr(404, `TOOL_NOT_FOUND: 未注册的工具：${name}`);
    }
    const descriptor = this.getDescriptor(name)!;
    if (!descriptor.enabled) {
      throw makeHttpErr(403, `TOOL_DISABLED: 工具已被禁用：${name}`);
    }
    const value = isRecord(input) ? input : {};
    const issues = validateJsonSchemaValue(descriptor.input_schema, value);
    if (issues.length > 0) {
      throw makeHttpErr(
        400,
        `INVALID_INPUT: 输入参数校验失败：${issues.map((i) => `${i.path} ${i.message}`).join("；")}`,
      );
    }

    const threadId = opts.threadId ?? null;
    const workdir = threadId
      ? getThread(this.db, threadId)?.workdir ?? null
      : typeof opts.workdir === "string" && opts.workdir.trim()
        ? opts.workdir
        : null;
    if (registration.requiresWorkdir && !workdir) {
      throw makeHttpErr(400, "该工具需要有效的会话工作目录（请传入存在的 thread_id）");
    }
    const inputSummary = summarizeJson(value, TOOL_INPUT_SUMMARY_CHARS);
    const createdAt = nowIso();
    const needsApproval =
      descriptor.risk_level !== "read" &&
      !descriptor.always_trusted &&
      !this.sessionAllowed.has(sessionAllowanceKey(threadId, name));

    const inserted = this.db
      .prepare(
        `INSERT INTO tool_invocations
           (tool_name, caller_kind, thread_id, status, input_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        name,
        callerKind,
        threadId,
        needsApproval ? "pending_approval" : "running",
        inputSummary,
        createdAt,
      );
    const invocationId = Number(inserted.lastInsertRowid);

    if (!needsApproval) {
      return await this.runApprovedTool({
        invocationId,
        registration,
        descriptor,
        input: value,
        callerKind,
        threadId,
        workdir,
        decision: null,
        createdAt,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
    }

    const approval: PendingToolApproval = {
      invocation_id: invocationId,
      tool_name: name,
      mcp_name: descriptor.mcp_name,
      title: descriptor.title,
      description: descriptor.description,
      risk_level: descriptor.risk_level,
      caller_kind: callerKind,
      thread_id: threadId,
      thread_name: threadId ? getThread(this.db, threadId)?.name ?? null : null,
      input_summary: inputSummary,
      created_at: createdAt,
    };
    publishLiveEvent({
      type: "tool.approval.requested",
      thread_id: threadId ?? undefined,
      payload: { ...approval },
    });

    const waitDecision = new Promise<ToolApprovalDecision | "timeout">((resolvePromise) => {
      const timer = setTimeout(
        () => {
          this.approvalWaiters.delete(invocationId);
          resolvePromise("timeout");
        },
        Math.max(1, opts.approvalTimeoutMs ?? this.defaultApprovalTimeoutMs),
      );
      this.approvalWaiters.set(invocationId, { resolve: resolvePromise, timer });
    });

    const runAfterDecision = async (): Promise<ToolInvokeResponse> => {
      const decision = await waitDecision;
      if (decision === "timeout") {
        return this.denyInvocation(
          invocationId,
          name,
          descriptor.mcp_name,
          callerKind,
          threadId,
          null,
          "APPROVAL_TIMEOUT",
          `审批等待超时（超过 ${Math.round(
            (opts.approvalTimeoutMs ?? this.defaultApprovalTimeoutMs) / 1000,
          )} 秒无人响应），本次调用已按拒绝处理`,
          createdAt,
        );
      }
      return this.continueAfterDecision({
        invocationId,
        registration,
        descriptor,
        input: value,
        callerKind,
        threadId,
        workdir,
        decision,
        createdAt,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
    };

    if (opts.approvalMode === "detach") {
      // Async mode: return the pending envelope immediately; the invocation
      // completes in the background once a human decides (or times out).
      void runAfterDecision().catch((err) => {
        logger.warn({ err, tool: name, invocationId }, "detached tool invocation failed");
      });
      return this.pendingResponse(
        invocationId,
        name,
        descriptor.mcp_name,
        callerKind,
        threadId,
        approval,
        createdAt,
      );
    }

    return await runAfterDecision();
  }

  private async continueAfterDecision(args: {
    invocationId: number;
    registration: ToolRegistration;
    descriptor: ToolDescriptor;
    input: Record<string, unknown>;
    callerKind: ToolCallerKind;
    threadId: string | null;
    workdir: string | null;
    decision: ToolApprovalDecision;
    createdAt: string;
    timeoutMs?: number;
  }): Promise<ToolInvokeResponse> {
    const { invocationId, descriptor, threadId, callerKind } = args;
    if (args.decision === "deny") {
      return this.denyInvocation(
        invocationId,
        descriptor.name,
        descriptor.mcp_name,
        callerKind,
        threadId,
        "deny",
        "APPROVAL_DENIED",
        "审批已拒绝，本次调用未执行",
        args.createdAt,
      );
    }
    // Re-check liveness and enabled policy after the approval wait: if the tool
    // was disabled or its plugin was deactivated/untrusted while waiting, fail closed.
    const currentReg = this.registrations.get(descriptor.name);
    const currentDesc = currentReg ? this.getDescriptor(descriptor.name) : null;
    if (!currentReg || !currentDesc || !currentDesc.enabled) {
      return this.denyInvocation(
        invocationId,
        descriptor.name,
        descriptor.mcp_name,
        callerKind,
        threadId,
        args.decision,
        "TOOL_DISABLED_OR_UNREGISTERED",
        "审批期间工具已被禁用或卸载，本次调用已中止",
        args.createdAt,
      );
    }
    if (args.decision === "allow_session") {
      this.sessionAllowed.add(sessionAllowanceKey(threadId, descriptor.name));
    }
    if (args.decision === "allow_always") {
      const defaultExposeToMcp = currentReg.defaults?.expose_to_mcp === false ? 0 : 1;
      this.db
        .prepare(
          `INSERT INTO tool_policies (tool_name, enabled, expose_to_mcp, always_trusted, updated_at)
           VALUES (?, 1, ?, 1, ?)
           ON CONFLICT(tool_name) DO UPDATE SET
             always_trusted = 1, updated_at = excluded.updated_at`,
        )
        .run(descriptor.name, defaultExposeToMcp, nowIso());
      this.notifyToolsChanged();
      publishLiveEvent({
        type: "tool.updated",
        payload: { tool_name: descriptor.name, always_trusted: true },
      });
    }
    publishLiveEvent({
      type: "tool.approval.resolved",
      thread_id: threadId,
      payload: { invocation_id: invocationId, tool_name: descriptor.name, decision: args.decision },
    });
    return await this.runApprovedTool({
      invocationId: args.invocationId,
      registration: currentReg,
      descriptor: currentDesc,
      input: args.input,
      callerKind: args.callerKind,
      threadId: args.threadId,
      workdir: args.workdir,
      decision: args.decision,
      createdAt: args.createdAt,
      ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    });
  }

  private async runApprovedTool(args: {
    invocationId: number;
    registration: ToolRegistration;
    descriptor: ToolDescriptor;
    input: Record<string, unknown>;
    callerKind: ToolCallerKind;
    threadId: string | null;
    workdir: string | null;
    decision: ToolApprovalDecision | null;
    createdAt: string;
    timeoutMs?: number;
  }): Promise<ToolInvokeResponse> {
    const { invocationId, registration, descriptor } = args;
    if (args.decision !== null) {
      this.db
        .prepare(`UPDATE tool_invocations SET status = 'running', decision = ? WHERE id = ?`)
        .run(args.decision, invocationId);
    }
    const startedAt = Date.now();
    const timeoutMs = Math.max(
      100,
      args.timeoutMs ?? registration.timeoutMs ?? this.defaultTimeoutMs,
    );
    const ac = new AbortController();
    try {
      const raw = await withTimeout(
        Promise.resolve(
          registration.handler(args.input, {
            db: this.db,
            threadId: args.threadId,
            workdir: args.workdir,
            callerKind: args.callerKind,
            signal: ac.signal,
          }),
        ),
        timeoutMs,
      );
      const { output, summary, truncated } = capToolOutput(raw);
      const durationMs = Date.now() - startedAt;
      const completedAt = nowIso();
      this.db
        .prepare(
          `UPDATE tool_invocations
           SET status = 'succeeded', output_summary = ?, error_code = NULL, error_message = NULL,
               duration_ms = ?, completed_at = ?
           WHERE id = ?`,
        )
        .run(summary, durationMs, completedAt, invocationId);
      publishLiveEvent({
        type: "tool.executed",
        thread_id: args.threadId,
        payload: {
          invocation_id: invocationId,
          tool_name: descriptor.name,
          status: "succeeded",
          duration_ms: durationMs,
          truncated,
          caller_kind: args.callerKind,
        },
      });
      return {
        invocation_id: invocationId,
        tool_name: descriptor.name,
        mcp_name: descriptor.mcp_name,
        status: "succeeded",
        caller_kind: args.callerKind,
        thread_id: args.threadId,
        decision: args.decision,
        output,
        output_summary: summary,
        truncated,
        error_code: null,
        error_message: null,
        duration_ms: durationMs,
        created_at: args.createdAt,
        completed_at: completedAt,
        approval: null,
      };
    } catch (err) {
      const timedOut = err === EXECUTION_TIMEOUT_SENTINEL;
      if (timedOut) {
        ac.abort(new Error(`tool execution timed out after ${timeoutMs}ms`));
      }
      const errorCode = timedOut
        ? "EXECUTION_TIMEOUT"
        : ((err as { errorCode?: unknown }).errorCode as string | undefined) ?? "EXECUTION_FAILED";
      const message = timedOut
        ? `工具执行超过 ${timeoutMs} 毫秒上限，已被中止`
        : err instanceof Error
          ? err.message
          : String(err ?? "");
      const durationMs = Date.now() - startedAt;
      const completedAt = nowIso();
      this.db
        .prepare(
          `UPDATE tool_invocations
           SET status = ?, output_summary = NULL, error_code = ?, error_message = ?,
               duration_ms = ?, completed_at = ?
           WHERE id = ?`,
        )
        .run(timedOut ? "timed_out" : "failed", errorCode, message, durationMs, completedAt, invocationId);
      publishLiveEvent({
        type: "tool.executed",
        thread_id: args.threadId,
        payload: {
          invocation_id: invocationId,
          tool_name: descriptor.name,
          status: timedOut ? "timed_out" : "failed",
          duration_ms: durationMs,
          error_code: errorCode,
          caller_kind: args.callerKind,
        },
      });
      return {
        invocation_id: invocationId,
        tool_name: descriptor.name,
        mcp_name: descriptor.mcp_name,
        status: timedOut ? "timed_out" : "failed",
        caller_kind: args.callerKind,
        thread_id: args.threadId,
        decision: args.decision,
        output: null,
        output_summary: null,
        truncated: false,
        error_code: errorCode,
        error_message: message,
        duration_ms: durationMs,
        created_at: args.createdAt,
        completed_at: completedAt,
        approval: null,
      };
    }
  }

  private denyInvocation(
    invocationId: number,
    toolName: string,
    mcpName: string,
    callerKind: ToolCallerKind,
    threadId: string | null,
    decision: ToolApprovalDecision | null,
    errorCode: string,
    errorMessage: string,
    createdAt: string,
  ): ToolInvokeResponse {
    const completedAt = nowIso();
    this.db
      .prepare(
        `UPDATE tool_invocations
         SET status = 'denied', decision = ?, error_code = ?, error_message = ?,
             duration_ms = 0, completed_at = ?
         WHERE id = ?`,
      )
      .run(decision, errorCode, errorMessage, completedAt, invocationId);
    publishLiveEvent({
      type: "tool.approval.resolved",
      thread_id: threadId,
      payload: { invocation_id: invocationId, tool_name: toolName, decision: "deny" },
    });
    publishLiveEvent({
      type: "tool.executed",
      thread_id: threadId,
      payload: {
        invocation_id: invocationId,
        tool_name: toolName,
        status: "denied",
        error_code: errorCode,
        duration_ms: 0,
        caller_kind: callerKind,
      },
    });
    return {
      invocation_id: invocationId,
      tool_name: toolName,
      mcp_name: mcpName,
      status: "denied",
      caller_kind: callerKind,
      thread_id: threadId,
      decision: decision ?? "deny",
      output: null,
      output_summary: null,
      truncated: false,
      error_code: errorCode,
      error_message: errorMessage,
      duration_ms: 0,
      created_at: createdAt,
      completed_at: completedAt,
      approval: null,
    };
  }

  private pendingResponse(
    invocationId: number,
    toolName: string,
    mcpName: string,
    callerKind: ToolCallerKind,
    threadId: string | null,
    approval: PendingToolApproval,
    createdAt: string,
  ): ToolInvokeResponse {
    return {
      invocation_id: invocationId,
      tool_name: toolName,
      mcp_name: mcpName,
      status: "pending_approval",
      caller_kind: callerKind,
      thread_id: threadId,
      decision: null,
      output: null,
      output_summary: null,
      truncated: false,
      error_code: null,
      error_message: null,
      duration_ms: 0,
      created_at: createdAt,
      completed_at: null,
      approval,
    };
  }
}

// ---------------------------------------------------------------------------
// Built-in reference tools (backed by workspace-tools.ts)
// ---------------------------------------------------------------------------

const BUILTIN_LIST_FILES_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    path: {
      type: "string",
      maxLength: 512,
      description: "工作区内的相对子目录（省略时列出根目录）",
    },
  },
  additionalProperties: false,
};

const BUILTIN_READ_FILE_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["path"],
  properties: {
    path: {
      type: "string",
      minLength: 1,
      maxLength: 512,
      description: "工作区内的相对文件路径",
    },
  },
  additionalProperties: false,
};

const BUILTIN_RUN_COMMAND_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["command"],
  properties: {
    command: {
      type: "string",
      minLength: 1,
      maxLength: 4000,
      description: "要在工作区目录内执行的一条 shell 命令",
    },
    timeout_ms: {
      type: "integer",
      minimum: 1000,
      maximum: 120_000,
      description: "命令执行超时（毫秒，默认 30000）",
    },
  },
  additionalProperties: false,
};

function requireWorkdir(ctx: ToolHandlerContext): string {
  if (!ctx.workdir) {
    throw makeHttpErr(400, "该工具需要有效的会话工作目录（请传入 thread_id）");
  }
  return ctx.workdir;
}

function strField(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  return typeof v === "string" ? v : "";
}

function intField(input: Record<string, unknown>, key: string): number | undefined {
  const v = input[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Register the built-in reference tools so the registry works end-to-end immediately. */
export function registerBuiltinWorkspaceTools(registry: ToolRegistry): void {
  registry.register({
    name: "conflux.workspace.list_files",
    title: "列出工作区文件",
    description: "列出当前会话工作目录下的文件与子目录（只读，跳过构建产物目录）。",
    source: "builtin",
    risk_level: "read",
    input_schema: BUILTIN_LIST_FILES_SCHEMA,
    requiresWorkdir: true,
    handler: (input, ctx) => {
      const workdir = requireWorkdir(ctx);
      const entries = listWorkspaceDirectory(workdir, strField(input, "path"));
      return { entries, count: entries.length };
    },
  });

  registry.register({
    name: "conflux.workspace.read_file",
    title: "读取工作区文件",
    description: "读取工作目录内单个文件的内容（只读，上限 256 KB，自动识别二进制文件）。",
    source: "builtin",
    risk_level: "read",
    input_schema: BUILTIN_READ_FILE_SCHEMA,
    requiresWorkdir: true,
    handler: (input, ctx) => {
      const workdir = requireWorkdir(ctx);
      return readWorkspaceFile(workdir, strField(input, "path"));
    },
  });

  registry.register({
    name: "conflux.workspace.run_command",
    title: "运行工作区命令",
    description:
      "在会话工作目录内执行一条 shell 命令（写入级风险，需要通过三级审批；输出截断到 64 KB）。",
    source: "builtin",
    risk_level: "write",
    input_schema: BUILTIN_RUN_COMMAND_SCHEMA,
    requiresWorkdir: true,
    defaults: { enabled: true, expose_to_mcp: true, always_trusted: false },
    handler: (input, ctx) => {
      const workdir = requireWorkdir(ctx);
      return execWorkspaceCommand(workdir, strField(input, "command"), {
        timeoutMs: intField(input, "timeout_ms") ?? 30_000,
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Process-level singleton (mirrors the ThreadManager registry pattern)
// ---------------------------------------------------------------------------

let globalToolRegistry: ToolRegistry | null = null;

export function getToolRegistry(): ToolRegistry | null {
  return globalToolRegistry;
}

export function setToolRegistry(registry: ToolRegistry | null): void {
  globalToolRegistry = registry;
}

/** Fresh registry bound to `db` with the built-in reference tools pre-registered. */
export function createToolRegistry(db: DB, opts: ToolRegistryOptions = {}): ToolRegistry {
  const registry = new ToolRegistry(db, opts);
  registerBuiltinWorkspaceTools(registry);
  return registry;
}