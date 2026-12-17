import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Options as ClaudeSdkOptions,
  Query as ClaudeSdkQuery,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import type { LiveEventEnvelope } from "@conflux/shared";
import { claudeAdapter } from "../core/managed-claude/adapter.js";
import {
  spawnClaudeSdkProcess,
  type ClaudeSdkQueryFn,
} from "../core/managed-claude/sdk-connection.js";
import { normalizeNotification as normalizeCodexNotification } from "../core/managed-codex/events.js";
import {
  codexAdapter,
  codexApprovalPolicy,
} from "../core/managed-codex/adapter.js";
import { antigravityAdapter, defaultAcpLaunch, normalizeAcpUsage } from "../core/managed-acp/adapter.js";
import { AcpStreamConnection } from "../core/managed-acp/connection.js";
import type { RuntimeAdapter } from "../core/managed/adapter.js";
import {
  resetLiveEventBusForTest,
  subscribeLiveEvents,
} from "../core/event-bus.js";
import { ThreadManager, onThreadTurnFinalized, resolveSafeEmbeddedContext } from "../core/threads/executor.js";
import {
  getThread,
  listThreadEvents,
} from "../core/threads/store.js";
import {
  createWorkflow,
  getWorkflow,
  validateWorkflowSteps,
} from "../core/workflows.js";
import { makeDb } from "./helpers.js";

