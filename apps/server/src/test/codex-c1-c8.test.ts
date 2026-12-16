import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import { getToolRegistry } from "../core/tools.js";
import { codexAdapter, codexInjectTextItems } from "../core/managed-codex/adapter.js";
import { normalizeNotification } from "../core/managed-codex/events.js";
import type { ManagedConnection, ManagedProcessLike, RuntimeAdapter } from "../core/managed/adapter.js";
import type { RpcHandlers } from "../core/managed-codex/rpc.js";
import { startHttpServer } from "../http/server.js";

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() =>
        resolve(typeof addr === "object" && addr ? addr.port : 0),
      );
    });
    srv.on("error", reject);
  });
}

function createFakeCodexAdapter(opts: { unsupported?: string[] } = {}) {
  const requests: Array<{ method: string; params: unknown }> = [];
  const replies: Array<{ id: number | string; result: unknown }> = [];
  const replyErrors: Array<{ id: number | string; code: number; message: string }> = [];
  let activeHandlers: RpcHandlers | null = null;
  // Server-side state for the native goal RPCs (thread/goal/get|set|clear).
  let goal: Record<string, unknown> | null = null;

  const adapter: RuntimeAdapter = {
    ...codexAdapter,
    spawnProcess(_launch, handlers): ManagedProcessLike {
      activeHandlers = handlers;
      let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
        resolveExit = r;
      });
      const conn: ManagedConnection = {
        generation: 1,
        async request(method: string, params?: unknown) {
          requests.push({ method, params });
          if (opts.unsupported?.includes(method)) {
            throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
          }
          switch (method) {
            case "initialize":
              return { userAgent: "codex-test/0.177.4" };
            case "model/list":
              return { data: [{ id: "gpt-5.4", isDefault: true }] };
            case "thread/start":
              return { thread: { id: "codex-thr-1" } };
            case "thread/resume":
              return { thread: { id: "codex-thr-1" } };
            case "turn/start":
              return { turn: { id: "turn-1" } };
            case "account/login/start": {
              const p = params as { type?: string };
              if (p.type === "chatgptDeviceCode") {
                return {
                  type: "chatgptDeviceCode",
                  loginId: "login-dev-1",
                  verificationUrl: "https://auth.openai.com/device",
                  userCode: "ABCD-1234",
                };
              }
              return {
                type: "chatgpt",
                loginId: "login-oauth-1",
                authUrl: "https://auth.openai.com/oauth",
              };
            }
            case "account/login/cancel":
              return { status: "canceled" };
            case "account/logout":
              return {};
            case "thread/approveGuardianDeniedAction":
              return {};
            case "skills/list":
              return {
                data: [
                  {
                    cwd: "/tmp",
                    skills: [
                      {
                        name: "review-pr",
                        description: "Review pull requests",
                        path: "/Users/test/.codex/skills/review-pr/SKILL.md",
                        scope: "user",
                        enabled: true,
                        pluginId: null,
                      },
                    ],
                    errors: [],
                  },
                ],
              };
            case "skills/config/write":
              return { effectiveEnabled: (params as { enabled?: boolean }).enabled === true };
            case "thread/turns/list":
              return {
                data: [
                  {
                    id: "turn-old",
                    status: "completed",
                    error: null,
                    items: [{ type: "agentMessage", text: "hydrated answer" }],
                    startedAt: 1700000000,
                    completedAt: 1700000005,
                    durationMs: 5000,
                  },
                ],
                nextCursor: "cur-2",
                backwardsCursor: null,
              };
            case "thread/items/list":
              return {
                data: [
                  {
                    turnId: "turn-old",
                    item: { type: "agentMessage", id: "item-1", text: "hydrated answer" },
                    startedAtMs: 1700000000000,
                    completedAtMs: 1700000005000,
                  },
                ],
                nextCursor: null,
                backwardsCursor: null,
              };
            case "config/read":
              return { config: { model: "gpt-5.4", approval_policy: "on-request" }, origins: {}, layers: null };
            case "config/value/write":
            case "config/batchWrite":
              return { version: "v2", status: "ok", filePath: "/home/.codex/config.toml", overriddenMetadata: null };
            case "experimentalFeature/list":
              return {
                data: [
                  {
                    name: "guardian_strict",
                    stage: "beta",
                    displayName: "Guardian Strict",
                    description: "Strict auto-review",
                    enabled: false,
                    defaultEnabled: false,
                  },
                ],
                nextCursor: null,
              };
            case "experimentalFeature/enablement/set":
              return { enablement: (params as { enablement?: Record<string, boolean> }).enablement ?? {} };
            case "permissionProfile/list":
              return {
                data: [{ id: "readonly-audit", description: "Read only profile", allowed: true }],
                nextCursor: null,
              };
            case "windowsSandbox/readiness":
              return { status: "notConfigured" };
            case "windowsSandbox/setupStart":
              return { started: true };
            case "mcpServer/tool/call":
              return { isError: false, content: [{ type: "text", text: "ok-tool" }] };
            case "hooks/list":
              return {
                data: [{ cwd: "/tmp", hooks: [{ event: "PreToolUse", command: "echo hi" }], warnings: [], errors: [] }],
              };
            case "plugin/installed":
              return {
                marketplaces: [
                  {
                    name: "official",
                    path: null,
                    plugins: [{ id: "codex.git", name: "Git Helper", version: "1.0.0", enabled: true }],
                  },
                ],
                marketplaceLoadErrors: [],
              };
            case "plugin/list":
              return {
                marketplaces: [
                  {
                    name: "official",
                    path: null,
                    plugins: [{ id: "codex.lint", name: "Linter", version: "0.2.0" }],
                  },
                ],
                marketplaceLoadErrors: [],
                featuredPluginIds: [],
              };
            case "plugin/install":
              return { authPolicy: "none", appsNeedingAuth: [] };
            case "plugin/uninstall":
              return {};
            case "app/installed":
              return { apps: [{ id: "app-gh", name: "GitHub", description: "GH connector" }] };
            case "app/list":
              return {
                data: [{ id: "app-gh", name: "GitHub", description: "GH connector", isAccessible: true, isEnabled: true }],
                nextCursor: null,
              };
            case "thread/archive":
            case "thread/unarchive":
              return {};
            case "thread/read": {
              const p = params as { threadId?: string };
              return {
                thread: {
                  id: p.threadId,
                  name: "官方联调会话",
                  preview: "先跑一次全量测试",
                  cwd: "/tmp/repo",
                  gitInfo: { branch: "feat/codex-governance" },
                  createdAt: 1700000000,
                  updatedAt: 1700000123,
                },
              };
            }
            case "thread/list":
              return {
                data: [
                  {
                    id: "codex-thr-1",
                    name: "官方联调会话",
                    preview: "先跑一次全量测试",
                    cwd: "/tmp/repo",
                    gitInfo: { branch: "feat/codex-governance" },
                    createdAt: 1700000000,
                    updatedAt: 1700000123,
                  },
                  {
                    id: "codex-thr-2",
                    name: null,
                    preview: "Sibling preview prompt",
                    cwd: "/tmp/repo",
                    createdAt: 1700000001,
                    updatedAt: 1700000002,
                  },
                ],
                nextCursor: null,
              };
            case "thread/goal/get":
              return { goal };
            case "thread/goal/set": {
              const p = params as Record<string, unknown>;
              goal = {
                threadId: p.threadId,
                objective: p.objective,
                status: p.status ?? "active",
                tokenBudget: p.tokenBudget ?? null,
                tokensUsed: 4321,
                timeUsedSeconds: 120,
                createdAt: 1700000000,
                updatedAt: 1700000123,
              };
              return { goal };
            }
            case "thread/goal/clear":
              goal = null;
              return { cleared: true };
            case "thread/inject_items":
              return {};
            case "modelProvider/list":
              return {
                canChangeDefault: true,
                defaultProviderId: "openai",
                data: [
                  { id: "openai", name: "OpenAI", baseUrl: null, canEdit: false, settings: { type: "openai" } },
                  {
                    id: "gw-1",
                    name: "Internal Gateway",
                    baseUrl: "https://gw.internal/v1",
                    canEdit: true,
                    settings: {
                      type: "customGateway",
                      auth: { mode: "environmentVariable", envKey: "GW_API_KEY" },
                    },
                  },
                  {
                    id: "amazon-bedrock",
                    name: "Amazon Bedrock",
                    baseUrl: null,
                    canEdit: false,
                    settings: { type: "bedrock", profile: null, region: "us-east-1" },
                  },
                  {
                    id: "gcp",
                    name: "Google Cloud",
                    baseUrl: null,
                    canEdit: false,
                    settings: {
                      type: "gcp",
                      credentialFile: "C:/keys/gcp.json",
                      location: null,
                      projectId: "proj-1",
                    },
                  },
                ],
              };
            case "modelProvider/capabilities/read":
              return { imageGeneration: true, webSearch: true };
            case "modelProvider/default/set":
              return {};
            case "modelProvider/config/write": {
              const p = params as {
                settings?: {
                  providerId?: string | null;
                  name?: string;
                  baseUrl?: string | null;
                  envKey?: string | null;
                };
              };
              return {
                provider: {
                  id: p.settings?.providerId || "gw-new",
                  name: p.settings?.name ?? "New Gateway",
                  baseUrl: p.settings?.baseUrl ?? null,
                  canEdit: true,
                  settings: {
                    type: "customGateway",
                    auth: p.settings?.envKey
                      ? { mode: "environmentVariable", envKey: p.settings.envKey }
                      : { mode: "none" },
                  },
                },
              };
            }
            default:
              return {};
          }
        },
        respond(id: number | string, result: unknown) {
          replies.push({ id, result });
        },
        respondError(id: number | string, code: number, message: string) {
          replyErrors.push({ id, code, message });
        },
        handleChunk() {},
        handleEnd() {},
        close() {
          resolveExit({ code: 0, signal: null });
        },
      };
      return {
        child: { pid: 12345 },
        conn,
        exited,
        stderrTail: () => "",
        kill: () => resolveExit({ code: 0, signal: null }),
      };
    },
  };

  return {
    adapter,
    requests,
    replies,
    replyErrors,
    emitNotification(method: string, params: unknown) {
      activeHandlers?.onNotification(method, params);
    },
    emitServerRequest(id: number | string, method: string, params: unknown) {
      activeHandlers?.onServerRequest?.(id, method, params);
    },
  };
}

