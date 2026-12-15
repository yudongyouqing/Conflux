import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginDeclarativeViewModel,
  PluginViewSection,
  SlashCommandItem,
} from "@conflux/shared";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { publishLiveEvent } from "../core/event-bus.js";
import { ExtensionHost } from "../core/extension-host.js";
import { PluginSecretsStore } from "../core/plugin-secrets.js";
import {
  listDiscoveredPlugins,
  listPluginCommands,
  listPluginViews,
  togglePluginEnabled,
  validatePluginManifest,
} from "../core/plugins.js";
import { listThreadSlashCommands } from "../core/slash-commands.js";
import { interpolateToolInputJson } from "../core/workflows.js";
import { createToolRegistry, getToolRegistry, setToolRegistry, type ToolRegistry } from "../core/tools.js";
import { startHttpServer } from "../http/server.js";
import type { FastifyInstance } from "fastify";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Isolated in-memory SQLite (never touches the developer's real data dir). */
function makeMemoryDb(): { db: DB; dataDir: string; cleanup: () => void } {
  const dataDir = tempDir("cfx-pcv-data-");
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

// Safety net: every forked worker / HTTP app created by these tests is
// disposed in its own finally block; `after` guarantees leftovers die too.
const liveHosts: ExtensionHost[] = [];
const liveApps: FastifyInstance[] = [];
after(async () => {
  for (const app of liveApps.splice(0)) {
    try {
      await app.close();
    } catch {
      // already closed
    }
  }
  for (const host of liveHosts.splice(0)) {
    try {
      await host.dispose();
    } catch {
      // already disposed
    }
  }
});

function trackApp(app: FastifyInstance): FastifyInstance {
  liveApps.push(app);
  return app;
}

function trackHost(host: ExtensionHost): ExtensionHost {
  liveHosts.push(host);
  return host;
}

async function waitForAsync<T>(
  fn: () => Promise<T | false>,
  label: string,
  timeoutMs = 15_000,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== false) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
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

// ---------------------------------------------------------------------------
// Mock GitHub API
// ---------------------------------------------------------------------------

async function startMockGitHub(): Promise<{
  server: http.Server;
  url: string;
  hits: Array<{ method: string; path: string; auth: string }>;
}> {
  const hits: Array<{ method: string; path: string; auth: string }> = [];
  const server = http.createServer((req, res) => {
    req.on("data", () => {
      // Drain the request body; the mock never inspects it.
    });
    req.on("end", () => {
      hits.push({
        method: req.method ?? "",
        path: req.url ?? "",
        auth: String(req.headers.authorization ?? ""),
      });
      if ((req.url ?? "").startsWith("/repos/octo/demo/pulls")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              number: 7,
              title: "mock pr",
              state: "open",
              draft: false,
              user: { login: "octocat" },
              head: { ref: "feature-a" },
              base: { ref: "main" },
              html_url: "https://github.com/octo/demo/pull/7",
              updated_at: "2026-12-15T00:00:00Z",
            },
            {
              number: 9,
              title: "draft pr",
              state: "open",
              draft: true,
              user: { login: "codex" },
              head: { ref: "feature-b" },
              base: { ref: "main" },
              html_url: "https://github.com/octo/demo/pull/9",
              updated_at: "2026-12-15T00:00:00Z",
            },
          ]),
        );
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

// ---------------------------------------------------------------------------
// Manifest validation: commands / views / hooks
// ---------------------------------------------------------------------------

test("manifest validation accepts commands, views and allowlisted hooks; rejects malformed ones", () => {
  const good = validatePluginManifest(
    JSON.stringify({
      id: "test.kitchen",
      name: "Kitchen Sink",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: {
        commands: [
          {
            name: "kitchen-sync",
            title: "同步",
            description: "同步所有东西",
            argumentHint: "[target]",
            slashCommand: true,
            toolName: "test.kitchen.sync",
          },
        ],
        views: [
          {
            id: "kitchen.panel",
            title: "面板",
            location: "plugins-panel",
            renderer: "declarative",
          },
        ],
        hooks: { events: ["tool.executed", "thread.updated"] },
      },
    }),
  );
  assert.ok(good.manifest);
  assert.deepEqual(good.issues, []);
  assert.equal(good.manifest.contributes?.commands?.[0].name, "kitchen-sync");
  assert.equal(good.manifest.contributes?.views?.[0].id, "kitchen.panel");
  assert.deepEqual(good.manifest.contributes?.hooks?.events, ["tool.executed", "thread.updated"]);

  const badCommand = validatePluginManifest(
    JSON.stringify({
      id: "test.bad",
      name: "Bad",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: { commands: [{ name: "../evil", title: "x" }] },
    }),
  );
  assert.ok(badCommand.issues.some((i) => i.code === "COMMANDS_INVALID"));

  const badView = validatePluginManifest(
    JSON.stringify({
      id: "test.bad",
      name: "Bad",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: {
        views: [
          {
            id: "bad.panel",
            title: "面板",
            location: "plugins-panel",
            renderer: "web-component",
            uiFile: "ui.mjs",
          },
        ],
      },
    }),
  );
  assert.ok(badView.issues.some((i) => i.code === "VIEWS_INVALID"));

  const badHook = validatePluginManifest(
    JSON.stringify({
      id: "test.bad",
      name: "Bad",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: { hooks: { events: ["project.updated"] } },
    }),
  );
  assert.ok(badHook.issues.some((i) => i.code === "HOOKS_INVALID"));
});

// ---------------------------------------------------------------------------
// Slash command aggregation (source: "plugin")
// ---------------------------------------------------------------------------

test("listThreadSlashCommands aggregates enabled plugin commands and hides disabled ones", () => {
  const { db, cleanup } = makeMemoryDb();
  try {
    const res = listThreadSlashCommands(db, {
      id: "thr-1",
      runtime: "claude",
      project_id: null,
      workdir: "C:\\tmp",
    });
    const githubPr = res.commands.find((c) => c.name === "github-pr");
    assert.ok(githubPr, "builtin github plugin contributes the github-pr slash command");
    assert.equal(githubPr.source, "plugin");
    assert.equal(githubPr.plugin_id, "conflux.github");
    assert.equal(githubPr.description.length > 0, true);

    // Aggregated HTTP view keeps palette-only fields.
    const aggregated = listPluginCommands(db).find((c) => c.name === "github-pr");
    assert.ok(aggregated);
    assert.equal(aggregated.plugin_id, "conflux.github");
    assert.equal(aggregated.slash_command, true);
    assert.equal(aggregated.tool_name, null);

    // Disabling the plugin removes its commands from every aggregation.
    togglePluginEnabled(db, "conflux.github", { enabled: false });
    const afterDisable = listThreadSlashCommands(db, {
      id: "thr-1",
      runtime: "claude",
      project_id: null,
      workdir: "C:\\tmp",
    });
    assert.equal(
      afterDisable.commands.some((c: SlashCommandItem) => c.source === "plugin"),
      false,
    );
    assert.equal(listPluginCommands(db).some((c) => c.plugin_id === "conflux.github"), false);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// HTTP: command run + declarative view render (mock GitHub)
// ---------------------------------------------------------------------------

test("HTTP plugin commands/views: github-pr run + github.prs declarative render end-to-end", async () => {
  const dataDir = tempDir("cfx-pcv-http-data-");
  const home = tempDir("cfx-pcv-http-home-");
  const mock = await startMockGitHub();
  const app = trackApp(
    await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      overrideDataDir: dataDir,
      pluginsHomeDir: home,
      extensionHostOptions: { autoSync: true, crashBackoffMs: 60 },
    }),
  );
  try {
    // Point the builtin plugin at the mock API and set a default repo.
    const putSettings = await app.inject({
      method: "PUT",
      url: "/plugins/conflux.github/settings",
      payload: { values: { apiBaseUrl: mock.url, defaultOwnerRepo: "octo/demo", token: "pcv-token-1" } },
    });
    assert.equal(putSettings.statusCode, 200);

    // Wait for the Extension Host to activate the builtin github plugin.
    await waitForAsync(async () => {
      const tools = await app.inject({ method: "GET", url: "/tools" });
      return tools.json().tools.some((t: { name: string }) => t.name === "github.list_prs");
    }, "github plugin activation");

    // Aggregated endpoints surface commands + views.
    const commandsRes = await app.inject({ method: "GET", url: "/plugins/commands" });
    assert.equal(commandsRes.statusCode, 200);
    const cmd = commandsRes.json().commands.find((c: { name: string }) => c.name === "github-pr");
    assert.ok(cmd);
    assert.equal(cmd.plugin_id, "conflux.github");
    assert.equal(cmd.slash_command, true);

    const viewsRes = await app.inject({ method: "GET", url: "/plugins/views" });
    assert.equal(viewsRes.statusCode, 200);
    const view = viewsRes.json().views.find((v: { id: string }) => v.id === "github.prs");
    assert.ok(view);
    assert.equal(view.renderer, "declarative");
    assert.equal(view.plugin_id, "conflux.github");

    // Command execution goes through the registered Extension Host handler.
    const runRes = await app.inject({
      method: "POST",
      url: "/plugins/conflux.github/commands/github-pr/run",
      payload: { args: "octo/demo" },
    });
    assert.equal(runRes.statusCode, 200);
    const runBody = runRes.json();
    assert.equal(runBody.mode, "handler");
    assert.equal(runBody.ok, true);
    assert.match(runBody.message, /octo\/demo 共 2 条 open PR/);
    assert.ok(
      mock.hits.some(
        (h) => h.method === "GET" && h.path.startsWith("/repos/octo/demo/pulls") && h.auth === "Bearer pcv-token-1",
      ),
      "command run hit the mock GitHub API with the stored token",
    );

    // Declarative view render returns a structured PluginDeclarativeViewModel.
    const renderRes = await app.inject({
      method: "GET",
      url: "/plugins/conflux.github/views/github.prs/render",
    });
    assert.equal(renderRes.statusCode, 200);
    const model = renderRes.json().model as PluginDeclarativeViewModel;
    assert.ok(model);
    assert.equal(model.title, "GitHub Pull Requests");
    const listSection = model.sections.find(
      (s: PluginViewSection) => s.type === "list",
    ) as Extract<PluginViewSection, { type: "list" }>;
    assert.ok(listSection, "view model contains a list section");
    assert.equal(listSection.items.length, 2);
    assert.equal(listSection.items[0].label, "#7 mock pr");
    assert.equal(listSection.items[0].badge, undefined);
    assert.equal(listSection.items[1].badge, "草稿");
    assert.ok(model.actions?.some((a) => a.command === "github-pr"));

    // Error envelopes: unknown command / view, non-declarative render.
    const runMissing = await app.inject({
      method: "POST",
      url: "/plugins/conflux.github/commands/nope/run",
      payload: {},
    });
    assert.equal(runMissing.statusCode, 404);
    const renderMissing = await app.inject({
      method: "GET",
      url: "/plugins/conflux.github/views/nope/render",
    });
    assert.equal(renderMissing.statusCode, 404);
    const pluginMissing = await app.inject({
      method: "GET",
      url: "/plugins/missing.plugin/views/x/render",
    });
    assert.equal(pluginMissing.statusCode, 404);
  } finally {
    await app.close();
    mock.server.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// HTTP: web-component asset serving + path confinement
// ---------------------------------------------------------------------------

test("HTTP view asset endpoint serves confined ESM and rejects traversal/oversized/disabled plugins", async () => {
  const dataDir = tempDir("cfx-pcv-asset-data-");
  const home = tempDir("cfx-pcv-asset-home-");

  writeExecutablePlugin(
    join(home, ".muiltchat", "plugins", "demo.wc"),
    {
      id: "demo.wc",
      name: "Web Component 演示",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: {
        views: [
          {
            id: "demo.panel",
            title: "演示面板",
            location: "plugins-panel",
            renderer: "web-component",
            uiFile: "ui.mjs",
            tagName: "demo-plugin-panel",
          },
        ],
      },
    },
    `export default { id: "demo.wc", async activate(ctx) { ctx.log.info("demo.wc activated"); } };
`,
  );
  writeFileSync(
    join(home, ".muiltchat", "plugins", "demo.wc", "ui.mjs"),
    `customElements.define("demo-plugin-panel", class extends HTMLElement {
  connectedCallback() { this.textContent = "demo panel mounted"; }
});
`,
    "utf8",
  );

  // Traversal uiFile: the manifest validator drops the escaping view entirely.
  writeExecutablePlugin(
    join(home, ".muiltchat", "plugins", "demo.escape"),
    {
      id: "demo.escape",
      name: "越界演示",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: {
        views: [
          {
            id: "escape.panel",
            title: "越界面板",
            location: "plugins-panel",
            renderer: "web-component",
            uiFile: "../outside.mjs",
            tagName: "demo-escape-panel",
          },
        ],
      },
    },
    `export default { id: "demo.escape" };
`,
  );
  writeFileSync(join(home, ".muiltchat", "plugins", "outside.mjs"), "// should never be served\n", "utf8");

  // Oversized uiFile (over the 256 KB serving ceiling).
  writeExecutablePlugin(
    join(home, ".muiltchat", "plugins", "demo.big"),
    {
      id: "demo.big",
      name: "超大资产演示",
      version: "1.0.0",
      kind: "executable",
      main: "index.mjs",
      contributes: {
        views: [
          {
            id: "big.panel",
            title: "超大面板",
            location: "plugins-panel",
            renderer: "web-component",
            uiFile: "big.mjs",
            tagName: "demo-big-panel",
          },
        ],
      },
    },
    `export default { id: "demo.big" };
`,
  );
  writeFileSync(
    join(home, ".muiltchat", "plugins", "demo.big", "big.mjs"),
    `// ${"x".repeat(300 * 1024)}\n`,
    "utf8",
  );

  const app = trackApp(
    await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      overrideDataDir: dataDir,
      pluginsHomeDir: home,
      extensionHostOptions: { autoSync: true, crashBackoffMs: 60 },
    }),
  );
  try {
    // Trustworthy asset: served as JavaScript, never cached.
    const assetRes = await app.inject({
      method: "GET",
      url: "/plugins/demo.wc/views/demo.panel/asset",
    });
    assert.equal(assetRes.statusCode, 200);
    assert.equal(assetRes.headers["content-type"], "text/javascript; charset=utf-8");
    assert.match(assetRes.body, /demo-plugin-panel/);

    // Traversal manifests never expose the view in the first place.
    const escapeRes = await app.inject({
      method: "GET",
      url: "/plugins/demo.escape/views/escape.panel/asset",
    });
    assert.equal(escapeRes.statusCode, 404);

    // Oversized asset fails closed with a 400 envelope.
    const bigRes = await app.inject({ method: "GET", url: "/plugins/demo.big/views/big.panel/asset" });
    assert.equal(bigRes.statusCode, 400);
    assert.match(bigRes.json().message ?? "", /256 KB/);

    // Disabling the plugin locks the asset down.
    const toggleRes = await app.inject({
      method: "POST",
      url: "/plugins/demo.wc/toggle",
      payload: { enabled: false },
    });
    assert.equal(toggleRes.statusCode, 200);
    const disabledRes = await app.inject({
      method: "GET",
      url: "/plugins/demo.wc/views/demo.panel/asset",
    });
    assert.equal(disabledRes.statusCode, 403);

    // Non web-component views reject asset serving outright.
    const declAsset = await app.inject({
      method: "GET",
      url: "/plugins/conflux.github/views/github.prs/asset",
    });
    assert.equal(declAsset.statusCode, 400);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Workflow DAG tool steps
// ---------------------------------------------------------------------------

test("workflow tool steps: interpolation, chaining, failure propagation, validation", async () => {
  const dataDir = tempDir("cfx-pcv-wf-data-");
  const proj = tempDir("cfx-pcv-wf-proj-");
  writeFileSync(join(proj, "hello.txt"), "world", "utf8");

  const app = trackApp(
    await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      overrideDataDir: dataDir,
      extensionHostOptions: { crashBackoffMs: 60 },
    }),
  );
  try {
    const registry = getToolRegistry();
    assert.ok(registry, "server startup mints the process-shared registry");
    const TEXT_INPUT_SCHEMA = {
      type: "object",
      properties: { text: { type: "string", maxLength: 4096 } },
      additionalProperties: false,
    };
    registry.register({
      name: "test.wf.echo",
      title: "回显",
      description: "返回输入文本",
      source: "builtin",
      risk_level: "read",
      input_schema: TEXT_INPUT_SCHEMA,
      handler: (input) => ({ text: String(input.text ?? "") }),
    });
    registry.register({
      name: "test.wf.chained",
      title: "链接",
      description: "把上游输出包进 chained 字段",
      source: "builtin",
      risk_level: "read",
      input_schema: TEXT_INPUT_SCHEMA,
      handler: (input) => ({ chained: String(input.text ?? "") }),
    });
    registry.register({
      name: "test.wf.boom",
      title: "爆炸",
      description: "总是失败",
      source: "builtin",
      risk_level: "read",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => {
        throw new Error("intentional workflow tool failure");
      },
    });

    const createProj = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "wf-tool-repo", root_path: proj },
    });
    assert.equal(createProj.statusCode, 201);
    const projectId = createProj.json().project.id as number;

    // Validation: tool steps must declare tool_name.
    const invalid = await app.inject({
      method: "POST",
      url: "/workflows",
      payload: {
        name: "invalid-tool-wf",
        project_id: projectId,
        steps: [
          { key: "broken", title: "缺工具名", kind: "tool", depends_on: [], prompt_template: "" },
        ],
      },
    });
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.json().message, /tool_name/);

    // Happy path: echo ({{input}}) -> chained ({{steps.echo.output}}).
    const created = await app.inject({
      method: "POST",
      url: "/workflows",
      payload: {
        name: "tool-chain-wf",
        project_id: projectId,
        steps: [
          {
            key: "echo",
            title: "回显",
            kind: "tool",
            tool_name: "test.wf.echo",
            tool_input_json: '{"text": "{{input}}"}',
            depends_on: [],
            prompt_template: "",
          },
          {
            key: "chained",
            title: "链接",
            kind: "tool",
            tool_name: "test.wf.chained",
            tool_input_json: '{"text": "{{steps.echo.output}}"}',
            depends_on: ["echo"],
            prompt_template: "",
          },
        ],
      },
    });
    assert.equal(created.statusCode, 201);
    const workflowId = created.json().workflow.id as number;

    const startRes = await app.inject({
      method: "POST",
      url: `/workflows/${workflowId}/runs`,
      payload: { input: "hello wf", project_id: projectId },
    });
    assert.equal(startRes.statusCode, 201);
    const run = startRes.json().run;
    assert.equal(run.status, "completed", JSON.stringify(run.steps));
    const echoStep = run.steps.find((s: { step_key: string }) => s.step_key === "echo");
    const chainedStep = run.steps.find((s: { step_key: string }) => s.step_key === "chained");
    assert.equal(echoStep.status, "done");
    assert.deepEqual(JSON.parse(echoStep.output), { text: "hello wf" });
    assert.equal(chainedStep.status, "done");
    // Interpolation received the JSON-encoded upstream output verbatim.
    assert.deepEqual(JSON.parse(chainedStep.output), { chained: '{"text":"hello wf"}' });

    // Built-in workspace tool executes against the project root workdir.
    const createdLs = await app.inject({
      method: "POST",
      url: "/workflows",
      payload: {
        name: "tool-ls-wf",
        project_id: projectId,
        steps: [
          {
            key: "ls",
            title: "列目录",
            kind: "tool",
            tool_name: "conflux.workspace.list_files",
            tool_input_json: "{}",
            depends_on: [],
            prompt_template: "",
          },
        ],
      },
    });
    assert.equal(createdLs.statusCode, 201);
    const lsRun = (
      await app.inject({
        method: "POST",
        url: `/workflows/${createdLs.json().workflow.id}/runs`,
        payload: { input: "", project_id: projectId },
      })
    ).json().run;
    assert.equal(lsRun.status, "completed");
    const lsOutput = JSON.parse(lsRun.steps[0].output) as { entries: Array<{ name: string }> };
    assert.ok(lsOutput.entries.some((e) => e.name === "hello.txt"));

    // Failure propagation: failing tool marks the step failed, run failed,
    // downstream steps skipped.
    const createdBoom = await app.inject({
      method: "POST",
      url: "/workflows",
      payload: {
        name: "tool-boom-wf",
        project_id: projectId,
        steps: [
          {
            key: "boom",
            title: "爆炸",
            kind: "tool",
            tool_name: "test.wf.boom",
            tool_input_json: "{}",
            depends_on: [],
            prompt_template: "",
          },
          {
            key: "after",
            title: "下游",
            kind: "tool",
            tool_name: "test.wf.echo",
            tool_input_json: "{}",
            depends_on: ["boom"],
            prompt_template: "",
          },
        ],
      },
    });
    assert.equal(createdBoom.statusCode, 201);
    const boomRun = (
      await app.inject({
        method: "POST",
        url: `/workflows/${createdBoom.json().workflow.id}/runs`,
        payload: { input: "", project_id: projectId },
      })
    ).json().run;
    assert.equal(boomRun.status, "failed");
    const boomStep = boomRun.steps.find((s: { step_key: string }) => s.step_key === "boom");
    const afterStep = boomRun.steps.find((s: { step_key: string }) => s.step_key === "after");
    assert.equal(boomStep.status, "failed");
    assert.match(boomStep.error, /intentional workflow tool failure/);
    assert.equal(afterStep.status, "skipped");
  } finally {
    setToolRegistry(null);
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("workflow tool steps route write-risk tools through the 3-tier approval inbox", async () => {
  const dataDir = tempDir("cfx-pcv-wf-appr-data-");
  const app = trackApp(
    await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      overrideDataDir: dataDir,
      extensionHostOptions: { crashBackoffMs: 60 },
    }),
  );
  try {
    const registry = getToolRegistry();
    assert.ok(registry);
    registry.register({
      name: "test.wf.write",
      title: "写入",
      description: "需要审批的写入工具",
      source: "builtin",
      risk_level: "write",
      input_schema: {
        type: "object",
        properties: { text: { type: "string", maxLength: 4096 } },
        additionalProperties: false,
      },
      defaults: { enabled: true, expose_to_mcp: false, always_trusted: false },
      handler: (input) => ({ wrote: String(input.text ?? "") }),
    });

    const created = await app.inject({
      method: "POST",
      url: "/workflows",
      payload: {
        name: "tool-write-wf",
        steps: [
          {
            key: "write",
            title: "写入",
            kind: "tool",
            tool_name: "test.wf.write",
            tool_input_json: '{"text": "{{input}}"}',
            depends_on: [],
            prompt_template: "",
          },
        ],
      },
    });
    assert.equal(created.statusCode, 201);
    const workflowId = created.json().workflow.id as number;

    // The run request blocks inside the workflow engine while the write tool
    // waits in the Approval Inbox; approve it from the side and join back.
    const startPromise = app.inject({
      method: "POST",
      url: `/workflows/${workflowId}/runs`,
      payload: { input: "approved payload" },
    });
    const approvalId = await waitForAsync(async () => {
      const approvals = await app.inject({ method: "GET", url: "/tools/approvals" });
      const pending = approvals.json().approvals.find(
        (a: { tool_name: string; caller_kind: string }) =>
          a.tool_name === "test.wf.write" && a.caller_kind === "workflow",
      );
      return typeof pending?.invocation_id === "number" ? pending.invocation_id : false;
    }, "workflow write tool approval");

    assert.ok(approvalId, "write tool produced a pending approval attributed to workflow");
    const decide = await app.inject({
      method: "POST",
      url: `/tools/approvals/${approvalId}/decide`,
      payload: { decision: "allow_once" },
    });
    assert.equal(decide.statusCode, 200);

    const startRes = await startPromise;
    assert.equal(startRes.statusCode, 201);
    const run = startRes.json().run;
    assert.equal(run.status, "completed");
    const writeStep = run.steps[0];
    assert.equal(writeStep.status, "done");
    assert.deepEqual(JSON.parse(writeStep.output), { wrote: "approved payload" });
  } finally {
    setToolRegistry(null);
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("interpolateToolInputJson escapes substituted text so templates stay parseable", () => {
  const run = { input: 'he said "hi"\nnewline' };
  const steps = [
    {
      id: 1,
      run_id: 1,
      step_key: "prev",
      title: "prev",
      kind: "tool" as const,
      depends_on: [],
      target_thread_id: null,
      prompt_template: "",
      include_handoff: false,
      status: "done" as const,
      message_id: null,
      output: '{"text":"quoted \\"value\\""}',
      error: null,
      started_at: null,
      completed_at: null,
      tool_name: "x.y",
      tool_input_json: null,
    },
  ];
  const interpolated = interpolateToolInputJson(
    '{"a": "{{input}}", "b": "{{steps.prev.output}}"}',
    run,
    steps,
  );
  const parsed = JSON.parse(interpolated) as { a: string; b: string };
  assert.equal(parsed.a, 'he said "hi"\nnewline');
  assert.equal(parsed.b, '{"text":"quoted \\"value\\""}');
});

// ---------------------------------------------------------------------------
// Read-only event hooks (event-bus -> ExtensionHost -> worker)
// ---------------------------------------------------------------------------

const HOOKS_MANIFEST = {
  id: "test.hooks",
  name: "钩子测试插件",
  version: "1.0.0",
  kind: "executable",
  main: "index.mjs",
  contributes: {
    tools: [
      {
        name: "test.hooks.ping",
        title: "Ping",
        description: "触发 tool.executed 事件",
        riskLevel: "read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
    hooks: { events: ["tool.executed", "thread.updated"] },
  },
};

const hooksPluginMjs = `export default {
  id: "test.hooks",
  async activate(ctx) {
    const received = [];
    ctx.hooks.on("tool.executed", (hook) => {
      received.push({ event: hook.event, tool: hook.payload?.tool_name ?? null });
    });
    ctx.hooks.on("thread.updated", (hook) => {
      received.push({ event: hook.event, tool: null, threadId: hook.payload?.thread_id ?? hook.payload?.id ?? null });
    });
    // This handler always throws: errors must be isolated and never break the
    // worker or the other subscriptions.
    ctx.hooks.on("thread.updated", () => {
      throw new Error("hook handler intentionally failing");
    });
    // Not allowlisted: the worker must reject this subscription outright.
    ctx.hooks.on("project.updated", () => {
      received.push({ event: "project.updated", tool: null });
    });
    ctx.commands.register("hook-events", async () => ({ output: { events: received } }));
    ctx.log.info("test.hooks activated");
  },
  tools: [{
    name: "test.hooks.ping",
    async handler() { return { output: { pong: true } }; },
  }],
};
`;

test("event-bus hooks: allowlisted events reach the worker, errors stay isolated, undeclared events never deliver", async () => {
  const { db, dataDir, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-pcv-hooks-home-");
  const registry: ToolRegistry = createToolRegistry(db);
  const previousGlobal = getToolRegistry();
  setToolRegistry(registry);
  const secrets = new PluginSecretsStore(dataDir);
  const host = trackHost(
    new ExtensionHost({ db, toolRegistry: registry, secrets, homeDir: home }),
  );
  try {
    writeExecutablePlugin(join(home, ".muiltchat", "plugins", "test.hooks"), HOOKS_MANIFEST, hooksPluginMjs);
    await host.syncAll();
    assert.equal(host.isPluginActive("test.hooks"), true);

    // A tool execution publishes tool.executed -> hook records it.
    const ping = (await registry.invoke("test.hooks.ping", {}, { callerKind: "ui" })) as {
      status: string;
    };
    assert.equal(ping.status, "succeeded");

    // A thread.updated event reaches BOTH the recording handler and the
    // throwing one; the throw must not break delivery or the channel.
    publishLiveEvent({ type: "thread.updated", thread_id: "thr-9", payload: { thread_id: "thr-9" } });
    // Undeclared + non-allowlisted events never reach the plugin.
    publishLiveEvent({ type: "project.updated", payload: { project_id: 1 } });

    const events = await waitForAsync(async () => {
      const res = await host.invokeCommand("test.hooks", "hook-events", "", {
        workdir: null,
        threadId: null,
      });
      const output = (res.output ?? {}) as { events?: Array<{ event: string; tool: string | null }> };
      const evts = output.events ?? [];
      const hasTool = evts.some((e) => e.event === "tool.executed" && e.tool === "test.hooks.ping");
      const hasThread = evts.some((e) => e.event === "thread.updated");
      if (hasTool && hasThread) {
        return evts;
      }
      return false;
    }, "hook delivery of tool.executed + thread.updated");

    assert.ok(events.some((e) => e.event === "tool.executed" && e.tool === "test.hooks.ping"));
    assert.ok(events.some((e) => e.event === "thread.updated"));
    assert.equal(events.some((e) => e.event === "project.updated"), false);
    // plugin.updated fires during activation but was never declared -> filtered host-side.
    assert.equal(events.some((e) => e.event === "plugin.updated"), false);

    // The worker is still healthy after the throwing handler ran.
    const stillAlive = (await registry.invoke("test.hooks.ping", {}, { callerKind: "ui" })) as {
      status: string;
    };
    assert.equal(stillAlive.status, "succeeded");

    // dispose() unsubscribes the host listener: publishing afterwards must not throw.
    await host.dispose();
    assert.doesNotThrow(() => {
      publishLiveEvent({ type: "thread.updated", payload: {} });
    });
  } finally {
    if (previousGlobal === null) setToolRegistry(null);
    else setToolRegistry(previousGlobal);
    await host.dispose();
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("plugin inventory exposes command and view counts for executable plugins", () => {
  const { db, cleanup } = makeMemoryDb();
  try {
    const github = listDiscoveredPlugins(db).find((p) => p.entry.id === "conflux.github");
    assert.ok(github);
    assert.equal(github.entry.command_count, 1);
    assert.equal(github.entry.view_count, 1);
    const views = listPluginViews(db).filter((v) => v.plugin_id === "conflux.github");
    assert.equal(views.length, 1);
    assert.equal(views[0].id, "github.prs");
    assert.equal(views[0].location, "plugins-panel");
  } finally {
    cleanup();
  }
});
