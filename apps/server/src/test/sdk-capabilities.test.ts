import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Options as ClaudeSdkOptions,
  Query as ClaudeSdkQuery,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import type { CliModelOption, LiveEventEnvelope, ThreadLiveFrame } from "@conflux/shared";
import { createInvisibleCheckpoint, resolveGitBinary } from "../core/git-worktree.js";
import { claudeAdapter } from "../core/managed-claude/adapter.js";
import {
  buildClaudeUserContent,
  ClaudeSdkConnection,
  normalizeMcpStatus,
  spawnClaudeSdkProcess,
  type ClaudeSdkQueryFn,
} from "../core/managed-claude/sdk-connection.js";
import {
  claudeContextWindow,
  contextUsageFromResult,
  contextUsageFromSdkQuery,
  contextUsageFromStreamEvent,
  normalizeClaudeUsageResponse,
  rateLimitFromClaudeEvent,
  upsertRateLimit,
} from "../core/managed-claude/usage.js";
import { normalizeNotification as normalizeCodexNotification } from "../core/managed-codex/events.js";
import {
  codexAdapter,
  normalizeCodexMcpResource,
  normalizeCodexMcpStatus,
} from "../core/managed-codex/adapter.js";
import { antigravityAdapter, defaultAcpLaunch, extractToolOutput } from "../core/managed-acp/adapter.js";
import {
  compactAgyConversation,
  parseAgyCliUsageJson,
  readAgyCliUsage,
  setAgyUsageRunnerForTest,
} from "../core/managed-acp/agy-usage.js";
import {
  disposePrewarmedClaude,
  isClaudePrewarmed,
  isTestRun,
  prewarmClaudeIdleProcess,
} from "../core/managed-claude/prewarm.js";
import type { RuntimeAdapter } from "../core/managed/adapter.js";
import {
  resetLiveEventBusForTest,
  replayLiveEventsAfter,
  subscribeLiveEvents,
} from "../core/event-bus.js";
import { ThreadManager } from "../core/threads/executor.js";
import {
  findThreadCheckpointByProviderMessage,
  getThread,
  getThreadCheckpoint,
  insertThread,
  listThreadCheckpoints,
  listThreadEvents,
  listThreadRuns,
  recordThreadCheckpoint,
  setThreadCheckpointProviderMessage,
} from "../core/threads/store.js";
import {
  deleteThreadAttachments,
  deleteUnreferencedAttachment,
  persistAttachment,
  persistPromptAttachments,
  pruneUnreferencedAttachments,
  readAttachmentBase64,
  resolveAttachmentFile,
  resolveStoredAttachment,
  sanitizeAttachmentName,
  toTurnAttachments,
} from "../core/threads/attachments.js";
import { makeDb } from "./helpers.js";

async function waitFor<T>(fn: () => T | undefined | null | false, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

// ---------------------------------------------------------------------------
// Mock Claude Agent SDK: one instance backs one ClaudeSdkConnection.
// ---------------------------------------------------------------------------

interface MockSdk {
  queryFn: ClaudeSdkQueryFn;
  options: () => ClaudeSdkOptions | undefined;
  push: (msg: Record<string, unknown>) => void;
  userMessages: () => SDKUserMessage[];
  calls: (method: string) => unknown[][];
  /** Replace what an SDK method resolves with. */
  answer: (method: string, value: unknown) => void;
  /** Make an SDK method reject. */
  fail: (method: string, message: string) => void;
  /** Pretend an older CLI / SDK build lacks a method. */
  drop: (method: string) => void;
}

const ALL_SDK_METHODS = [
  "supportedCommands",
  "setModel",
  "interrupt",
  "getContextUsage",
  "accountInfo",
  "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET",
  "mcpServerStatus",
  "reconnectMcpServer",
  "toggleMcpServer",
  "reloadSkills",
  "reloadPlugins",
  "rewindFiles",
  "stopTask",
  "backgroundTasks",
  "supportedAgents",
  "setMcpServers",
  "setMcpPermissionModeOverride",
  "readMcpResource",
  "reinitialize",
] as const;

function createMockSdk(): MockSdk {
  let capturedOptions: ClaudeSdkOptions | undefined;
  const userMessages: SDKUserMessage[] = [];
  const calls: Record<string, unknown[][]> = {};
  const answers = new Map<string, unknown>();
  const failures = new Map<string, Error>();
  const supported = new Set<string>(ALL_SDK_METHODS);
  const frames: SDKMessage[] = [];
  let wake: (() => void) | null = null;
  let ended = false;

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
    setModel: async () => undefined,
    interrupt: async () => {
      record("interrupt", []);
    },
    close: () => {
      ended = true;
      notify();
    },
    getContextUsage: (opts: unknown) => invoke("getContextUsage", [opts], null),
    accountInfo: () => invoke("accountInfo", [], null),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (opts: unknown) =>
      invoke("usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET", [opts], null),
    mcpServerStatus: () => invoke("mcpServerStatus", [], []),
    reconnectMcpServer: (name: unknown) => invoke("reconnectMcpServer", [name], undefined),
    toggleMcpServer: (name: unknown, enabled: unknown) =>
      invoke("toggleMcpServer", [name, enabled], undefined),
    reloadSkills: () =>
      invoke("reloadSkills", [], { skills: [{ name: "review", description: "Review", argumentHint: "" }] }),
    reloadPlugins: (opts: unknown) => invoke("reloadPlugins", [opts], { commands: [] }),
    rewindFiles: (id: unknown, opts: unknown) =>
      invoke("rewindFiles", [id, opts], { canRewind: false }),
    stopTask: (id: unknown) => invoke("stopTask", [id], undefined),
    backgroundTasks: (toolUseId: unknown) => invoke("backgroundTasks", [toolUseId], true),
    supportedAgents: () =>
      invoke("supportedAgents", [], [
        { name: "code-reviewer", description: "Reviews code", model: "inherit" },
        { name: "explorer" },
      ]),
    setMcpServers: (servers: unknown) =>
      invoke("setMcpServers", [servers], { added: [], removed: [], errors: {} }),
    setMcpPermissionModeOverride: (name: unknown, mode: unknown) =>
      invoke("setMcpPermissionModeOverride", [name, mode], {}),
    readMcpResource: (server: unknown, uri: unknown) =>
      invoke("readMcpResource", [server, uri], { contents: [] }),
    reinitialize: () => invoke("reinitialize", [], undefined),
  };

  const queryFn: ClaudeSdkQueryFn = ({ prompt, options }) => {
    capturedOptions = options;
    void (async () => {
      for await (const msg of prompt as AsyncIterable<SDKUserMessage>) userMessages.push(msg);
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
    // Getters keep `drop()` effective on a query that is already running.
    for (const name of ALL_SDK_METHODS) {
      Object.defineProperty(query, name, {
        get: () => (supported.has(name) ? methods[name] : undefined),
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
    userMessages: () => userMessages,
    calls: (method) => calls[method] ?? [],
    answer: (method, value) => answers.set(method, value),
    fail: (method, message) => failures.set(method, new Error(message)),
    drop: (method) => {
      supported.delete(method);
    },
  };
}

function makeSdkManager(
  db: ReturnType<typeof makeDb>["db"],
  mock: MockSdk,
  opts: {
    liveFrameIntervalMs?: number;
    dataDir?: string;
    homeDir?: string;
    claudeSessionLoader?: () => Promise<MockClaudeSessions>;
  } = {},
) {
  const adapter: RuntimeAdapter = {
    ...claudeAdapter,
    // Mirrors the real launcher's sdkOptions projection so option-level
    // assertions (agent, agents, effort) observe what production would send.
    defaultLaunch: (_db, spec) => ({
      executable: "claude",
      args: [],
      env: {},
      cwd: spec.workdir,
      sdkOptions: {
        model: spec.model,
        effort: null,
        appendSystemPrompt: spec.instructions,
        resumeSessionId: null,
        agent: spec.agent ?? null,
        agents: spec.agents ?? null,
      },
    }),
    spawnProcess: (launch, handlers) =>
      spawnClaudeSdkProcess(launch, handlers, async () => mock.queryFn),
  };
  return new ThreadManager(db, {
    adapters: { claude: adapter },
    liveFrameIntervalMs: 0,
    ...(opts.claudeSessionLoader ? { claudeSessionLoader: opts.claudeSessionLoader } : {}),
    ...(opts.dataDir ? { homeDir: opts.homeDir ?? opts.dataDir } : {}),
    ...opts,
  });
}

/**
 * Fake of the Claude Agent SDK's top-level session functions: records every
 * call so tests can assert the best-effort syncs without ever touching the
 * real ~/.claude session store.
 */
type MockClaudeSessions = import("../core/managed-claude/sessions.js").ClaudeSdkSessionModule & {
  calls: () => Record<string, unknown[][]>;
  answer: (op: string, value: unknown) => void;
  fail: (op: string, message: string) => void;
  forkResults: Map<string, { sessionId: string }>;
  subagents: Map<string, string[]>;
  subagentMessages: Map<string, unknown[]>;
};

function createMockClaudeSessions(): MockClaudeSessions {
  const calls: Record<string, unknown[][]> = {};
  const answers = new Map<string, unknown>();
  const failures = new Map<string, Error>();
  const forkResults = new Map<string, { sessionId: string }>();
  const subagents = new Map<string, string[]>();
  const subagentMessages = new Map<string, unknown[]>();
  const record = (op: string, args: unknown[]) => {
    (calls[op] ??= []).push(args);
  };
  const checkFailure = (op: string) => {
    const failure = failures.get(op);
    if (failure) throw failure;
    const answer = answers.get(op);
    if (answer !== undefined) return answer;
    return undefined;
  };
  return {
    calls: () => calls,
    answer: (op, value) => answers.set(op, value),
    fail: (op, message) => failures.set(op, new Error(message)),
    forkResults,
    subagents,
    subagentMessages,
    forkSession: async (sessionId: string, options?: unknown) => {
      record("forkSession", [sessionId, options]);
      checkFailure("forkSession");
      const res = forkResults.get(sessionId);
      if (!res) throw new Error("session not found");
      return res;
    },
    renameSession: async (sessionId: string, title: string, options?: unknown) => {
      record("renameSession", [sessionId, title, options]);
      checkFailure("renameSession");
    },
    tagSession: async (sessionId: string, tag: string | null, options?: unknown) => {
      record("tagSession", [sessionId, tag, options]);
    },
    archiveSession: async (sessionId: string, options?: unknown) => {
      record("archiveSession", [sessionId, options]);
    },
    unarchiveSession: async (sessionId: string, options?: unknown) => {
      record("unarchiveSession", [sessionId, options]);
    },
    deleteSession: async (sessionId: string, options?: unknown) => {
      record("deleteSession", [sessionId, options]);
    },
    listSubagents: async (sessionId: string, options?: unknown) => {
      record("listSubagents", [sessionId, options]);
      checkFailure("listSubagents");
      return subagents.get(sessionId) ?? [];
    },
    getSubagentMessages: async (sessionId: string, agentId: string, options?: unknown) => {
      record("getSubagentMessages", [sessionId, agentId, options]);
      checkFailure("getSubagentMessages");
      return subagentMessages.get(`${sessionId}/${agentId}`) ?? [];
    },
  };
}

function makeGitProject(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "conflux-sdk-caps-git-"));
  const gitBin = resolveGitBinary();
  const run = (args: string[]) =>
    execFileSync(gitBin, args, { cwd: dir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Test"]);
  run(["config", "user.email", "test@local"]);
  writeFileSync(join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  run(["add", "-A"]);
  run(["commit", "-m", "init"]);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) };
}

function textEvent(text: string, extra: Record<string, unknown> = {}) {
  return { type: "assistant", message: { content: [{ type: "text", text }] }, ...extra };
}

function delta(text: string) {
  return {
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  };
}

function ephemeralFrames(events: LiveEventEnvelope[]): ThreadLiveFrame[] {
  return events
    .filter((ev) => ev.type === "thread.event" && ev.payload.ephemeral === true)
    .map((ev) => ev.payload.event as ThreadLiveFrame);
}

// ---------------------------------------------------------------------------
// 1. Context usage, cost & rate limits
// ---------------------------------------------------------------------------

test("Claude usage helpers fold result, stream and getContextUsage frames into one context-usage snapshot", () => {
  const t0 = "2026-12-15T00:00:00.000Z";
  const resultUsage = contextUsageFromResult(
    {
      usage: { input_tokens: 1200, output_tokens: 430, cache_read_input_tokens: 60_100, cache_creation_input_tokens: 2600 },
      total_cost_usd: 0.0412,
      modelUsage: {
        "claude-sonnet-4-6": { contextWindow: 1_000_000 },
        "claude-opus-4-6": { contextWindow: 200_000, costUSD: 0.04 },
      },
    },
    null,
    "claude-opus-4-6",
    t0,
  )!;
  assert.equal(resultUsage.total_tokens, 1200 + 430 + 60_100 + 2600);
  // The window belongs to the model the turn actually ran on, not the widest one.
  assert.equal(resultUsage.context_window, 200_000);
  assert.equal(resultUsage.percent_used, 32.2);
  assert.equal(resultUsage.total_cost_usd, 0.0412);
  assert.equal(resultUsage.model, "claude-opus-4-6");

  // message_start arrives before any result: occupancy is live, cost is still unknown.
  const live = contextUsageFromStreamEvent(
    { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 1 } } },
    resultUsage,
    t0,
  )!;
  assert.equal(live.total_tokens, 101);
  assert.equal(live.percent_used, 0.1);
  assert.equal(live.total_cost_usd, 0.0412, "a stream frame never drops the session cost");

  const deltaUsage = contextUsageFromStreamEvent(
    { type: "message_delta", usage: { output_tokens: 500 } },
    live,
    t0,
  )!;
  assert.equal(deltaUsage.output_tokens, 500);
  assert.equal(deltaUsage.total_tokens, 600);

  // A startup-error result carries zeroed counters and must not wipe a real snapshot.
  const zeroed = contextUsageFromResult(
    { usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, total_cost_usd: 0 },
    resultUsage,
    "claude-opus-4-6",
    t0,
  )!;
  assert.equal(zeroed.total_tokens, resultUsage.total_tokens);
  assert.equal(zeroed.total_cost_usd, 0.0412);

  assert.equal(claudeContextWindow({}, "claude-opus-4-6"), null);
  assert.equal(claudeContextWindow({ a: { contextWindow: 1000 }, b: { contextWindow: 5000 } }, "unknown"), 5000);

  const queried = contextUsageFromSdkQuery(
    {
      categories: [
        { id: "system_prompt", name: "System prompt", tokens: 12_400, kind: "used" },
        { id: "mcp_tools", name: "MCP tools", tokens: 9800, kind: "used" },
        { id: "free_space", name: "Free space", tokens: 120_000, kind: "free" },
        { name: "", tokens: 1, kind: "used" },
      ],
      totalTokens: 68_200,
      maxTokens: 200_000,
      percentage: 34.1,
      model: "claude-opus-4-6",
      apiUsage: { input_tokens: 1200, output_tokens: 430, cache_creation_input_tokens: 2600, cache_read_input_tokens: 60_100 },
    },
    resultUsage,
    t0,
  )!;
  assert.equal(queried.total_tokens, 68_200);
  assert.equal(queried.percent_used, 34.1, "the runtime's own figure is authoritative");
  assert.deepEqual(queried.categories?.map((c) => [c.id, c.kind]), [
    ["system_prompt", "used"],
    ["mcp_tools", "used"],
    ["free_space", "free"],
  ]);
  assert.equal(queried.input_tokens, 1200);
  assert.equal(contextUsageFromSdkQuery({ totalTokens: 0 }, null, t0)?.total_tokens, 0);
  assert.equal(contextUsageFromSdkQuery(null, null, t0), null);

  const limit = rateLimitFromClaudeEvent({
    status: "allowed_warning",
    rateLimitType: "five_hour",
    utilization: 92,
    resetsAt: Date.now() + 200_000,
  })!;
  assert.deepEqual(limit, {
    status: "allowed_warning",
    rate_limit_type: "five_hour",
    utilization: 92,
    resets_at: limit.resets_at,
  });
  assert.equal(rateLimitFromClaudeEvent({ status: "weird" }), null);
  assert.equal(rateLimitFromClaudeEvent("nope"), null);
  const sevenDay = { ...limit, rate_limit_type: "seven_day" };
  const list = upsertRateLimit(upsertRateLimit([], limit), sevenDay);
  assert.equal(list.length, 2);
  assert.equal(upsertRateLimit(list, { ...limit, utilization: 10 }).length, 2, "upsert replaces by window");

  // Fractional utilization (0..1) scales to percent; 0 and >= 1 stay untouched.
  assert.equal(
    rateLimitFromClaudeEvent({ status: "allowed", rateLimitType: "five_hour", utilization: 0.75 })!
      .utilization,
    75,
  );
  assert.equal(
    rateLimitFromClaudeEvent({ status: "allowed", rateLimitType: "five_hour", utilization: 0.042 })!
      .utilization,
    4.2,
  );
  assert.equal(
    rateLimitFromClaudeEvent({ status: "allowed", rateLimitType: "five_hour", utilization: 0 })!
      .utilization,
    0,
    "zero is a real reading, not a fraction",
  );
  assert.equal(
    rateLimitFromClaudeEvent({ status: "allowed", rateLimitType: "five_hour", utilization: 1 })!
      .utilization,
    1,
    "1 means 1%, not 100%",
  );
});

test("normalizeClaudeUsageResponse maps 5h/7d/per-model windows, extra usage and the session diff", () => {
  const fiveHourReset = "2026-12-20T05:00:00.000Z";
  const summary = normalizeClaudeUsageResponse({
    session: {
      total_cost_usd: 1.25,
      total_api_duration_ms: 9000,
      total_duration_ms: 60_000,
      total_lines_added: 1204,
      total_lines_removed: 356,
      model_usage: {},
    },
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42, utilization_precise: 42.3, resets_at: fiveHourReset },
      seven_day: { utilization: 7, resets_at: "2026-12-22T00:00:00.000Z" },
      seven_day_sonnet: { utilization: 51, resets_at: null },
      seven_day_opus: null,
      model_scoped: [
        { display_name: "Fable", utilization: 12.5, resets_at: "2026-12-23T00:00:00.000Z" },
        { display_name: "", utilization: 90, resets_at: null },
      ],
      extra_usage: {
        is_enabled: true,
        monthly_limit: 50,
        used_credits: 12.5,
        utilization: 25,
        currency: "USD",
      },
    },
    behaviors: null,
  })!;
  assert.deepEqual(
    summary.rate_limits.map((r) => [
      r.rate_limit_type,
      r.status,
      r.utilization,
      r.window_duration_mins,
      r.resets_at,
      r.label ?? null,
    ]),
    [
      ["five_hour", "allowed", 42.3, 300, Date.parse(fiveHourReset), null],
      ["seven_day", "allowed", 7, 10080, Date.parse("2026-12-22T00:00:00.000Z"), null],
      ["seven_day_sonnet", "allowed", 51, 10080, null, null],
      ["model_scoped:fable", "allowed", 12.5, 10080, Date.parse("2026-12-23T00:00:00.000Z"), "Fable"],
    ],
  );
  assert.deepEqual(summary.extra_usage, {
    is_enabled: true,
    monthly_limit: 50,
    used_credits: 12.5,
    utilization: 25,
    currency: "USD",
  });
  assert.deepEqual(summary.session_diff, { lines_added: 1204, lines_removed: 356 });
  assert.equal(summary.subscription_type, "max");

  // Utilization drives the status: >= 100 rejected, >= 80 warning.
  const hot = normalizeClaudeUsageResponse({
    rate_limits: {
      five_hour: { utilization: 100, resets_at: fiveHourReset },
      seven_day: { utilization: 85.4, resets_at: null },
    },
  })!;
  assert.deepEqual(
    hot.rate_limits.map((r) => [r.rate_limit_type, r.status]),
    [
      ["five_hour", "rejected"],
      ["seven_day", "allowed_warning"],
    ],
  );

  // Nothing usable in the payload → null, not an empty summary.
  assert.equal(normalizeClaudeUsageResponse(null), null);
  assert.equal(normalizeClaudeUsageResponse({}), null);
  assert.equal(normalizeClaudeUsageResponse({ session: {}, rate_limits: {} }), null);
});