test("Codex events: normalizes C1, C2, C3, C6, C7, C8 notifications cleanly", () => {
  const login = normalizeNotification("account/login/completed", {
    loginId: "l-1",
    success: true,
    error: null,
  });
  assert.equal(login?.payload.phase, "auth_status");
  assert.equal(login?.payload.success, true);

  const denied = normalizeNotification("item/autoApprovalReview/completed", {
    reviewId: "rev-9",
    review: { status: "denied", riskLevel: "high", rationale: "rm -rf blocked" },
  });
  assert.equal(denied?.payload.phase, "auto_approval_review");
  assert.equal(denied?.payload.canApprove, true);
  assert.equal(denied?.payload.reviewId, "rev-9");

  assert.equal(normalizeNotification("skills/changed", {})?.payload.noticeKind, "skills_changed");
  assert.equal(
    normalizeNotification("windowsSandbox/setupCompleted", { mode: "unelevated", success: true })?.payload.noticeKind,
    "windows_sandbox_setup",
  );
  assert.equal(
    normalizeNotification("windows/worldWritableWarning", { samplePaths: ["C:\\tmp"], extraCount: 2, failedScan: false })?.payload.phase,
    "guardian_warning",
  );
  assert.equal(
    normalizeNotification("thread/name/updated", { threadId: "t1", threadName: "Renamed by CLI" })?.payload.threadName,
    "Renamed by CLI",
  );
  assert.equal(
    normalizeNotification("thread/status/changed", { threadId: "t1", status: { type: "idle" } })?.payload.threadStatus,
    "idle",
  );
  assert.equal(normalizeNotification("thread/reverted", { threadId: "t1" })?.payload.noticeKind, "thread_reverted");
  assert.equal(normalizeNotification("thread/archived", { threadId: "t1" })?.payload.noticeKind, "thread_archived");
  assert.equal(normalizeNotification("thread/unarchived", { threadId: "t1" })?.payload.noticeKind, "thread_unarchived");
  assert.equal(normalizeNotification("thread/deleted", { threadId: "t1" })?.payload.noticeKind, "thread_deleted");
  assert.equal(normalizeNotification("app/list/updated", {})?.payload.noticeKind, "app_list_updated");

  const goalUpdated = normalizeNotification("thread/goal/updated", {
    threadId: "t1",
    goal: {
      threadId: "t1",
      objective: "Ship the release",
      status: "budgetLimited",
      tokenBudget: 100000,
      tokensUsed: 100000,
      timeUsedSeconds: 60,
      createdAt: 1700000000,
      updatedAt: 1700000123,
    },
  });
  assert.equal(goalUpdated?.payload.phase, "goal_updated");
  assert.equal((goalUpdated?.payload.goal as { objective?: string }).objective, "Ship the release");
  assert.equal((goalUpdated?.payload.goal as { status?: string }).status, "budgetLimited");
  assert.equal(normalizeNotification("thread/goal/cleared", { threadId: "t1" })?.payload.phase, "goal_cleared");
  // A malformed/empty goal payload is dropped instead of polluting the timeline.
  assert.equal(normalizeNotification("thread/goal/updated", { threadId: "t1", goal: null }), null);
});

