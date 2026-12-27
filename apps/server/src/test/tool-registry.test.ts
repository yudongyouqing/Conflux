import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { LiveEventEnvelope, ToolInvokeResponse } from "@conflux/shared";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import { insertThread } from "../core/threads/store.js";
import {
  createToolRegistry,
  setToolRegistry,
  toMcpToolName,
  validateJsonSchemaValue,
  type ToolRegistry,
} from "../core/tools.js";
import { createMcpServer } from "../mcp/server.js";
import { startHttpServer } from "../http/server.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Isolated in-memory SQLite (never touches the developer's real data dir). */
function makeMemoryDb(): { db: DB; dataDir: string; cleanup: () => void } {
  const dataDir = tempDir("cfx-tools-data-");
  const db = openDb({ dataDir, dbPath: ":memory:", scope: "global" });
  return {
    db,
    dataDir,
    cleanup: () => {
      try {
        stopWalCheckpoint(db);
        if (db.open) db.close();
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows WAL locks can linger briefly; temp dir is disposable.
      }
    },
  };
}

function makeWorkspace(): { dir: string; cleanup: () => void } {
  const dir = tempDir("cfx-tools-ws-");
  writeFileSync(join(dir, "hello.txt"), "hello tool registry\n", "utf8");
  mkdirSync(join(dir, "src"), { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function insertToolThread(db: DB, id: string, workdir: string) {
  return insertThread(db, {
    id,
    project_id: null,
    name: `工具会话-${id}`,
    kind: "external",
    runtime: "claude",
    host: "tool-test-host",
    workdir,
  });
}

/** Register a write-risk echo tool exercising every validator keyword. */
function registerEchoTool(registry: ToolRegistry) {
  registry.register({
    name: "test.echo",
    title: "回显测试工具",
    description: "测试用回显工具（写入级）",
    source: "plugin",
    plugin_id: "test.plugin",
    risk_level: "write",
    input_schema: {
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string", minLength: 1, maxLength: 64 },
        count: { type: "integer", minimum: 1, maximum: 5 },
        mode: { enum: ["fast", "slow"] },
      },
      additionalProperties: false,
    },
    handler: (input) => ({
      echo: String(input.message ?? ""),
      count: input.count ?? 1,
      mode: input.mode ?? "fast",
    }),
  });
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function collectEvents(): LiveEventEnvelope[] {
  resetLiveEventBusForTest();
  const seen: LiveEventEnvelope[] = [];
  subscribeLiveEvents((ev) => seen.push(ev));
  return seen;
}

function eventsOfType(seen: LiveEventEnvelope[], type: string): LiveEventEnvelope[] {
  return seen.filter((ev) => ev.type === type);
}

// ---------------------------------------------------------------------------
// JSON Schema validator
// ---------------------------------------------------------------------------

test("json schema validator covers type, required, enum, bounds, lengths, additionalProperties", () => {
  const schema = {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 2, maxLength: 8 },
      age: { type: "integer", minimum: 1, maximum: 120 },
      role: { enum: ["admin", "viewer"] },
      tags: { type: "array", items: { type: "string" }, minItems: 1 },
      nested: {
        type: "object",
        required: ["deep"],
        properties: { deep: { type: "number" } },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  };

  // Valid payload passes.
  assert.deepEqual(
    validateJsonSchemaValue(schema, {
      name: "ada",
      age: 36,
      role: "admin",
      tags: ["x"],
      nested: { deep: 1.5 },
    }),
    [],
  );

  // Missing required + wrong primitive type.
  const bad = validateJsonSchemaValue(schema, { age: "nope", extra: 1 });
  assert.ok(bad.some((i) => i.message.includes("缺少必填字段 name")));
  assert.ok(bad.some((i) => i.path === "$.age" && i.message.includes("类型必须是 integer")));
  assert.ok(bad.some((i) => i.message.includes("额外字段")));

  // Bounds & lengths.
  const bounds = validateJsonSchemaValue(schema, {
    name: "x",
    age: 200,
    role: "guest",
    tags: [],
    nested: { deep: 1 },
  });
  assert.ok(bounds.some((i) => i.path === "$.name" && i.message.includes("长度必须 >=")));
  assert.ok(bounds.some((i) => i.path === "$.age" && i.message.includes("必须 <=")));
  assert.ok(bounds.some((i) => i.path === "$.role" && i.message.includes("枚举")));
  assert.ok(bounds.some((i) => i.path === "$.tags" && i.message.includes("数组长度必须 >=")));

  // Recursion into nested objects: missing required deep + extra nested key.
  const nested = validateJsonSchemaValue(schema, { name: "ada", nested: { oops: true } });
  assert.ok(nested.some((i) => i.path === "$.nested.deep" && i.message.includes("缺少必填字段")));
  assert.ok(nested.some((i) => i.path === "$.nested" && i.message.includes("额外字段")));

  // Integer vs number: a non-integer float fails integer typing.
  const int = validateJsonSchemaValue(
    { type: "object", properties: { n: { type: "integer" } } },
    { n: 1.5 },
  );
  assert.equal(int.length, 1);

  // Null / boolean / union types.
  assert.equal(validateJsonSchemaValue({ type: "null" }, null).length, 0);
  assert.equal(validateJsonSchemaValue({ type: "boolean" }, true).length, 0);
  assert.equal(
    validateJsonSchemaValue({ type: ["string", "number"] }, 42).length,
    0,
  );
  assert.equal(
    validateJsonSchemaValue({ type: ["string", "number"] }, true).length,
    1,
  );
});

// ---------------------------------------------------------------------------
// Registry, policy persistence & pipeline guards
// ---------------------------------------------------------------------------

test("tool registry registers built-ins, validates names, persists policy overrides, exposes MCP names", () => {
  const { db, cleanup } = makeMemoryDb();
  try {
    const registry = createToolRegistry(db);

    // Built-in reference tools come pre-registered with proper MCP namespacing.
    const tools = registry.listTools();
    assert.equal(tools.length, 3);
    for (const expected of [
      "conflux.workspace.list_files",
      "conflux.workspace.read_file",
      "conflux.workspace.run_command",
    ]) {
      const tool = tools.find((t) => t.name === expected);
      assert.ok(tool, `missing builtin tool ${expected}`);
      assert.equal(tool!.mcp_name, toMcpToolName(expected));
    }
    assert.equal(toMcpToolName("conflux.workspace.list_files"), "conflux_tool__conflux__workspace__list_files");
    assert.equal(toMcpToolName("github/list_prs"), "conflux_tool__github__list_prs");
    assert.equal(registry.getDescriptor("conflux.workspace.list_files")?.risk_level, "read");
    assert.equal(registry.getDescriptor("conflux.workspace.run_command")?.risk_level, "write");

    // Names must be dotted namespaces without "__" so the mapping stays reversible.
    assert.throws(
      () =>
        registry.register({
          name: "bad",
          title: "T",
          description: "D",
          risk_level: "read",
          input_schema: { type: "object" },
          handler: () => ({}),
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.throws(
      () =>
        registry.register({
          name: "x__y",
          title: "T",
          description: "D",
          risk_level: "read",
          input_schema: { type: "object" },
          handler: () => ({}),
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );

    registerEchoTool(registry);
    assert.throws(
      () => registerEchoTool(registry),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
    );

    // Policy overrides persist into tool_policies and merge back into descriptors.
    const patched = registry.updateToolPolicy("test.echo", {
      expose_to_mcp: false,
      always_trusted: true,
    });
    assert.equal(patched.expose_to_mcp, false);
    assert.equal(patched.always_trusted, true);
    assert.equal(patched.enabled, true);
    const row = db
      .prepare(`SELECT * FROM tool_policies WHERE tool_name = ?`)
      .get("test.echo") as { enabled: number; expose_to_mcp: number; always_trusted: number };
    assert.equal(row.expose_to_mcp, 0);
    assert.equal(row.always_trusted, 1);
    assert.equal(row.enabled, 1);

    // Unregister removes it and notifies change listeners.
    let changed = 0;
    const unsubscribe = registry.onToolsChanged(() => {
      changed += 1;
    });
    registry.unregister("test.echo");
    unsubscribe();
    assert.equal(changed, 1);
    assert.equal(registry.listTools().some((t) => t.name === "test.echo"), false);
    assert.throws(
      () => registry.unregister("test.echo"),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );
    assert.throws(
      () => registry.updateToolPolicy("missing.tool", { enabled: false }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );
  } finally {
    cleanup();
  }
});

test("invoke pipeline: read auto-allows, validates JSON Schema, rejects unknown/disabled tools", async () => {
  const { db, cleanup } = makeMemoryDb();
  const ws = makeWorkspace();
  try {
    const registry = createToolRegistry(db);
    const seen = collectEvents();
    const thread = insertToolThread(db, "thr-tools-read", ws.dir);

    // read tools auto-allow immediately and leave a succeeded audit row.
    const read = await registry.invoke(
      "conflux.workspace.list_files",
      {},
      { callerKind: "ui", threadId: thread.id },
    );
    assert.equal(read.status, "succeeded");
    assert.equal(read.output_summary !== null, true);
    const entries = (read.output as { entries: Array<{ name: string }> }).entries;
    assert.ok(entries.some((e) => e.name === "hello.txt"));
    const row = db
      .prepare(`SELECT * FROM tool_invocations WHERE id = ?`)
      .get(read.invocation_id) as { status: string; caller_kind: string; thread_id: string };
    assert.equal(row.status, "succeeded");
    assert.equal(row.caller_kind, "ui");
    assert.equal(row.thread_id, thread.id);
    assert.ok(eventsOfType(seen, "tool.executed").some((ev) => ev.payload.invocation_id === read.invocation_id));

    // Missing required field / enum / bounds / extra keys -> INVALID_INPUT.
    registerEchoTool(registry);
    const invalidCases: Array<[string, Record<string, unknown>, string]> = [
      ["missing required", { count: 2 }, "缺少必填字段 message"],
      ["minLength", { message: "" }, "长度必须 >="],
      ["maximum", { message: "hi", count: 99 }, "必须 <= 5"],
      ["enum", { message: "hi", mode: "nope" }, "枚举值"],
      ["additionalProperties", { message: "hi", rogue: true }, "额外字段"],
    ];
    for (const [label, input, expected] of invalidCases) {
      await assert.rejects(
        () => registry.invoke("test.echo", input, { threadId: thread.id }),
        (err: unknown) => {
          const message = String((err as Error).message);
          return message.includes("INVALID_INPUT") && message.includes(expected);
        },
        `expected INVALID_INPUT for ${label}`,
      );
    }

    // Unknown / disabled tools are rejected with typed errors and no rows.
    await assert.rejects(
      () => registry.invoke("nope.tool", {}),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );
    registry.updateToolPolicy("test.echo", { enabled: false });
    await assert.rejects(
      () => registry.invoke("test.echo", { message: "hi" }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403,
    );
    const disabledRows = db
      .prepare(`SELECT COUNT(*) AS c FROM tool_invocations WHERE tool_name = ?`)
      .get("test.echo") as { c: number };
    assert.equal(disabledRows.c, 0, "rejected calls must not leave audit rows");
  } finally {
    cleanup();
    ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3-tier approval governance
// ---------------------------------------------------------------------------

test("approval tiers: allow_session scopes by thread, allow_once does not persist, allow_always flips tool_policies", async () => {
  const { db, cleanup } = makeMemoryDb();
  const wsA = makeWorkspace();
  const wsB = makeWorkspace();
  try {
    const registry = createToolRegistry(db);
    registerEchoTool(registry);
    const seen = collectEvents();
    const threadA = insertToolThread(db, "thr-echo-a", wsA.dir);

    // --- allow_session: grants the (thread, tool) pair only ---
    const invokeSession = registry.invoke("test.echo", { message: "one" }, {
      callerKind: "ui",
      threadId: threadA.id,
      approvalTimeoutMs: 60_000,
    });
    await waitFor(() => (registry.listPendingApprovals().length > 0 ? true : undefined), "pending");
    const pending1 = registry.listPendingApprovals()[0];
    assert.equal(pending1.tool_name, "test.echo");
    assert.equal(pending1.risk_level, "write");
    assert.equal(pending1.thread_id, threadA.id);
    assert.ok(eventsOfType(seen, "tool.approval.requested").some((ev) => ev.payload.invocation_id === pending1.invocation_id));
    await registry.resolveToolApproval(pending1.invocation_id, "allow_session");
    const sessionResult = await invokeSession;
    assert.equal(sessionResult.status, "succeeded");
    assert.equal(sessionResult.decision, "allow_session");

    // Same thread + tool: auto-allowed from the in-memory session set.
    const again = await registry.invoke("test.echo", { message: "two" }, { threadId: threadA.id });
    assert.equal(again.status, "succeeded");
    assert.equal(again.decision, null);
    assert.equal(
      registry.listPendingApprovals().length,
      0,
      "session-allowed calls must not create a new approval",
    );

    // Another thread still needs approval (session scope is per thread).
    const threadB = insertToolThread(db, "thr-echo-b", wsB.dir);
    const invokeB = registry.invoke("test.echo", { message: "three" }, {
      threadId: threadB.id,
      approvalTimeoutMs: 60_000,
    });
    await waitFor(() => (registry.listPendingApprovals().length > 0 ? true : undefined), "pending B");
    await registry.resolveToolApproval(registry.listPendingApprovals()[0].invocation_id, "allow_once");
    const onceResult = await invokeB;
    assert.equal(onceResult.status, "succeeded");
    assert.equal(onceResult.decision, "allow_once");

    // allow_once does NOT persist: threadB's next call asks again.
    const invokeB2 = registry.invoke("test.echo", { message: "four" }, {
      threadId: threadB.id,
      approvalTimeoutMs: 60_000,
    });
    await waitFor(() => (registry.listPendingApprovals().length > 0 ? true : undefined), "pending B2");
    const pendingB2 = registry.listPendingApprovals()[0];

    // --- allow_always: persists always_trusted into tool_policies ---
    await registry.resolveToolApproval(pendingB2.invocation_id, "allow_always");
    const alwaysResult = await invokeB2;
    assert.equal(alwaysResult.status, "succeeded");
    const policy = db
      .prepare(`SELECT always_trusted FROM tool_policies WHERE tool_name = ?`)
      .get("test.echo") as { always_trusted: number };
    assert.equal(policy.always_trusted, 1);

    // Now every caller (no thread id at all) is auto-allowed.
    const global = await registry.invoke("test.echo", { message: "five" }, { threadId: null });
    assert.equal(global.status, "succeeded");
    assert.equal(registry.listPendingApprovals().length, 0);

    // Flipping the policy off restores the approval gate.
    registry.updateToolPolicy("test.echo", { always_trusted: false });
    const gated = registry.invoke("test.echo", { message: "six" }, {
      threadId: null,
      approvalTimeoutMs: 60_000,
    });
    await waitFor(() => (registry.listPendingApprovals().length > 0 ? true : undefined), "pending after untrust");
    await registry.resolveToolApproval(registry.listPendingApprovals()[0].invocation_id, "deny");
    const denied = await gated;
    assert.equal(denied.status, "denied");
    assert.equal(denied.error_code, "APPROVAL_DENIED");
    const deniedRow = db
      .prepare(`SELECT * FROM tool_invocations WHERE id = ?`)
      .get(denied.invocation_id) as { status: string; decision: string };
    assert.equal(deniedRow.status, "denied");
    assert.equal(deniedRow.decision, "deny");
    assert.ok(eventsOfType(seen, "tool.approval.resolved").some((ev) => ev.payload.decision === "deny"));

    // Double-deciding the same approval is a conflict.
    await assert.rejects(
      () => registry.resolveToolApproval(denied.invocation_id, "allow_once"),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
    );
    await assert.rejects(
      () => registry.resolveToolApproval(999999, "deny"),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );
  } finally {
    cleanup();
    wsA.cleanup();
    wsB.cleanup();
  }
});

test("approval timeout fails closed as denied with APPROVAL_TIMEOUT", async () => {
  const { db, cleanup } = makeMemoryDb();
  try {
    const registry = createToolRegistry(db);
    registerEchoTool(registry);
    collectEvents();

    const timedOut = await registry.invoke("test.echo", { message: "slow" }, {
      approvalTimeoutMs: 120,
      threadId: null,
    });
    assert.equal(timedOut.status, "denied");
    assert.equal(timedOut.error_code, "APPROVAL_TIMEOUT");
    assert.equal(timedOut.output, null);
    const row = db
      .prepare(`SELECT * FROM tool_invocations WHERE id = ?`)
      .get(timedOut.invocation_id) as { status: string; error_code: string };
    assert.equal(row.status, "denied");
    assert.equal(row.error_code, "APPROVAL_TIMEOUT");
    // The waiter is gone: a late decision fails closed without resurrecting it.
    await assert.rejects(
      () => registry.resolveToolApproval(timedOut.invocation_id, "allow_once"),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
    );
  } finally {
    cleanup();
  }
});

test("execution timeout and 64 KB output truncation are audited", async () => {
  const { db, cleanup } = makeMemoryDb();
  try {
    const registry = createToolRegistry(db);

    // Handler exceeds its per-tool timeout: aborted, row marked timed_out.
    registry.register({
      name: "test.sleep",
      title: "睡眠工具",
      description: "睡一段时间",
      risk_level: "read",
      input_schema: { type: "object", properties: { ms: { type: "number" } }, additionalProperties: false },
      timeoutMs: 250,
      handler: (input) =>
        new Promise((resolve) => setTimeout(() => resolve({ slept: input.ms }), 900)),
    });
    const timedOut = await registry.invoke("test.sleep", { ms: 900 }, { threadId: null });
    assert.equal(timedOut.status, "timed_out");
    assert.equal(timedOut.error_code, "EXECUTION_TIMEOUT");
    assert.ok(timedOut.error_message?.includes("250"));
    const row = db
      .prepare(`SELECT status FROM tool_invocations WHERE id = ?`)
      .get(timedOut.invocation_id) as { status: string };
    assert.equal(row.status, "timed_out");

    // Handler errors surface as failed with the thrown message.
    registry.register({
      name: "test.boom",
      title: "抛错工具",
      description: "总是抛错",
      risk_level: "read",
      input_schema: { type: "object" },
      handler: () => {
        throw new Error("boom-marker");
      },
    });
    const failed = await registry.invoke("test.boom", {}, { threadId: null });
    assert.equal(failed.status, "failed");
    assert.equal(failed.error_message, "boom-marker");

    // 64 KB cap: oversized output is truncated and flagged.
    registry.register({
      name: "test.big",
      title: "大输出工具",
      description: "返回超大文本",
      risk_level: "read",
      input_schema: { type: "object" },
      handler: () => ({ text: "x".repeat(200_000) }),
    });
    const big = await registry.invoke("test.big", {}, { threadId: null });
    assert.equal(big.truncated, true);
    assert.equal(typeof big.output, "string");
    assert.ok((big.output as string).length <= 64 * 1024);
    assert.ok(big.output_summary !== null && big.output_summary.length <= 4000);

    // Within the cap: passthrough without truncation.
    registry.register({
      name: "test.small",
      title: "小输出工具",
      description: "返回小文本",
      risk_level: "read",
      input_schema: { type: "object" },
      handler: () => ({ text: "ok" }),
    });
    const small = await registry.invoke("test.small", {}, { threadId: null });
    assert.equal(small.truncated, false);
    assert.deepEqual(small.output, { text: "ok" });

    // Audit listing filters by tool_name/status and caps at limit.
    const byName = registry.listInvocations({ tool_name: "test.big" });
    assert.ok(byName.invocations.every((r) => r.tool_name === "test.big"));
    assert.equal(byName.more, false);
    const succeededOnly = registry.listInvocations({ status: "succeeded" });
    assert.ok(succeededOnly.invocations.every((r) => r.status === "succeeded"));
    assert.ok(succeededOnly.invocations.length >= 2);
    const limited = registry.listInvocations({ limit: 1 });
    assert.equal(limited.invocations.length, 1);
    assert.equal(limited.more, true);
    assert.equal(registry.getInvocation(timedOut.invocation_id)?.status, "timed_out");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// HTTP /tools endpoints
// ---------------------------------------------------------------------------

test("HTTP /tools endpoints: inventory, policy PATCH, invoke, async approval decide, audit", async () => {
  const dataDir = tempDir("cfx-tools-http-data-");
  const ws = makeWorkspace();
  const app = await startHttpServer({ host: "127.0.0.1", port: 0, overrideDataDir: dataDir });
  try {
    // Seed a caller thread with the temp workspace dir through a second handle
    // onto the same SQLite file (POST /threads would spawn a real CLI).
    const threadId = "http-tools-thread";
    const seedDb = openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db"), scope: "global" });
    try {
      insertThread(seedDb, {
        id: threadId,
        project_id: null,
        name: "HTTP 工具会话",
        kind: "external",
        runtime: "claude",
        workdir: ws.dir,
      });
    } finally {
      stopWalCheckpoint(seedDb);
      if (seedDb.open) seedDb.close();
    }

    // Inventory: 3 built-ins + pending approvals list.
    const listRes = await app.inject({ method: "GET", url: "/tools" });
    assert.equal(listRes.statusCode, 200);
    const inventory = listRes.json();
    assert.equal(inventory.tools.length, 3);
    assert.ok(Array.isArray(inventory.pending_approvals));
    assert.ok(typeof inventory.listed_at === "string");
    const listTool = inventory.tools.find(
      (t: { name: string }) => t.name === "conflux.workspace.list_files",
    );
    assert.equal(listTool.mcp_name, "conflux_tool__conflux__workspace__list_files");

    // Policy PATCH persists and emits tool.updated / notifies MCP bridge.
    const seen = collectEvents();
    const patchRes = await app.inject({
      method: "PATCH",
      url: "/tools/conflux.workspace.list_files/policy",
      payload: { expose_to_mcp: false },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().tool.expose_to_mcp, false);
    assert.ok(eventsOfType(seen, "tool.updated").length > 0);
    const badPatch = await app.inject({
      method: "PATCH",
      url: "/tools/missing.tool/policy",
      payload: { enabled: false },
    });
    assert.equal(badPatch.statusCode, 404);
    await app.inject({
      method: "PATCH",
      url: "/tools/conflux.workspace.list_files/policy",
      payload: { expose_to_mcp: true },
    });

    // read tool invoke via UI: succeeds directly with the thread's workdir.
    const invokeRead = await app.inject({
      method: "POST",
      url: "/tools/conflux.workspace.list_files/invoke",
      payload: { input: {}, thread_id: threadId },
    });
    assert.equal(invokeRead.statusCode, 200);
    assert.equal(invokeRead.json().status, "succeeded");
    assert.ok(
      JSON.stringify(invokeRead.json().output).includes("hello.txt"),
    );

    // Unknown tool / bad input / missing workdir errors map to envelopes.
    const notFound = await app.inject({
      method: "POST",
      url: "/tools/nope.tool/invoke",
      payload: { input: {} },
    });
    assert.equal(notFound.statusCode, 404);
    const badInput = await app.inject({
      method: "POST",
      url: "/tools/conflux.workspace.read_file/invoke",
      payload: { input: {} },
    });
    assert.equal(badInput.statusCode, 400);
    assert.ok(String(badInput.json().message).includes("INVALID_INPUT"));
    const noThread = await app.inject({
      method: "POST",
      url: "/tools/conflux.workspace.list_files/invoke",
      payload: { input: {} },
    });
    assert.equal(noThread.statusCode, 400);

    // write tool with async_approval: returns pending envelope immediately.
    const asyncInvoke = await app.inject({
      method: "POST",
      url: "/tools/conflux.workspace.run_command/invoke",
      payload: {
        input: { command: "echo conflux-tools-http-ok", timeout_ms: 5000 },
        thread_id: threadId,
        async_approval: true,
      },
    });
    assert.equal(asyncInvoke.statusCode, 200);
    const pendingPayload = asyncInvoke.json() as ToolInvokeResponse;
    assert.equal(pendingPayload.status, "pending_approval");
    assert.equal(pendingPayload.approval?.tool_name, "conflux.workspace.run_command");
    assert.equal(pendingPayload.approval?.caller_kind, "ui");
    assert.equal(pendingPayload.approval?.thread_id, threadId);

    // Approvals inbox lists it; decide with a bad decision / id is rejected.
    const approvalsRes = await app.inject({ method: "GET", url: "/tools/approvals" });
    assert.equal(approvalsRes.statusCode, 200);
    assert.ok(
      approvalsRes.json().approvals.some(
        (a: { invocation_id: number }) => a.invocation_id === pendingPayload.invocation_id,
      ),
    );
    const badDecision = await app.inject({
      method: "POST",
      url: `/tools/approvals/${pendingPayload.invocation_id}/decide`,
      payload: { decision: "maybe" },
    });
    assert.equal(badDecision.statusCode, 400);
    const badId = await app.inject({
      method: "POST",
      url: "/tools/approvals/999999/decide",
      payload: { decision: "deny" },
    });
    assert.equal(badId.statusCode, 404);

    // allow_once completes the detached invocation in the background.
    const decideRes = await app.inject({
      method: "POST",
      url: `/tools/approvals/${pendingPayload.invocation_id}/decide`,
      payload: { decision: "allow_once" },
    });
    assert.equal(decideRes.statusCode, 200);
    assert.equal(decideRes.json().tool_name, "conflux.workspace.run_command");
    const deadline = Date.now() + 10_000;
    let completedRow: { id: number; status: string; decision: string; output_summary: string | null } | undefined;
    for (;;) {
      const auditRes = await app.inject({
        method: "GET",
        url: `/tools/invocations?tool_name=${encodeURIComponent("conflux.workspace.run_command")}`,
      });
      const rows = auditRes.json().invocations as Array<{
        id: number;
        status: string;
        decision: string;
        output_summary: string | null;
      }>;
      completedRow = rows.find((r) => r.id === pendingPayload.invocation_id && r.status === "succeeded");
      if (completedRow) break;
      if (Date.now() > deadline) throw new Error("detached invocation never completed");
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(completedRow!.decision, "allow_once");
    assert.ok(completedRow!.output_summary?.includes("conflux-tools-http-ok"));
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Dynamic MCP exposure
// ---------------------------------------------------------------------------

test("dynamic MCP exposure: namespaced tools listed, invoked through the gateway, toggled by policy", async () => {
  const { db, cleanup } = makeMemoryDb();
  const ws = makeWorkspace();
  try {
    const registry = createToolRegistry(db);
    const caller = insertToolThread(db, "mcp-tools-caller", ws.dir);

    const server = await createMcpServer(db, caller.id, {}, { toolRegistry: registry });
    const client = new Client({ name: "tools-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // All enabled + exposed registry tools are mirrored under conflux_tool__
      // names alongside the golden mesh tools.
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      assert.ok(names.includes("conflux_tool__conflux__workspace__list_files"));
      assert.ok(names.includes("conflux_tool__conflux__workspace__read_file"));
      assert.ok(names.includes("conflux_tool__conflux__workspace__run_command"));
      assert.ok(names.includes("list_peers"), "golden mesh tools stay registered");

      // read tool via MCP runs through the gateway with callerKind mcp.
      const readCall = await client.callTool({
        name: "conflux_tool__conflux__workspace__list_files",
        arguments: {},
      });
      assert.equal(readCall.isError, undefined);
      const readPayload = JSON.parse(
        (readCall.content as Array<{ text: string }>)[0].text,
      ) as ToolInvokeResponse;
      assert.equal(readPayload.status, "succeeded");
      assert.equal(readPayload.caller_kind, "mcp");
      assert.equal(readPayload.thread_id, caller.id);
      assert.ok(JSON.stringify(readPayload.output).includes("hello.txt"));
      const mcpRow = db
        .prepare(`SELECT * FROM tool_invocations WHERE id = ?`)
        .get(readPayload.invocation_id) as { caller_kind: string; thread_id: string };
      assert.equal(mcpRow.caller_kind, "mcp");
      assert.equal(mcpRow.thread_id, caller.id);

      // write tool via MCP routes into the 3-tier approval inbox.
      const runCallPromise = client.callTool({
        name: "conflux_tool__conflux__workspace__run_command",
        arguments: { command: "echo mcp-tools-bridge-ok", timeout_ms: 5000 },
      });
      await waitFor(() => (registry.listPendingApprovals().length > 0 ? true : undefined), "mcp pending");
      const pending = registry.listPendingApprovals()[0];
      assert.equal(pending.caller_kind, "mcp");
      assert.equal(pending.thread_id, caller.id);
      assert.equal(pending.tool_name, "conflux.workspace.run_command");
      await registry.resolveToolApproval(pending.invocation_id, "allow_once");
      const runCall = await runCallPromise;
      assert.equal(runCall.isError, undefined);
      const runPayload = JSON.parse(
        (runCall.content as Array<{ text: string }>)[0].text,
      ) as ToolInvokeResponse;
      assert.equal(runPayload.status, "succeeded");
      assert.ok(JSON.stringify(runPayload.output).includes("mcp-tools-bridge-ok"));

      // Disabling expose_to_mcp (through the policy patch path) removes the
      // tool from listings; re-enlisting brings it back.
      registry.updateToolPolicy("conflux.workspace.run_command", { expose_to_mcp: false });
      const afterHide = await client.listTools();
      assert.equal(
        afterHide.tools.some((t) => t.name === "conflux_tool__conflux__workspace__run_command"),
        false,
      );
      registry.updateToolPolicy("conflux.workspace.run_command", { expose_to_mcp: true });
      const afterShow = await client.listTools();
      assert.equal(
        afterShow.tools.some((t) => t.name === "conflux_tool__conflux__workspace__run_command"),
        true,
      );

      // Disabling a tool also hides it (enabled && expose_to_mcp).
      registry.updateToolPolicy("conflux.workspace.list_files", { enabled: false });
      const afterDisable = await client.listTools();
      assert.equal(
        afterDisable.tools.some((t) => t.name === "conflux_tool__conflux__workspace__list_files"),
        false,
      );
      // Invalid MCP input (SDK zod shape) is rejected before reaching the handler.
      const badCall = await client.callTool({
        name: "conflux_tool__conflux__workspace__read_file",
        arguments: { path: "" },
      });
      assert.equal(badCall.isError, true);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    setToolRegistry(null);
    cleanup();
    ws.cleanup();
  }
});