test("Claude getAccountInfo merges accountInfo with the experimental usage snapshot", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock);
  const dataDir = mkdtempSync(join(tmpdir(), "sdk-caps-acct-"));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "acct-usage", workdir: dataDir });
    mock.answer("accountInfo", { email: "dev@example.com", organization: "acme", tokenSource: "oauth" });
    mock.answer("usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET", {
      session: { total_lines_added: 41, total_lines_removed: 7 },
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42, utilization_precise: 42.7, resets_at: "2026-12-20T05:00:00.000Z" },
        seven_day: { utilization: 7, resets_at: "2026-12-22T00:00:00.000Z" },
        extra_usage: { is_enabled: true, monthly_limit: 50, used_credits: 12.5, utilization: 25 },
      },
    });
    const res = await manager.getThreadAccount(thread.id);
    assert.equal(res.thread_id, thread.id);
    assert.equal(res.supported, true);
    assert.equal(res.account?.email, "dev@example.com");
    assert.equal(res.account?.plan, "max", "subscription_type backfills the plan accountInfo omitted");
    assert.equal(res.account?.auth_mode, "oauth");
    assert.deepEqual(
      res.rate_limits.map((r) => [r.rate_limit_type, r.utilization, r.window_duration_mins]),
      [
        ["five_hour", 42.7, 300],
        ["seven_day", 7, 10080],
      ],
    );
    assert.deepEqual(res.session_diff, { lines_added: 41, lines_removed: 7 });
    assert.deepEqual(res.extra_usage, {
      is_enabled: true,
      monthly_limit: 50,
      used_credits: 12.5,
      utilization: 25,
    });
    assert.deepEqual(mock.calls("usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET").at(-1), [
      { skipBehaviors: true },
    ]);

    // Older CLI without the usage surface: the account half still answers.
    mock.drop("usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET");
    const legacy = await manager.getThreadAccount(thread.id);
    assert.equal(legacy.supported, true);
    assert.equal(legacy.account?.email, "dev@example.com");
    assert.deepEqual(legacy.rate_limits, []);
    assert.equal(legacy.session_diff, undefined);
    await manager.shutdown();
  } finally {
    cleanup();
  }
});

test("Codex account rate limits map window durations onto semantic buckets and carry credits/reset credits", async () => {
  const sent: Array<{ method: string; params: unknown }> = [];
  // Official GetAccountRateLimitsResponse shape: `credits` and
  // `individualLimit` (SpendControlLimitSnapshot) live INSIDE the
  // `rateLimits` snapshot, `rateLimitResetCredits` (`availableCount`) top-level.
  let limitsResponse: Record<string, unknown> = {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 42.5, windowDurationMins: 300, resetsAt: 1_760_000_000 },
      secondary: { usedPercent: 91, windowDurationMins: 10080, resetsAt: 1_760_500_000 },
      credits: { hasCredits: true, unlimited: false, balance: "12.50" },
      individualLimit: { limit: "$50", used: "$40", remainingPercent: 20, resetsAt: 1_760_600_000 },
      spendControlReached: false,
    },
    rateLimitsByLimitId: {
      gpt5pro: {
        limitName: "GPT-5 Pro",
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null },
        secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: null },
      },
    },
    ordinaryUsageAllowed: true,
    rateLimitResetCredits: { availableCount: 2, credits: [{ id: "credit-1" }] },
  };
  let consumeOutcome: string | null = "reset";
  const conn = {
    request: async (method: string, params?: unknown) => {
      sent.push({ method, params });
      if (method === "account/read") {
        return {
          account: { type: "chatgpt", email: "u@example.com", planType: "pro", workspaceName: null },
        };
      }
      if (method === "account/rateLimits/read") return limitsResponse;
      if (method === "account/usage/read") return { summary: {} };
      if (method === "account/rateLimitResetCredit/consume") return { outcome: consumeOutcome };
      throw new Error(`unexpected ${method}`);
    },
    respond: () => {},
  };
  const res = await codexAdapter.getAccountInfo!(conn, "t1");
  assert.deepEqual(
    res!.rate_limits.map((r) => [
      r.rate_limit_type,
      r.status,
      r.utilization,
      r.window_duration_mins,
      r.label ?? null,
      r.resets_at,
    ]),
    [
      ["five_hour", "allowed", 42.5, 300, null, 1_760_000_000 * 1000],
      ["seven_day", "allowed_warning", 91, 10080, null, 1_760_500_000 * 1000],
      ["gpt5pro_five_hour", "allowed", 10, 300, "GPT-5 Pro 5 小时限额", null],
      ["gpt5pro_seven_day", "allowed", 20, 10080, "GPT-5 Pro 7 天限额", null],
      // SpendControlLimitSnapshot: remainingPercent 20 → 80% used (warning band).
      ["individual_primary", "allowed_warning", 80, undefined, "个人限额（$40/$50）", 1_760_600_000 * 1000],
    ],
  );
  assert.deepEqual(res!.credits, { has_credits: true, unlimited: false, balance: "12.50" });
  assert.deepEqual(res!.reset_credits, { available: 2, redeemable: true });

  // spendControlReached rejects the individual window even below 100%.
  limitsResponse = {
    ...limitsResponse,
    rateLimits: {
      ...(limitsResponse.rateLimits as Record<string, unknown>),
      spendControlReached: true,
    },
  };
  const blocked = await codexAdapter.getAccountInfo!(conn, "t1");
  const individualRow = blocked!.rate_limits.find((r) => r.rate_limit_type === "individual_primary")!;
  assert.equal(individualRow.status, "rejected");
  assert.equal(individualRow.utilization, 80);

  // Consume: idempotencyKey-only wire params; the outcome enum maps onto ok/message.
  const consumed = await codexAdapter.consumeResetCredit!(conn, "t1");
  assert.deepEqual(consumed, { ok: true, outcome: "reset", message: "已消耗重置额度并重置当前限额" });
  consumeOutcome = "alreadyRedeemed";
  assert.deepEqual(await codexAdapter.consumeResetCredit!(conn, "t1"), {
    ok: true,
    outcome: "alreadyRedeemed",
    message: "该重置额度已生效",
  });
  consumeOutcome = "nothingToReset";
  assert.deepEqual(await codexAdapter.consumeResetCredit!(conn, "t1"), {
    ok: false,
    outcome: "nothingToReset",
    message: "当前没有可重置的限额窗口",
  });
  consumeOutcome = "noCredit";
  assert.deepEqual(await codexAdapter.consumeResetCredit!(conn, "t1"), {
    ok: false,
    outcome: "noCredit",
    message: "当前账号没有可用的重置额度",
  });
  const consumeParams = sent
    .filter((r) => r.method === "account/rateLimitResetCredit/consume")
    .map((r) => r.params as Record<string, unknown>);
  assert.equal(consumeParams.length, 4);
  for (const params of consumeParams) {
    assert.deepEqual(Object.keys(params), ["idempotencyKey"], "the wire carries only the idempotency key");
    assert.match(String(params.idempotencyKey), /^[0-9a-f-]{36}$/, "a fresh UUID per attempt");
  }

  // The updated-notification path shares the same window-duration mapping.
  const notified = normalizeCodexNotification("account/rateLimits/updated", {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: 1_760_000_000 },
      secondary: null,
    },
  });
  const limits = notified!.payload.rate_limits as Array<{
    rate_limit_type: string;
    status: string;
    utilization: number | null;
  }>;
  assert.deepEqual(
    limits.map((l) => [l.rate_limit_type, l.status, l.utilization]),
    [["five_hour", "allowed_warning", 88]],
  );
});

test("AGY usage: `agy usage --json` parses quota windows and degrades on signed-out / missing / non-JSON", async () => {
  const parsed = parseAgyCliUsageJson(
    JSON.stringify({
      email: "dev@example.com",
      tier: "standard",
      rate_limits: [
        { name: "5h", used_percent: 42, resets_at: 1_800_000_000, window_minutes: 300 },
        { name: "weekly", used_percent: 88.5, resets_at: "2026-12-22T00:00:00Z", window_minutes: 10080 },
      ],
      credits: { has_credits: true, unlimited: false, balance: "12.34" },
    }),
  )!;
  assert.equal(parsed.account?.email, "dev@example.com");
  assert.equal(parsed.account?.plan, "standard");
  assert.equal(parsed.account?.auth_mode, "agy");
  assert.deepEqual(
    parsed.rate_limits.map((r) => [r.rate_limit_type, r.utilization, r.window_duration_mins]),
    [
      ["5h", 42, 300],
      ["weekly", 88.5, 10080],
    ],
  );
  assert.equal(parsed.rate_limits[0].resets_at, 1_800_000_000 * 1000);
  assert.deepEqual(parsed.credits, { has_credits: true, unlimited: false, balance: "12.34" });

  assert.equal(parseAgyCliUsageJson("not json"), null);
  assert.equal(parseAgyCliUsageJson(""), null);
  assert.equal(parseAgyCliUsageJson(JSON.stringify({ signed_in: false })), null);
  assert.equal(parseAgyCliUsageJson(JSON.stringify({ authenticated: false })), null);
  assert.equal(parseAgyCliUsageJson('prefix noise {"tier":"pro"} suffix')?.account?.plan, "pro");

  try {
    // Missing binary: the runner answers null, the helper degrades to null.
    setAgyUsageRunnerForTest({
      exec: async (executable, args) => {
        assert.equal(executable, "agy");
        assert.deepEqual(args, ["usage", "--json"]);
        return null;
      },
    });
    assert.equal(await readAgyCliUsage(), null);

    // Non-JSON CLI output (e.g. an error banner) reads as null.
    setAgyUsageRunnerForTest({
      exec: async () => ({ stdout: "working offline…", stderr: "", code: 1 }),
    });
    assert.equal(await readAgyCliUsage(), null);

    // A real snapshot flows through, including an explicit executable.
    setAgyUsageRunnerForTest({
      exec: async (executable) =>
        executable === "agy"
          ? { stdout: JSON.stringify({ tier: "pro", rate_limits: [{ used_percent: 42, window_minutes: 300 }] }), stderr: "", code: 0 }
          : null,
    });
    const usage = await readAgyCliUsage({ executable: "agy" });
    assert.equal(usage?.account?.plan, "pro");
    assert.equal(usage?.rate_limits[0]?.rate_limit_type, "five_hour", "unnamed windows fall back to the semantic bucket");
  } finally {
    setAgyUsageRunnerForTest(null);
  }
});

test("getThreadAccount answers from local sources for stopped threads (AGY CLI / transcript rate limits)", async () => {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const homeDir = mkdtempSync(join(tmpdir(), "sdk-caps-off-acct-"));
  const manager = new ThreadManager(db, { liveFrameIntervalMs: 0, homeDir });
  try {
    // Codex observed thread whose transcript still carries rate limits.
    const codexTranscript = join(homeDir, "codex.jsonl");
    writeFileSync(
      codexTranscript,
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T01:00:00Z",
        payload: {
          type: "token_count",
          info: null,
          rate_limits: { primary: { used_percent: 55, resets_at: 1_800_000_000 } },
        },
      }),
    );
    const codexThread = insertThread(db, {
      project_id: null,
      name: "codex-off",
      kind: "external",
      origin: "observed",
      runtime: "codex",
      workdir: join(homeDir, "repo"),
      transcript_path: codexTranscript,
    });
    const codexAccount = await manager.getThreadAccount(codexThread.id);
    assert.equal(codexAccount.supported, true, "a stopped thread with transcript rate limits still answers");
    assert.equal(codexAccount.account, null);
    assert.deepEqual(
      codexAccount.rate_limits.map((r) => [r.rate_limit_type, r.utilization]),
      [["codex_primary", 55]],
    );

    // A Claude transcript without rate limits stays unsupported.
    const claudeTranscript = join(homeDir, "claude.jsonl");
    writeFileSync(
      claudeTranscript,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-16T01:00:00Z",
        message: { model: "claude-opus-4-7", usage: { input_tokens: 1000, output_tokens: 100 } },
      }),
    );
    const claudeThread = insertThread(db, {
      project_id: null,
      name: "claude-off",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      workdir: join(homeDir, "repo"),
      transcript_path: claudeTranscript,
    });
    const claudeAccount = await manager.getThreadAccount(claudeThread.id);
    assert.equal(claudeAccount.supported, false);

    // Antigravity stopped thread: the injected AGY CLI reader answers.
    const agyThread = insertThread(db, {
      project_id: null,
      name: "agy-off",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      workdir: join(homeDir, "repo"),
    });
    const agyManager = new ThreadManager(db, {
      liveFrameIntervalMs: 0,
      homeDir,
      agyUsageReader: async () => ({
        account: { auth_mode: "agy", plan: "pro" },
        rate_limits: [
          { status: "allowed", rate_limit_type: "five_hour", utilization: 42, resets_at: null, window_duration_mins: 300 },
        ],
        usage: { requests: 12 },
        credits: { has_credits: true, unlimited: false, balance: "3.20" },
      }),
    });
    const agyAccount = await agyManager.getThreadAccount(agyThread.id);
    assert.equal(agyAccount.supported, true);
    assert.equal(agyAccount.account?.plan, "pro");
    assert.equal(agyAccount.rate_limits[0]?.rate_limit_type, "five_hour");
    assert.equal((agyAccount.usage as { requests: number } | null)?.requests, 12);
    assert.deepEqual(agyAccount.credits, { has_credits: true, unlimited: false, balance: "3.20" });

    // Without a CLI snapshot the AGY thread reads as unsupported.
    const agyEmpty = await manager.getThreadAccount(agyThread.id);
    assert.equal(agyEmpty.supported, false, "the real runner never spawns under tests");

    await manager.shutdown();
    await agyManager.shutdown();
  } finally {
    cleanup();
    rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Claude multi-call turn preserves streamed request occupancy instead of the cumulative result usage", () => {
  const t0 = "2026-12-15T00:00:00.000Z";
  // The main loop streamed ~90K of per-request occupancy (message_start).
  const streamed = contextUsageFromStreamEvent(
    {
      type: "message_start",
      message: {
        usage: { input_tokens: 1500, cache_read_input_tokens: 87_000, cache_creation_input_tokens: 1500, output_tokens: 1 },
      },
    },
    null,
    t0,
  )!;
  assert.equal(streamed.total_tokens, 90_001);

  // The final result of a 4-request tool loop reports the SUM (360K), which is
  // session consumption, not window occupancy.
  const preserved = contextUsageFromResult(
    {
      num_turns: 4,
      usage: { input_tokens: 6_000, output_tokens: 3_500, cache_read_input_tokens: 348_000, cache_creation_input_tokens: 2_500 },
      total_cost_usd: 0.52,
      modelUsage: { "claude-opus-4-6": { contextWindow: 200_000 } },
    },
    streamed,
    "claude-opus-4-6",
    t0,
    { preserveRequestOccupancy: true },
  )!;
  assert.equal(preserved.total_tokens, 90_001, "the tool-loop sum must not spike the gauge");
  assert.equal(preserved.input_tokens, 1500);
  assert.equal(preserved.cache_read_tokens, 87_000);
  assert.equal(preserved.percent_used, 45);
  assert.equal(preserved.context_window, 200_000, "the window from modelUsage still refreshes");
  assert.equal(preserved.total_cost_usd, 0.52, "the session cost still refreshes");
  assert.equal(preserved.cumulative_tokens, 360_000, "the turn total is recorded as cumulative");

  // Each turn reports its OWN total, so the session cumulative accumulates
  // turn over turn (a smaller follow-up turn still adds its tokens).
  const smallerTurn = contextUsageFromResult(
    { num_turns: 2, usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 80_000 } },
    preserved,
    "claude-opus-4-6",
    t0,
    { preserveRequestOccupancy: true },
  )!;
  assert.equal(smallerTurn.cumulative_tokens, 440_600);
  assert.equal(smallerTurn.total_tokens, 90_001);

  // Single-call (or non-streaming) turns keep populating occupancy from rec.usage.
  const single = contextUsageFromResult(
    { usage: { input_tokens: 1500, output_tokens: 400, cache_read_input_tokens: 87_000, cache_creation_input_tokens: 1500 } },
    null,
    "claude-opus-4-6",
    t0,
  )!;
  assert.equal(single.total_tokens, 90_400);
  assert.equal(single.cumulative_tokens, undefined);
});

test("Claude adapter normalizes usage, rate-limit and tool-progress frames without persisting high-frequency data", () => {
  const usage = {
    total_tokens: 101,
    context_window: 200_000,
    percent_used: 0.1,
    updated_at: "2026-12-15T00:00:00.000Z",
  };
  const stream = claudeAdapter.normalizeNotification("claude/stream_event", {
    turnId: "turn-1",
    parentToolUseId: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
  })!;
  assert.equal(stream.type, "text");
  assert.deepEqual(stream.payload, { phase: "delta", delta: "Hi" });
  assert.equal(stream.ephemeral, true);
  assert.equal(stream.agentText, null, "streamed text must not count toward the turn's final text");

  const thinking = claudeAdapter.normalizeNotification("claude/stream_event", {
    event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
  })!;
  assert.equal(thinking.type, "thinking");
  assert.deepEqual(thinking.payload, { text: "hmm", delta: true });
  assert.equal(thinking.ephemeral, true);

  // Tool-input JSON, block bookkeeping and subagent frames are not user-visible text.
  assert.equal(
    claudeAdapter.normalizeNotification("claude/stream_event", {
      event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{" } },
    }),
    null,
  );
  assert.equal(
    claudeAdapter.normalizeNotification("claude/stream_event", { event: { type: "message_stop" } }),
    null,
  );
  assert.equal(
    claudeAdapter.normalizeNotification("claude/stream_event", {
      parentToolUseId: "toolu_sub",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "inner" } },
    }),
    null,
    "subagent deltas belong to the subagent, not the main reply",
  );

  const progress = claudeAdapter.normalizeNotification("claude/tool_progress", {
    turnId: "turn-1",
    tool_use_id: "toolu_bash",
    tool_name: "Bash",
    elapsed_time_seconds: 12.5,
    task_id: "bash_1",
  })!;
  assert.equal(progress.type, "tool");
  assert.deepEqual(progress.payload, { phase: "progress", toolUseId: "toolu_bash", name: "Bash", elapsedSeconds: 12.5, taskId: "bash_1" });
  assert.equal(progress.ephemeral, true);
  assert.equal(claudeAdapter.normalizeNotification("claude/tool_progress", { tool_name: "Bash" }), null);

  const rate = claudeAdapter.normalizeNotification("claude/rate_limit", {
    rate_limit_info: { status: "rejected", rateLimitType: "seven_day_opus", utilization: 100 },
  })!;
  assert.equal(rate.type, "status");
  assert.equal(rate.ephemeral, true);
  assert.deepEqual((rate.payload.rate_limits as unknown[]).length, 1);

  const usageFrame = claudeAdapter.normalizeNotification("claude/context_usage", { usage })!;
  assert.equal(usageFrame.payload.phase, "token_usage");
  assert.equal(usageFrame.ephemeral, true);
  assert.equal(usageFrame.usage, usage);
  assert.equal(claudeAdapter.normalizeNotification("claude/context_usage", { usage: { bogus: 1 } }), null);

  const final = claudeAdapter.normalizeNotification("claude/result", {
    turnId: "turn-1",
    subtype: "success",
    is_error: false,
    result: "done",
    context_usage: usage,
  })!;
  assert.equal(final.usage, usage);
  assert.equal(final.turnCompleted?.status, "completed");
});

// ---------------------------------------------------------------------------
// 2. Token streaming, 3. live command output & tool progress (normalizers)
// ---------------------------------------------------------------------------