async function waitFor<T>(
  fn: () => T | undefined | null | false,
  label: string,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

// ---------------------------------------------------------------------------
// Mock Claude Agent SDK (leaner Pass 2 variant with elicitation / account /
// thinking / flag-settings support).
// ---------------------------------------------------------------------------

interface MockSdk {
  queryFn: ClaudeSdkQueryFn;
  options: () => ClaudeSdkOptions | undefined;
  push: (msg: Record<string, unknown>) => void;
  calls: (method: string) => unknown[][];
  answer: (method: string, value: unknown) => void;
  fail: (method: string, message: string) => void;
  /** Invoke the captured onElicitation callback as the SDK would. */
  elicit: (
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ action: string; content?: Record<string, unknown> } | null>;
}

function createMockSdk(): MockSdk {
  let capturedOptions: ClaudeSdkOptions | undefined;
  const calls: Record<string, unknown[][]> = {};
  const answers = new Map<string, unknown>();
  const failures = new Map<string, Error>();
  const frames: SDKMessage[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  let elicitationCb: (((
    request: Record<string, unknown>,
    opts: { signal: AbortSignal },
  ) => Promise<{ action: string; content?: Record<string, unknown> } | null>) | null) = null;

  const notify = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const record = (method: string, args: unknown[]) => {
    (calls[method] ??= []).push(args);
  };
  const invoke = async (method: string, args: unknown[], fallback: unknown) => {
    record(method, args);
    const failure = failures.get(method);
    if (failure) throw failure;
    return answers.has(method) ? answers.get(method) : fallback;
  };

  const methods: Record<string, (...args: unknown[]) => unknown> = {
    supportedCommands: async () => [],
    interrupt: async () => undefined,
    close: () => {
      ended = true;
      notify();
    },
    accountInfo: () => invoke("accountInfo", [], null),
    setMaxThinkingTokens: (tokens: unknown, display: unknown) =>
      invoke("setMaxThinkingTokens", [tokens, display], undefined),
    applyFlagSettings: (settings: unknown) => invoke("applyFlagSettings", [settings], undefined),
    setModel: async () => undefined,
  };

  const queryFn: ClaudeSdkQueryFn = ({ prompt, options }) => {
    capturedOptions = options;
    elicitationCb = (options as ClaudeSdkOptions & {
      onElicitation?: typeof elicitationCb;
    }).onElicitation ?? null;
    void (async () => {
      for await (const _msg of prompt as AsyncIterable<SDKUserMessage>) {
        // drain user messages
      }
    })().catch(() => {});
    async function* stream(): AsyncGenerator<SDKMessage, void> {
      while (!ended) {
        const next = frames.shift();
        if (next) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
    const query = stream() as unknown as Record<string, unknown>;
    for (const name of Object.keys(methods)) {
      Object.defineProperty(query, name, {
        get: () => methods[name],
      });
    }
    return query as unknown as ClaudeSdkQuery;
  };

  return {
    queryFn,
    options: () => capturedOptions,
    push: (msg) => {
      frames.push(msg as SDKMessage);
      notify();
    },
    calls: (method) => calls[method] ?? [],
    answer: (method, value) => answers.set(method, value),
    fail: (method, message) => failures.set(method, new Error(message)),
    elicit: async (request, signal) => {
      if (!elicitationCb) throw new Error("onElicitation was not wired");
      return elicitationCb(request, { signal: signal ?? new AbortController().signal });
    },
  };
}

function makeSdkManager(
  db: ReturnType<typeof makeDb>["db"],
  mock: MockSdk,
) {
  const adapter: RuntimeAdapter = {
    ...claudeAdapter,
    defaultLaunch: (launchDb, spec, opts) => {
      const base = claudeAdapter.defaultLaunch(launchDb, spec, opts);
      return {
        ...base,
        executable: "claude",
        args: [],
        env: {},
        cwd: spec.workdir,
        sdkOptions: {
          ...base.sdkOptions,
          mcpConfigPath: null,
        },
      };
    },
    spawnProcess: (launch, handlers) =>
      spawnClaudeSdkProcess(launch, handlers, async () => mock.queryFn),
  };
  return new ThreadManager(db, { adapters: { claude: adapter }, liveFrameIntervalMs: 0 });
}

function collectEvents(threadId: string): LiveEventEnvelope[] {
  const out: LiveEventEnvelope[] = [];
  subscribeLiveEvents((ev) => {
    if (ev.type === "thread.event" && ev.thread_id === threadId) out.push(ev);
    if (ev.type.startsWith("thread.elicitation.") && ev.thread_id === threadId) out.push(ev);
  });
  return out;
}

test("Item 6: promptSuggestions + includeHookEvents are enabled and suggestions stay ephemeral", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    const thread = await manager.createAndStartThread({
      runtime: "claude",
      name: "suggest",
      workdir: dataDir,
    });
    await waitFor(() => mock.options(), "sdk options captured");
    assert.equal(mock.options()!.promptSuggestions, true, "promptSuggestions must be requested");
    assert.equal(mock.options()!.includeHookEvents, true, "hook events must be requested");

    const events = collectEvents(thread.id);
    mock.push({
      type: "prompt_suggestion",
      suggestion: "接下来要不要补一个回归测试？",
      session_id: "s1",
      uuid: "u1",
    });
    const frameEv = await waitFor(
      () => events.find((e) => (e.payload.event as { payload?: { phase?: string } }).payload?.phase === "prompt_suggestion"),
      "ephemeral prompt_suggestion frame",
    );
    const frame = frameEv.payload.event as { ephemeral?: boolean; payload: { suggestion: string } };
    assert.equal(frame.ephemeral, true, "suggestions are live-only");
    assert.equal(frame.payload.suggestion, "接下来要不要补一个回归测试？");
    // Never persisted to the durable event log.
    await new Promise((r) => setTimeout(r, 50));
    const persisted = listThreadEvents(db, thread.id, 0, 500);
    assert.equal(
      persisted.some((e) => e.payload.phase === "prompt_suggestion"),
      false,
      "prompt suggestions must not pollute DB history",
    );
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Item 7: MCP elicitation round-trips through the SDK bridge, SSE and HTTP-facing state", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "elicit", workdir: dataDir });
    const events = collectEvents(thread.id);

    const elicitPromise = mock.elicit({
      serverName: "jira",
      message: "请提供工单编号",
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { ticket: { type: "string", title: "工单号" } },
        required: ["ticket"],
      },
    });
    const requested = await waitFor(
      () => events.find((e) => e.type === "thread.elicitation.requested"),
      "elicitation.requested broadcast",
    );
    const elicitation = requested.payload.elicitation as {
      request_id: string;
      server_name: string;
      mode: string;
      requested_schema: Record<string, unknown>;
    };
    assert.equal(elicitation.server_name, "jira");
    assert.equal(elicitation.mode, "form");
    assert.deepEqual(elicitation.requested_schema.required, ["ticket"]);
    assert.ok(elicitation.request_id.length > 0, "host assigns a request id");

    const detail = manager.getThreadDetail(thread.id)!;
    assert.equal(detail.pending_elicitations?.length, 1);
    assert.equal(detail.pending_elicitations![0].request_id, elicitation.request_id);

    const res = await manager.respondElicitation(thread.id, elicitation.request_id, "accept", {
      ticket: "CFX-471",
    });
    assert.deepEqual(res, { ok: true });
    const resolved = await waitFor(
      () => events.find((e) => e.type === "thread.elicitation.resolved") as
        | (LiveEventEnvelope & { payload: { action?: string; content?: { ticket?: string } } })
        | undefined,
      "elicitation.resolved broadcast",
    );
    assert.equal(resolved.payload.action, "accept");
    assert.equal(
      resolved.payload.content,
      undefined,
      "cleartext form values must not be broadcast on the global SSE bus",
    );
    assert.deepEqual(await elicitPromise, { action: "accept", content: { ticket: "CFX-471" } });
    assert.equal(manager.getThreadDetail(thread.id)!.pending_elicitations?.length ?? 0, 0, "resolved elicitations clear");

    // Decline path: wire response has no content.
    const declinePromise = mock.elicit({ serverName: "jira", message: "再问一次", mode: "form" });
    const req2 = await waitFor(
      () => events.find((e) => e.type === "thread.elicitation.requested" && e !== requested),
      "second elicitation",
    );
    const id2 = (req2.payload.elicitation as { request_id: string }).request_id;
    await manager.respondElicitation(thread.id, id2, "decline");
    assert.deepEqual(await declinePromise, { action: "decline" });

    // Unknown ids 404.
    const missing = await manager.respondElicitation(thread.id, "no-such", "cancel");
    assert.deepEqual(missing, { ok: false, status: 404, reason: "elicitation not found" });
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Item 7: elicitation classification normalizes schema/url for both runtimes", () => {
  const ctx = { threadId: "t1", activeTurnId: null };
  const claude = claudeAdapter.classifyServerRequest(
    "claude/elicitation",
    {
      serverName: "oauth-srv",
      message: "finish login",
      mode: "url",
      url: "javascript:alert(1)",
    },
    ctx,
  );
  assert.ok(claude.kind === "elicitation");
  if (claude.kind === "elicitation") {
    assert.equal(claude.elicitation.mode, "url");
    assert.equal(claude.elicitation.url ?? null, null, "non-http url must be dropped");
  }
  const codex = codexAdapter.classifyServerRequest(
    "mcpServer/elicitation/request",
    {
      threadId: "t1",
      turnId: null,
      serverName: "forms",
      mode: "form",
      message: "填一下",
      requestedSchema: { type: "object", properties: { a: { type: "string" } } },
    },
    ctx,
  );
  assert.ok(codex.kind === "elicitation");
  if (codex.kind === "elicitation") {
    assert.equal(codex.elicitation.runtime, "codex");
    assert.equal(codex.elicitation.server_name, "forms");
    assert.deepEqual(codex.elicitation.requested_schema?.properties, { a: { type: "string" } });
  }
  assert.deepEqual(codexAdapter.formatElicitationResponse?.("accept", { a: "1" }), {
    action: "accept",
    content: { a: "1" },
    _meta: null,
  });
  assert.deepEqual(codexAdapter.formatElicitationResponse?.("decline", undefined), {
    action: "decline",
    content: null,
    _meta: null,
  });
  assert.deepEqual(claudeAdapter.formatElicitationResponse?.("cancel", undefined), { action: "cancel" });
  // Thread mismatch is refused for both runtimes.
  const mismatch = codexAdapter.classifyServerRequest(
    "mcpServer/elicitation/request",
    { threadId: "other", mode: "form", message: "x" },
    ctx,
  );
  assert.ok(mismatch.kind === "refuse");
});

test("Item 7: stopping the thread cancels pending elicitations", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "el-stop", workdir: dataDir });
    const events = collectEvents(thread.id);
    const elicitPromise = mock.elicit({ serverName: "slow", message: "等待", mode: "form" });
    await waitFor(() => events.find((e) => e.type === "thread.elicitation.requested"), "requested");
    await manager.stopThread(thread.id);
    assert.deepEqual(await elicitPromise, { action: "cancel" });
    const resolved = (await waitFor(
      () => events.find((e) => e.type === "thread.elicitation.resolved"),
      "resolved on stop",
    )) as LiveEventEnvelope & { payload: { action?: string; reason?: string } };
    assert.equal(resolved.payload.action, "cancel");
    assert.equal(resolved.payload.reason, "thread stopped");
  } finally {
    cleanup();
  }
});