test("HTTP & Executor: Codex C1-C8 routes, validation, console-only 403 gates, and notification sync", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "codex-c1-c8-"));
  const fake = createFakeCodexAdapter();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { codex: fake.adapter }, liveFrameIntervalMs: 0 },
  });

  const consoleHeaders = { "content-type": "application/json", "x-session-id": WEB_CONSOLE_ID };
  const agentHeaders = { "content-type": "application/json", "x-session-id": "other-agent" };

  try {
    const created = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({
        runtime: "codex",
        workdir: dataDir,
        sdk_config: { permission_profile: "readonly-audit" },
      }),
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    // Verify permission_profile forwarded on thread/start (C5)
    const startReq = fake.requests.find((r) => r.method === "thread/start");
    assert.equal((startReq?.params as { permissions?: string })?.permissions, "readonly-audit");

    // C1: auth info, login (chatgpt + device code), cancel, logout
    const authInfo = (await (await fetch(`${baseUrl}/threads/${thread.id}/auth`, { headers: consoleHeaders })).json()) as {
      supported: boolean;
      methods: Array<{ id: string }>;
      can_logout: boolean;
    };
    assert.equal(authInfo.supported, true);
    assert.equal(authInfo.can_logout, true);
    assert.ok(authInfo.methods.some((m) => m.id === "chatgpt"));

    const loginRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/auth/login`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({ method_id: "chatgptDeviceCode" }),
      })
    ).json()) as { ok: boolean; user_code?: string; verification_url?: string; login_id?: string };
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.user_code, "ABCD-1234");
    assert.equal(loginRes.verification_url, "https://auth.openai.com/device");

    const cancelForbidden = await fetch(`${baseUrl}/threads/${thread.id}/auth/cancel`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ login_id: "login-dev-1" }),
    });
    assert.equal(cancelForbidden.status, 403);

    const cancelOk = await fetch(`${baseUrl}/threads/${thread.id}/auth/cancel`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ login_id: "login-dev-1" }),
    });
    assert.equal(cancelOk.status, 200);

    const logoutOk = await fetch(`${baseUrl}/threads/${thread.id}/auth/logout`, {
      method: "POST",
      headers: consoleHeaders,
      body: "{}",
    });
    assert.equal(logoutOk.status, 200);

    // C2: Guardian denied action cached server-side and approved by review_id
    fake.emitNotification("item/autoApprovalReview/completed", {
      threadId: "codex-thr-1",
      turnId: "turn-1",
      reviewId: "rev-denied-1",
      review: { status: "denied", riskLevel: "high", rationale: "needs user approval" },
      action: { type: "command", command: "rm -rf build" },
    });
    const guardForbidden = await fetch(`${baseUrl}/threads/${thread.id}/guardian/approve`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ review_id: "rev-denied-1" }),
    });
    assert.equal(guardForbidden.status, 403);
    const guardOk = await fetch(`${baseUrl}/threads/${thread.id}/guardian/approve`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ review_id: "rev-denied-1" }),
    });
    assert.equal(guardOk.status, 200);
    assert.ok(fake.requests.some((r) => r.method === "thread/approveGuardianDeniedAction"));

    // C3: Native skills list, toggle, and skill UserInput block on prompt
    const skillsRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/runtime-skills?force_reload=1`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; skills: Array<{ name: string; path: string }> };
    assert.equal(skillsRes.supported, true);
    assert.equal(skillsRes.skills[0]?.name, "review-pr");

    const toggleSkillRes = await fetch(`${baseUrl}/threads/${thread.id}/runtime-skills/toggle`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ path: skillsRes.skills[0].path, enabled: false }),
    });
    assert.equal(toggleSkillRes.status, 200);

    await fetch(`${baseUrl}/threads/${thread.id}/prompt`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({
        prompt: "Run review",
        skills: [{ name: "review-pr", path: skillsRes.skills[0].path }],
      }),
    });
    const turnStart = fake.requests.find((r) => r.method === "turn/start");
    const turnInput = (turnStart?.params as { input?: Array<{ type: string; name?: string }> })?.input ?? [];
    assert.ok(turnInput.some((b) => b.type === "skill" && b.name === "review-pr"));

    // C4: Paginated turns & items
    const turnsRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/provider-turns?limit=10`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; turns: Array<{ id: string; final_text: string }>; next_cursor: string | null };
    assert.equal(turnsRes.supported, true);
    assert.equal(turnsRes.turns[0]?.id, "turn-old");
    assert.equal(turnsRes.next_cursor, "cur-2");

    const itemsRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/provider-items?turn_id=turn-old`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; items: Array<{ turn_id: string }> };
    assert.equal(itemsRes.supported, true);
    assert.equal(itemsRes.items[0]?.turn_id, "turn-old");

    // C5: Config read, write validation (prototype pollution blocked), experimental features
    const cfgRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/config`, { headers: consoleHeaders })
    ).json()) as {
      supported: boolean;
      experimental_features: Array<{ name: string }>;
      permission_profiles: Array<{ id: string }>;
    };
    assert.equal(cfgRes.supported, true);
    assert.equal(cfgRes.experimental_features[0]?.name, "guardian_strict");
    assert.equal(cfgRes.permission_profiles[0]?.id, "readonly-audit");

    const badKey = await fetch(`${baseUrl}/threads/${thread.id}/codex/config`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ key_path: "__proto__.polluted", value: true }),
    });
    assert.equal(badKey.status, 400);

    const goodWrite = await fetch(`${baseUrl}/threads/${thread.id}/codex/config`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ key_path: "model_reasoning_effort", value: "high" }),
    });
    assert.equal(goodWrite.status, 200);

    const featOk = await fetch(`${baseUrl}/threads/${thread.id}/codex/experimental-features`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ enablement: { guardian_strict: true } }),
    });
    assert.equal(featOk.status, 200);

    // C6: Windows sandbox readiness & setup
    const sbRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/windows-sandbox`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; status: string };
    assert.equal(sbRes.supported, true);
    assert.equal(sbRes.status, "notConfigured");

    const sbSetup = await fetch(`${baseUrl}/threads/${thread.id}/codex/windows-sandbox/setup`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ mode: "unelevated" }),
    });
    assert.equal(sbSetup.status, 200);

    // C7: Direct MCP tool call, hooks list, and provider name sync
    const toolRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/mcp/tools/call`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({ server: "conflux", tool: "list_projects", arguments: {} }),
      })
    ).json()) as { ok: boolean; supported: boolean };
    assert.equal(toolRes.ok, true);

    const hooksRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/hooks`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; entries: Array<{ hooks: unknown[] }> };
    assert.equal(hooksRes.supported, true);
    assert.equal(hooksRes.entries[0]?.hooks.length, 1);

    fake.emitNotification("thread/name/updated", { threadId: "codex-thr-1", threadName: "Synced Codex Name" });
    const detailAfterRename = (await (
      await fetch(`${baseUrl}/threads/${thread.id}`, { headers: consoleHeaders })
    ).json()) as { thread: { name: string } };
    assert.equal(detailAfterRename.thread.name, "Synced Codex Name");

    // C8: Codex native plugins & apps list, install, uninstall
    const plugRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/plugins`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; plugins: Array<{ id: string }>; apps: Array<{ id: string }> };
    assert.equal(plugRes.supported, true);
    assert.ok(plugRes.plugins.some((p) => p.id === "codex.git"));
    assert.ok(plugRes.apps.some((a) => a.id === "app-gh"));

    const installRes = await fetch(`${baseUrl}/threads/${thread.id}/codex/plugins/install`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ plugin_name: "Linter", remote_marketplace_name: "official" }),
    });
    assert.equal(installRes.status, 200);

    const uninstallRes = await fetch(`${baseUrl}/threads/${thread.id}/codex/plugins/uninstall`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ plugin_id: "codex.git" }),
    });
    assert.equal(uninstallRes.status, 200);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Codex thread governance: archive/unarchive sync, thread/read+list metadata, native goal & inject", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "codex-governance-"));
  const fake = createFakeCodexAdapter();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { codex: fake.adapter }, liveFrameIntervalMs: 0 },
  });

  const consoleHeaders = { "content-type": "application/json", "x-session-id": WEB_CONSOLE_ID };
  const agentHeaders = { "content-type": "application/json", "x-session-id": "other-agent" };
  // Fastify rejects an empty body when content-type is json, so DELETEs go bare.
  const consoleDeleteHeaders = { "x-session-id": WEB_CONSOLE_ID };
  const agentDeleteHeaders = { "x-session-id": "other-agent" };

  try {
    const created = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ runtime: "codex", workdir: dataDir }),
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    // thread/read (includeTurns: false) + thread/list metadata over the wire.
    const providerSession = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/provider-session`, { headers: consoleHeaders })
    ).json()) as {
      supported: boolean;
      info: {
        session_id: string;
        summary: string;
        last_modified: number;
        custom_title?: string;
        first_prompt?: string;
        git_branch?: string;
        cwd?: string;
      } | null;
      sessions?: Array<{ session_id: string; summary: string; first_prompt?: string; last_modified: number }>;
    };
    assert.equal(providerSession.supported, true);
    assert.equal(providerSession.info?.session_id, "codex-thr-1");
    assert.equal(providerSession.info?.custom_title, "官方联调会话");
    assert.equal(providerSession.info?.first_prompt, "先跑一次全量测试");
    assert.equal(providerSession.info?.last_modified, 1700000123000, "Unix seconds normalized to ms");
    assert.equal(providerSession.info?.git_branch, "feat/codex-governance");
    const sibling = providerSession.sessions?.find((s) => s.session_id === "codex-thr-2");
    assert.ok(sibling);
    assert.equal(sibling.summary, "Sibling preview prompt", "untitled thread falls back to preview");
    assert.equal(sibling.last_modified, 1700000002000);
    const readReq = fake.requests.find((r) => r.method === "thread/read");
    assert.deepEqual(readReq?.params, { threadId: "codex-thr-1", includeTurns: false });
    const listReq = fake.requests.find((r) => r.method === "thread/list");
    assert.deepEqual(listReq?.params, { cwd: dataDir, limit: 20, useStateDbOnly: true });

    // Native goal: read (none yet), write with origin provenance, clear.
    const goalEmpty = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/goal`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; goal: unknown };
    assert.equal(goalEmpty.supported, true);
    assert.equal(goalEmpty.goal, null);

    const goalForbidden = await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
      method: "PUT",
      headers: agentHeaders,
      body: JSON.stringify({ objective: "x" }),
    });
    assert.equal(goalForbidden.status, 403);

    const goalBadStatus = await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({ objective: "x", status: "wat" }),
    });
    assert.equal(goalBadStatus.status, 400);
    const goalBadBudget = await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({ objective: "x", token_budget: 1.5 }),
    });
    assert.equal(goalBadBudget.status, 400);

    const goalSet = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
        method: "PUT",
        headers: consoleHeaders,
        body: JSON.stringify({
          objective: "完成 Codex 原生目标联调",
          status: "paused",
          token_budget: 120000,
        }),
      })
    ).json()) as {
      supported: boolean;
      goal: { objective: string; status: string; token_budget: number | null; tokens_used: number } | null;
    };
    assert.equal(goalSet.supported, true);
    assert.equal(goalSet.goal?.objective, "完成 Codex 原生目标联调");
    assert.equal(goalSet.goal?.status, "paused");
    assert.equal(goalSet.goal?.token_budget, 120000);
    assert.equal(goalSet.goal?.tokens_used, 4321);
    const goalSetReq = fake.requests.find((r) => r.method === "thread/goal/set");
    assert.equal((goalSetReq?.params as { origin?: string })?.origin, "user", "goal/set must carry user provenance");

    // Clearing token_budget explicitly sends tokenBudget: null so the server clears it.
    const goalClearBudget = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
        method: "PUT",
        headers: consoleHeaders,
        body: JSON.stringify({ objective: "完成 Codex 原生目标联调", status: "active", token_budget: null }),
      })
    ).json()) as { supported: boolean; goal: { token_budget: number | null } | null };
    assert.equal(goalClearBudget.supported, true);
    assert.equal(goalClearBudget.goal?.token_budget, null);
    const goalSetReqs = fake.requests.filter((r) => r.method === "thread/goal/set");
    assert.equal((goalSetReqs[1]?.params as { tokenBudget?: unknown })?.tokenBudget, null);

    // UTF-8 safety: clipping a 40KB CJK inject payload never splits a multi-byte char.
    const bigCjkItems = codexInjectTextItems("中".repeat(12000));
    const clippedText = ((bigCjkItems[0]?.content as Array<{ text?: string }>)?.[0]?.text) ?? "";
    assert.ok(Buffer.byteLength(clippedText, "utf8") <= 32 * 1024);
    assert.ok(!clippedText.includes("\uFFFD"), "UTF-8 boundary must not produce replacement chars");

    // Runtime-pushed goal updates persist as replayable status events.
    fake.emitNotification("thread/goal/updated", {
      threadId: "codex-thr-1",
      goal: {
        threadId: "codex-thr-1",
        objective: "完成 Codex 原生目标联调",
        status: "active",
        tokenBudget: 120000,
        tokensUsed: 5000,
        timeUsedSeconds: 42,
        createdAt: 1700000000,
        updatedAt: 1700000123,
      },
    });
    const eventsAfterGoal = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/events?limit=100`, { headers: consoleHeaders })
    ).json()) as { events: Array<{ type: string; payload: Record<string, unknown> }> };
    const goalEvent = eventsAfterGoal.events.find((e) => e.payload.phase === "goal_updated");
    assert.ok(goalEvent, "goal_updated event is persisted");
    assert.equal((goalEvent.payload.goal as { status?: string }).status, "active");

    const goalClearForbidden = await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
      method: "DELETE",
      headers: agentDeleteHeaders,
    });
    assert.equal(goalClearForbidden.status, 403);
    const goalCleared = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
        method: "DELETE",
        headers: consoleDeleteHeaders,
      })
    ).json()) as { supported: boolean; cleared: boolean };
    assert.equal(goalCleared.supported, true);
    assert.equal(goalCleared.cleared, true);
    const goalClearReq = fake.requests.find((r) => r.method === "thread/goal/clear");
    assert.equal((goalClearReq?.params as { origin?: string })?.origin, "user", "goal/clear must carry user provenance");
    fake.emitNotification("thread/goal/cleared", { threadId: "codex-thr-1" });
    const eventsAfterClear = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/events?limit=100`, { headers: consoleHeaders })
    ).json()) as { events: Array<{ payload: Record<string, unknown> }> };
    assert.ok(eventsAfterClear.events.some((e) => e.payload.phase === "goal_cleared"));

    // Live context injection: Responses-API message item + audit trail event.
    const injectBlank = await fetch(`${baseUrl}/threads/${thread.id}/inject`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ text: "   " }),
    });
    assert.equal(injectBlank.status, 400);
    const injectForbidden = await fetch(`${baseUrl}/threads/${thread.id}/inject`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ text: "note" }),
    });
    assert.equal(injectForbidden.status, 403);

    const injectOk = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/inject`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({ text: "注意：运行 npm test 验证" }),
      })
    ).json()) as { supported: boolean; ok: boolean };
    assert.equal(injectOk.supported, true);
    assert.equal(injectOk.ok, true);
    const injectReq = fake.requests.find((r) => r.method === "thread/inject_items");
    assert.deepEqual(injectReq?.params, {
      threadId: "codex-thr-1",
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "注意：运行 npm test 验证" }],
        },
      ],
    });
    const eventsAfterInject = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/events?limit=100`, { headers: consoleHeaders })
    ).json()) as { events: Array<{ payload: Record<string, unknown> }> };
    assert.ok(
      eventsAfterInject.events.some((e) => e.payload.phase === "inject"),
      "inject event is persisted",
    );

    // Archive/unarchive sync through the live pipe (unarchive first: the live
    // process is torn down once the thread is archived).
    const unarchiveRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/archive`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({ archived: false }),
      })
    ).json()) as { thread: { archived: boolean } };
    assert.equal(unarchiveRes.thread.archived, false);
    assert.deepEqual(fake.requests.find((r) => r.method === "thread/unarchive")?.params, {
      threadId: "codex-thr-1",
    });

    const archiveRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/archive`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({ archived: true }),
      })
    ).json()) as { thread: { archived: boolean } };
    assert.equal(archiveRes.thread.archived, true);
    assert.deepEqual(fake.requests.find((r) => r.method === "thread/archive")?.params, {
      threadId: "codex-thr-1",
    });
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Codex thread governance degrades gracefully when the app-server predates the RPCs", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "codex-governance-old-"));
  const unsupported = [
    "thread/archive",
    "thread/unarchive",
    "thread/read",
    "thread/list",
    "thread/goal/get",
    "thread/goal/set",
    "thread/goal/clear",
    "thread/inject_items",
  ];
  const fake = createFakeCodexAdapter({ unsupported });
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { codex: fake.adapter }, liveFrameIntervalMs: 0 },
  });

  const consoleHeaders = { "content-type": "application/json", "x-session-id": WEB_CONSOLE_ID };
  const consoleDeleteHeaders = { "x-session-id": WEB_CONSOLE_ID };

  try {
    const created = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ runtime: "codex", workdir: dataDir }),
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    const providerSession = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/provider-session`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; info: unknown };
    assert.equal(providerSession.supported, false);
    assert.equal(providerSession.info, null);

    const goal = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/goal`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; goal: unknown };
    assert.equal(goal.supported, false);
    assert.equal(goal.goal, null);

    const goalSet = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
        method: "PUT",
        headers: consoleHeaders,
        body: JSON.stringify({ objective: "x" }),
      })
    ).json()) as { supported: boolean };
    assert.equal(goalSet.supported, false);

    const goalCleared = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/goal`, {
        method: "DELETE",
        headers: consoleDeleteHeaders,
      })
    ).json()) as { supported: boolean; cleared: boolean };
    assert.equal(goalCleared.supported, false);
    assert.equal(goalCleared.cleared, false);

    const inject = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/inject`, {
        method: "POST",
        headers: consoleHeaders,
        body: JSON.stringify({ text: "note" }),
      })
    ).json()) as { supported: boolean; ok: boolean };
    assert.equal(inject.supported, false);
    assert.equal(inject.ok, false);

    // The Conflux DB archive NEVER fails just because the provider RPC is missing.
    const archiveRes = await fetch(`${baseUrl}/threads/${thread.id}/archive`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archiveRes.status, 200);
    const archived = (await archiveRes.json()) as { thread: { archived: boolean } };
    assert.equal(archived.thread.archived, true);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Codex model providers: list + capabilities, default/set and config/write validation, unsupported degradation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "codex-model-providers-"));
  const fake = createFakeCodexAdapter();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { codex: fake.adapter }, liveFrameIntervalMs: 0 },
  });

  const consoleHeaders = { "content-type": "application/json", "x-session-id": WEB_CONSOLE_ID };
  const agentHeaders = { "content-type": "application/json", "x-session-id": "other-agent" };

  try {
    const created = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ runtime: "codex", workdir: dataDir }),
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    // modelProvider/list + modelProvider/capabilities/read on the shared wire.
    const providersRes = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, { headers: consoleHeaders })
    ).json()) as {
      supported: boolean;
      default_provider_id: string | null;
      can_change_default: boolean;
      providers: Array<{
        id: string;
        name: string;
        base_url: string | null;
        can_edit: boolean;
        settings: Record<string, unknown>;
      }>;
      capabilities: { image_generation: boolean; web_search: boolean } | null;
    };
    assert.equal(providersRes.supported, true);
    assert.equal(providersRes.default_provider_id, "openai");
    assert.equal(providersRes.can_change_default, true);
    assert.equal(providersRes.providers.length, 4);
    const openai = providersRes.providers.find((p) => p.id === "openai");
    assert.deepEqual(openai?.settings, { type: "openai" });
    const gw = providersRes.providers.find((p) => p.id === "gw-1");
    assert.equal(gw?.base_url, "https://gw.internal/v1");
    assert.equal(gw?.can_edit, true);
    assert.deepEqual(gw?.settings, {
      type: "customGateway",
      auth: { mode: "environmentVariable", env_key: "GW_API_KEY" },
    });
    const bedrock = providersRes.providers.find((p) => p.id === "amazon-bedrock");
    assert.deepEqual(bedrock?.settings, { type: "bedrock", profile: null, region: "us-east-1" });
    const gcp = providersRes.providers.find((p) => p.id === "gcp");
    assert.deepEqual(gcp?.settings, {
      type: "gcp",
      credential_file: "C:/keys/gcp.json",
      location: null,
      project_id: "proj-1",
    });
    assert.deepEqual(providersRes.capabilities, { image_generation: true, web_search: true });
    assert.deepEqual(fake.requests.find((r) => r.method === "modelProvider/list")?.params, {});
    assert.deepEqual(
      fake.requests.find((r) => r.method === "modelProvider/capabilities/read")?.params,
      {},
    );

    // default/set: console-only, non-empty provider_id, exact wire payload.
    const defaultForbidden = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers/default`, {
      method: "PUT",
      headers: agentHeaders,
      body: JSON.stringify({ provider_id: "openai" }),
    });
    assert.equal(defaultForbidden.status, 403);

    const defaultBlank = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers/default`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({ provider_id: "   " }),
    });
    assert.equal(defaultBlank.status, 400);

    const defaultOk = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers/default`, {
        method: "PUT",
        headers: consoleHeaders,
        body: JSON.stringify({ provider_id: "gw-1" }),
      })
    ).json()) as { supported: boolean; ok: boolean; default_provider_id: string | null };
    assert.equal(defaultOk.supported, true);
    assert.equal(defaultOk.ok, true);
    assert.equal(defaultOk.default_provider_id, "gw-1");
    assert.deepEqual(
      fake.requests.find((r) => r.method === "modelProvider/default/set")?.params,
      { providerId: "gw-1" },
    );

    // config/write: console-only gate + strict validation.
    const writeForbidden = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
      method: "PUT",
      headers: agentHeaders,
      body: JSON.stringify({ settings: { type: "customGateway", name: "x" } }),
    });
    assert.equal(writeForbidden.status, 403);

    const badType = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({ settings: { type: "wat", name: "x" } }),
    });
    assert.equal(badType.status, 400);

    const badUrl = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({
        settings: { type: "customGateway", name: "x", base_url: "ftp://nope" },
      }),
    });
    assert.equal(badUrl.status, 400);

    const badBedrock = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({
        settings: { type: "bedrock", provider_id: "amazon-openai", region: null },
      }),
    });
    assert.equal(badBedrock.status, 400);

    const badField = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({
        settings: { type: "customGateway", name: "x", apiKey: "sk-raw-secret" },
      }),
    });
    assert.equal(badField.status, 400, "unknown (secret-shaped) keys are rejected");

    const writeOk = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
        method: "PUT",
        headers: consoleHeaders,
        body: JSON.stringify({
          settings: {
            type: "customGateway",
            name: "Gateway Two",
            base_url: "https://gw2.internal/v1",
            env_key: "GW2_API_KEY",
          },
        }),
      })
    ).json()) as { supported: boolean; provider: { id: string; name: string } | null };
    assert.equal(writeOk.supported, true);
    assert.equal(writeOk.provider?.id, "gw-new");
    assert.equal(writeOk.provider?.name, "Gateway Two");
    // Exact camelCase ProviderSettingsPatch on the wire: explicit null preserved
    // (env_key cleared on gw-1), no undefined/extraneous keys ever sent.
    const writeReq = fake.requests.find((r) => r.method === "modelProvider/config/write");
    assert.deepEqual(writeReq?.params, {
      settings: {
        type: "customGateway",
        name: "Gateway Two",
        baseUrl: "https://gw2.internal/v1",
        envKey: "GW2_API_KEY",
      },
    });

    // Editing an existing provider keeps provider_id and clears env_key with null.
    const clearEnv = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({
        settings: { type: "customGateway", provider_id: "gw-1", name: "Old Gateway", env_key: null },
      }),
    });
    assert.equal(clearEnv.status, 200);
    const clearReq = fake.requests
      .filter((r) => r.method === "modelProvider/config/write")
      .map((r) => r.params as { settings?: Record<string, unknown> })
      .find((p) => p.settings?.providerId === "gw-1");
    assert.deepEqual(clearReq, {
      settings: {
        type: "customGateway",
        providerId: "gw-1",
        name: "Old Gateway",
        envKey: null,
      },
    });

    // Bedrock edit round-trips the fixed provider id and nullable region.
    const bedrockOk = await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
      method: "PUT",
      headers: consoleHeaders,
      body: JSON.stringify({
        settings: { type: "bedrock", provider_id: "amazon-bedrock-runtime", region: "us-west-2" },
      }),
    });
    assert.equal(bedrockOk.status, 200);
    const bedrockReq = fake.requests
      .filter((r) => r.method === "modelProvider/config/write")
      .map((r) => r.params as { settings?: Record<string, unknown> })
      .find((p) => p.settings?.type === "bedrock");
    assert.deepEqual(bedrockReq, {
      settings: { type: "bedrock", providerId: "amazon-bedrock-runtime", region: "us-west-2" },
    });
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Codex model providers degrade gracefully when the app-server predates the RPCs", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "codex-model-providers-old-"));
  const fake = createFakeCodexAdapter({
    unsupported: [
      "modelProvider/list",
      "modelProvider/default/set",
      "modelProvider/config/write",
    ],
  });
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { codex: fake.adapter }, liveFrameIntervalMs: 0 },
  });

  const consoleHeaders = { "content-type": "application/json", "x-session-id": WEB_CONSOLE_ID };

  try {
    const created = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ runtime: "codex", workdir: dataDir }),
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    const list = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, { headers: consoleHeaders })
    ).json()) as { supported: boolean; providers: unknown[] };
    assert.equal(list.supported, false);
    assert.equal(list.providers.length, 0);

    const setDefault = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers/default`, {
        method: "PUT",
        headers: consoleHeaders,
        body: JSON.stringify({ provider_id: "openai" }),
      })
    ).json()) as { supported: boolean; ok: boolean };
    assert.equal(setDefault.supported, false);
    assert.equal(setDefault.ok, false);

    const write = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/codex/model-providers`, {
        method: "PUT",
        headers: consoleHeaders,
        body: JSON.stringify({ settings: { type: "customGateway", name: "x" } }),
      })
    ).json()) as { supported: boolean; provider: unknown };
    assert.equal(write.supported, false);
    assert.equal(write.provider, null);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Codex item/tool/call: registry dispatch, structuredContent, policy refusal & turn guards", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "codex-dynamic-tools-"));
  const fake = createFakeCodexAdapter();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { codex: fake.adapter }, liveFrameIntervalMs: 0 },
  });

  const consoleHeaders = { "content-type": "application/json", "x-session-id": WEB_CONSOLE_ID };

  try {
    const created = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ runtime: "codex", workdir: dataDir }),
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    // Registry-backed fixtures: one exposed, one hidden, one disabled.
    const registry = getToolRegistry();
    assert.ok(registry, "http server wires the global tool registry");
    registry.register({
      name: "demo.exposed",
      title: "Exposed echo tool",
      description: "dynamic tool bridge fixture",
      source: "builtin",
      risk_level: "read",
      input_schema: {
        type: "object",
        properties: { echo: { type: "string", maxLength: 128 } },
        additionalProperties: false,
      },
      defaults: { enabled: true, expose_to_mcp: true },
      handler: (input) => ({ echoed: String(input.echo ?? "") }),
    });
    registry.register({
      name: "demo.hidden",
      title: "Hidden tool",
      description: "not exposed to mcp",
      source: "builtin",
      risk_level: "read",
      input_schema: { type: "object", additionalProperties: false },
      defaults: { enabled: true, expose_to_mcp: false },
      handler: () => ({}),
    });
    registry.register({
      name: "demo.off",
      title: "Disabled tool",
      description: "disabled by policy",
      source: "builtin",
      risk_level: "read",
      input_schema: { type: "object", additionalProperties: false },
      defaults: { enabled: false, expose_to_mcp: true },
      handler: () => ({}),
    });

    // No active turn yet: the server request is refused with a JSON-RPC error.
    fake.emitServerRequest(9001, "item/tool/call", {
      threadId: "codex-thr-1",
      turnId: "turn-1",
      callId: "call-no-turn",
      tool: "demo.exposed",
      arguments: {},
    });
    assert.ok(
      fake.replyErrors.some((e) => e.id === 9001 && e.code === -32601),
      "tool call without an active turn is refused",
    );

    // Open a turn so the executor tracks turn-1 as active.
    const prompt = await fetch(`${baseUrl}/threads/${thread.id}/prompt`, {
      method: "POST",
      headers: consoleHeaders,
      body: JSON.stringify({ prompt: "use the dynamic tools" }),
    });
    assert.equal(prompt.status, 200);
    await new Promise((r) => setTimeout(r, 150));

    const toolCallBase = {
      threadId: "codex-thr-1",
      turnId: "turn-1",
    };

    // Happy path: exposed tool replies contentItems inputText + persists audit.
    fake.emitServerRequest(9002, "item/tool/call", {
      ...toolCallBase,
      callId: "call-1",
      tool: "demo.exposed",
      arguments: { echo: "hello bridge" },
    });
    await new Promise((r) => setTimeout(r, 150));
    const reply1 = fake.replies.find((e) => e.id === 9002)?.result as {
      contentItems?: Array<{ type: string; text: string }>;
      success: boolean;
    };
    assert.equal(reply1?.success, true);
    assert.deepEqual(reply1?.contentItems, [
      { type: "inputText", text: JSON.stringify({ echoed: "hello bridge" }) },
    ]);

    // structuredContent format is honored when the runtime asks for it.
    fake.emitServerRequest(9003, "item/tool/call", {
      ...toolCallBase,
      callId: "call-2",
      tool: "demo.exposed",
      arguments: '{"echo":"json-string"}',
      supportedResultFormat: "structuredContent",
    });
    await new Promise((r) => setTimeout(r, 150));
    const reply2 = fake.replies.find((e) => e.id === 9003)?.result as {
      structuredContent?: unknown;
      success: boolean;
    };
    assert.equal(reply2?.success, true);
    assert.deepEqual(reply2?.structuredContent, { echoed: "json-string" });

    // The namespaced form (namespace + tool) resolves to demo.exposed too.
    fake.emitServerRequest(9004, "item/tool/call", {
      ...toolCallBase,
      callId: "call-3",
      namespace: "demo",
      tool: "exposed",
      arguments: { echo: "ns" },
    });
    await new Promise((r) => setTimeout(r, 150));
    const reply3 = fake.replies.find((e) => e.id === 9004)?.result as {
      contentItems?: Array<{ text: string }>;
      success: boolean;
    };
    assert.equal(reply3?.success, true);
    assert.ok(reply3?.contentItems?.[0]?.text.includes('"ns"'));

    // Unknown / not exposed / disabled tools fail closed with errorMessage.
    const deniedCases = [
      [9101, "demo.missing", "not found"],
      [9102, "demo.hidden", "not available"],
      [9103, "demo.off", "not available"],
    ] as const;
    for (const [id, tool] of deniedCases) {
      fake.emitServerRequest(id, "item/tool/call", {
        ...toolCallBase,
        callId: `call-${id}`,
        tool,
        arguments: {},
      });
    }
    await new Promise((r) => setTimeout(r, 150));
    for (const [id, , want] of deniedCases) {
      const denied = fake.replies.find((e) => e.id === id)?.result as {
        errorMessage?: string;
        success: boolean;
      };
      assert.equal(denied?.success, false, `tool call ${id} must fail`);
      assert.ok(denied?.errorMessage?.includes(want), `errorMessage mentions: ${denied?.errorMessage}`);
    }

    // Thread mismatch is refused outright.
    fake.emitServerRequest(9201, "item/tool/call", {
      threadId: "other-thread",
      turnId: "turn-1",
      callId: "call-mismatch",
      tool: "demo.exposed",
      arguments: {},
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(
      fake.replyErrors.some((e) => e.id === 9201 && e.code === -32601),
      "thread mismatch is refused",
    );
    assert.ok(!fake.replies.some((e) => e.id === 9201));

    // The dynamic_tool_call status events are persisted for the timeline.
    const events = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/events?limit=200`, { headers: consoleHeaders })
    ).json()) as { events: Array<{ type: string; payload: Record<string, unknown> }> };
    const toolEvents = events.events.filter((e) => e.payload.phase === "dynamic_tool_call");
    assert.ok(toolEvents.length >= 4, "every dispatched call persists an audit event");
    const okEvent = toolEvents.find((e) => e.payload.callId === "call-1");
    assert.equal(okEvent?.payload.success, true);
    assert.equal(okEvent?.payload.tool, "demo.exposed");
    const deniedEvent = toolEvents.find((e) => e.payload.callId === "call-9102");
    assert.equal(deniedEvent?.payload.success, false);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