test("Codex outputDelta, tokenUsage and agentMessage deltas normalize to ephemeral frames; completed items stay durable", () => {
  const out = normalizeCodexNotification("item/commandExecution/outputDelta", {
    threadId: "th-1",
    turnId: "turn-1",
    itemId: "item-cmd",
    delta: "$ npm test\n",
  })!;
  assert.deepEqual(out.payload, { phase: "output_delta", itemId: "item-cmd", delta: "$ npm test\n" });
  assert.equal(out.ephemeral, true);
  assert.equal(normalizeCodexNotification("item/commandExecution/outputDelta", { itemId: "item-cmd", delta: "" }), null);

  // One oversized chunk is capped so a single frame stays small.
  const capped = normalizeCodexNotification("item/commandExecution/outputDelta", {
    itemId: "item-cmd",
    delta: "x".repeat(40 * 1024),
  })!;
  assert.ok(((capped.payload as { delta: string }).delta ?? "").length <= 16 * 1024);
  assert.equal(((capped.payload as { delta: string }).delta ?? "").startsWith("x"), true);

  const agentDelta = normalizeCodexNotification("item/agentMessage/delta", { delta: "Hel" })!;
  assert.equal(agentDelta.ephemeral, true);
  assert.equal(normalizeCodexNotification("item/agentMessage/delta", { delta: "" }), null);

  const completed = normalizeCodexNotification("item/completed", {
    item: { type: "agentMessage", id: "item-msg", text: "Hello" },
  })!;
  assert.equal(completed.ephemeral, undefined, "the complete message is the durable copy");
  assert.deepEqual(completed.payload, { phase: "completed", itemId: "item-msg", text: "Hello" });

  const reasoning = normalizeCodexNotification("item/reasoning/summaryTextDelta", { itemId: "r" })!;
  assert.equal(reasoning.ephemeral, true, "reasoning blips must not flood the event log");

  const turnUsage = normalizeCodexNotification("thread/tokenUsage/updated", {
    threadId: "th-1",
    turnId: "turn-1",
    tokenUsage: {
      totalTokens: 250_000,
      lastTokenUsage: { inputTokens: 1200, cachedInputTokens: 60_000, outputTokens: 800, totalTokens: 62_000 },
      modelContextWindow: 272_000,
    },
  })!;
  assert.equal(turnUsage.ephemeral, true);
  assert.deepEqual(turnUsage.payload, {
    phase: "token_usage",
    totalTokens: 62_000,
    cumulativeTokens: 250_000,
    contextWindow: 272_000,
    inputTokens: 1200,
    outputTokens: 800,
    cachedInputTokens: 60_000,
  });
  assert.equal(normalizeCodexNotification("thread/tokenUsage/updated", { tokenUsage: {} }), null);

  // Through the adapter the snapshot becomes a complete ThreadContextUsage.
  const viaAdapter = codexAdapter.normalizeNotification("thread/tokenUsage/updated", {
    threadId: "th-1",
    tokenUsage: {
      totalTokens: 250_000,
      lastTokenUsage: { inputTokens: 1200, cachedInputTokens: 60_000, outputTokens: 800 },
      modelContextWindow: 200_000,
    },
  })!;
  assert.equal(viaAdapter.ephemeral, true);
  // Occupancy is the last request's context; the running total is reported
  // separately. `inputTokens` already contains the cached share, so the
  // fallback total is input+output and never adds the cache on top.
  assert.equal(viaAdapter.usage?.total_tokens, 2_000);
  assert.equal(viaAdapter.usage?.percent_used, 1);
  assert.equal(viaAdapter.usage?.cumulative_tokens, 250_000);
  assert.equal(viaAdapter.usage?.cache_read_tokens, 60_000);

  // Official App-Server v2 shape: nested `last` / `total` breakdowns.
  const v2Usage = codexAdapter.normalizeNotification("thread/tokenUsage/updated", {
    threadId: "th-1",
    tokenUsage: {
      last: { inputTokens: 88_721, cachedInputTokens: 83_328, outputTokens: 275, totalTokens: 88_996 },
      total: { inputTokens: 1_200_000, outputTokens: 34_000, totalTokens: 1_234_000 },
      modelContextWindow: 272_000,
    },
  })!;
  assert.equal(v2Usage.usage?.total_tokens, 88_996);
  assert.equal(v2Usage.usage?.percent_used, 32.7);
  assert.equal(v2Usage.usage?.cumulative_tokens, 1_234_000);
  assert.equal(v2Usage.usage?.context_window, 272_000);
  assert.equal(v2Usage.usage?.cache_read_tokens, 83_328);

  // v2 without per-request totalTokens: cached tokens are inside input, never added twice.
  const v2Fallback = normalizeCodexNotification("thread/tokenUsage/updated", {
    tokenUsage: {
      last: { inputTokens: 88_721, cachedInputTokens: 83_328, outputTokens: 275 },
      total: { totalTokens: 1_234_000 },
      modelContextWindow: 272_000,
    },
  })!;
  assert.equal(v2Fallback.payload.totalTokens, 88_996, "input+output, not input+cached+output");
  assert.equal(v2Fallback.payload.cumulativeTokens, 1_234_000);

  const cmdDone = normalizeCodexNotification("item/completed", {
    item: { type: "commandExecution", id: "item-cmd", command: "ls", exitCode: 0, aggregatedOutput: "secret output" },
  })!;
  assert.equal(
    JSON.stringify(cmdDone.payload).includes("secret output"),
    false,
    "command output never enters the persisted event log",
  );
});

test("ACP tool_call_update extracts a capped output tail and streams non-terminal output live only", () => {
  const content = [
    { type: "content", content: { type: "text", text: "line 1" } },
    { type: "terminal", terminalId: "t1", output: "line 2" },
    { type: "diff", path: "a.ts", oldText: "old", newText: "new" },
  ];
  assert.deepEqual(extractToolOutput(content), { text: "line 1\nline 2", truncated: false });
  assert.equal(extractToolOutput([]), null);
  assert.equal(extractToolOutput("nope"), null);
  const huge = extractToolOutput([{ type: "content", content: { type: "text", text: "y".repeat(9000) } }])!;
  assert.equal(huge.truncated, true);
  assert.equal(huge.text.length, 8 * 1024);

  const running = antigravityAdapter.normalizeNotification("acp/session_update", {
    turnId: "turn-1",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "in_progress",
      title: "Run tests",
      kind: "execute",
      content,
    },
  })!;
  assert.equal(running.ephemeral, true);
  assert.equal((running.payload as { output: string }).output, "line 1\nline 2");

  const finished = antigravityAdapter.normalizeNotification("acp/session_update", {
    update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", content },
  })!;
  assert.equal(finished.ephemeral, undefined, "the terminal update is the durable completion row");

  const plain = antigravityAdapter.normalizeNotification("acp/session_update", {
    update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "in_progress", title: "Edit" },
  })!;
  assert.equal(plain.ephemeral, undefined, "updates without output keep their existing durable behaviour");
});

// ---------------------------------------------------------------------------
// 4. Rewind + 5. MCP + 6. Tasks (adapter normalization)
// ---------------------------------------------------------------------------

test("Claude system task bookends are durable and progress ticks are ephemeral; ambient tasks stay hidden", () => {
  const started = claudeAdapter.normalizeNotification("claude/system", {
    turnId: "turn-1",
    subtype: "task_started",
    task_id: "task-1",
    description: "Explore repo",
    task_type: "local_agent",
    subagent_type: "general-purpose",
    is_backgrounded: true,
  })!;
  assert.equal(started.type, "status");
  assert.equal(started.ephemeral, undefined);
  assert.deepEqual(started.payload, {
    phase: "task_started",
    taskId: "task-1",
    description: "Explore repo",
    taskType: "local_agent",
    subagentType: "general-purpose",
  });

  const progress = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "task_progress",
    task_id: "task-1",
    description: "Explore repo",
    last_tool_name: "Read",
    summary: "Reading the executor",
    usage: { total_tokens: 4200, tool_uses: 7, duration_ms: 12_000 },
  })!;
  assert.equal(progress.ephemeral, true);
  assert.deepEqual(progress.payload, {
    phase: "task_progress",
    taskId: "task-1",
    lastToolName: "Read",
    summary: "Reading the executor",
    usage: { total_tokens: 4200, tool_uses: 7, duration_ms: 12_000 },
  });

  const done = claudeAdapter.normalizeNotification("claude/system", {
    subtype: "task_notification",
    task_id: "task-1",
    status: "failed",
    summary: "gave up",
  })!;
  assert.equal(done.ephemeral, undefined);
  assert.equal((done.payload as { taskStatus: string }).taskStatus, "failed");
  // `status` is deliberately not set: the dock treats a `status` field as the turn ending.
  assert.equal("status" in done.payload, false);

  assert.equal(
    claudeAdapter.normalizeNotification("claude/system", { subtype: "task_started", task_id: "t", ambient: true }),
    null,
  );
  assert.equal(claudeAdapter.normalizeNotification("claude/system", { subtype: "task_progress", description: "x" }), null);
});

test("MCP status projection never forwards server config or credentials", () => {
  const servers = normalizeMcpStatus([
    {
      name: "github",
      status: "connected",
      serverInfo: { name: "github-mcp", version: "1.2.3" },
      scope: "project",
      source: "user",
      tools: [{ name: "create_issue" }, { name: "list_prs" }, "bad"],
      config: { type: "stdio", command: "npx", env: { GITHUB_TOKEN: "ghp_supersecret" } },
    },
    { name: "broken", status: "failed", error: "x".repeat(2000), config: { url: "https://x" } },
    { name: "weird", status: "exploded" },
    { status: "connected" },
    "junk",
  ]);
  const wire = JSON.stringify(servers);
  assert.equal(wire.includes("ghp_supersecret"), false);
  assert.equal(wire.includes("config"), false);
  assert.equal(servers.length, 3);
  assert.equal(servers[0].tools?.length, 2);
  assert.equal(servers[0].server_version, "1.2.3");
  assert.equal(servers[0].scope, "project");
  assert.equal(servers[1].error?.length, 500);
  assert.equal(servers[2].status, "pending", "an unknown state reads as not-yet-connected");
  assert.deepEqual(normalizeMcpStatus(null), []);
});

// ---------------------------------------------------------------------------
// ClaudeSdkConnection against the mock SDK
// ---------------------------------------------------------------------------

test("ClaudeSdkConnection enables partial messages + file checkpointing, forwards stream/progress/rate-limit frames and captures usage", async () => {
  const mock = createMockSdk();
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const conn = new ClaudeSdkConnection(
    { executable: "claude", args: [], env: {}, cwd: process.cwd() },
    { onNotification: (method, params) => notifications.push({ method, params: params as Record<string, unknown> }) },
    async () => mock.queryFn,
  );
  try {
    await conn.request("initialize");
    assert.equal(mock.options()?.includePartialMessages, true);
    assert.equal(mock.options()?.enableFileCheckpointing, true);

    const started = (await conn.request("turn/start", { text: "hi" })) as { turnId: string; userMessageId: string };
    assert.match(started.userMessageId, /^[0-9a-f-]{36}$/);
    await waitFor(() => mock.userMessages().length === 1, "user message");

    mock.push({
      type: "stream_event",
      event: { type: "message_start", message: { usage: { input_tokens: 500, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 2 } } },
    });
    mock.push({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
    });
    mock.push({ type: "tool_progress", tool_use_id: "toolu_1", tool_name: "Bash", elapsed_time_seconds: 3, parent_tool_use_id: null });
    mock.push({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 88 } });
    mock.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Hel",
      usage: { input_tokens: 500, output_tokens: 20, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 },
      total_cost_usd: 0.02,
      modelUsage: { "claude-opus-4-6": { contextWindow: 200_000 } },
    });

    await waitFor(() => notifications.some((n) => n.method === "claude/result"), "result frame", 2000);
    const methods = notifications.map((n) => n.method);
    assert.deepEqual([...new Set(methods)], ["claude/context_usage", "claude/stream_event", "claude/tool_progress", "claude/rate_limit", "claude/result"]);

    const usageFrame = notifications.find((n) => n.method === "claude/context_usage")!;
    assert.equal((usageFrame.params.usage as { total_tokens: number }).total_tokens, 9502);

    const streamFrame = notifications.find(
      (n) => n.method === "claude/stream_event" && (n.params.event as { type?: string }).type === "content_block_delta",
    )!;
    assert.equal(streamFrame.params.turnId, started.turnId);
    assert.equal(((streamFrame.params.event as { delta: unknown }).delta as { text: string }).text, "Hel");

    const resultFrame = notifications.find((n) => n.method === "claude/result")!;
    assert.equal((resultFrame.params.context_usage as { total_cost_usd: number }).total_cost_usd, 0.02);

    // The anchor recorded for this turn is what rewindFiles will be called with.
    const anchor = (await conn.request("session/turnUserMessageId", { turnId: started.turnId })) as {
      userMessageId: string | null;
    };
    assert.equal(anchor.userMessageId, started.userMessageId);
    const sent = mock.userMessages()[0];
    assert.equal(sent.uuid, started.userMessageId);
    assert.equal(sent.message.content, "hi", "a text-only turn keeps the plain string form");
  } finally {
    conn.close();
    await conn.exited;
  }
});

test("ClaudeSdkConnection keeps streamed occupancy when multi-tool results report cumulative usage", async () => {
  const mock = createMockSdk();
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const conn = new ClaudeSdkConnection(
    { executable: "claude", args: [], env: {}, cwd: process.cwd() },
    { onNotification: (method, params) => notifications.push({ method, params: params as Record<string, unknown> }) },
    async () => mock.queryFn,
  );
  try {
    await conn.request("initialize");

    // Turn 1: the stream reports ~90K occupancy, then a 4-request tool loop
    // finishes with a 360K cumulative result — the gauge must stay at 90K.
    await conn.request("turn/start", { text: "fix the bug" });
    mock.push({
      type: "stream_event",
      event: {
        type: "message_start",
        message: {
          usage: { input_tokens: 1500, cache_read_input_tokens: 87_000, cache_creation_input_tokens: 1500, output_tokens: 1 },
        },
      },
    });
    mock.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done",
      num_turns: 4,
      usage: { input_tokens: 6_000, output_tokens: 3_500, cache_read_input_tokens: 348_000, cache_creation_input_tokens: 2_500 },
      total_cost_usd: 0.52,
      modelUsage: { "claude-opus-4-6": { contextWindow: 200_000 } },
    });
    const first = await waitFor(
      () => notifications.find((n) => n.method === "claude/result"),
      "first result",
    );
    const firstUsage = first.params.context_usage as {
      total_tokens: number;
      percent_used: number;
      cumulative_tokens?: number;
      total_cost_usd?: number;
      context_window: number | null;
    };
    assert.equal(firstUsage.total_tokens, 90_001, "the cumulative tool-loop sum must not spike the gauge");
    assert.equal(firstUsage.percent_used, 45);
    assert.equal(firstUsage.cumulative_tokens, 360_000);
    assert.equal(firstUsage.total_cost_usd, 0.52);
    assert.equal(firstUsage.context_window, 200_000);

    // Turn 2 (no stream frames this time): num_turns > 1 over a real prior
    // snapshot still preserves the occupancy.
    await conn.request("turn/start", { text: "and test it" });
    mock.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done again",
      num_turns: 3,
      usage: { input_tokens: 4_000, output_tokens: 2_000, cache_read_input_tokens: 230_000, cache_creation_input_tokens: 1_000 },
      total_cost_usd: 0.9,
      modelUsage: { "claude-opus-4-6": { contextWindow: 200_000 } },
    });
    await waitFor(() => notifications.filter((n) => n.method === "claude/result").length === 2, "second result");
    const second = notifications.filter((n) => n.method === "claude/result")[1];
    const secondUsage = second.params.context_usage as { total_tokens: number; cumulative_tokens?: number };
    assert.equal(secondUsage.total_tokens, 90_001, "num_turns > 1 preserves the last real occupancy too");
    assert.equal(secondUsage.cumulative_tokens, 597_000, "each turn's own total accumulates (360K + 237K)");
  } finally {
    conn.close();
    await conn.exited;
  }
});

test("ClaudeSdkConnection exposes context usage, MCP status/toggle/reconnect, skills reload, rewind and stopTask RPCs with graceful degradation", async () => {
  const mock = createMockSdk();
  const conn = new ClaudeSdkConnection(
    { executable: "claude", args: [], env: {}, cwd: process.cwd(), sdkOptions: { model: "claude-opus-4-6" } },
    {},
    async () => mock.queryFn,
  );
  try {
    await conn.request("initialize");

    mock.answer("getContextUsage", {
      categories: [{ id: "messages", name: "Messages", tokens: 30_000, kind: "used" }],
      totalTokens: 30_000,
      maxTokens: 200_000,
      percentage: 15,
      model: "claude-opus-4-6",
    });
    const usage = (await conn.request("session/contextUsage")) as {
      supported: boolean;
      usage: { total_tokens: number; percent_used: number; categories: unknown[] };
    };
    assert.deepEqual(mock.calls("getContextUsage"), [[{ detail: "summary" }]]);
    assert.equal(usage.supported, true);
    assert.equal(usage.usage.percent_used, 15);
    assert.equal(usage.usage.categories.length, 1);

    // The query stays the source of truth between calls.
    mock.fail("getContextUsage", "old cli");
    const cached = (await conn.request("session/contextUsage")) as { supported: boolean; usage: { total_tokens: number } };
    assert.equal(cached.supported, false);
    assert.equal(cached.usage.total_tokens, 30_000, "a failing query still answers with the last known usage");

    mock.answer("mcpServerStatus", [
      { name: "github", status: "connected", config: { env: { TOKEN: "leak" } } },
      { name: "slack", status: "needs-auth" },
    ]);
    const status = (await conn.request("session/mcpStatus")) as { servers: Array<Record<string, unknown>> };
    assert.equal(status.servers.length, 2);
    assert.equal(JSON.stringify(status).includes("leak"), false);

    assert.deepEqual(await conn.request("session/mcpReconnect", { serverName: "slack" }), { ok: true });
    assert.deepEqual(mock.calls("reconnectMcpServer"), [["slack"]]);
    await assert.rejects(() => conn.request("session/mcpReconnect", {}), /serverName is required/);
    await assert.rejects(() => conn.request("session/mcpToggle", { enabled: true }), /serverName is required/);

    await conn.request("session/mcpToggle", { serverName: "github", enabled: false });
    assert.deepEqual(mock.calls("toggleMcpServer"), [["github", false]]);
    mock.fail("toggleMcpServer", "cannot toggle");
    await assert.rejects(() => conn.request("session/mcpToggle", { serverName: "github", enabled: true }), /cannot toggle/);

    const reloaded = (await conn.request("session/reloadSkills")) as {
      skills: string[];
      commands: Array<{ name: string }>;
      pluginsReloaded: boolean;
    };
    assert.deepEqual(reloaded.skills, ["review"]);
    assert.equal(reloaded.pluginsReloaded, true);
    assert.deepEqual(mock.calls("reloadPlugins"), [[{ refuseIfBusy: true }]]);
    assert.equal(reloaded.commands[0]?.name, "review", "the refreshed skill list is returned to the caller");

    // An older CLI without reloadPlugins still reloads skills.
    mock.drop("reloadPlugins");
    const older = (await conn.request("session/reloadSkills")) as { skills: string[]; pluginsReloaded: boolean };
    assert.deepEqual(older.skills, ["review"]);
    assert.equal(older.pluginsReloaded, false);

    // A busy session refuses the plugin reload; skills are still reported as reloaded.
    mock.fail("reloadPlugins", "busy");
    const busy = (await conn.request("session/reloadSkills")) as { pluginsReloaded: boolean };
    assert.equal(busy.pluginsReloaded, false);

    mock.answer("rewindFiles", {
      canRewind: true,
      filesChanged: ["a.ts", "b.ts"],
      insertions: 12,
      deletions: 30,
      skippedLinks: 0,
    });
    const rewind = (await conn.request("session/rewindFiles", { userMessageId: "msg-1", dryRun: true })) as Record<string, unknown>;
    assert.deepEqual(mock.calls("rewindFiles"), [["msg-1", { dryRun: true }]]);
    assert.deepEqual(rewind, {
      supported: true,
      canRewind: true,
      dryRun: true,
      filesChanged: ["a.ts", "b.ts"],
      insertions: 12,
      deletions: 30,
      skippedLinks: 0,
    });
    mock.answer("rewindFiles", { canRewind: false, error: "no checkpoint for message", filesChanged: [1, "ok.ts"] });
    const refused = (await conn.request("session/rewindFiles", { userMessageId: "msg-1" })) as Record<string, unknown>;
    assert.equal(refused.canRewind, false);
    assert.equal(refused.error, "no checkpoint for message");
    assert.equal(refused.dryRun, false);
    assert.deepEqual(refused.filesChanged, ["ok.ts"], "non-string entries never reach the wire");
    await assert.rejects(() => conn.request("session/rewindFiles", {}), /userMessageId is required/);

    assert.deepEqual(await conn.request("session/stopTask", { taskId: "bash_1" }), { ok: true });
    assert.deepEqual(mock.calls("stopTask"), [["bash_1"]]);
    await assert.rejects(() => conn.request("session/stopTask", { taskId: 42 }), /taskId is required/);

    // Missing SDK methods degrade to an explicit "unsupported" rejection, never a TypeError.
    mock.drop("mcpServerStatus");
    mock.drop("rewindFiles");
    await assert.rejects(
      () => conn.request("session/mcpStatus"),
      (err: unknown) => (err as { code?: string }).code === "SDK_UNSUPPORTED",
    );
    await assert.rejects(
      () => conn.request("session/rewindFiles", { userMessageId: "m" }),
      (err: unknown) => (err as { code?: string }).code === "SDK_UNSUPPORTED",
    );
  } finally {
    conn.close();
    await conn.exited;
  }
});