test("Item 8: accountInfo flows through the adapter and manager", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "acct", workdir: dataDir });
    mock.answer("accountInfo", {
      email: "dev@example.com",
      organization: "acme",
      subscriptionType: "pro",
      tokenSource: "oauth",
      apiProvider: "firstParty",
    });
    const res = await manager.getThreadAccount(thread.id);
    assert.equal(res.thread_id, thread.id);
    assert.equal(res.supported, true);
    assert.equal(res.account?.email, "dev@example.com");
    assert.equal(res.account?.plan, "pro");
    assert.equal(res.account?.auth_mode, "oauth");
    assert.equal(res.account?.api_provider, "firstParty");
    assert.deepEqual(res.rate_limits, []);

    mock.fail("accountInfo", "unsupported claude sdk method: accountInfo");
    const unsupported = await manager.getThreadAccount(thread.id);
    assert.equal(unsupported.supported, false, "an older CLI reads as unsupported, not an error");
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Item 8: Codex account read + rate-limit notification fold into the shared shapes", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const conn = {
    request: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "account/read") {
        return {
          account: { type: "chatgpt", email: "u@example.com", planType: "pro", workspaceName: "Acme" },
          userId: "u1",
          requiresOpenaiAuth: false,
        };
      }
      if (method === "account/rateLimits/read") {
        return {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 42.5, windowDurationMins: 300, resetsAt: 1760000000000 },
            secondary: { usedPercent: 91, windowDurationMins: 10080, resetsAt: 1760500000000 },
            rateLimitReachedType: null,
          },
        };
      }
      if (method === "account/usage/read") {
        return { summary: {}, dailyUsageBuckets: null };
      }
      throw new Error(`unexpected ${method}`);
    },
    respond: () => {},
  };
  const res = await codexAdapter.getAccountInfo!(conn, "t1");
  assert.equal(res!.account?.email, "u@example.com");
  assert.equal(res!.account?.plan, "pro");
  assert.equal(res!.account?.workspace, "Acme");
  assert.equal(res!.account?.auth_mode, "chatgpt");
  assert.equal(res!.rate_limits.length, 2);
  // A reported window length maps the slots onto the semantic 5h/7d buckets
  // shared with Claude, instead of the raw primary/secondary slot names.
  assert.deepEqual(
    res!.rate_limits.map((r) => [r.rate_limit_type, r.status, r.utilization, r.window_duration_mins]),
    [
      ["five_hour", "allowed", 42.5, 300],
      ["seven_day", "allowed_warning", 91, 10080],
    ],
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["account/read", "account/rateLimits/read", "account/usage/read"],
  );

  const notified = normalizeCodexNotification("account/rateLimits/updated", {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 100, resetsAt: 1760000000000 },
      secondary: null,
      rateLimitReachedType: "primary",
    },
  });
  assert.equal(notified!.payload.phase, "rate_limit");
  const limits = notified!.payload.rate_limits as Array<{ status: string; rate_limit_type: string }>;
  assert.equal(limits.length, 1);
  assert.equal(limits[0].status, "rejected");
  assert.equal(limits[0].rate_limit_type, "codex_primary");
});

test("Item 9: review/start maps targets exactly onto the wire protocol", async () => {
  const sent: unknown[] = [];
  const conn = {
    request: async (method: string, params?: unknown) => {
      if (method !== "review/start") throw new Error(`unexpected ${method}`);
      sent.push(params);
      return { turn: { id: "turn-r1" }, reviewThreadId: "t1" };
    },
    respond: () => {},
  };
  await codexAdapter.startReview!(conn, "t1", { type: "uncommitted" });
  await codexAdapter.startReview!(conn, "t1", { type: "base_branch", branch: "main" });
  await codexAdapter.startReview!(conn, "t1", { type: "commit", sha: "abc123" });
  await codexAdapter.startReview!(conn, "t1", { type: "custom", instructions: "重点看并发" });
  assert.deepEqual(sent, [
    { threadId: "t1", target: { type: "uncommittedChanges" } },
    { threadId: "t1", target: { type: "baseBranch", branch: "main" } },
    { threadId: "t1", target: { type: "commit", sha: "abc123", title: null } },
    { threadId: "t1", target: { type: "custom", instructions: "重点看并发" } },
  ]);
  await assert.rejects(
    () => claudeAdapter.startReview!(conn, "t1", { type: "uncommitted" }),
    /仅运行中的 Codex/,
  );
});

test("Item 9: live diff / patch / plan-delta notifications become ephemeral frames", () => {
  const diff = normalizeCodexNotification("turn/diff/updated", {
    threadId: "t1",
    turnId: "turn1",
    diff: "--- a/x.ts\n+++ b/x.ts\n",
  });
  assert.equal(diff!.type, "tool");
  assert.equal(diff!.payload.phase, "diff");
  assert.match(String(diff!.payload.diff), /\+\+\+ b\/x\.ts/);
  assert.equal(diff!.ephemeral, true);

  const outDelta = normalizeCodexNotification("item/fileChange/outputDelta", {
    threadId: "t1",
    turnId: "turn1",
    itemId: "it1",
    delta: "applying patch...",
  });
  assert.equal(outDelta!.type, "tool");
  assert.equal(outDelta!.payload.phase, "output_delta");
  assert.equal(outDelta!.payload.itemId, "it1");

  const patch = normalizeCodexNotification("item/fileChange/patchUpdated", {
    threadId: "t1",
    turnId: "turn1",
    itemId: "it1",
    changes: [
      { path: "src/a.ts", kind: "modify", diff: "@@ -1 +1 @@" },
      { path: "src/b.ts", kind: "add", diff: "@@ -0,0 +1 @@" },
    ],
  });
  assert.equal(patch!.payload.phase, "patch_updated");
  assert.deepEqual(patch!.payload.paths, ["src/a.ts", "src/b.ts"]);

  const plan = normalizeCodexNotification("item/plan/delta", {
    threadId: "t1",
    turnId: "turn1",
    itemId: "plan1",
    delta: "第一步：",
  });
  assert.equal(plan!.type, "status");
  assert.equal(plan!.payload.phase, "plan_delta");
  assert.equal(plan!.payload.delta, "第一步：");
});

