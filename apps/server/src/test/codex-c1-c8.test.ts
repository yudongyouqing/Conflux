import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import { codexAdapter } from "../core/managed-codex/adapter.js";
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

function createFakeCodexAdapter() {
  const requests: Array<{ method: string; params: unknown }> = [];
  let activeHandlers: RpcHandlers | null = null;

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
            default:
              return {};
          }
        },
        respond() {},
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
    emitNotification(method: string, params: unknown) {
      activeHandlers?.onNotification(method, params);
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