test("buildClaudeUserContent sends validated images as base64 blocks ahead of the text", () => {
  const { dataDir, cleanup } = makeTmpDir("conflux-sdk-content-");
  try {
    const stored = persistAttachment(dataDir, "thr-1", { type: "image", mime_type: "image/png", data_base64: PNG_B64, name: "shot.png" });
    const turn = toTurnAttachments(dataDir, "thr-1", [stored]);
    const content = buildClaudeUserContent("what is this?", turn) as unknown as Array<Record<string, unknown>>;
    assert.equal(content.length, 2);
    assert.deepEqual(content[0], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_B64 },
    });
    assert.deepEqual(content[1], { type: "text", text: "what is this?" });
    assert.equal(buildClaudeUserContent("plain", []), "plain");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Executor: ephemeral frames, partial replies, usage, tasks, MCP, compact, rewind
// ---------------------------------------------------------------------------

test("executor streams Claude deltas as ephemeral frames without duplicating the final text or writing rows per delta", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  resetLiveEventBusForTest();
  const live: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => live.push(ev));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "streamer", workdir: dataDir });
    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "stream please" });
    await waitFor(() => mock.userMessages().length === 1, "prompt delivered");

    for (const chunk of ["Hel", "lo ", "wor", "ld"]) mock.push(delta(chunk));
    await waitFor(() => ephemeralFrames(live).filter((f) => f.type === "text").length === 4, "text frames");

    const userEvent = listThreadEvents(db, thread.id).find((e) => e.type === "user")!;
    const frames = ephemeralFrames(live).filter((f) => f.type === "text");
    assert.deepEqual(
      frames.map((f) => f.payload.delta),
      ["Hel", "lo ", "wor", "ld"],
    );
    for (const frame of frames) {
      assert.equal(frame.ephemeral, true);
      assert.ok(frame.seq < 0, "a live frame never carries a persisted row id");
      assert.equal(frame.after_seq, userEvent.seq, "frames are anchored to the persisted event they follow");
      assert.equal(frame.run_id, run!.id);
    }
    assert.equal(
      replayLiveEventsAfter(0).some((ev) => ev.payload.ephemeral === true),
      false,
      "streamed frames are not replayed after a reconnect",
    );

    mock.push(textEvent("Hello world"));
    mock.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Hello world",
      usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 1000 },
      total_cost_usd: 0.0412,
      modelUsage: { "claude-sonnet-4-6": { contextWindow: 200_000 } },
    });
    const finished = await waitFor(() => {
      const r = listThreadRuns(db, thread.id).find((x) => x.id === run!.id);
      return r?.state === "completed" ? r : undefined;
    }, "run completion");
    assert.equal(finished.final_text, "Hello world");

    // The event log holds exactly one durable copy of the reply.
    const events = listThreadEvents(db, thread.id, 0, 200);
    const texts = events.filter((e) => e.type === "text");
    assert.equal(texts.length, 1);
    assert.equal(texts[0].payload.text, "Hello world");
    assert.equal(
      events.some((e) => e.payload.phase === "delta" || e.payload.phase === "token_usage"),
      false,
      "deltas and usage snapshots never become rows",
    );

    const usage = await manager.getContextUsage(thread.id);
    assert.equal(usage.supported, true);
    assert.equal(usage.usage?.total_cost_usd, 0.0412);
    assert.equal(usage.usage?.total_tokens, 52_250);
    assert.equal(usage.usage?.percent_used, 26.1);
    assert.equal(usage.usage?.cache_read_tokens, 50_000);

    // Usage updates travelled as state frames, not as event rows.
    const usageFrames = ephemeralFrames(live).filter((f) => f.payload.phase === "token_usage");
    assert.equal(usageFrames.length, 1);
    assert.equal(((usageFrames[0].payload.usage as { total_tokens: number }).total_tokens), 52_250);
    assert.equal(usageFrames[0].after_seq, texts[0].seq, "the usage frame follows the persisted reply");
  } finally {
    unsubscribe();
    await manager.shutdown();
    cleanup();
  }
});

test("executor throttles streamed text, keeps what streamed when a turn is cut short, and bounds the buffers", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  // Default interval: a burst of deltas coalesces instead of one frame per token.
  const manager = makeSdkManager(db, mock, { dataDir, liveFrameIntervalMs: 60_000 });
  resetLiveEventBusForTest();
  const live: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => live.push(ev));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "cut-short", workdir: dataDir });
    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "long answer" });
    await waitFor(() => mock.userMessages().length === 1, "prompt delivered");

    for (const chunk of ["partial ", "ans", "wer"]) mock.push(delta(chunk));
    for (const chunk of ["think", "ing"]) {
      mock.push({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: chunk } },
      });
    }
    await waitFor(() => ephemeralFrames(live).length >= 2, "first frames");
    // One text frame and one thinking frame: the rest fell inside the throttle window.
    assert.equal(ephemeralFrames(live).filter((f) => f.type === "text").length, 1);
    assert.equal(ephemeralFrames(live).filter((f) => f.type === "thinking").length, 1);

    await manager.interrupt(thread.id);
    mock.push({ type: "result", subtype: "interrupted", is_error: false, result: "" });
    await waitFor(() => {
      const r = listThreadRuns(db, thread.id).find((x) => x.id === run!.id);
      return r?.state === "interrupted" ? r : undefined;
    }, "interrupted run");

    const events = listThreadEvents(db, thread.id, 0, 200);
    const partial = events.filter((e) => e.payload.phase === "partial");
    // The complete answer never arrived, so the streamed reply is the only record of it.
    assert.deepEqual(
      partial.map((e) => [e.type, e.payload.text]),
      [
        ["text", "partial answer"],
        ["thinking", "thinking"],
      ],
    );
    const terminalIndex = events.findIndex((e) => e.payload.status === "interrupted");
    assert.ok(terminalIndex > events.indexOf(partial[1]), "the partial reply is recorded above the terminal row");
  } finally {
    unsubscribe();
    await manager.shutdown();
    cleanup();
  }
});

test("throttled live text and thinking deltas coalesce and flush completely with zero dropped tokens", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir, liveFrameIntervalMs: 30 });
  resetLiveEventBusForTest();
  const live: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => live.push(ev));
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "coalesce", workdir: dataDir });
    await manager.enqueuePrompt(thread.id, { prompt: "stream burst" });
    await waitFor(() => mock.userMessages().length === 1, "prompt delivered");

    for (const chunk of ["Hello", " ", "world", "!", " 🚀"]) {
      mock.push(delta(chunk));
    }
    await waitFor(() => {
      const joined = ephemeralFrames(live)
        .filter((f) => f.type === "text" && f.payload.phase === "delta")
        .map((f) => String(f.payload.delta ?? ""))
        .join("");
      return joined === "Hello world! 🚀" ? joined : undefined;
    }, "all coalesced text deltas flushed");

    const frames = ephemeralFrames(live).filter((f) => f.type === "text" && f.payload.phase === "delta");
    assert.ok(frames.length <= 2, `burst should coalesce into at most 2 frames, got ${frames.length}`);
  } finally {
    unsubscribe();
    await manager.shutdown();
    cleanup();
  }
});

test("subagent stream_event token usage does not overwrite the main session context usage", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "subagent-usage", workdir: dataDir });
    await manager.enqueuePrompt(thread.id, { prompt: "spawn subagent" });
    await waitFor(() => mock.userMessages().length === 1, "prompt delivered");

    // Main session has 40,000 input tokens
    mock.push({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_start",
        message: { usage: { input_tokens: 40_000, output_tokens: 100 } },
      },
    });
    await waitFor(
      async () => ((await manager.getContextUsage(thread.id)).usage?.total_tokens === 40_100 ? true : undefined),
      "main usage recorded",
    );

    // Subagent emits a much smaller context (500 tokens): must NOT clobber main session usage
    mock.push({
      type: "stream_event",
      parent_tool_use_id: "tu-subagent-1",
      event: {
        type: "message_start",
        message: { usage: { input_tokens: 500, output_tokens: 10 } },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    const after = await manager.getContextUsage(thread.id);
    assert.equal(after.usage?.total_tokens, 40_100);
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("stopping a thread mid-stream keeps the streamed reply; a finished stream buffer is cleared by its complete block", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "stopped", workdir: dataDir });

    // Turn 1 completes normally: nothing extra is recorded for it.
    const first = await manager.enqueuePrompt(thread.id, { prompt: "one" });
    await waitFor(() => mock.userMessages().length === 1, "first prompt");
    mock.push(delta("dup"));
    mock.push(textEvent("done"));
    mock.push({ type: "result", subtype: "success", is_error: false, result: "done" });
    await waitFor(() => listThreadRuns(db, thread.id).find((x) => x.id === first.run!.id)?.state === "completed", "first run");

    // Turn 2 is stopped while streaming: the partial reply survives, turn 1 is not duplicated.
    await manager.enqueuePrompt(thread.id, { prompt: "two" });
    await waitFor(() => mock.userMessages().length === 2, "second prompt");
    mock.push(delta("half a repl"));
    await new Promise((r) => setTimeout(r, 30));
    await manager.stopThread(thread.id);

    const texts = listThreadEvents(db, thread.id, 0, 200).filter((e) => e.type === "text");
    assert.deepEqual(
      texts.map((e) => [e.payload.text, e.payload.phase ?? null]),
      [
        ["done", null],
        ["half a repl", "partial"],
      ],
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("executor publishes Codex command output as bounded snapshots and attaches it to the live tool, never to the event log", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const codex = codexFakeAdapter();
  const manager = new ThreadManager(db, {
    adapters: { codex: codex.adapter },
    liveFrameIntervalMs: 0,
    dataDir,
  });
  resetLiveEventBusForTest();
  const live: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => live.push(ev));
  try {
    const thread = await manager.createAndStartThread({ runtime: "codex", name: "codex-cmd", workdir: dataDir });
    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "run tests" });
    await waitFor(() => codex.handlers(), "codex handlers");
    const handlers = codex.handlers()!;
    handlers.onNotification?.("turn/started", { threadId: "cx-1", turnId: "turn-1" });
    handlers.onNotification?.("item/started", {
      threadId: "cx-1",
      turnId: "turn-1",
      item: { type: "commandExecution", id: "item-cmd", command: "npm test", exitCode: null },
    });
    handlers.onNotification?.("item/commandExecution/outputDelta", { threadId: "cx-1", turnId: "turn-1", itemId: "item-cmd", delta: "PASS a\n" });
    handlers.onNotification?.("item/commandExecution/outputDelta", { threadId: "cx-1", turnId: "turn-1", itemId: "item-cmd", delta: "PASS b\n" });
    await waitFor(() => ephemeralFrames(live).filter((f) => f.payload.phase === "output_delta").length === 2, "output frames");

    const outputs = ephemeralFrames(live).filter((f) => f.payload.phase === "output_delta");
    // Snapshots: each frame carries the accumulated tail, so applying it twice is harmless.
    assert.equal(outputs[0].payload.output, "PASS a\n");
    assert.equal(outputs[1].payload.output, "PASS a\nPASS b\n");
    assert.equal(outputs[1].payload.itemId, "item-cmd");
    assert.equal(outputs[1].run_id, run!.id);

    handlers.onNotification?.("thread/tokenUsage/updated", {
      threadId: "cx-1",
      turnId: "turn-1",
      tokenUsage: { totalTokens: 9000, lastTokenUsage: { inputTokens: 1000, cachedInputTokens: 4000, outputTokens: 500 }, modelContextWindow: 200_000 },
    });
    handlers.onNotification?.("item/completed", {
      threadId: "cx-1",
      turnId: "turn-1",
      item: { type: "commandExecution", id: "item-cmd", command: "npm test", exitCode: 0, aggregatedOutput: "PASS a\nPASS b\n" },
    });
    handlers.onNotification?.("turn/completed", { threadId: "cx-1", turn: { id: "turn-1", status: "completed" } });
    await waitFor(() => listThreadRuns(db, thread.id).find((x) => x.id === run!.id)?.state === "completed", "codex run");

    const events = listThreadEvents(db, thread.id, 0, 200);
    const toolEvents = events.filter((e) => e.type === "tool");
    assert.equal(toolEvents.length, 2);
    assert.equal(
      events.some((e) => "output" in e.payload || e.payload.phase === "output_delta"),
      false,
      "command output is streamed, not persisted",
    );

    const usage = await manager.getContextUsage(thread.id);
    assert.equal(usage.supported, true, "engines without a usage query still report what notifications carried");
    assert.equal(usage.usage?.total_tokens, 1500, "input+output; the cached share is already inside input");
    assert.equal(usage.usage?.cumulative_tokens, 9000);
    assert.equal(usage.usage?.percent_used, 0.8);
    assert.equal(
      (await manager.getContextUsage(thread.id)).usage?.updated_at,
      usage.usage?.updated_at,
      "reading usage twice does not invent a new snapshot",
    );
  } finally {
    unsubscribe();
    await manager.shutdown();
    cleanup();
  }
});