test("Item 10/11: guardrails, sandbox, extra dirs and output schema ride the SDK options", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  const extraDir = mkdtempSync(join(tmpdir(), "parity2-extra-"));
  try {
    const thread = await manager.createAndStartThread({
      runtime: "claude",
      name: "guardrails",
      workdir: dataDir,
      max_budget_usd: 5.5,
      max_turns: 40,
      fallback_model: "claude-haiku-5-5",
      thinking_display: "omitted",
      additional_dirs: [extraDir, extraDir],
      sandbox_enabled: true,
      output_schema: { type: "object", properties: { ok: { type: "boolean" } } },
    });
    const options = await waitFor(() => mock.options(), "sdk options captured");
    assert.equal(options.maxBudgetUsd, 5.5);
    assert.equal(options.maxTurns, 40);
    assert.equal(options.fallbackModel, "claude-haiku-5-5");
    assert.deepEqual(options.thinking, { type: "adaptive", display: "omitted" });
    const canonicalExtraDir = realpathSync(extraDir);
    assert.deepEqual(options.additionalDirectories, [canonicalExtraDir], "dirs are resolved and deduped");
    assert.deepEqual(options.sandbox, { enabled: true });
    assert.deepEqual(options.outputFormat, {
      type: "json_schema",
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
    });

    // Persisted on the row and reflected through the decorated thread.
    const row = getThread(db, thread.id)!;
    assert.equal(row.max_budget_usd, 5.5);
    assert.equal(row.max_turns, 40);
    assert.equal(row.fallback_model, "claude-haiku-5-5");
    assert.equal(row.thinking_display, "omitted");
    assert.deepEqual(row.additional_dirs, [canonicalExtraDir]);
    assert.equal(row.sandbox_enabled, true);
    assert.deepEqual(row.output_schema, { type: "object", properties: { ok: { type: "boolean" } } });
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Item 10/11: guardrail validation rejects bad values at creation", async () => {
  const { db, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["max_budget_usd", { max_budget_usd: -1 }],
      ["max_budget_usd", { max_budget_usd: 999_999 }],
      ["max_turns", { max_turns: 0 }],
      ["max_turns", { max_turns: 1.5 }],
      ["thinking_display", { thinking_display: "verbose" }],
      ["additional_dirs", { additional_dirs: ["/definitely/not/here/" + Date.now()] }],
      ["additional_dirs", { additional_dirs: ["no\0nulls"] }],
      ["output_schema", { output_schema: [1, 2] as unknown as Record<string, unknown> }],
    ];
    for (const [field, body] of cases) {
      await assert.rejects(
        () =>
          manager.createAndStartThread({
            runtime: "claude",
            name: "bad",
            workdir: dataDir,
            ...body,
          }),
        (err: unknown) => {
          assert.match(String((err as Error).message), new RegExp(`无效的 ${field.replace("_", "_")}`));
          return true;
        },
        `${field} with ${JSON.stringify(body)} must be rejected`,
      );
    }
    // A file (not a directory) is refused too.
    const filePath = join(dataDir, "plain-file.txt");
    writeFileSync(filePath, "x", "utf8");
    await assert.rejects(
      () =>
        manager.createAndStartThread({
          runtime: "claude",
          name: "bad-file",
          workdir: dataDir,
          additional_dirs: [filePath],
        }),
      /不是目录/,
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("Item 10: thinking and flag-settings control requests reach the live SDK", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "think", workdir: dataDir });
    await waitFor(() => mock.options(), "sdk options captured");

    const res = await manager.setThreadThinking(thread.id, {
      max_thinking_tokens: 8000,
      thinking_display: "highlights",
    });
    assert.equal(res.supported, true);
    assert.equal(res.ok, true);
    assert.deepEqual(mock.calls("setMaxThinkingTokens"), [[8000, "highlights"]]);
    assert.equal(getThread(db, thread.id)!.thinking_display, "highlights", "display choice persists");

    // Display-only update: token budget param is omitted (undefined), not reset.
    await manager.setThreadThinking(thread.id, { thinking_display: null });
    assert.equal(mock.calls("setMaxThinkingTokens").length, 2);
    assert.equal(mock.calls("setMaxThinkingTokens")[1][0], undefined);
    assert.equal(mock.calls("setMaxThinkingTokens")[1][1], null);
    assert.equal(getThread(db, thread.id)!.thinking_display, null);

    // Privileged/unsafe keys (permissions, hooks, apiKeyHelper, env) must be rejected.
    await assert.rejects(
      () =>
        manager.applyThreadFlagSettings(thread.id, {
          permissions: { allow: ["Bash(git status)"] },
        }),
      /不允许通过 flag-settings 修改敏感或未知配置项/,
    );
    const flagRes = await manager.applyThreadFlagSettings(thread.id, {
      effortLevel: "high",
      fastMode: true,
    });
    assert.equal(flagRes.ok, true);
    assert.deepEqual(mock.calls("applyFlagSettings"), [[{ effortLevel: "high", fastMode: true }]]);

    await assert.rejects(
      () => manager.setThreadThinking(thread.id, {}),
      /至少提供/,
    );
    await assert.rejects(
      () => manager.setThreadThinking(thread.id, { max_thinking_tokens: -3 }),
      /max_thinking_tokens/,
    );
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Item 11: ACP launch carries --add-dir and --sandbox without unsupported --json-schema", () => {
  process.env.ACP_COMMAND = "/bin/fake-agent";
  const db = { name: null, prepare: () => ({ get: () => undefined }) } as unknown as Parameters<
    typeof defaultAcpLaunch
  >[0];
  const launch = defaultAcpLaunch(db, {
    id: "t1",
    name: "acp",
    runtime: "acp",
    workdir: "/repo",
    model: null,
    instructions: null,
    extra_env: null,
    additional_directories: ["/repo/a", "/repo/b"],
    sandbox_enabled: true,
    output_schema: { type: "object", properties: { n: { type: "number" } } },
  });
  const args = launch.args;
  const addDirIdx = args.indexOf("--add-dir");
  assert.notEqual(addDirIdx, -1);
  assert.deepEqual(args.slice(addDirIdx, addDirIdx + 4), ["--add-dir", "/repo/a", "--add-dir", "/repo/b"]);
  assert.ok(args.includes("--sandbox"));
  assert.equal(args.includes("--json-schema"), false, "agy acp rejects --json-schema");
  delete process.env.ACP_COMMAND;
});

