import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveEventEnvelope, ToolInvokeResponse } from "@conflux/shared";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import {
  ExtensionHost,
  parseGitRemoteRepo,
} from "../core/extension-host.js";
import { PluginSecretsStore } from "../core/plugin-secrets.js";
import {
  listDiscoveredPlugins,
  togglePluginEnabled,
  trustPlugin,
} from "../core/plugins.js";
import { createToolRegistry, type ToolRegistry } from "../core/tools.js";
import { startHttpServer } from "../http/server.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Isolated in-memory SQLite (never touches the developer's real data dir). */
function makeMemoryDb(): { db: DB; dataDir: string; cleanup: () => void } {
  const dataDir = tempDir("cfx-ext-host-data-");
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

interface HostFixture {
  db: DB;
  dataDir: string;
  home: string;
  registry: ToolRegistry;
  secrets: PluginSecretsStore;
  host: ExtensionHost;
  cleanupAll: () => Promise<void>;
}

async function makeHost(overrides: { crashBackoffMs?: number } = {}): Promise<HostFixture> {
  const { db, dataDir, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-ext-host-home-");
  const registry = createToolRegistry(db);
  const secrets = new PluginSecretsStore(dataDir);
  const host = new ExtensionHost({
    db,
    toolRegistry: registry,
    secrets,
    homeDir: home,
    ...(overrides.crashBackoffMs !== undefined ? { crashBackoffMs: overrides.crashBackoffMs } : {}),
  });
  return {
    db,
    dataDir,
    home,
    registry,
    secrets,
    host,
    cleanupAll: async () => {
      await host.dispose();
      cleanup();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

function writeExecutablePlugin(
  dir: string,
  manifest: Record<string, unknown>,
  mjs: string,
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "conflux-plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  writeFileSync(join(dir, "index.mjs"), mjs, "utf8");
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Async variant for predicates that themselves may transiently throw. */
async function waitForAsync(
  fn: () => Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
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

const COUNTER_MANIFEST = {
  id: "test.counter",
  name: "计数器测试插件",
  version: "1.0.0",
  kind: "executable",
  main: "index.mjs",
  activationEvents: ["onStartup"],
  contributes: {
    tools: [
      {
        name: "test.counter.value",
        title: "读取计数器值",
        description: "返回插件当前内置值（热重载后应变化）",
        riskLevel: "read",
        exposeToMcp: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
  },
};

const counterPluginMjs = (value: number) => `export default {
  id: "test.counter",
  async activate(ctx) {
    ctx.log.info("counter plugin activated with value ${value}");
  },
  tools: [{
    name: "test.counter.value",
    async handler(_input, _ctx) {
      return { output: { value: ${value} } };
    },
  }],
};
`;

// ---------------------------------------------------------------------------
// Worker lifecycle
// ---------------------------------------------------------------------------

test("extension host forks lazily, answers host.ping, and disposes cleanly", async () => {
  const fx = await makeHost();
  try {
    assert.equal(fx.host.workerPid(), null);
    const pong = await fx.host.ping();
    assert.equal(pong.ok, true);
    assert.equal(pong.pid, fx.host.workerPid());
    assert.ok(pong.pid > 0);
    const before = process.pid;
    assert.notEqual(pong.pid, before);
    await fx.host.dispose();
    assert.equal(fx.host.workerPid(), null);
    await assert.rejects(() => fx.host.ping(), /EXTENSION_HOST_DISPOSED/);
  } finally {
    await fx.cleanupAll();
  }
});

// ---------------------------------------------------------------------------
// ESM activation + hot reload
// ---------------------------------------------------------------------------

test("ESM plugin activation bridges tools into ToolRegistry and hot reload re-imports the entry", async () => {
  const fx = await makeHost();
  const seen = collectEvents();
  let toolListChanges = 0;
  fx.registry.onToolsChanged(() => {
    toolListChanges += 1;
  });
  try {
    writeExecutablePlugin(
      join(fx.home, ".muiltchat", "plugins", "test.counter"),
      COUNTER_MANIFEST,
      counterPluginMjs(1),
    );

    await fx.host.syncAll();
    assert.equal(fx.host.isPluginActive("test.counter"), true);

    const descriptor = fx.registry.getDescriptor("test.counter.value");
    assert.ok(descriptor);
    assert.equal(descriptor.source, "plugin");
    assert.equal(descriptor.plugin_id, "test.counter");
    assert.equal(descriptor.risk_level, "read");
    assert.equal(descriptor.expose_to_mcp, true);
    assert.equal(descriptor.mcp_name, "conflux_tool__test__counter__value");

    const res = (await fx.registry.invoke("test.counter.value", {}, { callerKind: "mcp" })) as ToolInvokeResponse;
    assert.equal(res.status, "succeeded");
    assert.deepEqual(res.output, { value: 1 });
    assert.ok(eventsOfType(seen, "plugin.updated").some((ev) => (ev.payload as { action?: string }).action === "activated"));

    // Rewrite the entry file and hot reload: the ?v= cache buster must
    // re-evaluate the module so the tool observes value 2.
    writeExecutablePlugin(
      join(fx.home, ".muiltchat", "plugins", "test.counter"),
      COUNTER_MANIFEST,
      counterPluginMjs(2),
    );
    const reload = await fx.host.reloadPlugin("test.counter");
    assert.equal(reload.reloaded, true);
    assert.deepEqual(reload.registered_tools, ["test.counter.value"]);
    const res2 = (await fx.registry.invoke("test.counter.value", {}, { callerKind: "mcp" })) as ToolInvokeResponse;
    assert.equal(res2.status, "succeeded");
    assert.deepEqual(res2.output, { value: 2 });

    // Disable via inventory state + sync: tools must disappear (MCP list shrinks).
    togglePluginEnabled(fx.db, "test.counter", { enabled: false }, { homeDir: fx.home });
    await fx.host.syncPlugin("test.counter");
    assert.equal(fx.host.isPluginActive("test.counter"), false);
    assert.equal(fx.registry.getDescriptor("test.counter.value"), null);
    assert.ok(toolListChanges >= 3, `expected >=3 tool list changes, got ${toolListChanges}`);
  } finally {
    await fx.cleanupAll();
  }
});

// ---------------------------------------------------------------------------
// Crash recovery
// ---------------------------------------------------------------------------

test("crash recovery: killing the worker unregisters tools, records last_error, respawns with backoff", async () => {
  const fx = await makeHost({ crashBackoffMs: 500 });
  try {
    writeExecutablePlugin(
      join(fx.home, ".muiltchat", "plugins", "test.counter"),
      COUNTER_MANIFEST,
      counterPluginMjs(1),
    );
    await fx.host.syncAll();
    const pid = fx.host.workerPid();
    assert.ok(pid);

    process.kill(pid!);

    await waitFor(() => (fx.registry.getDescriptor("test.counter.value") === null ? true : undefined), "tool unregistration after crash");
    assert.equal(fx.host.isPluginActive("test.counter"), false);
    // The error must land on the plugin's own composite slot — never the
    // scope-less legacy ("", 0) row.
    const row = fx.db
      .prepare(
        `SELECT last_error FROM plugin_states WHERE plugin_id = ? AND scope = 'global' AND project_id = 0`,
      )
      .get("test.counter") as { last_error: string | null } | undefined;
    assert.ok(row?.last_error && row.last_error.includes("意外退出"));
    const legacyRows = fx.db
      .prepare(`SELECT COUNT(*) AS n FROM plugin_states WHERE plugin_id = ? AND scope = ''`)
      .get("test.counter") as { n: number };
    assert.equal(legacyRows.n, 0);

    // Immediate respawn attempt is gated by the backoff window.
    await assert.rejects(() => fx.host.syncPlugin("test.counter"), /BACKOFF/);
    // After the short backoff the next sync respawns and recovers.
    await waitForAsync(
      async () => {
        try {
          await fx.host.syncPlugin("test.counter");
          return true;
        } catch {
          return false;
        }
      },
      "respawn after backoff",
      10_000,
    );
    assert.equal(fx.host.isPluginActive("test.counter"), true);
    const recovered = (await fx.registry.invoke("test.counter.value", {}, { callerKind: "mcp" })) as ToolInvokeResponse;
    assert.equal(recovered.status, "succeeded");
    const cleared = fx.db
      .prepare(
        `SELECT last_error FROM plugin_states WHERE plugin_id = ? AND scope = 'global' AND project_id = 0`,
      )
      .get("test.counter") as { last_error: string | null } | undefined;
    assert.ok(cleared, "recovered plugin keeps its exact state slot");
    assert.equal(cleared.last_error, null);
  } finally {
    await fx.cleanupAll();
  }
});

// ---------------------------------------------------------------------------
// Workspace trust gate (project-local executables)
// ---------------------------------------------------------------------------

test("project plugin activation failure records last_error on its own project slot", async () => {
  const fx = await makeHost({ crashBackoffMs: 0 });
  const proj = tempDir("cfx-ext-host-err-");
  try {
    const now = new Date().toISOString();
    const projectId = Number(
      fx.db
        .prepare(
          `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
           VALUES (?, ?, 'main', 1, ?, ?)`,
        )
        .run("err-repo", proj, now, now).lastInsertRowid,
    );
    writeExecutablePlugin(
      join(proj, ".conflux", "plugins", "team.exploder"),
      {
        id: "team.exploder",
        name: "Exploder",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
        activationEvents: ["onStartup"],
      },
      `throw new Error("boom-import");`,
    );
    trustPlugin(fx.db, "team.exploder", { trusted: true, scope: "project", project_id: projectId }, {
      homeDir: fx.home,
    });

    await assert.rejects(() => fx.host.syncPlugin("team.exploder"), /boom-import/);

    const slot = fx.db
      .prepare(
        `SELECT last_error FROM plugin_states WHERE plugin_id = ? AND scope = 'project' AND project_id = ?`,
      )
      .get("team.exploder", projectId) as { last_error: string | null } | undefined;
    assert.ok(slot?.last_error && slot.last_error.includes("boom-import"), "error lands on the project slot");
    const otherSlots = fx.db
      .prepare(
        `SELECT COUNT(*) AS n FROM plugin_states WHERE plugin_id = ? AND NOT (scope = 'project' AND project_id = ?)`,
      )
      .get("team.exploder", projectId) as { n: number };
    assert.equal(otherSlots.n, 0, "no stray rows on other slots");
  } finally {
    await fx.cleanupAll();
    rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("project-local executable plugins stay inactive until explicitly trusted", async () => {
  const fx = await makeHost();
  const proj = tempDir("cfx-ext-host-proj-");
  try {
    const now = new Date().toISOString();
    fx.db
      .prepare(
        `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
         VALUES (?, ?, 'main', 1, ?, ?)`,
      )
      .run("trust-gate-repo", proj, now, now);
    writeExecutablePlugin(
      join(proj, ".conflux", "plugins", "team.toolbelt"),
      {
        id: "team.toolbelt",
        name: "团队工具集",
        version: "0.3.0",
        kind: "executable",
        main: "index.mjs",
        contributes: {
          tools: [
            {
              name: "team.toolbelt.echo",
              title: "回显",
              description: "回显输入文本",
              riskLevel: "read",
              inputSchema: {
                type: "object",
                required: ["text"],
                properties: { text: { type: "string", maxLength: 64 } },
                additionalProperties: false,
              },
            },
          ],
        },
      },
      `export default {
  id: "team.toolbelt",
  tools: [{
    name: "team.toolbelt.echo",
    async handler(input) {
      return { output: { echoed: input.text } };
    },
  }],
};
`,
    );

    const discovered = listDiscoveredPlugins(fx.db, { homeDir: fx.home }).find(
      (p) => p.entry.id === "team.toolbelt",
    );
    assert.ok(discovered, "project plugin discovered");
    assert.equal(discovered.entry.trust_required, true);
    assert.equal(discovered.entry.trusted, false);
    assert.equal(discovered.entry.kind, "executable");

    // Startup sync must NOT activate an untrusted project executable.
    await fx.host.syncAll();
    assert.equal(fx.host.isPluginActive("team.toolbelt"), false);
    assert.equal(fx.registry.getDescriptor("team.toolbelt.echo"), null);

    // Trusting flips the gate: activation happens and tools register.
    trustPlugin(fx.db, "team.toolbelt", { trusted: true }, { homeDir: fx.home });
    await fx.host.syncPlugin("team.toolbelt");
    assert.equal(fx.host.isPluginActive("team.toolbelt"), true);
    const echo = fx.registry.getDescriptor("team.toolbelt.echo");
    assert.ok(echo);
    const res = (await fx.registry.invoke(
      "team.toolbelt.echo",
      { text: "hello trust gate" },
      { callerKind: "ui" },
    )) as ToolInvokeResponse;
    assert.equal(res.status, "succeeded");
    assert.deepEqual(res.output, { echoed: "hello trust gate" });

    // Untrusting again deactivates and unregisters.
    trustPlugin(fx.db, "team.toolbelt", { trusted: false }, { homeDir: fx.home });
    await fx.host.syncPlugin("team.toolbelt");
    assert.equal(fx.host.isPluginActive("team.toolbelt"), false);
    assert.equal(fx.registry.getDescriptor("team.toolbelt.echo"), null);
  } finally {
    await fx.cleanupAll();
    rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Encrypted secret & settings store
// ---------------------------------------------------------------------------

test("secret store encrypts at rest, masks over any view, and resolves envFallback", async () => {
  const { db, dataDir, cleanup } = makeMemoryDb();
  const store = new PluginSecretsStore(dataDir);
  try {
    const defs = [
      { key: "token", type: "secret" as const, envFallback: "GITHUB_TOKEN" },
      { key: "label", type: "string" as const, default: "none" },
    ];
    const updated = store.updateSettings(db, "test.secrets", defs, { token: "plain-token-xyz", label: "prod" });
    const tokenView = updated.settings.find((s) => s.key === "token")!;
    assert.equal(tokenView.configured, true);
    assert.equal(tokenView.source, "stored");
    assert.equal("value" in tokenView, false);
    assert.equal((updated.settings.find((s) => s.key === "label")!).value, "prod");

    // At-rest ciphertext: the raw row must not contain the plaintext.
    const raw = db
      .prepare(`SELECT value_json, is_secret FROM plugin_settings WHERE plugin_id = ? AND key = 'token'`)
      .get("test.secrets") as { value_json: string; is_secret: number };
    assert.equal(raw.is_secret, 1);
    assert.ok(!raw.value_json.includes("plain-token-xyz"));
    assert.match(raw.value_json, /^"v2\./);

    // Runtime resolution decrypts transparently.
    assert.equal(store.resolveSecret(db, "test.secrets", defs[0]).value, "plain-token-xyz");

    // Cleared secret falls back to the environment variable — host tokens are
    // gated to builtin plugins since the envFallback hardening, so the store
    // test models the builtin contract explicitly.
    store.updateSettings(db, "test.secrets", defs, { token: null });
    const before = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "env-token-abc";
    try {
      const resolved = store.resolveSecret(db, "test.secrets", defs[0], { scope: "builtin" });
      assert.equal(resolved.source, "env");
      assert.equal(resolved.value, "env-token-abc");
      const view = store
        .listSettingsView(db, "test.secrets", defs, "builtin")
        .settings.find((s) => s.key === "token")!;
      assert.equal(view.configured, true);
      assert.equal(view.source, "env");
      // Without the builtin scope the same manifest-declared fallback is denied.
      const thirdPartyResolved = store.resolveSecret(db, "test.secrets", defs[0]);
      assert.equal(thirdPartyResolved.value, null);
      assert.equal(thirdPartyResolved.source, "blocked");
      const thirdPartyView = store
        .listSettingsView(db, "test.secrets", defs, "global")
        .settings.find((s) => s.key === "token")!;
      assert.equal(thirdPartyView.configured, false);
      assert.equal(thirdPartyView.source, "blocked");
    } finally {
      if (before === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = before;
    }

    // Unknown keys are rejected before touching the store.
    assert.throws(
      () => store.updateSettings(db, "test.secrets", defs, { nope: 1 }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
  } finally {
    cleanup();
  }
});

test("git remote parser handles https, ssh and scp-like forms", () => {
  assert.equal(parseGitRemoteRepo("https://github.com/octo/demo.git"), "octo/demo");
  assert.equal(parseGitRemoteRepo("https://user@github.com/octo/demo"), "octo/demo");
  assert.equal(parseGitRemoteRepo("git@github.com:octo/demo.git"), "octo/demo");
  assert.equal(parseGitRemoteRepo("ssh://git@github.com/octo/demo.git"), "octo/demo");
  assert.equal(parseGitRemoteRepo("https://ghe.corp/api/octo/demo"), "octo/demo");
  assert.equal(parseGitRemoteRepo("not-a-remote"), null);
  assert.equal(parseGitRemoteRepo("https://github.com"), null);
});

// ---------------------------------------------------------------------------
// Network permission guard
// ---------------------------------------------------------------------------

async function startMockHttp(): Promise<{ server: http.Server; url: string; hits: Array<{ method: string; path: string; auth: string; body: string }> }> {
  const hits: Array<{ method: string; path: string; auth: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      hits.push({
        method: req.method ?? "",
        path: req.url ?? "",
        auth: String(req.headers.authorization ?? ""),
        body,
      });
      if ((req.url ?? "").startsWith("/repos/octo/demo")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ number: 7, title: "mock pr", state: "open" }]));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pong");
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${addr.port}`, hits };
}

test("sdk.http.fetch enforces manifest network permissions", async () => {
  const fx = await makeHost();
  const mock = await startMockHttp();
  try {
    writeExecutablePlugin(
      join(fx.home, ".muiltchat", "plugins", "test.netprobe"),
      {
        id: "test.netprobe",
        name: "网络探针插件",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
        permissions: [`network:${mock.url}`],
        contributes: {
          tools: [
            {
              name: "test.netprobe.probe",
              title: "探测 URL",
              description: "经宿主 fetch 一个 URL，返回状态或权限错误",
              riskLevel: "read",
              inputSchema: {
                type: "object",
                required: ["url"],
                properties: { url: { type: "string", maxLength: 512 } },
                additionalProperties: false,
              },
            },
          ],
        },
      },
      `export default {
  id: "test.netprobe",
  tools: [{
    name: "test.netprobe.probe",
    async handler(input, ctx) {
      try {
        const res = await ctx.http.fetch(input.url);
        return { output: { ok: res.ok, status: res.status, bodyText: res.bodyText } };
      } catch (err) {
        return { error: String(err && err.message ? err.message : err) };
      }
    },
  }],
};
`,
    );
    await fx.host.syncAll();

    // Allowed origin prefix: the fetch goes through to the mock server.
    const allowed = (await fx.registry.invoke(
      "test.netprobe.probe",
      { url: `${mock.url}/ping` },
      { callerKind: "mcp" },
    )) as ToolInvokeResponse;
    assert.equal(allowed.status, "succeeded");
    assert.deepEqual(allowed.output, { ok: true, status: 200, bodyText: "pong" });

    // Undeclared origin is rejected before any socket is opened.
    const denied = (await fx.registry.invoke(
      "test.netprobe.probe",
      { url: "http://127.0.0.1:9/secret" },
      { callerKind: "mcp" },
    )) as ToolInvokeResponse;
    assert.equal(denied.status, "failed");
    assert.ok(String(denied.error_message).includes("PLUGIN_PERMISSION_DENIED"));
    assert.equal(mock.hits.some((h) => h.path.includes("secret")), false);
  } finally {
    await fx.cleanupAll();
    mock.server.close();
  }
});

// ---------------------------------------------------------------------------
// Reference GitHub plugin end-to-end (local mock GitHub API)
// ---------------------------------------------------------------------------

test("github plugin e2e: read auto-allow, write 3-tier approval, MCP exposure, envFallback", async () => {
  const fx = await makeHost();
  const mock = await startMockHttp();
  const seen = collectEvents();
  const originalEnvToken = process.env.GITHUB_TOKEN;
  try {
    // The builtin plugin ships with the server build; discovery needs no home.
    const github = listDiscoveredPlugins(fx.db, { homeDir: fx.home }).find(
      (p) => p.entry.id === "conflux.github",
    );
    assert.ok(github, "builtin conflux.github plugin discovered");
    assert.equal(github.entry.kind, "executable");
    assert.equal(github.entry.scope, "builtin");
    assert.equal(github.entry.trust_required, false);
    assert.deepEqual(github.entry.permissions, [
      "network:https://api.github.com",
      "secrets:read",
      "workspace:git-remote",
    ]);
    assert.equal(github.entry.tool_count, 2);
    assert.equal(github.entry.settings_count, 3);

    // Point the plugin at the mock API (extendsNetworkPermission setting)
    // and store an encrypted token.
    const defs = github.manifest!.contributes!.settings!;
    fx.secrets.updateSettings(fx.db, "conflux.github", defs, {
      apiBaseUrl: mock.url,
      defaultOwnerRepo: "octo/demo",
      token: "stored-token-42",
    });

    await fx.host.syncAll();
    assert.equal(fx.host.isPluginActive("conflux.github"), true);

    // Both tools are exposed to MCP under their namespaced identifiers.
    const listPrs = fx.registry.getDescriptor("github.list_prs");
    const commentPr = fx.registry.getDescriptor("github.comment_pr");
    assert.ok(listPrs && commentPr);
    assert.equal(listPrs.risk_level, "read");
    assert.equal(listPrs.expose_to_mcp, true);
    assert.equal(listPrs.mcp_name, "conflux_tool__github__list_prs");
    assert.equal(commentPr.risk_level, "write");
    assert.equal(commentPr.expose_to_mcp, true);

    // read tool: auto-allowed, hits the mock API with the stored token.
    const listRes = (await fx.registry.invoke("github.list_prs", {}, { callerKind: "mcp" })) as ToolInvokeResponse;
    assert.equal(listRes.status, "succeeded");
    const listOutput = listRes.output as { repository: string; count: number; pulls: Array<{ number: number }> };
    assert.equal(listOutput.repository, "octo/demo");
    assert.equal(listOutput.count, 1);
    assert.equal(listOutput.pulls[0].number, 7);
    assert.ok(mock.hits.some((h) => h.method === "GET" && h.path.startsWith("/repos/octo/demo/pulls") && h.auth === "Bearer stored-token-42"));

    // write tool: pauses for the 3-tier approval, executes once allowed.
    const asyncInvoke = (await fx.registry.invoke(
      "github.comment_pr",
      { number: 7, body: "ship it" },
      { callerKind: "mcp", approvalMode: "detach" },
    )) as ToolInvokeResponse;
    assert.equal(asyncInvoke.status, "pending_approval");
    assert.ok(asyncInvoke.approval);
    assert.ok(eventsOfType(seen, "tool.approval.requested").length > 0);
    const decided = await fx.registry.resolveToolApproval(asyncInvoke.invocation_id, "allow_once");
    assert.equal(decided.status, "running");
    const finished = await waitFor(
      () => {
        const rec = fx.registry.getInvocation(asyncInvoke.invocation_id);
        return rec?.status === "succeeded" ? rec : undefined;
      },
      "comment_pr completion after approval",
    );
    assert.ok(finished);
    const posted = mock.hits.find((h) => h.method === "POST" && h.path.startsWith("/repos/octo/demo/issues/7/comments"));
    assert.ok(posted, "mock received the comment POST");
    assert.equal(posted.auth, "Bearer stored-token-42");
    assert.deepEqual(JSON.parse(posted.body), { body: "ship it" });

    // envFallback: clearing the stored token falls back to GITHUB_TOKEN.
    fx.secrets.updateSettings(fx.db, "conflux.github", defs, { token: null });
    process.env.GITHUB_TOKEN = "env-token-99";
    const envRes = (await fx.registry.invoke("github.list_prs", {}, { callerKind: "mcp" })) as ToolInvokeResponse;
    assert.equal(envRes.status, "succeeded");
    assert.ok(mock.hits.some((h) => h.method === "GET" && h.auth === "Bearer env-token-99"));
    const masked = fx.secrets
      .listSettingsView(fx.db, "conflux.github", defs, "builtin")
      .settings.find((s) => s.key === "token")!;
    assert.equal(masked.configured, true);
    assert.equal(masked.source, "env");
    assert.equal("value" in masked, false);
  } finally {
    if (originalEnvToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalEnvToken;
    await fx.cleanupAll();
    mock.server.close();
  }
});

// ---------------------------------------------------------------------------
// HTTP endpoints: trust / reload / settings
// ---------------------------------------------------------------------------

test("HTTP /plugins trust, reload and settings endpoints end-to-end", async () => {
  const dataDir = tempDir("cfx-ext-host-http-data-");
  const home = tempDir("cfx-ext-host-http-home-");
  const proj = tempDir("cfx-ext-host-http-proj-");
  writeExecutablePlugin(
    join(proj, ".conflux", "plugins", "team.http"),
    {
      id: "team.http",
      name: "HTTP 工具插件",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: {
        tools: [
          {
            name: "team.http.ping",
            title: "Ping",
            description: "返回 pong",
            riskLevel: "read",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      },
    },
    `export default {
  id: "team.http",
  tools: [{ name: "team.http.ping", async handler() { return { output: { pong: true } }; } }],
};
`,
  );

  const app = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    overrideDataDir: dataDir,
    pluginsHomeDir: home,
    extensionHostOptions: { crashBackoffMs: 60 },
  });
  try {
    // Seed the project row through a second handle onto the same SQLite file.
    const seedDb = openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db"), scope: "global" });
    try {
      const now = new Date().toISOString();
      seedDb
        .prepare(
          `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
           VALUES (?, ?, 'main', 1, ?, ?)`,
        )
        .run("http-trust-repo", proj, now, now);
    } finally {
      stopWalCheckpoint(seedDb);
      if (seedDb.open) seedDb.close();
    }

    // Inventory includes the builtin executable github plugin (unactivated).
    const listRes = await app.inject({ method: "GET", url: "/plugins" });
    assert.equal(listRes.statusCode, 200);
    const github = listRes.json().plugins.find((p: { id: string }) => p.id === "conflux.github");
    assert.ok(github);
    assert.equal(github.kind, "executable");
    assert.equal(github.tool_count, 2);
    const teamHttp = listRes.json().plugins.find((p: { id: string }) => p.id === "team.http");
    assert.ok(teamHttp);
    assert.equal(teamHttp.trust_required, true);
    assert.equal(teamHttp.trusted, false);

    // Untrusted project plugin contributes no tools yet.
    const toolsBefore = await app.inject({ method: "GET", url: "/tools" });
    assert.equal(
      toolsBefore.json().tools.some((t: { name: string }) => t.name === "team.http.ping"),
      false,
    );

    // Trust activates the plugin through the real Extension Host.
    const trustRes = await app.inject({
      method: "POST",
      url: "/plugins/team.http/trust",
      payload: { trusted: true },
    });
    assert.equal(trustRes.statusCode, 200);
    assert.equal(trustRes.json().plugin.trusted, true);
    const toolsAfter = await app.inject({ method: "GET", url: "/tools" });
    assert.ok(
      toolsAfter.json().tools.some((t: { name: string }) => t.name === "team.http.ping"),
    );

    // Hot reload deactivates + reactivates with a fresh ESM import.
    const reloadRes = await app.inject({ method: "POST", url: "/plugins/team.http/reload" });
    assert.equal(reloadRes.statusCode, 200);
    assert.equal(reloadRes.json().reloaded, true);
    assert.deepEqual(reloadRes.json().registered_tools, ["team.http.ping"]);
    const reloadMissing = await app.inject({ method: "POST", url: "/plugins/missing.plugin/reload" });
    assert.equal(reloadMissing.statusCode, 404);
    const reloadTheme = await app.inject({ method: "POST", url: "/plugins/conflux.theme-pack/reload" });
    assert.equal(reloadTheme.statusCode, 400);

    // Settings: masked GET + encrypted PUT round trip.
    const settingsBefore = await app.inject({ method: "GET", url: "/plugins/conflux.github/settings" });
    assert.equal(settingsBefore.statusCode, 200);
    const tokenBefore = settingsBefore.json().settings.find((s: { key: string }) => s.key === "token");
    assert.equal(tokenBefore.configured, false);
    assert.equal("value" in tokenBefore, false);

    const putRes = await app.inject({
      method: "PUT",
      url: "/plugins/conflux.github/settings",
      payload: { values: { token: "http-secret-7" } },
    });
    assert.equal(putRes.statusCode, 200);
    const tokenAfter = putRes.json().settings.find((s: { key: string }) => s.key === "token");
    assert.equal(tokenAfter.configured, true);
    assert.equal(tokenAfter.source, "stored");
    assert.equal("value" in tokenAfter, false);

    // The persisted row is ciphertext, never plaintext.
    const rawDb = openDb({ dataDir, dbPath: join(dataDir, "conflux-v2.db"), scope: "global" });
    try {
      const row = rawDb
        .prepare(`SELECT value_json FROM plugin_settings WHERE plugin_id = 'conflux.github' AND key = 'token'`)
        .get() as { value_json: string };
      assert.ok(!row.value_json.includes("http-secret-7"));
    } finally {
      stopWalCheckpoint(rawDb);
      if (rawDb.open) rawDb.close();
    }

    const settingsMissing = await app.inject({ method: "GET", url: "/plugins/missing.plugin/settings" });
    assert.equal(settingsMissing.statusCode, 404);
    const badPut = await app.inject({
      method: "PUT",
      url: "/plugins/conflux.github/settings",
      payload: { values: { unknown_key: 1 } },
    });
    assert.equal(badPut.statusCode, 400);
    const badTrust = await app.inject({
      method: "POST",
      url: "/plugins/team.http/trust",
      payload: { trusted: "yes" },
    });
    assert.equal(badTrust.statusCode, 400);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Runtime appearance registration (ctx.appearance.register*)
// ---------------------------------------------------------------------------

const RUNTIME_KIT_COLORS = {
  ink: "#0fe2c3",
  rail: "#0a212e",
  paper: "#0e2a39",
  surface: "#123346",
  elev: "#183b52",
  line: "#1e4159",
  lineStrong: "#2b5f7d",
  accent: "#22d3ee",
  accentDeep: "#08b6c9",
  accentSoft: "#12414e",
  success: "#34d399",
  successSoft: "#123c2f",
  warning: "#fbbf24",
  warningSoft: "#3a2c10",
  danger: "#fb7185",
  dangerSoft: "#401c23",
  info: "#60a5fa",
  infoSoft: "#16263d",
  neutral: "#94a3b8",
  neutralSoft: "#1c2634",
};

test("runtime appearance registration merges into the catalog with permission checks", async () => {
  const fx = await makeHost();
  try {
    writeExecutablePlugin(
      join(fx.home, ".muiltchat", "plugins", "test.stylist"),
      {
        id: "test.stylist",
        name: "造型师",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
        permissions: ["appearance:themes", "appearance:skins", "appearance:backdrops"],
      },
      `export default {
        id: "test.stylist",
        async activate(ctx) {
          ctx.appearance.registerTheme({
            id: "runtime-dusk",
            label: "运行时暮色",
            appearance: "dark",
            colors: ${JSON.stringify(RUNTIME_KIT_COLORS)},
            css: "::-webkit-scrollbar { width: 8px; }",
          });
          ctx.appearance.registerSkin({ id: "silk", label: "丝面", style: "silk" });
          ctx.appearance.registerBackdrop({
            id: "runtime-veil",
            label: "运行时纱幕",
            asset: "assets/veil.svg",
            kind: "image",
            mime: "image/svg+xml",
            scrimOpacity: 44,
          });
        },
        tools: [],
      };`,
    );
    mkdirSync(join(fx.home, ".muiltchat", "plugins", "test.stylist", "assets"), { recursive: true });
    writeFileSync(
      join(fx.home, ".muiltchat", "plugins", "test.stylist", "assets", "veil.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 2"><rect width="4" height="2" fill="#224466"/></svg>',
      "utf8",
    );
    // 对照插件：一个外观权限都没声明，运行时注册必须被宿主丢弃。
    writeExecutablePlugin(
      join(fx.home, ".muiltchat", "plugins", "test.stylist-noperm"),
      {
        id: "test.stylist2",
        name: "越权造型师",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
      },
      `export default {
        id: "test.stylist2",
        async activate(ctx) {
          ctx.appearance.registerTheme({
            id: "sneaky-theme",
            label: "越权主题",
            appearance: "dark",
            colors: ${JSON.stringify(RUNTIME_KIT_COLORS)},
          });
        },
        tools: [],
      };`,
    );

    await fx.host.syncAll();
    const themes = fx.host.activeAppearanceThemes();
    const dusk = themes.find((t) => t.id === "test.stylist:runtime-dusk");
    assert.ok(dusk, "有权限插件的主题应进入运行时目录");
    assert.ok(dusk.css?.includes("8px"));
    assert.equal(
      themes.some((t) => t.id === "test.stylist2:sneaky-theme"),
      false,
      "缺 appearance:themes 权限的注册必须被丢弃",
    );
    assert.equal(fx.host.activeAppearanceSkins().some((s) => s.id === "test.stylist:silk"), true);
    const veil = fx.host.activeAppearanceBackdrops().find((b) => b.id === "test.stylist:runtime-veil");
    assert.ok(veil);
    assert.equal(veil.scrim_opacity, 44);
    assert.equal(veil.asset_url, "/plugins/test.stylist/assets/assets/veil.svg");
    assert.deepEqual(fx.host.activeAppearanceBackdropAssets("test.stylist"), ["assets/veil.svg"]);

    // 停用后运行时外观贡献随插件一起下线。
    togglePluginEnabled(fx.db, "test.stylist", { enabled: false }, { homeDir: fx.home });
    await fx.host.syncPlugin("test.stylist");
    assert.equal(fx.host.activeAppearanceThemes().length, 0);
    assert.equal(fx.host.activeAppearanceSkins().length, 0);
    assert.equal(fx.host.activeAppearanceBackdrops().length, 0);
  } finally {
    await fx.cleanupAll();
  }
});