test("executor regauges the usage percent when window and occupancy arrive in separate Codex frames", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const codex = codexFakeAdapter();
  const manager = new ThreadManager(db, {
    adapters: { codex: codex.adapter },
    liveFrameIntervalMs: 0,
    dataDir,
  });
  try {
    const thread = await manager.createAndStartThread({ runtime: "codex", name: "codex-usage", workdir: dataDir });
    await manager.enqueuePrompt(thread.id, { prompt: "work" });
    await waitFor(() => codex.handlers(), "codex handlers");
    const handlers = codex.handlers()!;
    handlers.onNotification?.("turn/started", { threadId: "cx-1", turnId: "turn-1" });

    // Frame 1 carries occupancy + window; frame 2 only a bigger occupancy, so
    // the previously known window must survive and the gauge be recomputed.
    handlers.onNotification?.("thread/tokenUsage/updated", {
      threadId: "cx-1",
      turnId: "turn-1",
      tokenUsage: {
        lastTokenUsage: { inputTokens: 80_000, outputTokens: 4_000, totalTokens: 84_000 },
        modelContextWindow: 260_000,
      },
    });
    let usage = await manager.getContextUsage(thread.id);
    assert.equal(usage.usage?.total_tokens, 84_000);
    assert.equal(usage.usage?.context_window, 260_000);
    assert.equal(usage.usage?.percent_used, 32.3);

    handlers.onNotification?.("thread/tokenUsage/updated", {
      threadId: "cx-1",
      turnId: "turn-1",
      tokenUsage: {
        lastTokenUsage: { inputTokens: 150_000, outputTokens: 6_000, totalTokens: 156_000 },
      },
    });
    usage = await manager.getContextUsage(thread.id);
    assert.equal(usage.usage?.total_tokens, 156_000);
    assert.equal(usage.usage?.context_window, 260_000, "an unknown window keeps the last known one");
    assert.equal(usage.usage?.percent_used, 60, "the gauge is recomputed from the merged pair");

    handlers.onNotification?.("turn/completed", { threadId: "cx-1", turn: { id: "turn-1", status: "completed" } });
    await waitFor(
      () => listThreadRuns(db, thread.id).find((x) => x.state === "completed"),
      "codex run",
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("executor keeps real occupancy and model when a Codex frame carries only the window or cumulative total", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const codex = codexFakeAdapter();
  // The stock adapter never names the model; make the FIRST usage frame
  // report one so a later model-less frame can be seen not erasing it.
  const baseNormalize = codex.adapter.normalizeNotification.bind(codex.adapter);
  let modelReported = false;
  codex.adapter.normalizeNotification = (method, params) => {
    const normalized = baseNormalize(method, params);
    if (normalized?.usage && !modelReported) {
      modelReported = true;
      return { ...normalized, usage: { ...normalized.usage, model: "gpt-5.4" } };
    }
    return normalized;
  };
  const manager = new ThreadManager(db, {
    adapters: { codex: codex.adapter },
    liveFrameIntervalMs: 0,
    dataDir,
  });
  try {
    const thread = await manager.createAndStartThread({ runtime: "codex", name: "codex-partial-usage", workdir: dataDir });
    await manager.enqueuePrompt(thread.id, { prompt: "work" });
    await waitFor(() => codex.handlers(), "codex handlers");
    const handlers = codex.handlers()!;
    handlers.onNotification?.("turn/started", { threadId: "cx-1", turnId: "turn-1" });

    handlers.onNotification?.("thread/tokenUsage/updated", {
      threadId: "cx-1",
      turnId: "turn-1",
      tokenUsage: {
        lastTokenUsage: { inputTokens: 80_000, outputTokens: 4_000, totalTokens: 84_000 },
        modelContextWindow: 260_000,
      },
    });
    let usage = await manager.getContextUsage(thread.id);
    assert.equal(usage.usage?.total_tokens, 84_000);
    assert.equal(usage.usage?.model, "gpt-5.4");

    // Window/cumulative-only frame (no per-request usage): the adapter's
    // required-but-zero occupancy must not wipe the real reading; the new
    // window regauges the preserved tokens.
    handlers.onNotification?.("thread/tokenUsage/updated", {
      threadId: "cx-1",
      turnId: "turn-1",
      tokenUsage: { total: { totalTokens: 9_000 }, modelContextWindow: 200_000 },
    });
    usage = await manager.getContextUsage(thread.id);
    assert.equal(usage.usage?.total_tokens, 84_000, "a partial frame cannot zero real occupancy");
    assert.equal(usage.usage?.input_tokens, 80_000, "per-request counters survive too");
    assert.equal(usage.usage?.context_window, 200_000);
    assert.equal(usage.usage?.percent_used, 42, "84K regauged against the new 200K window");
    assert.equal(usage.usage?.cumulative_tokens, 9_000);
    assert.equal(usage.usage?.model, "gpt-5.4", "an unreported model keeps the last known one");

    handlers.onNotification?.("turn/completed", { threadId: "cx-1", turn: { id: "turn-1", status: "completed" } });
    await waitFor(
      () => listThreadRuns(db, thread.id).find((x) => x.state === "completed"),
      "codex run",
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("executor tracks background tasks, exposes them in detail, and stops one task through the SDK", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "tasks", workdir: dataDir });
    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "spawn agents" });
    await waitFor(() => mock.userMessages().length === 1, "prompt delivered");

    const frame = (subtype: string, rest: Record<string, unknown>) =>
      mock.push({ type: "system", subtype, session_id: "s", uuid: "u", ...rest });
    frame("task_started", { task_id: "bg-1", description: "Audit auth module", task_type: "local_agent", is_backgrounded: true });
    // Registered in the foreground: it blocks the turn and ends with it.
    frame("task_started", { task_id: "fg-1", description: "Blocking helper", task_type: "local_agent", is_backgrounded: false });
    frame("task_started", { task_id: "amb-1", description: "indexer", task_type: "local_bash", ambient: true });
    frame("task_progress", { task_id: "bg-1", description: "Audit auth module", last_tool_name: "Read", usage: { total_tokens: 900, tool_uses: 3, duration_ms: 4000 } });

    await waitFor(() => manager.getThreadDetail(thread.id)?.background_tasks?.length === 2, "tracked tasks");
    const tasks = manager.getThreadDetail(thread.id)!.background_tasks!;
    assert.deepEqual(
      tasks.map((t) => [t.task_id, t.is_background, t.last_tool_name, t.usage?.total_tokens ?? null]),
      [
        ["bg-1", true, "Read", 900],
        ["fg-1", false, null, null],
      ],
      "ambient housekeeping tasks never surface",
    );

    // Only tasks this session really registered can be addressed.
    await assert.rejects(() => manager.stopBackgroundTask(thread.id, "../evil"), (e: Error & { statusCode?: number }) => e.statusCode === 400);
    await assert.rejects(() => manager.stopBackgroundTask(thread.id, "nope"), (e: Error & { statusCode?: number }) => e.statusCode === 404);
    assert.deepEqual(await manager.stopBackgroundTask(thread.id, "bg-1"), { ok: true, supported: true });
    assert.deepEqual(mock.calls("stopTask"), [["bg-1"]]);
    await assert.rejects(() => manager.stopBackgroundTask(thread.id, "bg-1"), (e: Error & { statusCode?: number }) => e.statusCode === 404, "cannot stop twice");

    mock.fail("stopTask", "not running");
    await assert.rejects(() => manager.stopBackgroundTask(thread.id, "fg-1"), /停止任务失败：not running/);

    // The turn ends: foreground tasks end with it; background ones carry on until notified.
    frame("task_started", { task_id: "bg-2", description: "Background shell", task_type: "local_bash", is_backgrounded: true });
    mock.push({ type: "result", subtype: "success", is_error: false, result: "spawned" });
    await waitFor(() => listThreadRuns(db, thread.id).find((x) => x.id === run!.id)?.state === "completed", "run");
    assert.deepEqual(
      manager.getThreadDetail(thread.id)!.background_tasks?.map((t) => t.task_id),
      ["bg-2"],
    );
    frame("task_notification", { task_id: "bg-2", status: "completed", summary: "done" });
    await waitFor(() => manager.getThreadDetail(thread.id)?.background_tasks === undefined, "task closed");
    assert.equal(
      listThreadEvents(db, thread.id, 0, 300).filter((e) => e.payload.phase === "task_progress").length,
      0,
      "progress ticks are not persisted",
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("executor surfaces runtime MCP servers without secrets and gates reconnect/toggle on the runtime's own list", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    await assert.rejects(
      () => manager.getRuntimeMcpServers("no-such-thread"),
      (e: Error & { statusCode?: number }) => e.statusCode === 404,
    );

    mock.answer("mcpServerStatus", [
      { name: "github", status: "failed", error: "ECONNREFUSED", config: { env: { TOKEN: "ghp_x" } } },
      { name: "plugin:Notion:notion", status: "needs-auth" },
    ]);
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "mcp", workdir: dataDir });
    const status = await manager.getRuntimeMcpServers(thread.id);
    assert.equal(status.supported, true);
    assert.deepEqual(
      status.servers.map((s) => [s.name, s.status, s.error]),
      [
        ["github", "failed", "ECONNREFUSED"],
        ["plugin:Notion:notion", "needs-auth", undefined],
      ],
    );
    assert.equal(JSON.stringify(status).includes("ghp_x"), false);

    await assert.rejects(() => manager.reconnectRuntimeMcpServer(thread.id, "unknown-server"), (e: Error & { statusCode?: number }) => e.statusCode === 404);
    await assert.rejects(() => manager.reconnectRuntimeMcpServer(thread.id, "../etc/passwd"), (e: Error & { statusCode?: number }) => e.statusCode === 400);
    await assert.rejects(() => manager.reconnectRuntimeMcpServer(thread.id, ""), (e: Error & { statusCode?: number }) => e.statusCode === 400);

    assert.deepEqual(await manager.reconnectRuntimeMcpServer(thread.id, "github"), { ok: true, supported: true });
    assert.deepEqual(mock.calls("reconnectMcpServer"), [["github"]]);
    // Colons and spaces are legal server names and reach the SDK verbatim.
    assert.deepEqual(await manager.toggleRuntimeMcpServer(thread.id, "plugin:Notion:notion", false), { ok: true, supported: true });
    assert.deepEqual(mock.calls("toggleMcpServer"), [["plugin:Notion:notion", false]]);
    mock.fail("reconnectMcpServer", "spawn failed");
    await assert.rejects(() => manager.reconnectRuntimeMcpServer(thread.id, "github"), (e: Error & { statusCode?: number }) => e.statusCode === 409 && /MCP 重连失败：spawn failed/.test(e.message));

    const reloaded = await manager.reloadRuntimeSkills(thread.id);
    assert.equal(reloaded.supported, true);
    assert.deepEqual(reloaded.skills, ["review"]);
    assert.equal(reloaded.plugins_reloaded, true);
    mock.fail("reloadSkills", "disk on fire");
    await assert.rejects(() => manager.reloadRuntimeSkills(thread.id), /重载 Skills 失败：disk on fire/);
    // A failed status query is not "unsupported": the surface stays and says why.
    mock.fail("mcpServerStatus", "control request timed out");
    const errored = await manager.getRuntimeMcpServers(thread.id);
    assert.deepEqual(
      [errored.supported, errored.servers.length, errored.error],
      [true, 0, "control request timed out"],
    );

    // Without a live runtime behind it the surface reports "unsupported" instead of throwing.
    await manager.stopThread(thread.id);
    assert.deepEqual(await manager.getRuntimeMcpServers(thread.id), { thread_id: thread.id, supported: false, servers: [] });
    await assert.rejects(() => manager.reconnectRuntimeMcpServer(thread.id, "github"), (e: Error & { statusCode?: number }) => e.statusCode === 409);
    await assert.rejects(() => manager.toggleRuntimeMcpServer(thread.id, "github", true), (e: Error & { statusCode?: number }) => e.statusCode === 409);
    assert.deepEqual(await manager.reloadRuntimeSkills(thread.id), { supported: false, ok: false, skills: [], commands: [] });
    await assert.rejects(() => manager.stopBackgroundTask(thread.id, "bg"), (e: Error & { statusCode?: number }) => e.statusCode === 409);
    assert.deepEqual(await manager.getContextUsage(thread.id), { thread_id: thread.id, supported: false, usage: null });
    await assert.rejects(() => manager.getContextUsage("no-such-thread"), (e: Error & { statusCode?: number }) => e.statusCode === 404);
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("compact uses the Codex control RPC, runs Claude /compact as a real turn, and refuses while a turn is active", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const claudeThread = await manager.createAndStartThread({ runtime: "claude", name: "compact-claude", workdir: dataDir });

    // While a turn runs, compaction must wait.
    const busy = await manager.enqueuePrompt(claudeThread.id, { prompt: "work" });
    await waitFor(() => mock.userMessages().length === 1, "prompt");
    await assert.rejects(() => manager.compactThread(claudeThread.id), (e: Error & { statusCode?: number }) => e.statusCode === 409);
    mock.push({ type: "result", subtype: "success", is_error: false, result: "ok" });
    await waitFor(() => listThreadRuns(db, claudeThread.id).find((x) => x.id === busy.run!.id)?.state === "completed", "busy run");

    const res = await manager.compactThread(claudeThread.id);
    assert.equal(res.supported, true);
    const compactRun = listThreadRuns(db, claudeThread.id).find((x) => x.prompt === "/compact");
    assert.ok(compactRun, "compaction is a queued run so the executor keeps the session exclusive");
    await waitFor(() => mock.userMessages().some((m) => m.message.content === "/compact"), "/compact delivered");
    assert.equal(
      mock.userMessages().find((m) => m.message.content === "/compact")?.message.content,
      "/compact",
      "the command reaches the runtime verbatim",
    );
    await assert.rejects(() => manager.compactThread(claudeThread.id), (e: Error & { statusCode?: number }) => e.statusCode === 409, "no overlapping compaction");
    mock.push({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 90000 } });
    mock.push({ type: "result", subtype: "success", is_error: false, result: "compacted" });
    await waitFor(() => listThreadRuns(db, claudeThread.id).find((x) => x.id === compactRun.id)?.state === "completed", "compact run");

    // A stopped session cannot compact.
    await manager.stopThread(claudeThread.id);
    await assert.rejects(() => manager.compactThread(claudeThread.id), (e: Error & { statusCode?: number }) => e.statusCode === 409);
  } finally {
    await manager.shutdown();
    cleanup();
  }

  const codexDb = makeDb();
  const codex = codexFakeAdapter();
  const codexManager = new ThreadManager(codexDb.db, {
    adapters: { codex: codex.adapter },
    dataDir: codexDb.dataDir,
  });
  try {
    const thread = await codexManager.createAndStartThread({ runtime: "codex", name: "compact-codex", workdir: codexDb.dataDir });
    assert.equal((await codexManager.compactThread(thread.id)).supported, true);
    assert.equal(codex.requests().includes("thread/compact/start"), true);
    assert.ok(listThreadEvents(codexDb.db, thread.id).some((e) => e.payload.phase === "compact"));
  } finally {
    await codexManager.shutdown();
    codexDb.cleanup();
  }
});

test("session/reinitialize refreshes init metadata (models with context windows, commands) and degrades on older CLIs", async () => {
  const mock = createMockSdk();
  const conn = new ClaudeSdkConnection(
    { executable: "claude", args: [], env: {}, cwd: process.cwd() },
    {},
    async () => mock.queryFn,
  );
  try {
    await conn.request("initialize");

    mock.answer("reinitialize", {
      commands: [{ name: "review", description: "Review stuff", argumentHint: "" }],
      agents: [],
      models: [{ value: "claude-opus-4-6", displayName: "Opus", contextWindow: 200_000 }],
      output_style: "default",
      available_output_styles: ["default"],
      account: { email: "dev@example.com" },
    });
    assert.deepEqual(await conn.request("session/reinitialize"), { ok: true });
    assert.equal(mock.calls("reinitialize").length, 1);

    // The fresh init payload refreshed the model and command caches.
    const models = (await conn.request("session/models")) as {
      models: string[];
      modelOptions: CliModelOption[];
      activeModel: string | null;
    };
    assert.deepEqual(models.models, ["claude-opus-4-6"]);
    assert.deepEqual(models.modelOptions, [{ id: "claude-opus-4-6", name: "Opus", context_window: 200_000 }]);
    mock.drop("supportedCommands");
    const commands = (await conn.request("commands/list")) as { commands: Array<{ name: string }> };
    assert.deepEqual(commands.commands.map((c) => c.name), ["review"]);

    // Older CLI without the control method: an explicit SDK_UNSUPPORTED answer.
    mock.drop("reinitialize");
    await assert.rejects(
      () => conn.request("session/reinitialize"),
      (err: unknown) => (err as { code?: string }).code === "SDK_UNSUPPORTED",
    );
  } finally {
    conn.close();
    await conn.exited;
  }
});

test("reinitializeThread runs the live Claude control method, guards active turns and degrades when unsupported", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  resetLiveEventBusForTest();
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "reinit", workdir: dataDir });

    // While a turn runs, reinitialize must wait.
    const busy = await manager.enqueuePrompt(thread.id, { prompt: "work" });
    await waitFor(() => mock.userMessages().length === 1, "prompt");
    await assert.rejects(
      () => manager.reinitializeThread(thread.id),
      (e: Error & { statusCode?: number }) => e.statusCode === 409,
    );
    mock.push({ type: "result", subtype: "success", is_error: false, result: "ok" });
    await waitFor(() => listThreadRuns(db, thread.id).find((x) => x.id === busy.run!.id)?.state === "completed", "busy run");

    // Happy path: the adapter answer carries the shared wire shape.
    const res = await manager.reinitializeThread(thread.id);
    assert.deepEqual(res, {
      thread_id: thread.id,
      supported: true,
      ok: true,
      message: "已重载 Claude 会话配置（reinitialize）",
    });
    assert.equal(mock.calls("reinitialize").length, 1);

    // Older CLI: the runtime advertises the adapter but the CLI refuses it.
    mock.drop("reinitialize");
    const legacy = await manager.reinitializeThread(thread.id);
    assert.equal(legacy.supported, true);
    assert.equal(legacy.ok, false);
    assert.match(legacy.message ?? "", /不支持会话重载/);

    // A stopped session has no live query to re-initialize.
    await manager.stopThread(thread.id);
    const stopped = await manager.reinitializeThread(thread.id);
    assert.deepEqual(
      { ...stopped, message: stopped.message ?? "" },
      { thread_id: thread.id, supported: false, ok: false, message: "会话未运行，无法重载会话配置" },
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }

  // A live runtime whose adapter lacks reinitialize (Codex) answers unsupported.
  const codexDb = makeDb();
  const codex = codexFakeAdapter();
  const codexManager = new ThreadManager(codexDb.db, {
    adapters: { codex: codex.adapter },
    dataDir: codexDb.dataDir,
  });
  try {
    const thread = await codexManager.createAndStartThread({ runtime: "codex", name: "reinit-codex", workdir: codexDb.dataDir });
    const res = await codexManager.reinitializeThread(thread.id);
    assert.equal(res.supported, false);
    assert.equal(res.ok, false);
    assert.match(res.message ?? "", /不支持会话重载/);
  } finally {
    await codexManager.shutdown();
    codexDb.cleanup();
  }
});

test("compactAgyConversation rejects flag-shaped ids, always passes --yes, and maps CLI outcomes", async () => {
  const runs: Array<{ executable: string; args: string[]; opts?: { timeoutMs?: number } }> = [];
  const runner = {
    exec: async (executable: string, args: string[], opts?: { timeoutMs?: number }) => {
      runs.push({ executable, args, opts });
      return { stdout: "compacted", stderr: "", code: 0 } as const;
    },
  };

  // A leading `-` (or any non-token shape) can never inject CLI flags: the
  // runner is not even reached.
  for (const bad of ["--delete-backups", "-y", "", "  ", "a b", "a/b", "x".repeat(129)]) {
    const res = await compactAgyConversation(bad, { runner });
    assert.equal(res.ok, false, `${bad} must be refused`);
    assert.match(res.message, /无效的 Antigravity 会话 ID/);
  }
  assert.equal(runs.length, 0, "an invalid id never spawns the CLI");

  // Happy path: exactly `conversations compact --yes <id>` with a bounded 30s timeout.
  const ok = await compactAgyConversation("conv-7f:2a.b", { runner, executable: "agy-custom" });
  assert.deepEqual(ok, { ok: true, message: "已触发 Antigravity 原生上下文压缩 (conversations compact)" });
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0]!.args, ["conversations", "compact", "--yes", "conv-7f:2a.b"]);
  assert.equal(runs[0]!.opts?.timeoutMs, 30_000);
  assert.equal(runs[0]!.executable, "agy-custom");
  // Default executable resolves to the same fallback as the usage reader.
  await compactAgyConversation("conv-1", { runner });
  assert.equal(runs[1]!.executable, "agy");

  // A non-zero exit surfaces the CLI's own error line; a missing binary answers null.
  const failed = await compactAgyConversation("conv-2", {
    runner: { exec: async () => ({ stdout: "", stderr: "Error: conversation is active\nsecond line", code: 1 }) },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.message, "Antigravity 会话压缩失败：second line");
  const missing = await compactAgyConversation("conv-3", {
    runner: { exec: async () => null },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /无法运行 Antigravity CLI/);

  // Without an injected runner the real one never spawns under tests.
  const guarded = await compactAgyConversation("conv-4");
  assert.equal(guarded.ok, false);
  assert.match(guarded.message, /不执行/);
});