test("Item 12: Claude hook / retry / recall / persist / fallback frames are ephemeral", () => {
  const hookStart = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "hook_started",
    hook_id: "h1",
    hook_name: "lint",
    hook_event: "PreToolUse",
  });
  assert.equal(hookStart!.payload.phase, "hook");
  assert.equal(hookStart!.payload.hookPhase, "started");
  assert.equal(hookStart!.ephemeral, true);

  const hookDone = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "hook_response",
    hook_id: "h1",
    hook_name: "lint",
    hook_event: "PreToolUse",
    output: "clean",
    outcome: "success",
  });
  assert.equal(hookDone!.payload.hookPhase, "completed");
  assert.equal(hookDone!.payload.outcome, "success");
  assert.equal(hookDone!.payload.text, "clean");

  const retry = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "api_retry",
    attempt: 2,
    max_retries: 10,
    retry_delay_ms: 1200,
    error_status: 529,
  });
  assert.equal(retry!.payload.phase, "api_retry");
  assert.equal(retry!.ephemeral, true, "api_retry is transient, the retried turn is the record");
  assert.equal(retry!.payload.retryDelayMs, 1200);

  const recall = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "memory_recall",
    mode: "select",
    memories: [{ path: "/m/1.md", scope: "personal" }, { path: "/m/2.md", scope: "team" }],
  });
  assert.equal(recall!.payload.phase, "memory_recall");
  assert.equal(recall!.payload.count, 2);

  const persisted = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "files_persisted",
    files: [{ filename: "a.txt", file_id: "f1" }],
    failed: [],
    processed_at: "now",
  });
  assert.equal(persisted!.payload.phase, "files_persisted");
  assert.equal(persisted!.payload.count, 1);

  const fallback = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "model_refusal_fallback",
    direction: "sticky",
    original_model: "claude-opus-4-6",
    fallback_model: "claude-sonnet-4-6",
  });
  assert.equal(fallback!.payload.phase, "model_notice");
  assert.equal(fallback!.payload.noticeType, "refusal_fallback");
  assert.equal(fallback!.payload.toModel, "claude-sonnet-4-6");

  const elicitationDone = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "elicitation_complete",
    mcp_server_name: "jira",
  });
  assert.equal(elicitationDone!.payload.phase, "elicitation_complete");
  assert.equal(elicitationDone!.payload.serverName, "jira");
});

test("Item 12: Codex hook / reroute / guardian / auto-review observability frames", () => {
  const started = normalizeCodexNotification("hook/started", {
    threadId: "t1",
    turnId: null,
    run: { id: "hr1", eventName: "PreToolUse", status: "running", statusMessage: "lint running" },
  });
  assert.equal(started!.payload.phase, "hook");
  assert.equal(started!.payload.hookPhase, "started");
  assert.equal(started!.payload.hookName, "PreToolUse");
  assert.equal(started!.ephemeral, true);

  const completed = normalizeCodexNotification("hook/completed", {
    threadId: "t1",
    turnId: null,
    run: { id: "hr1", eventName: "PreToolUse", status: "success", statusMessage: "ok" },
  });
  assert.equal(completed!.payload.hookPhase, "completed");
  assert.equal(completed!.payload.outcome, "success");

  const rerouted = normalizeCodexNotification("model/rerouted", {
    threadId: "t1",
    turnId: "turn1",
    fromModel: "gpt-x",
    toModel: "gpt-y",
    reason: "capacity",
  });
  assert.equal(rerouted!.payload.phase, "model_notice");
  assert.equal(rerouted!.payload.noticeType, "rerouted");
  assert.equal(rerouted!.payload.fromModel, "gpt-x");

  const guardian = normalizeCodexNotification("guardianWarning", {
    threadId: "t1",
    message: "命令将修改全局配置",
  });
  assert.equal(guardian!.payload.phase, "guardian_warning");
  assert.equal(guardian!.payload.text, "命令将修改全局配置");

  const autoStart = normalizeCodexNotification("item/autoApprovalReview/started", {
    threadId: "t1",
    turnId: "turn1",
    startedAtMs: 1,
    reviewId: "rev1",
    targetItemId: "it9",
    review: { status: "pending", riskLevel: "medium", userAuthorization: null, rationale: null },
    action: { type: "command", command: "rm -rf build" },
  });
  assert.equal(autoStart!.payload.phase, "auto_approval_review");
  assert.equal(autoStart!.payload.reviewPhase, "started");
  assert.equal(autoStart!.payload.riskLevel, "medium");

  const autoDone = normalizeCodexNotification("item/autoApprovalReview/completed", {
    threadId: "t1",
    turnId: "turn1",
    startedAtMs: 1,
    completedAtMs: 2,
    reviewId: "rev1",
    decisionSource: "heuristic",
    review: { status: "approved", riskLevel: "low", userAuthorization: null, rationale: "low risk" },
    action: { type: "command", command: "rm -rf build" },
  });
  assert.equal(autoDone!.payload.reviewPhase, "completed");
  assert.equal(autoDone!.payload.text, "low risk");
});

test("Item 13: structured output reaches the result event and finalized listeners", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    const thread = await manager.createAndStartThread({
      runtime: "claude",
      name: "json-out",
      workdir: dataDir,
      output_schema: { type: "object", properties: { summary: { type: "string" } } },
    });
    await waitFor(() => mock.options(), "sdk options captured");

    const finalized: unknown[] = [];
    const off = onThreadTurnFinalized((info) => {
      finalized.push(info.structuredOutput);
    });

    await manager.enqueuePrompt(thread.id, { prompt: "总结一下" });
    await waitFor(() => mock.calls("userMessages").length >= 0, "warm");
    mock.push({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      session_id: "s",
      uuid: "u2",
    });
    mock.push({
      type: "result",
      subtype: "success",
      result: "done",
      structured_output: { summary: "结构化结论" },
      session_id: "s",
      uuid: "u3",
    });
    const ev = await waitFor(
      () => listThreadEvents(db, thread.id, 0, 100).find((e) => e.payload.status === "completed"),
      "result event",
    );
    assert.deepEqual(ev.payload.structuredOutput, { summary: "结构化结论" });
    await waitFor(() => finalized.length > 0, "finalized listener");
    assert.deepEqual(finalized[0], { summary: "结构化结论" });
    off();
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Item 13: workflow step output_schema validates and round-trips", () => {
  const { db, cleanup } = makeDb();
  try {
    const schema = { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] };
    const steps = validateWorkflowSteps([
      { key: "extract", title: "抽取", kind: "agent", depends_on: [], prompt_template: "p", output_schema: schema },
    ]);
    assert.deepEqual(steps[0].output_schema, schema);

    assert.throws(
      () =>
        validateWorkflowSteps([
          { key: "t1", title: "t", kind: "tool", depends_on: [], prompt_template: "p", tool_name: "x", output_schema: schema },
        ]),
      /output_schema 仅支持 agent 步骤/,
    );
    assert.throws(
      () =>
        validateWorkflowSteps([
          { key: "bad", title: "b", kind: "agent", depends_on: [], prompt_template: "p", output_schema: [1] as unknown as Record<string, unknown> },
        ]),
      /output_schema 必须为 JSON 对象/,
    );
    assert.throws(
      () =>
        validateWorkflowSteps([
          {
            key: "big",
            title: "b",
            kind: "agent",
            depends_on: [],
            prompt_template: "p",
            output_schema: { type: "object", padding: "x".repeat(40 * 1024) },
          },
        ]),
      /output_schema 超过 32 KB/,
    );

    const wf = createWorkflow(db, {
      name: "结构化流水线",
      steps: [
        { key: "extract", title: "抽取", kind: "agent", depends_on: [], prompt_template: "p", output_schema: schema },
      ],
    });
    assert.deepEqual(getWorkflow(db, wf.id)!.steps[0].output_schema, schema);
  } finally {
    cleanup();
  }
});

test("Item 7: aborting the SDK elicitation signal settles the callback with cancel", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-"));
  try {
    await manager.createAndStartThread({ runtime: "claude", name: "el-abort", workdir: dataDir });
    await waitFor(() => mock.options(), "sdk options captured");
    const controller = new AbortController();
    const elicitPromise = mock.elicit({ serverName: "s", message: "m", mode: "form" }, controller.signal);
    controller.abort();
    assert.deepEqual(await elicitPromise, { action: "cancel" });
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Wave 2: Codex thread/start uses config.model_reasoning_effort and turn/start forwards overrides", async () => {
  const seen: Array<[string, Record<string, unknown>]> = [];
  const conn = {
    request: async (method: string, params?: unknown) => {
      seen.push([method, (params ?? {}) as Record<string, unknown>]);
      if (method === "thread/start") return { thread: { id: "cx-w2" } };
      if (method === "turn/start") return { turn: { id: "turn-w2" } };
      return {};
    },
    respond: () => {},
  };

  assert.equal(codexApprovalPolicy("ask"), "on-request");
  assert.equal(codexApprovalPolicy("auto"), "never");
  assert.equal(codexApprovalPolicy("plan"), "untrusted");

  const tid = await codexAdapter.startThread(
    conn as never,
    {
      id: "t-cx",
      name: "cx",
      runtime: "codex",
      workdir: "/repo",
      model: "gpt-5.4@high",
      approval_mode: "auto",
      sandbox_enabled: true,
      instructions: null,
      extra_env: null,
    },
    "/repo",
  );
  assert.equal(tid, "cx-w2");
  const startParams = seen[0][1];
  assert.equal(startParams.model, "gpt-5.4");
  assert.equal("reasoningEffort" in startParams, false);
  assert.deepEqual(startParams.config, { model_reasoning_effort: "high" });
  assert.equal(startParams.approvalPolicy, "never");
  assert.equal(startParams.sandbox, "workspace-write");

  await codexAdapter.startTurn(conn as never, tid, {
    text: "run",
    model: "gpt-5.4@xhigh",
    approvalMode: "ask",
    sandboxEnabled: true,
    additionalDirectories: ["/extra"],
    outputSchema: { type: "object" },
  });
  const turnParams = seen[1][1];
  assert.equal(turnParams.model, "gpt-5.4");
  assert.equal(turnParams.effort, "xhigh");
  assert.equal(turnParams.approvalPolicy, "on-request");
  assert.deepEqual(turnParams.outputSchema, { type: "object" });
  assert.deepEqual((turnParams.sandboxPolicy as { writableRoots?: string[] }).writableRoots, ["/extra"]);
  assert.equal(await codexAdapter.setModel!(conn as never, tid, "gpt-5.4@low"), true);
  assert.equal(await codexAdapter.setMode!(conn as never, tid, "auto"), true);

  // Wave 2 Codex notifications
  assert.equal(normalizeCodexNotification("thread/compacted", {})?.payload.phase, "compacted");
  assert.equal(
    normalizeCodexNotification("mcpServer/oauthLogin/completed", { name: "gh", success: true })?.payload.phase,
    "elicitation_complete",
  );
  assert.equal(
    normalizeCodexNotification("mcpServer/startupStatus/updated", { name: "gh", status: "ready" })?.payload.phase,
    "mcp_status",
  );
  assert.equal(
    normalizeCodexNotification("autoApprovalReview/strictReviewRequired", { message: "need confirm" })?.payload.reviewPhase,
    "strict_required",
  );
  assert.equal(
    normalizeCodexNotification("warning", { message: "heads up" })?.payload.phase,
    "runtime_notice",
  );
});