test("compactThread compacts stopped and live Antigravity threads through the AGY CLI runner", async () => {
  const { db, dataDir, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const compacts: Array<[string, { executable?: string } | undefined]> = [];
  const manager = new ThreadManager(db, {
    liveFrameIntervalMs: 0,
    dataDir,
    agyCompactRunner: async (conversationId, opts) => {
      compacts.push([conversationId, opts]);
      return { ok: true, message: "已触发 Antigravity 原生上下文压缩 (conversations compact)" };
    },
  });
  try {
    // A stopped/observed thread with a provider conversation id still compacts.
    const stopped = insertThread(db, {
      project_id: null,
      name: "agy-stopped",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      workdir: join(dataDir, "repo"),
      provider_thread_id: "agy-conv-stopped",
    });
    const res = await manager.compactThread(stopped.id);
    assert.deepEqual(res, {
      supported: true,
      message: "已触发 Antigravity 原生上下文压缩 (conversations compact)",
    });
    assert.equal(compacts.length, 1);
    assert.equal(compacts[0]![0], "agy-conv-stopped");
    assert.equal(typeof compacts[0]![1]?.executable, "string", "the resolved runtime executable rides along");
    assert.ok(
      listThreadEvents(db, stopped.id).some((e) => e.type === "status" && e.payload.phase === "compact"),
      "a successful compact appends a durable status event",
    );

    // Without a conversation id there is nothing to hand the CLI.
    const noId = insertThread(db, {
      project_id: null,
      name: "agy-no-id",
      kind: "external",
      origin: "observed",
      runtime: "antigravity",
      workdir: join(dataDir, "repo"),
    });
    assert.deepEqual(await manager.compactThread(noId.id), {
      supported: false,
      message: "当前 Antigravity 会话缺少会话 ID，无法压缩",
    });
    assert.equal(compacts.length, 1, "no CLI call without an id");
  } finally {
    await manager.shutdown();
    cleanup();
  }

  // A live AGY session compacts by its provider thread id and refuses mid-turn.
  const agyDb = makeDb();
  const agy = agyFakeAdapter();
  const liveManager = new ThreadManager(agyDb.db, {
    adapters: { antigravity: agy.adapter },
    liveFrameIntervalMs: 0,
    dataDir: agyDb.dataDir,
    agyCompactRunner: async (conversationId) =>
      conversationId === "agy-conv-live"
        ? { ok: true, message: "已触发 Antigravity 原生上下文压缩 (conversations compact)" }
        : { ok: false, message: "unknown conversation" },
  });
  try {
    const thread = await liveManager.createAndStartThread({
      runtime: "antigravity",
      name: "agy-live",
      workdir: agyDb.dataDir,
    });
    await liveManager.enqueuePrompt(thread.id, { prompt: "work" });
    await waitFor(() => agy.requests().includes("acp/turn_start"), "turn start");
    await assert.rejects(
      () => liveManager.compactThread(thread.id),
      (e: Error & { statusCode?: number }) => e.statusCode === 409,
      "an active AGY turn must not compact concurrently",
    );

    // Turn completes: the live session's provider thread id reaches the CLI.
    agy.handlers()!.onNotification?.("acp/turn_completed", { turnId: "turn-1", status: "completed" });
    await waitFor(
      () => (listThreadRuns(agyDb.db, thread.id)[0]?.state === "completed" ? true : undefined),
      "turn completion",
    );
    const done = await liveManager.compactThread(thread.id);
    assert.deepEqual(done, {
      supported: true,
      message: "已触发 Antigravity 原生上下文压缩 (conversations compact)",
    });
    assert.ok(
      listThreadEvents(agyDb.db, thread.id).some((e) => e.type === "status" && e.payload.phase === "compact"),
    );
  } finally {
    await liveManager.shutdown();
    agyDb.cleanup();
  }
});

test("checkpoints record the runtime user-message id and rewind through it, falling back to the Git snapshot", async () => {
  const { db, cleanup } = makeDb();
  const repo = makeGitProject();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir: repo.dir });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "rewind", workdir: repo.dir });
    await manager.enqueuePrompt(thread.id, { prompt: "edit files" });
    await waitFor(() => mock.userMessages().length === 1, "prompt delivered");
    mock.push({ type: "result", subtype: "success", is_error: false, result: "edited" });
    await waitFor(() => listThreadRuns(db, thread.id)[0]?.state === "completed", "run");

    const cp = await waitFor(() => listThreadCheckpoints(db, thread.id).find((c) => c.provider_message_id), "provider message id");
    assert.equal(cp.provider_message_id, mock.userMessages()[0].uuid, "the checkpoint is anchored to the message the runtime saw");

    await assert.rejects(() => manager.rewindFiles(thread.id, "../x", true), (e: Error & { statusCode?: number }) => e.statusCode === 400);
    await assert.rejects(() => manager.rewindFiles(thread.id, "00000000-0000-4000-8000-000000000000", true), (e: Error & { statusCode?: number }) => e.statusCode === 404);

    mock.answer("rewindFiles", { canRewind: true, filesChanged: ["index.ts"], insertions: 4, deletions: 1 });
    const preview = await manager.rewindFiles(thread.id, cp.provider_message_id!, true);
    assert.deepEqual(preview, {
      supported: true,
      can_rewind: true,
      dry_run: true,
      files_changed: ["index.ts"],
      insertions: 4,
      deletions: 1,
    });
    assert.deepEqual(mock.calls("rewindFiles"), [[cp.provider_message_id, { dryRun: true }]]);
    assert.equal(
      listThreadEvents(db, thread.id).some((e) => e.payload.phase === "checkpoint_restored"),
      false,
      "a dry run restores nothing",
    );

    const applied = await manager.rewindFiles(thread.id, cp.provider_message_id!, false);
    assert.equal(applied.can_rewind, true);
    const restored = listThreadEvents(db, thread.id).find((e) => e.payload.phase === "checkpoint_restored")!;
    assert.equal(restored.payload.mode, "native");
    assert.equal(restored.payload.filesChanged, 1);

    // The classic rollback route prefers the native path for a live SDK session …
    assert.deepEqual(await manager.rollbackCheckpoint(thread.id, cp.id), { ok: true, checkpoint_id: cp.id, mode: "native" });
    // … and falls back to the Git snapshot when the runtime refuses.
    writeFileSync(join(repo.dir, "index.ts"), "export const v = 999;\n", "utf8");
    mock.answer("rewindFiles", { canRewind: false, error: "message already rewound" });
    assert.deepEqual(await manager.rollbackCheckpoint(thread.id, cp.id), { ok: true, checkpoint_id: cp.id, mode: "git" });
    assert.match(readFileSync(join(repo.dir, "index.ts"), "utf8"), /v = 1/, "the Git snapshot restored the file");

    // Stopped sessions offer no file-level rewind; the dry run says so instead of failing.
    await manager.stopThread(thread.id);
    const unsupported = await manager.rewindFiles(thread.id, cp.provider_message_id!, true);
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.can_rewind, false);
    await assert.rejects(() => manager.rewindFiles(thread.id, cp.provider_message_id!, false), (e: Error & { statusCode?: number }) => e.statusCode === 409);
    assert.equal((await manager.rollbackCheckpoint(thread.id, cp.id)).mode, "git");
  } finally {
    await manager.shutdown();
    cleanup();
    repo.cleanup();
  }
});

test("checkpoint store sets and looks up the provider message id", async () => {
  const { db, cleanup } = makeDb();
  const { dataDir, cleanup: cleanupDir } = makeTmpDir("conflux-cp-store-");
  const manager = makeSdkManager(db, createMockSdk());
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "cp-store", workdir: dataDir });
    const row = recordThreadCheckpoint(db, {
      threadId: thread.id,
      runId: null,
      refName: "refs/conflux/checkpoints/x/1",
      treeSha: "t",
      commitSha: "c",
    });
    assert.equal(getThreadCheckpoint(db, row.id)?.provider_message_id, null);
    setThreadCheckpointProviderMessage(db, row.id, "msg-abc");
    assert.equal(getThreadCheckpoint(db, row.id)?.provider_message_id, "msg-abc");
    assert.equal(findThreadCheckpointByProviderMessage(db, thread.id, "msg-abc")?.id, row.id);
    assert.equal(findThreadCheckpointByProviderMessage(db, thread.id, "msg-other"), null);
    assert.equal(findThreadCheckpointByProviderMessage(db, "other-thread", "msg-abc"), null, "ids are scoped to their thread");
  } finally {
    await manager.shutdown();
    cleanup();
    cleanupDir();
  }
});

test("attachments persist under a thread-scoped directory with random names and are served confined", () => {
  const { dataDir, cleanup } = makeTmpDir("conflux-attach-");
  try {
    const stored = persistAttachment(dataDir, "thr-1", {
      type: "image",
      mime_type: "image/png",
      data_base64: PNG_B64,
      name: "../../etc/evil\u0000.png",
    });
    assert.match(stored.id ?? "", /^[0-9a-f-]{36}$/);
    assert.equal(stored.mime_type, "image/png");
    assert.equal(stored.url, `/threads/thr-1/attachments/${stored.id}.png`);
    assert.ok(!stored.name?.includes("/"), "the display name never carries a path");
    assert.equal("data_base64" in stored, false, "metadata never echoes the bytes");
    const dir = join(dataDir, "attachments", "thr-1");
    assert.deepEqual(readdirSync(dir), [`${stored.id}.png`]);

    const resolved = resolveAttachmentFile(dataDir, "thr-1", `${stored.id}.png`)!;
    assert.equal(resolved.mime_type, "image/png");

    // Traversal, foreign ids and non-images resolve to nothing.
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", "../../secret.png"), null);
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", "..\\..\\secret.png"), null);
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", `${stored.id}.svg`), null);
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", "notes.txt"), null);
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", `${stored.id.toUpperCase()}.png`), null);
    assert.equal(resolveAttachmentFile(dataDir, "thr-2", `${stored.id}.png`), null, "another thread cannot read it");
    assert.equal(resolveAttachmentFile(dataDir, "../thr-1", `${stored.id}.png`), null);
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", `${stored.id}.png\u0000.txt`), null);

    // A symlink planted inside the directory must not escape it.
    const outside = join(dataDir, "secret.png");
    writeFileSync(outside, Buffer.from(PNG_B64, "base64"));
    symlinkSync(outside, join(dir, "11111111-1111-4111-8111-111111111111.png"));
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", "11111111-1111-4111-8111-111111111111.png"), null);

    deleteThreadAttachments(dataDir, "thr-1");
    assert.equal(existsSync(dir), false, "deleting the thread removes its images");
    mkdirSync(join(dataDir, "keep", "thr-1"), { recursive: true });
    deleteThreadAttachments(dataDir, "../keep");
    deleteThreadAttachments(null, "keep");
    assert.equal(existsSync(join(dataDir, "keep", "thr-1")), true, "an invalid thread id never resolves to a path");
  } finally {
    cleanup();
  }
});

test("attachment validation rejects wrong types, oversized, polyglot and malformed images", () => {
  const { dataDir, cleanup } = makeTmpDir("conflux-attach-bad-");
  const store = (att: Record<string, unknown>) => persistAttachment(dataDir, "thr-1", att as never);
  const expectReject = (att: Record<string, unknown>, pattern: RegExp) =>
    assert.throws(() => store(att), (err: Error & { statusCode?: number }) => err.statusCode === 400 && pattern.test(err.message));
  try {
    expectReject({ type: "image", mime_type: "image/svg+xml", data_base64: btoa("<svg onload=alert(1)></svg>") }, /图片类型/);
    expectReject({ type: "image", mime_type: "text/html", data_base64: btoa("<script>1</script>") }, /图片类型/);
    expectReject({ type: "file", mime_type: "image/png", data_base64: PNG_B64 }, /图片附件/);
    expectReject({ type: "image", mime_type: "image/png" }, /缺少图片数据/);
    // The bytes decide: an HTML file labelled as PNG is refused.
    expectReject({ type: "image", mime_type: "image/png", data_base64: btoa("<html><script>alert(1)</script></html>") }, /类型不符/);
    // A GIF labelled as PNG is refused as well.
    expectReject({ type: "image", mime_type: "image/png", data_base64: GIF_B64 }, /类型不符/);
    expectReject({ type: "image", mime_type: "image/png", data_base64: "data:image/gif;base64," + GIF_B64 }, /不一致/);
    expectReject({ type: "image", mime_type: "image/png", data_base64: "!!!!" }, /base64/);
    expectReject({ type: "image", mime_type: "image/png", data_base64: PNG_B64.slice(0, -3) + "===" }, /base64/);
    expectReject({ type: "image", mime_type: "image/png", data_base64: PNG_B64 + "AB=C" }, /base64/);

    // Over the 10MB decoded limit, even though the declared type and magic bytes are fine.
    const big = Buffer.alloc(10 * 1024 * 1024 + 1);
    Buffer.from(PNG_B64, "base64").copy(big, 0);
    expectReject({ type: "image", mime_type: "image/png", data_base64: big.toString("base64") }, /10MB/);
    const atLimit = Buffer.alloc(10 * 1024 * 1024);
    Buffer.from(PNG_B64, "base64").copy(atLimit, 0);
    assert.equal(store({ type: "image", mime_type: "image/png", data_base64: atLimit.toString("base64") }).size_bytes, 10 * 1024 * 1024);

    for (const [mime, b64, ext] of [
      ["image/jpeg", JPEG_B64, "jpg"],
      ["image/gif", GIF_B64, "gif"],
      ["image/webp", WEBP_B64, "webp"],
    ] as const) {
      const ok = store({ type: "image", mime_type: mime, data_base64: b64 });
      assert.equal(ok.mime_type, mime);
      assert.ok(ok.url?.endsWith(`.${ext}`));
      assert.equal(resolveAttachmentFile(dataDir, "thr-1", ok.url!.split("/").pop()!)?.mime_type, mime);
    }
    // Data URLs are accepted when the embedded type matches.
    assert.equal(store({ type: "image", mime_type: "image/png", data_base64: "data:image/png;base64," + PNG_B64 }).size_bytes > 0, true);

    // Nothing was written for the rejected payloads.
    assert.equal(readdirSync(join(dataDir, "attachments", "thr-1")).length, 5);
  } finally {
    cleanup();
  }
});

test("prompt attachments resolve stored references by id or url and re-validate them on disk", () => {
  const { dataDir, cleanup } = makeTmpDir("conflux-attach-ref-");
  try {
    const stored = persistAttachment(dataDir, "thr-1", { type: "image", mime_type: "image/webp", data_base64: WEBP_B64, name: "orig.webp" });
    assert.equal(resolveStoredAttachment(dataDir, "thr-1", { id: stored.id })?.mime_type, "image/webp");
    assert.equal(resolveStoredAttachment(dataDir, "thr-1", { url: stored.url })?.id, stored.id);
    assert.equal(resolveStoredAttachment(dataDir, "thr-1", { url: `https://evil.example/${stored.id}.webp` })?.id, stored.id, "only the file segment is read, the host is ignored");
    assert.equal(resolveStoredAttachment(dataDir, "thr-1", { id: stored.id, name: "../x" })?.name, "_x", "names are sanitized for display only");
    assert.equal(resolveStoredAttachment(dataDir, "thr-1", { id: "11111111-1111-4111-8111-111111111111" }), null);
    assert.equal(resolveStoredAttachment(dataDir, "thr-1", { id: "../" + stored.id }), null);
    assert.equal(resolveStoredAttachment(dataDir, "thr-1", { url: "/etc/passwd" }), null);
    assert.equal(resolveStoredAttachment(dataDir, "thr-2", { id: stored.id }), null);

    const turn = toTurnAttachments(dataDir, "thr-1", [{ id: stored.id }]);
    assert.equal(turn.length, 1);
    assert.equal(turn[0].mime_type, "image/webp");
    assert.ok(turn[0].path.startsWith(realpathSync(join(dataDir, "attachments", "thr-1"))));
    rmSync(turn[0].path);
    assert.throws(() => toTurnAttachments(dataDir, "thr-1", [{ id: stored.id }]), /重新上传/, "a deleted image fails the turn up front");
  } finally {
    cleanup();
  }
});

test("abandoned uploads are garbage-collected by age and reference, and a failed multi-image prompt cleans up after itself", () => {
  const { dataDir, cleanup } = makeTmpDir("conflux-attach-gc-");
  const DAY = 24 * 3600 * 1000;
  const now = Date.now();
  const store = (name: string) =>
    persistAttachment(dataDir, "thr-1", { type: "image", mime_type: "image/png", data_base64: PNG_B64, name }).url!.split("/").pop()!;
  try {
    const fresh = store("fresh");
    const oldUnsent = store("old-unsent");
    const oldSent = store("old-sent");
    const dir = join(dataDir, "attachments", "thr-1");
    for (const file of [oldUnsent, oldSent]) utimesSync(join(dir, file), new Date(now - 2 * DAY), new Date(now - 2 * DAY));
    // Something that is not one of ours must never be touched, however old it is.
    writeFileSync(join(dir, "notes.txt"), "keep me");
    utimesSync(join(dir, "notes.txt"), new Date(now - 2 * DAY), new Date(now - 2 * DAY));

    const referenced = new Set([oldSent]);
    const isReferenced = (file: string) => referenced.has(file);
    assert.equal(pruneUnreferencedAttachments(dataDir, "thr-1", isReferenced, DAY, now), 1);
    assert.deepEqual(readdirSync(dir).sort(), [fresh, oldSent, "notes.txt"].sort(), "only the old unreferenced upload is removed");
    assert.equal(pruneUnreferencedAttachments(dataDir, "thr-1", isReferenced, DAY, now), 0, "nothing left to collect");

    // Still inside the grace period: an unsent upload survives.
    assert.equal(pruneUnreferencedAttachments(dataDir, "thr-1", () => false, 3 * DAY, now), 0);
    assert.equal(pruneUnreferencedAttachments(dataDir, "../thr-1", () => false, 0, now), 0, "an invalid thread id collects nothing");
    assert.equal(pruneUnreferencedAttachments(dataDir, "thr-none", () => false, 0, now), 0);

    // Explicit release honours the same reference rule.
    assert.equal(deleteUnreferencedAttachment(dataDir, "thr-1", oldSent, isReferenced), false, "history is kept");
    assert.equal(deleteUnreferencedAttachment(dataDir, "thr-1", "notes.txt", () => false), false);
    assert.equal(deleteUnreferencedAttachment(dataDir, "thr-2", fresh, () => false), false, "scoped to the owning thread");
    assert.equal(deleteUnreferencedAttachment(dataDir, "thr-1", fresh, () => false), true);
    assert.equal(existsSync(join(dir, fresh)), false);

    // A prompt whose second image is invalid leaves no trace of the first one either.
    const before = readdirSync(dir).length;
    assert.throws(
      () =>
        persistPromptAttachments(dataDir, "thr-1", [
          { type: "image", mime_type: "image/png", data_base64: PNG_B64 },
          { type: "image", mime_type: "image/png", data_base64: "not base64!" },
        ]),
      /base64/,
    );
    assert.equal(readdirSync(dir).length, before, "the already-written image of the failed prompt is removed again");

    // A symlink swapped in for a stored image is never read through.
    const kept = store("kept");
    const outside = join(dataDir, "outside-secret.png");
    writeFileSync(outside, Buffer.from(PNG_B64, "base64"));
    const [turnAttachment] = toTurnAttachments(dataDir, "thr-1", [{ url: `/threads/thr-1/attachments/${kept}` }]);
    rmSync(turnAttachment.path);
    symlinkSync(outside, turnAttachment.path);
    assert.throws(() => readAttachmentBase64(turnAttachment), /重新上传/);
    assert.equal(resolveAttachmentFile(dataDir, "thr-1", kept), null);
  } finally {
    cleanup();
  }
});

test("display names lose control, bidi and separator characters", () => {
  assert.equal(sanitizeAttachmentName("../../etc/passwd"), "_.._etc_passwd");
  assert.equal(sanitizeAttachmentName("photo\u202Egpj.exe"), "photo_gpj.exe");
  assert.equal(sanitizeAttachmentName("a\tb\nc"), "a_b_c");
  assert.equal(sanitizeAttachmentName("  my  shot.png  "), "my shot.png");
  assert.equal(sanitizeAttachmentName("x".repeat(500)).length, 120);
  assert.equal(sanitizeAttachmentName(42), "");
});

test("a rate-limit change counts as usage even before any token is measured, and plugin reload waits for an idle turn", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "limits", workdir: dataDir });
    assert.deepEqual(await manager.getContextUsage(thread.id), { thread_id: thread.id, supported: false, usage: null });

    mock.push({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "seven_day_opus", utilization: 100, resetsAt: Date.now() + 3_600_000 },
    });
    const limited = await waitFor(async () => {
      const res = await manager.getContextUsage(thread.id);
      return res.usage ? res : undefined;
    }, "usage created by the rate-limit event");
    assert.equal(limited.supported, true);
    assert.equal(limited.usage?.percent_used, null, "occupancy is still unknown");
    assert.equal(limited.usage?.rate_limits?.[0].status, "rejected");
    assert.equal(limited.usage?.rate_limits?.[0].rate_limit_type, "seven_day_opus");

    // Skills reload at any time; plugins are only swapped between turns.
    await manager.reloadRuntimeSkills(thread.id);
    assert.equal(mock.calls("reloadPlugins").length, 1, "plugins reload while the session is idle");
    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "busy" });
    await waitFor(() => mock.userMessages().length === 1, "prompt delivered");
    await manager.reloadRuntimeSkills(thread.id);
    assert.equal(mock.calls("reloadSkills").length, 2, "skills still reload during a turn");
    assert.equal(mock.calls("reloadPlugins").length, 1, "the tool list is not swapped mid-turn");
    mock.push({ type: "result", subtype: "success", is_error: false, result: "ok" });
    await waitFor(() => listThreadRuns(db, thread.id).find((x) => x.id === run!.id)?.state === "completed", "run");
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Pass 1: background tasks, subagents, dynamic/codex MCP, native session ops,
// and idle-process prewarm.
// ---------------------------------------------------------------------------

test("one-click background tasks call the SDK with and without a tool use id", async () => {
  const mock = createMockSdk();
  const conn = new ClaudeSdkConnection(
    { executable: "claude", args: [], env: {}, cwd: process.cwd() },
    {},
    async () => mock.queryFn,
  );
  try {
    await conn.request("initialize");
    mock.answer("backgroundTasks", false);
    const none = (await conn.request("session/backgroundTasks")) as { backgrounded: boolean };
    assert.equal(none.backgrounded, false);
    assert.deepEqual(mock.calls("backgroundTasks"), [[undefined]]);

    mock.answer("backgroundTasks", true);
    const one = (await conn.request("session/backgroundTasks", { toolUseId: "toolu_1" })) as {
      backgrounded: boolean;
    };
    assert.equal(one.backgrounded, true);
    assert.deepEqual(mock.calls("backgroundTasks").at(-1), ["toolu_1"]);
  } finally {
    conn.close();
    await conn.exited;
  }
});