test("Wave 2: Claude launch permissionMode, commands_changed, background_tasks_changed, and notices", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-w2-"));
  try {
    const thread = await manager.createAndStartThread({
      runtime: "claude",
      name: "w2-claude",
      workdir: dataDir,
      approval_mode: "auto",
    });
    await waitFor(() => mock.options(), "sdk options");
    assert.equal(mock.options()!.permissionMode, "bypassPermissions");
    assert.equal(mock.options()!.allowDangerouslySkipPermissions, true);

    // Mid-session commands_changed refreshes live command list.
    mock.push({
      type: "system",
      subtype: "commands_changed",
      commands: [{ name: "deploy", description: "Ship it", argumentHint: "[env]" }],
    });
    await waitFor(async () => (await manager.listLiveRuntimeCommands(thread.id)).some((c) => c.name === "deploy"), "commands_changed");

    // Level-triggered background_tasks_changed reconciles live tasks and skips ambient entries.
    mock.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "bg-1", task_type: "local_agent", subagent_type: "explorer", description: "Scan" },
        { task_id: "amb-1", task_type: "watcher", description: "Ignore me", ambient: true },
      ],
    });
    await waitFor(
      () => (manager.getThreadDetail(thread.id)?.background_tasks ?? []).some((t) => t.task_id === "bg-1"),
      "bg-1 added",
    );
    assert.equal(
      (manager.getThreadDetail(thread.id)?.background_tasks ?? []).some((t) => t.task_id === "amb-1"),
      false,
    );

    mock.push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await waitFor(
      () => (manager.getThreadDetail(thread.id)?.background_tasks ?? []).length === 0,
      "bg-1 cleared",
    );

    // Additional Claude notification normalizers
    assert.equal(
      claudeAdapter.normalizeNotification("claude/system", { subtype: "permission_denied", tool_name: "Bash" })?.payload.phase,
      "permission_denied",
    );
    assert.equal(
      claudeAdapter.normalizeNotification("claude/conversation_reset", { trigger: "clear" })?.payload.phase,
      "conversation_reset",
    );
    assert.equal(
      claudeAdapter.normalizeNotification("claude/system", { subtype: "local_command_output", content: "ok" })?.payload.phase,
      "local_command_output",
    );
    assert.equal(
      claudeAdapter.normalizeNotification("claude/system", { subtype: "session_writes_lost", error_code: "ENOSPC", lost: ["transcript"] })?.payload.phase,
      "session_writes_lost",
    );
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Wave 2: ACP usage, available_commands_update, session/fork, and session/close", async () => {
  const sent: Array<{ id?: number; method?: string; params?: unknown }> = [];
  const conn = new AcpStreamConnection(
    {
      write: (line: string) => {
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: unknown };
        sent.push(msg);
        if (msg.method === "initialize") {
          queueMicrotask(() =>
            conn.handleChunk(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { fork: {}, close: {} } },
                },
              })}\n`,
            ),
          );
        } else if (msg.method === "session/fork") {
          queueMicrotask(() =>
            conn.handleChunk(
              `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-fork-2" } })}\n`,
            ),
          );
        } else if (msg.method === "session/close") {
          queueMicrotask(() =>
            conn.handleChunk(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`),
          );
        }
      },
      close: () => {},
    },
    {},
    {},
    "antigravity",
  );

  await conn.request("acp/initialize");
  assert.equal((sent[0].params as { clientInfo?: { version?: string } }).clientInfo?.version, "0.4.0");

  conn.handleChunk(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "plan", description: "Plan work", input: { hint: "<goal>" } }],
        },
      },
    })}\n`,
  );
  const cmds = (await conn.request("commands/list")) as { commands: Array<{ name: string; argumentHint?: string }> };
  assert.equal(cmds.commands[0]?.name, "plan");
  assert.equal(cmds.commands[0]?.argumentHint, "<goal>");

  const forked = await antigravityAdapter.forkProviderSession!(conn, "acp-1");
  assert.equal(forked, "acp-fork-2");
  await antigravityAdapter.closeSession!(conn, "acp-1");
  assert.ok(sent.some((m) => m.method === "session/close"));

  const usage = normalizeAcpUsage({ inputTokens: 1200, outputTokens: 300, contextWindow: 100000 });
  assert.equal(usage?.total_tokens, 1500);
  assert.equal(usage?.context_window, 100000);
  const usageEv = antigravityAdapter.normalizeNotification("acp/session_update", {
    update: { sessionUpdate: "usage_update", used: 5000, size: 200000 },
  });
  assert.equal(usageEv?.usage?.total_tokens, 5000);
  conn.close();
});