test("executor backgrounds live foreground tasks and reports unsupported sessions", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    await assert.rejects(
      () => manager.backgroundThreadTasks("no-such-thread"),
      (e: Error & { statusCode?: number }) => e.statusCode === 404,
    );
    await assert.rejects(
      () => manager.backgroundThreadTasks("t", "../evil"),
      (e: Error & { statusCode?: number }) => e.statusCode === 400,
    );

    const thread = await manager.createAndStartThread({ runtime: "claude", name: "bg", workdir: dataDir });
    mock.answer("backgroundTasks", true);
    const res = await manager.backgroundThreadTasks(thread.id);
    assert.deepEqual(res, { thread_id: thread.id, supported: true, backgrounded: true });
    assert.deepEqual(mock.calls("backgroundTasks"), [[undefined]]);

    const targeted = await manager.backgroundThreadTasks(thread.id, "toolu_9");
    assert.equal(targeted.backgrounded, true);
    assert.deepEqual(mock.calls("backgroundTasks").at(-1), ["toolu_9"]);
    assert.ok(listThreadEvents(db, thread.id).some((e) => e.payload.phase === "tasks_backgrounded"));

    mock.answer("backgroundTasks", false);
    assert.equal((await manager.backgroundThreadTasks(thread.id)).backgrounded, false);

    mock.fail("backgroundTasks", "disabled for session");
    await assert.rejects(() => manager.backgroundThreadTasks(thread.id), /转后台失败：disabled for session/);

    // A stopped session has no live connection to ask.
    await manager.stopThread(thread.id);
    await assert.rejects(
      () => manager.backgroundThreadTasks(thread.id),
      (e: Error & { statusCode?: number }) => e.statusCode === 409,
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("thread creation passes agent, agents and agentProgressSummaries into the SDK options", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const thread = await manager.createAndStartThread({
      runtime: "claude",
      name: "agent-run",
      workdir: dataDir,
      agent: "code-reviewer",
      agents: {
        auditor: { description: "Audits", prompt: "You audit things.", tools: ["Read"], model: "haiku" },
        // Invalid entries are dropped instead of poisoning the whole set.
        "../bad": { description: "x", prompt: "y" },
        noPrompt: { description: "no prompt" },
      },
    });
    assert.equal(thread.agent, "code-reviewer");
    const options = mock.options()!;
    assert.equal(options.agent, "code-reviewer");
    assert.equal(options.agentProgressSummaries, true);
    assert.deepEqual(Object.keys(options.agents ?? {}), ["auditor"]);
    assert.deepEqual(options.agents!.auditor, {
      description: "Audits",
      prompt: "You audit things.",
      tools: ["Read"],
      model: "haiku",
    });

    // The persisted row round-trips agent, tag and archived.
    assert.equal(getThread(db, thread.id)?.agent, "code-reviewer");
    assert.equal((await manager.tagThread(thread.id, "important")).tag, "important");
    assert.equal(getThread(db, thread.id)?.tag, "important");
    assert.equal((await manager.tagThread(thread.id, null)).tag, null);
    assert.equal((await manager.setThreadArchived(thread.id, true)).archived, true);
    assert.equal(getThread(db, thread.id)?.archived, true);
    // Archived threads leave the default list and come back with the opt-in.
    assert.equal(manager.listDecoratedThreads().some((t) => t.id === thread.id), false);
    assert.ok(manager.listDecoratedThreads({ includeArchived: true }).some((t) => t.id === thread.id));
    assert.equal((await manager.setThreadArchived(thread.id, false)).archived, false);
    assert.ok(manager.listDecoratedThreads().some((t) => t.id === thread.id));
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("supportedAgents projects onto the shared agent list", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "agents", workdir: dataDir });
    const res = await manager.listThreadAgents(thread.id);
    assert.equal(res.supported, true);
    assert.deepEqual(
      res.agents.map((a) => [a.name, a.description ?? null]),
      [
        ["code-reviewer", "Reviews code"],
        ["explorer", null],
      ],
    );

    // A failing query surfaces as an error; "unsupported" stays reserved for a
    // method the CLI build simply does not have.
    mock.fail("supportedAgents", "old cli");
    await assert.rejects(() => manager.listThreadAgents(thread.id), /old cli/);

    mock.drop("supportedAgents");
    const dropped = await manager.listThreadAgents(thread.id);
    assert.deepEqual([dropped.supported, dropped.agents], [false, []]);
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("subagent listing and transcripts go through the injected session loader, never the real SDK", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const sessions = createMockClaudeSessions();
  const manager = makeSdkManager(db, mock, {
    dataDir,
    claudeSessionLoader: async () => sessions,
  });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "subs", workdir: dataDir });
    const providerId = getThread(db, thread.id)!.provider_thread_id!;
    sessions.subagents.set(providerId, ["agent-1", "agent-2"]);
    sessions.subagentMessages.set(`${providerId}/agent-1`, [
      { type: "user", uuid: "u1", message: { role: "user", content: "check the auth" } },
      { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } },
      "junk-row",
      { type: "user", uuid: "", message: null },
    ]);

    const listed = await manager.listThreadSubagents(thread.id);
    assert.equal(listed.supported, true);
    assert.deepEqual(listed.subagents.map((s) => s.agent_id), ["agent-1", "agent-2"]);
    assert.deepEqual(sessions.calls().listSubagents, [[providerId, { dir: dataDir }]]);

    const messages = await manager.getThreadSubagentMessages(thread.id, "agent-1");
    assert.deepEqual(
      messages.messages.map((m) => [m.type, m.uuid]),
      [
        ["user", "u1"],
        ["assistant", "a1"],
      ],
    );
    assert.deepEqual(sessions.calls().getSubagentMessages.at(-1), [
      providerId,
      "agent-1",
      { dir: dataDir, limit: 200 },
    ]);

    await assert.rejects(
      () => manager.getThreadSubagentMessages(thread.id, "../etc"),
      (e: Error & { statusCode?: number }) => e.statusCode === 400,
    );
    sessions.fail("getSubagentMessages", "transcript gone");
    await assert.rejects(() => manager.getThreadSubagentMessages(thread.id, "agent-1"), /transcript gone/);

    // A failing listing reads as "no subagents recorded", not as a failure.
    sessions.fail("listSubagents", "no session dir");
    const empty = await manager.listThreadSubagents(thread.id);
    assert.deepEqual([empty.supported, empty.subagents], [true, []]);
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("live subagent tasks join their transcript summaries by id", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const sessions = createMockClaudeSessions();
  const manager = makeSdkManager(db, mock, {
    dataDir,
    claudeSessionLoader: async () => sessions,
  });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "live-subs", workdir: dataDir });
    const providerId = getThread(db, thread.id)!.provider_thread_id!;
    sessions.subagents.set(providerId, ["agent-1"]);
    mock.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-1",
      description: "Audit auth module",
      task_type: "local_agent",
      subagent_type: "general-purpose",
    });
    await waitFor(() => manager.getThreadDetail(thread.id)?.background_tasks?.length === 1, "task tracked");

    const listed = await manager.listThreadSubagents(thread.id);
    assert.equal(listed.subagents[0]?.status, "running");
    assert.equal(listed.subagents[0]?.description, "Audit auth module");
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("ACP session_info_update renames the thread in the database like Codex thread/name/updated", async () => {
  const { db, dataDir, cleanup } = makeDb();
  let handlers: { onNotification?: (method: string, params: unknown) => void } | null = null;
  const adapter: RuntimeAdapter = {
    ...antigravityAdapter,
    defaultLaunch: (_db, spec) => ({ executable: "agy", args: [], env: {}, cwd: spec.workdir }),
    spawnProcess: (_launch, rpcHandlers) => {
      handlers = rpcHandlers;
      let exited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exitedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
        exited = r;
      });
      return {
        child: { pid: 4300 },
        conn: {
          generation: 1,
          handleChunk: () => {},
          handleEnd: () => {},
          close: () => exited({ code: 0, signal: "SIGTERM" }),
          respond: () => {},
          request: async (method: string) => {
            if (method === "acp/session_new") return { sessionId: "agy-1" };
            return {};
          },
        },
        exited: exitedPromise,
        stderrTail: () => "",
        kill: () => exited({ code: 0, signal: "SIGTERM" }),
      };
    },
  };
  const manager = new ThreadManager(db, {
    adapters: { antigravity: adapter },
    liveFrameIntervalMs: 0,
    dataDir,
  });
  try {
    const thread = await manager.createAndStartThread({
      runtime: "antigravity",
      name: "agy-origin",
      workdir: dataDir,
    });
    handlers!.onNotification!("acp/session_update", {
      sessionId: "agy-1",
      update: { sessionUpdate: "session_info_update", title: "ACP 侧新标题" },
    });
    await waitFor(() => getThread(db, thread.id)?.name === "ACP 侧新标题", "rename persisted");
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("ACP launch passes --agent to the runtime CLI only when set", () => {
  // The launcher resolves the runtime executable through settings, so it needs
  // a real (in-memory) database.
  const { db, cleanup } = makeDb();
  try {
    const spec = (agent?: string | null) => ({
      id: "t",
      name: "t",
      runtime: "antigravity" as const,
      workdir: "/repo",
      model: null,
      instructions: null,
      extra_env: null,
      ...(agent !== undefined ? { agent } : {}),
    });
    const withAgent = defaultAcpLaunch(db, spec("planner"));
    assert.deepEqual(withAgent.args, ["acp", "--agent", "planner"]);
    const without = defaultAcpLaunch(db, spec(null));
    assert.deepEqual(without.args, ["acp"]);
  } finally {
    cleanup();
  }
});

test("dynamic MCP set, per-server permission override and resource read reach the SDK", async () => {
  const mock = createMockSdk();
  const conn = new ClaudeSdkConnection(
    { executable: "claude", args: [], env: {}, cwd: process.cwd() },
    {},
    async () => mock.queryFn,
  );
  try {
    await conn.request("initialize");

    mock.answer("setMcpServers", { added: ["fs"], removed: [], errors: { bad: "spawn failed" } });
    const set = (await conn.request("session/mcpSetServers", {
      servers: {
        fs: { type: "stdio", command: "npx", args: ["-y", "server-fs", "/tmp"], env: { ROOT: "/tmp" } },
        http: { type: "http", url: "https://mcp.example.com/sse", headers: { Authorization: "Bearer x" } },
      },
    })) as { added: string[]; errors: Record<string, string> };
    assert.deepEqual(set.added, ["fs"]);
    assert.deepEqual(set.errors, { bad: "spawn failed" });
    const sentServers = mock.calls("setMcpServers")[0][0] as Record<string, Record<string, unknown>>;
    assert.deepEqual(sentServers.fs, {
      type: "stdio",
      command: "npx",
      args: ["-y", "server-fs", "/tmp"],
      env: { ROOT: "/tmp" },
    });
    assert.equal(sentServers.http.url, "https://mcp.example.com/sse");
    assert.deepEqual(Object.keys(sentServers.http).sort(), ["headers", "type", "url"]);

    await assert.rejects(
      () => conn.request("session/mcpSetServers", { servers: { evil: { type: "stdio" } } }),
      (err: Error & { statusCode?: number }) =>
        err.statusCode === 400 && /invalid MCP server config: evil/.test(err.message),
    );
    await assert.rejects(
      () => conn.request("session/mcpSetServers", { servers: { evil: { type: "http", url: "file:///etc" } } }),
      /invalid MCP server config/,
    );

    mock.answer("setMcpPermissionModeOverride", { warning: "unknown server: nope" });
    const perm = (await conn.request("session/mcpPermissionMode", { serverName: "nope", mode: "default" })) as {
      warning?: string;
    };
    assert.equal(perm.warning, "unknown server: nope");
    assert.deepEqual(mock.calls("setMcpPermissionModeOverride").at(-1), ["nope", "default"]);

    mock.answer("readMcpResource", {
      contents: [
        { uri: "ui://widget", mimeType: "text/html", text: "<b>hi</b>", _meta: { csp: "x" } },
        { uri: "file:///big", text: "y".repeat(70 * 1024) },
      ],
    });
    const resource = (await conn.request("session/mcpReadResource", {
      serverName: "fs",
      uri: "ui://widget",
    })) as { contents: Array<{ uri: string; text?: string }> };
    assert.equal(resource.contents.length, 2);
    assert.equal(resource.contents[0].text, "<b>hi</b>");
    assert.ok((resource.contents[1].text ?? "").length <= 64 * 1024, "oversized payloads are capped");
    assert.equal(JSON.stringify(resource).includes("csp"), false, "resource _meta never echoes");
    await assert.rejects(() => conn.request("session/mcpReadResource", { serverName: "fs" }), /uri is required/);
  } finally {
    conn.close();
    await conn.exited;
  }
});

test("executor routes dynamic MCP through the live adapter and gates servers it cannot see", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const manager = makeSdkManager(db, mock, { dataDir });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "dyn-mcp", workdir: dataDir });
    mock.answer("mcpServerStatus", [{ name: "github", status: "connected" }]);

    const set = await manager.setRuntimeMcpServers(thread.id, {
      fs: { type: "stdio", command: "npx", args: ["-y", "server-fs"] },
    });
    assert.deepEqual([set.supported, set.ok, set.added], [true, true, []]);
    mock.answer("setMcpServers", { added: ["fs"], removed: ["old"], errors: { fs: "spawn failed" } });
    const errored = await manager.setRuntimeMcpServers(thread.id, { fs: { type: "stdio", command: "npx" } });
    assert.equal(errored.ok, false);
    assert.deepEqual(errored.errors, { fs: "spawn failed" });

    await assert.rejects(
      () => manager.setRuntimeMcpServers(thread.id, { "../evil": { type: "stdio", command: "x" } }),
      (e: Error & { statusCode?: number }) => e.statusCode === 400,
    );

    mock.answer("setMcpPermissionModeOverride", {});
    assert.deepEqual(await manager.setRuntimeMcpPermissionMode(thread.id, "github", "auto"), {
      ok: true,
      supported: true,
    });
    await assert.rejects(
      () => manager.setRuntimeMcpPermissionMode(thread.id, "unknown", "auto"),
      (e: Error & { statusCode?: number }) => e.statusCode === 404,
    );
    mock.answer("setMcpPermissionModeOverride", { warning: "typo?" });
    assert.equal((await manager.setRuntimeMcpPermissionMode(thread.id, "github", null)).warning, "typo?");

    mock.answer("readMcpResource", { contents: [{ uri: "ui://x", text: "widget" }] });
    const resource = await manager.readRuntimeMcpResource(thread.id, "github", "ui://x");
    assert.deepEqual(resource.contents.map((c) => c.uri), ["ui://x"]);
    await assert.rejects(
      () => manager.readRuntimeMcpResource(thread.id, "github", ""),
      (e: Error & { statusCode?: number }) => e.statusCode === 400,
    );

    await manager.stopThread(thread.id);
    await assert.rejects(
      () => manager.setRuntimeMcpServers(thread.id, {}),
      (e: Error & { statusCode?: number }) => e.statusCode === 409,
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("codex MCP status, oauth login and resource read project onto the shared shapes", async () => {
  // One page of the app-server's inventory, straight from the binding shapes.
  const MCP_SERVERS = [
    {
      name: "github",
      runtimeStatus: "connected",
      pluginId: null,
      serverInfo: { name: "github", version: "1.4.0" },
      tools: { create_issue: {}, list_prs: {} },
    },
    { name: "notion", runtimeStatus: "authenticationRequired", pluginId: "notion-plugin", serverInfo: null },
    { name: "dead", runtimeStatus: "failed", toolDiscoveryError: "ECONNREFUSED" },
    { name: "starting-one", runtimeStatus: "starting" },
  ];
  const requested: string[] = [];
  const conn = {
    request: async (method: string) => {
      requested.push(method);
      if (method === "mcpServerStatus/list") {
        return { data: MCP_SERVERS, nextCursor: null };
      }
      if (method === "mcpServer/oauth/login") {
        return { authorizationUrl: "https://auth.example.com/oauth", loginId: "login-7" };
      }
      if (method === "mcpServer/resource/read") {
        return { contents: [{ uri: "repo://readme", text: "# hello" }] };
      }
      return {};
    },
    respond: () => {},
  };

  const servers = await codexAdapter.mcpStatus!(conn as never, "cx-1");
  assert.deepEqual(
    servers.map((s) => [s.name, s.status, s.tools?.length ?? 0, s.server_version]),
    [
      ["github", "connected", 2, "1.4.0"],
      ["notion", "needs-auth", 0, null],
      ["dead", "failed", 0, null],
      ["starting-one", "pending", 0, null],
    ],
  );
  assert.equal(servers[1].source, "plugin:notion-plugin");
  assert.equal(servers[2].error, "ECONNREFUSED");

  await codexAdapter.mcpReconnect!(conn as never, "cx-1", "github");
  assert.ok(requested.includes("config/mcpServer/reload"));

  const oauth = await codexAdapter.mcpOauthLogin!(conn as never, "cx-1", "notion");
  assert.deepEqual(oauth, { authorizationUrl: "https://auth.example.com/oauth", loginId: "login-7" });

  const resource = await codexAdapter.mcpReadResource!(conn as never, "cx-1", "github", "repo://readme");
  assert.deepEqual(resource?.map((c) => [c.uri, c.text]), [["repo://readme", "# hello"]]);

  // Direct normalizer checks keep the projection honest without a fake conn.
  assert.deepEqual(normalizeCodexMcpStatus(null), []);
  assert.equal(normalizeCodexMcpStatus([{ name: "x", runtimeStatus: "weird" }])[0].status, "pending");
  assert.equal(
    normalizeCodexMcpStatus([{ name: "y", runtimeStatus: "failed", toolsError: "boom" }])[0].error,
    "boom",
  );
  assert.deepEqual(normalizeCodexMcpResource({ contents: "nope" }), []);

  // Unsafe OAuth redirect URLs (non-http/https) are rejected.
  const badOauthConn = {
    request: async () => ({ authorizationUrl: "javascript:alert(1)", loginId: "login-bad" }),
    respond: () => {},
  };
  assert.deepEqual(await codexAdapter.mcpOauthLogin!(badOauthConn as never, "cx-1", "notion"), {
    authorizationUrl: null,
    loginId: "login-bad",
  });

  // Through ThreadManager: Codex lacks mcpToggle, yet reconnect / oauth / resource read must work.
  const { db, dataDir, cleanup } = makeDb();
  const codexStub: RuntimeAdapter = {
    ...codexAdapter,
    spawnProcess: () => {
      let resolveExited!: () => void;
      const exited = new Promise<void>((r) => {
        resolveExited = r;
      });
      return {
        child: { pid: 4242, kill: () => true } as never,
        conn: conn as never,
        exited: exited as never,
        kill: async () => {
          resolveExited();
        },
        stop: async () => {
          resolveExited();
        },
      };
    },
    initialize: async () => ({}),
    startThread: async () => "cx-1",
    sendTurn: async () => ({ turnId: "t-1" }),
  };
  const manager = new ThreadManager(db, { dataDir, adapters: { codex: codexStub }, liveFrameIntervalMs: 0 });
  try {
    const thread = await manager.createAndStartThread({ runtime: "codex", name: "cx-mcp", workdir: dataDir });
    const reconnected = await manager.reconnectRuntimeMcpServer(thread.id, "github");
    assert.equal(reconnected.supported, true);
    const login = await manager.runtimeMcpOauthLogin(thread.id, "notion");
    assert.equal(login.supported, true);
    assert.equal(login.authorization_url, "https://auth.example.com/oauth");
    const res = await manager.readRuntimeMcpResource(thread.id, "github", "repo://readme");
    assert.equal(res.contents[0]?.text, "# hello");
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("codex native session ops: rename, archive, delete, revert, shell and fork", async () => {
  // A recording stand-in for the live app-server connection: every request
  // and its params land in `seen` so the protocol shapes stay observable.
  const seen: Array<[string, unknown]> = [];
  const recConn = {
    request: async (method: string, p?: unknown) => {
      seen.push([method, p]);
      if (method === "thread/turns/list") {
        return { data: [{ id: "turn-3" }, { id: "turn-2" }, { id: "turn-1" }] };
      }
      if (method === "thread/fork") {
        return { thread: { id: "cx-fork-9" } };
      }
      return {};
    },
    respond: () => {},
  };

  await codexAdapter.renameSession!(recConn as never, "cx-1", "New name");
  assert.deepEqual(seen.at(-1), ["thread/name/set", { threadId: "cx-1", name: "New name" }]);

  await codexAdapter.setSessionArchived!(recConn as never, "cx-1", true);
  assert.deepEqual(seen.at(-1), ["thread/archive", { threadId: "cx-1" }]);
  await codexAdapter.setSessionArchived!(recConn as never, "cx-1", false);
  assert.deepEqual(seen.at(-1), ["thread/unarchive", { threadId: "cx-1" }]);

  await codexAdapter.deleteSession!(recConn as never, "cx-1");
  assert.deepEqual(seen.at(-1), ["thread/delete", { threadId: "cx-1" }]);

  await codexAdapter.revertThread!(recConn as never, "cx-1", "turn-2");
  assert.deepEqual(seen.at(-1), ["thread/revert", { threadId: "cx-1", beforeTurnId: "turn-2" }]);

  const turns = await codexAdapter.listTurns!(recConn as never, "cx-1");
  assert.deepEqual(turns, ["turn-3", "turn-2", "turn-1"]);

  await codexAdapter.shellCommand!(recConn as never, "cx-1", "npm test", 5000);
  assert.deepEqual(seen.at(-1), [
    "thread/shellCommand",
    { threadId: "cx-1", command: "npm test", timeoutMs: 5000 },
  ]);
  await codexAdapter.shellCommand!(recConn as never, "cx-1", "ls");
  assert.deepEqual(seen.at(-1), ["thread/shellCommand", { threadId: "cx-1", command: "ls" }]);

  const forkedId = await codexAdapter.forkProviderSession!(recConn as never, "cx-1", "turn-2");
  assert.equal(forkedId, "cx-fork-9");
  assert.deepEqual(seen.at(-1), [
    "thread/fork",
    { threadId: "cx-1", lastTurnId: "turn-2", excludeTurns: true },
  ]);
  assert.equal(await codexAdapter.forkProviderSession!(recConn as never, "cx-1", null), "cx-fork-9");
});

test("executor reverts codex turns natively, rolls checkpoints back through thread/revert, and runs shell commands", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const repo = makeGitProject();
  const codex = codexFakeAdapter({ turns: ["turn-2", "turn-1"] });
  const manager = new ThreadManager(db, {
    adapters: { codex: codex.adapter },
    liveFrameIntervalMs: 0,
    dataDir,
  });
  try {
    const thread = await manager.createAndStartThread({ runtime: "codex", name: "codex-ops", workdir: repo.dir });
    assert.equal(thread.provider_thread_id, "cx-1");

    // One finished turn: the claimed run recorded its provider turn id.
    await manager.enqueuePrompt(thread.id, { prompt: "do work" });
    await waitFor(() => codex.handlers(), "codex handlers");
    const claimed = await waitFor(() => {
      const run = listThreadRuns(db, thread.id).find((r) => r.turn_id);
      return run?.turn_id ? run : undefined;
    }, "run with provider turn id");
    codex.handlers()!.onNotification?.("turn/completed", {
      threadId: "cx-1",
      turn: { id: claimed.turn_id, status: "completed" },
    });

    await assert.rejects(
      () => manager.revertThreadTurns(thread.id, 0),
      (e: Error & { statusCode?: number }) => e.statusCode === 400,
    );
    const reverted = await manager.revertThreadTurns(thread.id, 1);
    assert.deepEqual(reverted, { ok: true, supported: true, reverted_turns: 1 });
    assert.deepEqual(codex.params("thread/revert"), { threadId: "cx-1", beforeTurnId: "turn-2" });
    assert.ok(listThreadEvents(db, thread.id).some((e) => e.payload.phase === "turns_reverted"));
    // Not enough history to drop two turns.
    await assert.rejects(
      () => manager.revertThreadTurns(thread.id, 3),
      (e: Error & { statusCode?: number }) => e.statusCode === 409,
    );

    const shelled = await manager.threadShellCommand(thread.id, "npm test", 10_000);
    assert.deepEqual(shelled, { ok: true, supported: true });
    assert.deepEqual(codex.params("thread/shellCommand"), {
      threadId: "cx-1",
      command: "npm test",
      timeoutMs: 10_000,
    });
    await assert.rejects(
      () => manager.threadShellCommand(thread.id, "  "),
      (e: Error & { statusCode?: number }) => e.statusCode === 400,
    );

    // Checkpoint rollback restores working-tree files from the Git snapshot AND
    // also reverts Codex's persisted dialogue via thread/revert.
    const snap = await createInvisibleCheckpoint(repo.dir, thread.id, claimed.id);
    assert.ok(snap, "git checkpoint created");
    writeFileSync(join(repo.dir, "hello.txt"), "dirty-after-checkpoint\n", "utf8");
    const cp = recordThreadCheckpoint(db, {
      threadId: thread.id,
      runId: claimed.id,
      refName: snap.refName,
      treeSha: snap.treeSha,
      commitSha: snap.commitSha,
    });
    assert.deepEqual(await manager.rollbackCheckpoint(thread.id, cp.id), {
      ok: true,
      checkpoint_id: cp.id,
      mode: "native",
    });
    assert.equal(
      existsSync(join(repo.dir, "hello.txt")),
      false,
      "untracked files created after checkpoint must be removed via Git even when Codex thread/revert runs",
    );
    assert.ok(listThreadEvents(db, thread.id).some((e) => e.payload.phase === "checkpoint_restored"));
  } finally {
    await manager.shutdown();
    cleanup();
    repo.cleanup();
  }
});

test("rename, tag, archive and delete sync best-effort to the Claude session store", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const sessions = createMockClaudeSessions();
  const manager = makeSdkManager(db, mock, {
    dataDir,
    claudeSessionLoader: async () => sessions,
  });
  try {
    const thread = await manager.createAndStartThread({ runtime: "claude", name: "sync-me", workdir: dataDir });
    const providerId = getThread(db, thread.id)!.provider_thread_id!;

    // Renames sync through the offline store (the SDK renames its files).
    manager.renameThread(thread.id, "Renamed");
    await waitFor(() => (sessions.calls().renameSession ?? []).length === 1, "rename synced");
    assert.deepEqual(sessions.calls().renameSession[0].slice(0, 2), [providerId, "Renamed"]);
    // A failing sync never fails the local rename.
    sessions.fail("renameSession", "locked");
    manager.renameThread(thread.id, "Renamed again");
    assert.equal(getThread(db, thread.id)?.name, "Renamed again");

    await manager.tagThread(thread.id, "core");
    await waitFor(() => (sessions.calls().tagSession ?? []).length === 1, "tag synced");
    assert.deepEqual(sessions.calls().tagSession[0].slice(0, 2), [providerId, "core"]);

    await manager.setThreadArchived(thread.id, true);
    await waitFor(() => (sessions.calls().archiveSession ?? []).length === 1, "archive synced");
    assert.deepEqual(sessions.calls().archiveSession[0], [providerId, { dir: dataDir }]);
    await manager.setThreadArchived(thread.id, false);
    await waitFor(() => (sessions.calls().unarchiveSession ?? []).length === 1, "unarchive synced");

    await manager.deleteThread(thread.id);
    await waitFor(() => (sessions.calls().deleteSession ?? []).length === 1, "delete synced");
    assert.deepEqual(sessions.calls().deleteSession[0], [providerId, { dir: dataDir }]);
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("forkThread copies the provider session natively for Claude and falls back to a fresh session", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const mock = createMockSdk();
  const sessions = createMockClaudeSessions();
  const manager = makeSdkManager(db, mock, {
    dataDir,
    claudeSessionLoader: async () => sessions,
  });
  try {
    const source = await manager.createAndStartThread({ runtime: "claude", name: "origin", workdir: dataDir });
    const providerId = getThread(db, source.id)!.provider_thread_id!;
    sessions.forkResults.set(providerId, { sessionId: "forked-session-1" });

    // A live direct-mode source holds the single-writer lock on its workdir;
    // the fork (a second writer of that dir) is refused until it is stopped.
    await assert.rejects(
      () => manager.forkThread(source.id, { native_fork: true }),
      (e: Error & { statusCode?: number }) => e.statusCode === 409,
    );
    await manager.stopThread(source.id);

    const forked = await manager.forkThread(source.id, {
      native_fork: true,
      up_to_message_id: "11111111-2222-4333-8444-555555555555",
      name: "My fork",
    });
    assert.equal(forked.native, true);
    assert.equal(forked.thread.name, "My fork");
    assert.equal(forked.thread.parent_thread_id, source.id);
    assert.equal(getThread(db, forked.thread.id)?.provider_thread_id, "forked-session-1");
    assert.deepEqual(sessions.calls().forkSession[0], [
      providerId,
      { dir: dataDir, upToMessageId: "11111111-2222-4333-8444-555555555555", title: "My fork" },
    ]);

    // A failed native fork falls back cleanly: a fresh session, native: false.
    await manager.stopThread(forked.thread.id);
    sessions.fail("forkSession", "cli too old");
    const fresh = await manager.forkThread(source.id, { native_fork: true, name: "Fresh" });
    assert.equal(fresh.native, false);
    assert.notEqual(getThread(db, fresh.thread.id)?.provider_thread_id, "forked-session-1");

    // Explicit opt-out also starts fresh.
    await manager.stopThread(fresh.thread.id);
    assert.equal((await manager.forkThread(source.id, { native_fork: false })).native, false);

    await assert.rejects(
      () => manager.forkThread("no-such-thread"),
      (e: Error & { statusCode?: number }) => e.statusCode === 404,
    );
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("forkThread uses the codex live connection and inherits isolation metadata", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const repo = makeGitProject();
  const codex = codexFakeAdapter({ forkId: "cx-fork-9" });
  const manager = new ThreadManager(db, {
    adapters: { codex: codex.adapter },
    liveFrameIntervalMs: 0,
    dataDir,
  });
  try {
    // A worktree-backed source hands the fork its own worktree, so the fork
    // runs beside the still-live source without fighting over one directory.
    const source = await manager.createAndStartThread({
      runtime: "codex",
      name: "codex-origin",
      workdir: repo.dir,
      use_worktree: true,
    });
    const forked = await manager.forkThread(source.id, { native_fork: true, up_to_message_id: "turn-2" });
    assert.equal(forked.native, true);
    assert.equal(getThread(db, forked.thread.id)?.provider_thread_id, "cx-fork-9");
    assert.deepEqual(codex.params("thread/fork"), {
      threadId: "cx-1",
      lastTurnId: "turn-2",
      excludeTurns: true,
    });
    // A worktree-backed source hands the fork its own worktree: isolated cwd,
    // no single-writer fight, same base branch lineage.
    assert.ok(forked.thread.worktree_path, "the fork lives in its own worktree");
    assert.ok(forked.thread.worktree_path !== source.worktree_path);
    assert.equal(forked.thread.base_branch, source.base_branch);
  } finally {
    await manager.shutdown();
    cleanup();
    repo.cleanup();
  }
});

test("forkThread resolves the live direct-mode Codex deadlock by forking first and parking the fork stopped", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const codex = codexFakeAdapter({ forkId: "cx-fork-live" });
  const manager = new ThreadManager(db, {
    adapters: { codex: codex.adapter },
    liveFrameIntervalMs: 0,
    dataDir,
  });
  try {
    // Direct mode: the live source holds the single-writer lock on the shared
    // workdir — previously a hard 409 deadlock, because the provider session
    // can ONLY be forked through that same live connection. Now the fork
    // happens while live and the fork is parked stopped instead of spawned.
    const source = await manager.createAndStartThread({
      runtime: "codex",
      name: "codex-direct",
      workdir: dataDir,
    });
    const forked = await manager.forkThread(source.id, { native_fork: true });
    assert.equal(forked.native, true);
    assert.equal(getThread(db, forked.thread.id)?.provider_thread_id, "cx-fork-live");
    assert.equal(forked.thread.state, "stopped", "the parked fork does not spawn");
    assert.equal(forked.thread.worktree_path, null, "the fork stays in the shared workdir");
    assert.equal(manager.isLive(forked.thread.id), false);
    assert.equal(manager.isLive(source.id), true, "the source keeps running");
    assert.ok(codex.requests().includes("thread/fork"), "the fork ran over the live connection");

    // Resuming the parked fork while the source still holds the directory is a
    // clear, actionable 409 instead of an impossible deadlock.
    await assert.rejects(
      () => manager.resumeThread(forked.thread.id),
      (e: Error & { statusCode?: number }) => e.statusCode === 409,
    );
    await manager.stopThread(source.id);
    await manager.resumeThread(forked.thread.id);
    assert.equal(manager.isLive(forked.thread.id), true, "the fork wakes once the lock is free");
  } finally {
    await manager.shutdown();
    cleanup();
  }
});

test("prewarm is strictly disabled under tests, parks a spare when enabled, and disposes cleanly", async () => {
  // This suite runs under node --test, so the guard must refuse without a loader.
  assert.equal(isTestRun(), true);
  assert.deepEqual(await prewarmClaudeIdleProcess(), {
    ok: true,
    prewarmed: false,
    reason: "prewarm disabled under tests",
  });

  let closed = 0;
  const spare = {
    close: () => {
      closed += 1;
    },
  };
  const loaded: unknown[] = [];
  const existingCwd = realpathSync(tmpdir());
  // Non-existent cwd is rejected cleanly.
  const missingCwd = await prewarmClaudeIdleProcess(
    { cwd: join(existingCwd, `nope-${Date.now()}`) },
    { disabled: false, loadPrewarm: async () => (() => spare as never) as never },
  );
  assert.equal(missingCwd.prewarmed, false);

  const res = await prewarmClaudeIdleProcess(
    { cwd: existingCwd, model: "claude-opus-4-6", executable: "/usr/local/bin/claude" },
    {
      disabled: false,
      loadPrewarm: async () => {
        return (params?: unknown) => {
          loaded.push(params);
          return spare as never;
        };
      },
    },
  );
  assert.deepEqual(res, { ok: true, prewarmed: true });
  assert.equal(isClaudePrewarmed(), true);
  assert.deepEqual(loaded, [
    {
      options: {
        settingSources: ["user", "project", "local"],
        includePartialMessages: true,
        enableFileCheckpointing: true,
        agentProgressSummaries: true,
        forwardSubagentText: true,
        perTaskStopAffordance: true,
        promptSuggestions: true,
        includeHookEvents: true,
        cwd: existingCwd,
        model: "claude-opus-4-6",
        pathToClaudeCodeExecutable: "/usr/local/bin/claude",
      },
    },
  ]);
  // A second call reuses the parked spare.
  assert.deepEqual(await prewarmClaudeIdleProcess({}, { disabled: false }), {
    ok: true,
    prewarmed: true,
    reason: "already prewarmed",
  });

  await disposePrewarmedClaude();
  assert.equal(closed, 1);
  assert.equal(isClaudePrewarmed(), false);
  // Disposing again is a no-op.
  await disposePrewarmedClaude();
  assert.equal(closed, 1);

  // The refused prewarm answers with the reason instead of throwing.
  const failed = await prewarmClaudeIdleProcess(
    {},
    {
      disabled: false,
      loadPrewarm: async () => {
        throw new Error("cli too old for --await-claim");
      },
    },
  );
  assert.equal(failed.prewarmed, false);
  assert.match(failed.reason ?? "", /cli too old/);
});

test("ClaudeSdkConnection.initialize surfaces fatal executable startup errors instead of RpcClosedError", async () => {
  const enoent = Object.assign(
    new ReferenceError("Claude Code native binary not found at claude."),
    { code: "ENOENT", errorClass: "executable_not_found" },
  );
  const conn = new ClaudeSdkConnection(
    {
      executable: "claude",
      args: [],
      env: {},
      cwd: process.cwd(),
      sdkOptions: { disableInProcessTools: true },
    },
    {},
    async () =>
      (() => {
        const iter = {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw enoent;
              },
            };
          },
          supportedCommands: async () => {
            throw enoent;
          },
          close() {},
        };
        return iter as never;
      }) as never,
  );
  await assert.rejects(
    () => conn.request("initialize"),
    /Claude CLI 启动失败：.*Claude Code native binary not found at claude/,
  );
  await conn.exited;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpDir(prefix: string): { dataDir: string; cleanup: () => void } {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  return { dataDir, cleanup: () => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

/**
 * A Codex adapter whose "process" is an in-memory connection: the test feeds
 * app-server notifications in through `handlers()` and reads RPCs and their
 * params from `requests()` / `params()`. The optional stubs shape the native
 * session-op responses (turn list, MCP inventory, fork result).
 */
/**
 * In-memory Antigravity adapter: one ACP session (`agy-conv-live`) whose
 * turns complete only when the test pushes `acp/turn_completed`.
 */
function agyFakeAdapter() {
  let handlers: { onNotification?: (method: string, params: unknown) => void } | null = null;
  const requests: string[] = [];
  const adapter: RuntimeAdapter = {
    ...antigravityAdapter,
    defaultLaunch: (_db, spec) => ({ executable: "agy", args: ["acp"], env: {}, cwd: spec.workdir }),
    spawnProcess: (_launch, rpcHandlers) => {
      handlers = rpcHandlers;
      let exited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exitedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
        exited = r;
      });
      return {
        child: { pid: 4300 },
        conn: {
          generation: 1,
          handleChunk: () => {},
          handleEnd: () => {},
          close: () => exited({ code: 0, signal: "SIGTERM" }),
          respond: () => {},
          request: async (method: string) => {
            requests.push(method);
            if (method === "acp/session_new") return { sessionId: "agy-conv-live" };
            if (method === "acp/turn_start") return { turnId: "turn-1" };
            return {};
          },
        },
        exited: exitedPromise,
        stderrTail: () => "",
        kill: () => exited({ code: 0, signal: "SIGTERM" }),
      };
    },
  };
  return { adapter, handlers: () => handlers, requests: () => requests };
}

function codexFakeAdapter(options: {
  turns?: string[];
  mcpServers?: unknown[];
  forkId?: string;
} = {}) {
  let handlers: { onNotification?: (method: string, params: unknown) => void } | null = null;
  const requests: string[] = [];
  const params: Record<string, unknown> = {};
  const adapter: RuntimeAdapter = {
    ...codexAdapter,
    defaultLaunch: (_db, spec) => ({ executable: "codex", args: [], env: {}, cwd: spec.workdir }),
    spawnProcess: (_launch, rpcHandlers) => {
      handlers = rpcHandlers;
      let exited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exitedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
        exited = r;
      });
      return {
        child: { pid: 4242 },
        conn: {
          generation: 1,
          handleChunk: () => {},
          handleEnd: () => {},
          close: () => exited({ code: 0, signal: "SIGTERM" }),
          respond: () => {},
          request: async (method: string, p?: unknown) => {
            requests.push(method);
            params[method] = p;
            if (method === "thread/start") return { thread: { id: "cx-1" } };
            if (method === "turn/start") return { turn: { id: "turn-1" } };
            if (method === "thread/turns/list") {
              return { data: (options.turns ?? []).map((id) => ({ id })) };
            }
            if (method === "mcpServerStatus/list") {
              if (options.mcpServers === undefined) throw new Error("mcpServerStatus/list not found");
              return { data: options.mcpServers, nextCursor: null };
            }
            if (method === "thread/fork") {
              return { thread: { id: options.forkId ?? "cx-fork-1" } };
            }
            return {};
          },
        },
        exited: exitedPromise,
        stderrTail: () => "",
        kill: () => exited({ code: 0, signal: "SIGTERM" }),
      };
    },
  };
  return {
    adapter,
    handlers: () => handlers,
    requests: () => requests,
    params: (method: string) => params[method],
  };
}

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const JPEG_B64 = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
const WEBP_B64 = Buffer.from(
  "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
  "base64",
).toString("base64");