test("Phase B (B1-B8): Claude sdk_config launch options, read-only enforcement, onUserDialog, forwardSubagentText, and updateSettings", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const pluginDir = mkdtempSync(join(tmpdir(), "claude-plugin-dir-"));
  const dataDir = mkdtempSync(join(tmpdir(), "parity-b-"));
  const manager = makeSdkManager(db, mock);
  try {
    // Invalid beta must be rejected 400.
    await assert.rejects(
      () =>
        manager.createAndStartThread({
          runtime: "claude",
          name: "bad-beta",
          workdir: dataDir,
          sdk_config: { betas: ["arbitrary-beta"] },
        }),
      (err: Error & { statusCode?: number }) => err.statusCode === 400,
    );

    const thread = await manager.createAndStartThread({
      runtime: "claude",
      name: "phase-b-claude",
      workdir: dataDir,
      sdk_config: {
        betas: ["context-1m-2025-08-07"],
        allowed_tools: ["Read", "Grep"],
        disallowed_tools: ["Bash"],
        task_budget_tokens: 50000,
        plan_mode_instructions: "Always include rollback steps.",
        plugin_dirs: [pluginDir],
        skills: ["review-pr"],
      },
    });
    await waitFor(() => mock.options(), "sdk options captured");
    const opts = mock.options()! as unknown as Record<string, unknown>;
    assert.deepEqual(opts.betas, ["context-1m-2025-08-07"]);
    assert.deepEqual(opts.allowedTools, ["Read", "Grep"]);
    assert.deepEqual(opts.disallowedTools, ["Bash"]);
    assert.deepEqual(opts.taskBudget, { total: 50000 });
    assert.equal(opts.planModeInstructions, "Always include rollback steps.");
    assert.equal(opts.title, "phase-b-claude");
    assert.deepEqual(opts.plugins, [{ type: "local", path: realpathSync(pluginDir) }]);
    assert.deepEqual(opts.skills, ["review-pr"]);
    assert.equal(opts.forwardSubagentText, true);
    assert.equal(opts.perTaskStopAffordance, true);
    assert.deepEqual(opts.supportedDialogKinds, ["refusal_fallback_prompt"]);

    // B3: unknown dialog kind cancels immediately without surfacing to UI.
    const onDialog = opts.onUserDialog as (
      req: { dialogKind: string; payload: Record<string, unknown> },
      o: { signal: AbortSignal; requestId: string },
    ) => Promise<unknown>;
    assert.deepEqual(
      await onDialog(
        { dialogKind: "unknown_kind", payload: {} },
        { signal: new AbortController().signal, requestId: "r-1" },
      ),
      { behavior: "cancelled" },
    );

    // B4: subagent assistant text normalizes to an ephemeral digest without polluting main reply.
    const subEv = claudeAdapter.normalizeNotification("claude/assistant", {
      parent_tool_use_id: "toolu_sub_1",
      message: { content: [{ type: "text", text: "Scanning src/core..." }] },
    });
    assert.equal(subEv?.ephemeral, true);
    assert.equal(subEv?.agentText, null);
    assert.match(String(subEv?.payload.text), /Scanning src\/core/);

    // B2: read_only delegated Claude threads automatically disallow write/exec tools.
    const roThread = await manager.createAndStartThread({
      runtime: "claude",
      name: "ro-audit",
      workdir: dataDir,
      read_only: true,
    });
    assert.ok(roThread.sdk_config?.disallowed_tools?.includes("Write"));
    assert.ok(roThread.sdk_config?.disallowed_tools?.includes("Bash"));

    // Persisted sdk_config survives DB reload.
    assert.deepEqual(getThread(db, thread.id)!.sdk_config?.betas, ["context-1m-2025-08-07"]);
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Phase D (D1-D5): Antigravity ACP auth, embeddedContext, HTTP MCP, session/list, account meta, and additionalDirectories", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "acp-phase-d-"));
  const extraDir = mkdtempSync(join(tmpdir(), "acp-extra-d-"));
  writeFileSync(join(workdir, "notes.txt"), "hello embedded context\n", "utf8");
  writeFileSync(join(workdir, "bin.dat"), Buffer.from([0, 1, 2, 3]));

  // D2: safe embedded context resolves in-workdir text files and skips traversal / binaries.
  const embedded = resolveSafeEmbeddedContext(
    workdir,
    "Check @notes.txt and @../escape.txt and @bin.dat please",
  );
  assert.equal(embedded.length, 1);
  assert.match(embedded[0].uri, /notes\.txt$/);
  assert.equal(embedded[0].text, "hello embedded context\n");

  const sent: Array<{ id?: number; method?: string; params?: Record<string, unknown> }> = [];
  const conn = new AcpStreamConnection(
    {
      write: (line: string) => {
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        sent.push(msg);
        const reply = (result: unknown) =>
          queueMicrotask(() =>
            conn.handleChunk(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`),
          );
        if (msg.method === "initialize") {
          reply({
            protocolVersion: 1,
            agentInfo: { name: "agy", version: "1.5.30" },
            authMethods: [{ id: "oauth-personal", name: "Google OAuth" }],
            agentCapabilities: {
              auth: { logout: {} },
              mcpCapabilities: { http: true },
              promptCapabilities: { image: true, embeddedContext: true },
              sessionCapabilities: { list: {}, additionalDirectories: {}, fork: {}, close: {} },
              _meta: { antigravity: { tier: "pro", autoReview: true, turnUsage: true } },
            },
          });
        } else if (msg.method === "session/new") {
          reply({ sessionId: "acp-d-1" });
        } else if (msg.method === "session/prompt") {
          reply({ stopReason: "end_turn" });
        } else if (msg.method === "authenticate" || msg.method === "auth/logout") {
          reply({});
        } else if (msg.method === "session/list") {
          reply({ sessions: [{ sessionId: "acp-d-1", title: "Demo ACP", cwd: workdir, updatedAt: 1700000000000 }] });
        } else if (msg.method === "session/set_config_option") {
          reply({});
        }
      },
      close: () => {},
    },
    {},
    {},
    "antigravity",
  );

  await antigravityAdapter.initialize(conn);

  // D3 + D5: startThread prefers HTTP MCP when advertised & forwards additionalDirectories.
  const sid = await antigravityAdapter.startThread(
    conn,
    {
      id: "t-agy",
      name: "agy",
      runtime: "antigravity",
      workdir,
      model: null,
      instructions: null,
      extra_env: null,
      additional_directories: [extraDir],
    },
    workdir,
    { threadId: "t-agy", httpBaseUrl: "http://127.0.0.1:9527" },
  );
  assert.equal(sid, "acp-d-1");
  const newReq = sent.find((m) => m.method === "session/new")!;
  assert.deepEqual(newReq.params?.mcpServers, [
    {
      type: "http",
      name: "conflux",
      url: "http://127.0.0.1:9527/mcp",
      headers: [{ name: "X-Session-Id", value: "t-agy" }],
    },
  ]);
  assert.deepEqual(newReq.params?.additionalDirectories, [extraDir]);

  // D2: startTurn includes native resource block for embeddedContext.
  await antigravityAdapter.startTurn(conn, sid, { text: "Review @notes.txt", embeddedContext: embedded });
  const promptReq = sent.find((m) => m.method === "session/prompt")!;
  const blocks = promptReq.params?.prompt as Array<{ type: string; resource?: { text?: string } }>;
  assert.equal(blocks[0]?.type, "resource");
  assert.equal(blocks[0]?.resource?.text, "hello embedded context\n");

  // D1: auth methods, authenticate, logout
  const auth = await antigravityAdapter.getAuthInfo!(conn, sid);
  assert.equal(auth?.canLogout, true);
  assert.equal(auth?.methods[0]?.id, "oauth-personal");
  assert.equal(await antigravityAdapter.authenticate!(conn, sid, "oauth-personal"), true);
  assert.equal(await antigravityAdapter.logoutAuth!(conn, sid), true);

  // D4: account meta (_meta.antigravity) + session/list
  const acct = await antigravityAdapter.getAccountInfo!(conn, sid);
  assert.equal(acct?.account?.auth_mode, "acp");
  assert.match(acct?.account?.plan ?? "", /pro/);
  assert.match(acct?.account?.plan ?? "", /auto-review/);
  const sessions = await antigravityAdapter.listProviderSessions!(conn, workdir);
  assert.equal(sessions?.length, 1);
  assert.equal(sessions?.[0]?.session_id, "acp-d-1");

  // D5: dynamic additionalDirectories update
  assert.equal(await antigravityAdapter.setAdditionalDirectories!(conn, sid, [extraDir]), true);
  assert.ok(
    sent.some(
      (m) => m.method === "session/set_config_option" && m.params?.configId === "additionalDirectories",
    ),
  );
  conn.close();
});
