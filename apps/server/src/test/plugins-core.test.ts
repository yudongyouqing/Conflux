import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import {
  createThemePlugin,
  deletePlugin,
  inferPluginCategory,
  listPluginInventory,
  sanitizePluginCss,
  togglePluginEnabled,
  updatePluginTheme,
  validatePluginManifest,
} from "../core/plugins.js";
import { startHttpServer } from "../http/server.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Isolated in-memory SQLite (never touches the developer's real data dir). */
function makeMemoryDb(): { db: DB; dataDir: string; cleanup: () => void } {
  const dataDir = tempDir("cfx-plugins-data-");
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

const MINT_COLORS = {
  ink: "#d6f5e3",
  paper: "#0f1f18",
  surface: "#142a20",
  line: "#1f3c2e",
  lineStrong: "#2f5c46",
  accent: "#34d399",
  accentDeep: "#10b981",
  accentSoft: "#1c3a2d",
};

const OCEAN_COLORS = {
  ink: "#dbeafe",
  paper: "#0c1a2b",
  surface: "#12233a",
  line: "#1e3a5f",
  lineStrong: "#2d5586",
  accent: "#60a5fa",
  accentDeep: "#3b82f6",
  accentSoft: "#1e3a5f",
};

function writePlugin(dir: string, manifest: unknown, css?: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "conflux-plugin.json"),
    typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2),
    "utf8",
  );
  if (css !== undefined) writeFileSync(join(dir, "styles.css"), css, "utf8");
}

function mintManifest(id: string, label: string, withCssFile = true) {
  return {
    id,
    name: "薄荷",
    version: "0.2.0",
    kind: "declarative" as const,
    contributes: {
      themes: [
        {
          id: "mint",
          label,
          appearance: "dark" as const,
          colors: MINT_COLORS,
          ...(withCssFile ? { cssFile: "styles.css" } : {}),
        },
      ],
    },
  };
}

test("CSS sanitizer blocks @import and remote url fetches but allows data/relative", () => {
  assert.equal(sanitizePluginCss("a { color: red; }").css, "a { color: red; }");
  assert.equal(sanitizePluginCss('b { background: url("data:image/svg+xml,<svg/>"); }').css !== null, true);
  assert.equal(sanitizePluginCss('b { background: url("images/bg.png"); }').css !== null, true);
  // Comment-wrapped tokens must not dodge the guard.
  assert.equal(sanitizePluginCss("/* @import url(x) */ c {}").css, "/* @import url(x) */ c {}");

  const imported = sanitizePluginCss('@import url("https://evil.example/x.css");\na{}');
  assert.equal(imported.css, null);
  assert.equal(imported.issues.some((i) => i.code === "CSS_UNSAFE"), true);

  const remote = sanitizePluginCss("a { background: url(https://evil.example/x.png); }");
  assert.equal(remote.css, null);
  assert.equal(remote.issues.length, 1);

  const protoRelative = sanitizePluginCss("a { background: url(//evil.example/x.png); }");
  assert.equal(protoRelative.css, null);

  const httpUrl = sanitizePluginCss("a { background: url('http://evil.example/x.png'); }");
  assert.equal(httpUrl.css, null);
});

test("manifest validator accepts a full declarative theme manifest and rejects malformed ones", () => {
  const ok = validatePluginManifest(JSON.stringify(mintManifest("user.accent-mint", "薄荷")));
  assert.equal(ok.manifest?.id, "user.accent-mint");
  assert.equal(ok.manifest?.contributes?.themes?.[0].colors.accent, "#34d399");
  assert.deepEqual(ok.issues, []);

  const badJson = validatePluginManifest("{ not json");
  assert.equal(badJson.manifest, null);
  assert.equal(badJson.issues[0].code, "MANIFEST_PARSE");

  const badColors = validatePluginManifest(
    JSON.stringify({
      id: "x.y",
      name: "X",
      version: "1.0.0",
      kind: "declarative",
      contributes: { themes: [{ id: "t", label: "T", appearance: "dark", colors: { ink: "red" } }] },
    }),
  );
  assert.notEqual(badColors.manifest, null);
  assert.equal(badColors.manifest?.contributes?.themes?.length ?? 0, 0);
  assert.equal(badColors.issues.some((i) => i.code === "THEME_INVALID"), true);

  const badId = validatePluginManifest(JSON.stringify({ id: "Bad Id", name: "X", version: "1", kind: "declarative" }));
  assert.equal(badId.manifest, null);
  assert.equal(badId.issues[0].code, "MANIFEST_INVALID");

  // `main` is validated as metadata only (executable plugins never run in this phase).
  const exec = validatePluginManifest(
    JSON.stringify({
      id: "x.exec",
      name: "X",
      version: "1.0.0",
      kind: "executable",
      main: "dist/index.mjs",
    }),
  );
  assert.equal(exec.manifest?.main, "dist/index.mjs");
  assert.equal(exec.manifest?.kind, "executable");
  assert.deepEqual(exec.issues, []);
});

test("plugin categories: explicit declaration, invalid rejection, contribution-based inference", () => {
  // Explicit category round-trips validation untouched.
  const explicit = validatePluginManifest(
    JSON.stringify({ ...mintManifest("user.explicit", "显式", false), category: "tool" }),
  );
  assert.equal(explicit.manifest?.category, "tool");
  assert.deepEqual(explicit.issues, []);

  // An unknown category string is a fatal manifest issue.
  const badCategory = validatePluginManifest(
    JSON.stringify({ ...mintManifest("user.badcat", "坏分类", false), category: "wizardry" }),
  );
  assert.equal(badCategory.manifest, null);
  assert.ok(badCategory.issues.some((i) => i.message.includes("category")));

  // Inference priority: tools/settings > hooks > views/commands > themes > general.
  const manifestOf = (raw: object) => validatePluginManifest(JSON.stringify(raw)).manifest;
  assert.equal(
    inferPluginCategory(
      manifestOf({
        id: "x.hooks",
        name: "H",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
        contributes: { hooks: { events: ["tool.executed"] } },
      }),
    ),
    "automation",
  );
  assert.equal(
    inferPluginCategory(
      manifestOf({
        id: "x.bare",
        name: "B",
        version: "1.0.0",
        kind: "declarative",
      }),
    ),
    "general",
  );

  // Inventory entries resolve the same way, and broken manifests default to general.
  const { db, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-plugins-cat-home-");
  const globalRoot = join(home, ".muiltchat", "plugins");
  try {
    writePlugin(
      join(globalRoot, "user.explicit"),
      { ...mintManifest("user.explicit", "显式", false), category: "tool" },
    );
    writePlugin(
      join(globalRoot, "user.badcat"),
      { ...mintManifest("user.badcat", "坏分类", false), category: "wizardry" },
    );
    writePlugin(
      join(globalRoot, "team.dashboard"),
      {
        id: "team.dashboard",
        name: "仪表盘",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
        contributes: {
          commands: [{ name: "dash", title: "打开仪表盘" }],
          views: [
            {
              id: "dash.main",
              title: "仪表盘",
              location: "plugins-panel",
              renderer: "declarative",
            },
          ],
        },
      },
    );
    writePlugin(
      join(globalRoot, "team.notifier"),
      {
        id: "team.notifier",
        name: "通知器",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
        contributes: { hooks: { events: ["tool.executed"] } },
      },
    );
    writePlugin(
      join(globalRoot, "team.config"),
      {
        id: "team.config",
        name: "配置中心",
        version: "1.0.0",
        kind: "executable",
        main: "index.mjs",
        contributes: { settings: [{ key: "endpoint", type: "string", label: "端点" }] },
      },
    );
    writePlugin(join(globalRoot, "user.bare"), {
      id: "user.bare",
      name: "裸插件",
      version: "0.1.0",
      kind: "declarative",
    });

    const inv = listPluginInventory(db, { homeDir: home });
    const byId = (id: string) => inv.plugins.find((p) => p.id === id)!;
    assert.equal(byId("user.explicit").category, "tool", "explicit category wins");
    assert.equal(byId("user.badcat").valid, false);
    assert.equal(byId("user.badcat").category, "general", "unparseable manifest defaults to general");
    assert.equal(byId("team.dashboard").category, "view");
    assert.equal(byId("team.notifier").category, "automation");
    assert.equal(byId("team.config").category, "tool");
    assert.equal(byId("user.bare").category, "general");
    // Builtin theme plugins are annotated as theme explicitly.
    assert.equal(byId("conflux.theme-tokyo-night").category, "theme");
    assert.equal(byId("conflux.theme-rose-pine-dawn").category, "theme");
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("plugin engine discovers builtin/global/project scopes, overrides by priority, reports malformed manifests", () => {
  const { db, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-plugins-home-");
  const proj = tempDir("cfx-plugins-proj-");

  try {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
       VALUES (?, ?, 'main', 1, ?, ?)`,
    ).run("demo-repo", proj, now, now);

    const globalRoot = join(home, ".muiltchat", "plugins");
    writePlugin(join(globalRoot, "user.accent-mint"), mintManifest("user.accent-mint", "薄荷"), "a { color: #34d399; }");
    writePlugin(join(globalRoot, "broken.plugin"), "{ this is not json");
    writePlugin(join(proj, ".conflux", "plugins", "user.accent-mint"), mintManifest("user.accent-mint", "薄荷（项目覆盖）", false));

    const inv = listPluginInventory(db, { homeDir: home });

    // 1. Built-in sample theme plugins are discovered and contribute sanitized CSS.
    const tokyo = inv.plugins.find((p) => p.id === "conflux.theme-tokyo-night")!;
    assert.equal(tokyo.scope, "builtin");
    assert.equal(tokyo.writable, false);
    assert.equal(tokyo.valid, true);
    const tokyoTheme = inv.themes.find((t) => t.id === "conflux.theme-tokyo-night:tokyo-night-storm")!;
    assert.equal(tokyoTheme.appearance, "dark");
    assert.ok(tokyoTheme.css && tokyoTheme.css.includes("scrollbar"));
    const rose = inv.themes.find((t) => t.id === "conflux.theme-rose-pine-dawn:rose-pine-dawn")!;
    assert.equal(rose.appearance, "light");

    // 2. Global + project discovery with the same id listed per scope.
    const mintEntries = inv.plugins.filter((p) => p.id === "user.accent-mint");
    assert.equal(mintEntries.length, 2);
    assert.equal(mintEntries.filter((p) => p.scope === "global").length, 1);
    assert.equal(mintEntries.filter((p) => p.scope === "project").length, 1);
    assert.equal(mintEntries.every((p) => p.writable), true);

    // 3. Theme resolution dedupes by composite id with project > global priority.
    const mintTheme = inv.themes.find((t) => t.id === "user.accent-mint:mint")!;
    assert.equal(mintTheme.plugin_scope, "project");
    assert.equal(mintTheme.label, "薄荷（项目覆盖）");

    // 4. Malformed manifest is non-fatal: reported with issues, other plugins unaffected.
    const broken = inv.plugins.find((p) => p.id === "broken.plugin")!;
    assert.equal(broken.valid, false);
    assert.equal(broken.issues[0].code, "MANIFEST_PARSE");
    assert.equal(broken.theme_count, 0);
    assert.equal(inv.themes.some((t) => t.plugin_id === "broken.plugin"), false);
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("plugin lifecycle: toggle persistence, create (409 duplicate), edit palette+css, guards, delete", () => {
  const { db, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-plugins-life-home-");
  const globalRoot = join(home, ".muiltchat", "plugins");

  try {
    // --- create from template ---
    const created = createThemePlugin(
      db,
      { id: "user.theme-ocean", name: "海洋", label: "海洋", appearance: "dark", colors: OCEAN_COLORS },
      { homeDir: home },
    );
    assert.equal(created.plugin.scope, "global");
    assert.equal(created.plugin.valid, true);
    assert.equal(created.theme.id, "user.theme-ocean:user.theme-ocean");
    assert.ok(existsSync(join(globalRoot, "user.theme-ocean", "conflux-plugin.json")));
    assert.ok(existsSync(join(globalRoot, "user.theme-ocean", "styles.css")));

    // Duplicate id -> 409.
    assert.throws(
      () =>
        createThemePlugin(
          db,
          { id: "user.theme-ocean", name: "海洋2", label: "海洋2", appearance: "dark", colors: OCEAN_COLORS },
          { homeDir: home },
        ),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
    );
    // Builtin id collision -> 409 as well.
    assert.throws(
      () =>
        createThemePlugin(
          db,
          { id: "conflux.theme-tokyo-night", name: "X", label: "X", appearance: "dark", colors: OCEAN_COLORS },
          { homeDir: home },
        ),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
    );
    // Invalid palette -> 400.
    assert.throws(
      () =>
        createThemePlugin(db, { id: "user.bad", name: "B", label: "B", appearance: "dark", colors: { ink: "nope" } as never }, { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );

    // --- toggle persists into plugin_states and drops themes while disabled ---
    const toggled = togglePluginEnabled(db, "user.theme-ocean", { enabled: false }, { homeDir: home });
    assert.equal(toggled.plugin.enabled, false);
    const row = db
      .prepare(`SELECT enabled FROM plugin_states WHERE plugin_id = ?`)
      .get("user.theme-ocean") as { enabled: number };
    assert.equal(row.enabled, 0);
    assert.equal(
      listPluginInventory(db, { homeDir: home }).themes.some((t) => t.plugin_id === "user.theme-ocean"),
      false,
    );
    togglePluginEnabled(db, "user.theme-ocean", { enabled: true }, { homeDir: home });
    assert.throws(
      () => togglePluginEnabled(db, "missing.plugin", { enabled: false }, { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );

    // --- edit palette + styles.css ---
    const nextColors = { ...OCEAN_COLORS, accent: "#f472b6", accentDeep: "#ec4899" };
    const updated = updatePluginTheme(
      db,
      "user.theme-ocean",
      { themeId: "user.theme-ocean", colors: nextColors, css: ".hero { border-radius: 8px; }" },
      { homeDir: home },
    );
    assert.equal(updated.theme.colors.accent, "#f472b6");
    assert.equal(updated.theme.css, ".hero { border-radius: 8px; }");
    const onDisk = JSON.parse(
      readFileSync(join(globalRoot, "user.theme-ocean", "conflux-plugin.json"), "utf8"),
    ) as { contributes: { themes: Array<{ colors: { accent: string }; cssFile: string }> } };
    assert.equal(onDisk.contributes.themes[0].colors.accent, "#f472b6");
    assert.equal(
      readFileSync(join(globalRoot, "user.theme-ocean", "styles.css"), "utf8"),
      ".hero { border-radius: 8px; }",
    );

    // Unsafe CSS edits are rejected before touching disk.
    assert.throws(
      () =>
        updatePluginTheme(db, "user.theme-ocean", { themeId: "user.theme-ocean", css: "@import url(https://x);" }, { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.throws(
      () =>
        updatePluginTheme(db, "user.theme-ocean", { themeId: "user.theme-ocean", css: "a { background: url(//x/y.png); }" }, { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.equal(
      readFileSync(join(globalRoot, "user.theme-ocean", "styles.css"), "utf8"),
      ".hero { border-radius: 8px; }",
    );

    // --- traversal cssFile manifests are confined (never read outside the plugin dir) ---
    const escapeDir = join(globalRoot, "user.escape");
    const outsideTarget = join(home, "outside-secret.css");
    writeFileSync(outsideTarget, "body { display: none; }", "utf8");
    writePlugin(
      escapeDir,
      {
        id: "user.escape",
        name: "E",
        version: "1.0.0",
        kind: "declarative",
        contributes: {
          themes: [
            {
              id: "esc",
              label: "E",
              appearance: "dark",
              colors: MINT_COLORS,
              cssFile: "../../outside-secret.css",
            },
          ],
        },
      },
    );
    const escInv = listPluginInventory(db, { homeDir: home });
    const escPlugin = escInv.plugins.find((p) => p.id === "user.escape")!;
    assert.equal(escPlugin.valid, false);
    assert.ok(escPlugin.issues.some((i) => i.code === "THEME_INVALID" || i.code === "CSS_FILE_INVALID"));
    const escTheme = escInv.themes.find((t) => t.plugin_id === "user.escape");
    assert.equal(escTheme, undefined);

    // --- delete guards ---
    assert.throws(
      () => deletePlugin(db, "conflux.theme-tokyo-night", { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403,
    );
    assert.throws(
      () => deletePlugin(db, "missing.plugin", { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );
    const deleted = deletePlugin(db, "user.theme-ocean", { homeDir: home });
    assert.equal(existsSync(deleted.deleted), false);
    assert.equal(
      listPluginInventory(db, { homeDir: home }).plugins.some((p) => p.id === "user.theme-ocean"),
      false,
    );
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("project-scoped plugins cannot be deleted through the API surface", () => {
  const { db, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-plugins-projdel-home-");
  const proj = tempDir("cfx-plugins-projdel-proj-");

  try {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
       VALUES (?, ?, 'main', 1, ?, ?)`,
    ).run("proj-repo", proj, now, now);
    writePlugin(
      join(proj, ".conflux", "plugins", "team.theme"),
      mintManifest("team.theme", "团队主题", false),
    );

    assert.throws(
      () => deletePlugin(db, "team.theme", { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.ok(existsSync(join(proj, ".conflux", "plugins", "team.theme")));
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("HTTP /plugins endpoints cover inventory, rescan, toggle, create, update, delete end-to-end", async () => {
  const dataDir = tempDir("cfx-plugins-http-data-");
  const home = tempDir("cfx-plugins-http-home-");

  const app = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    overrideDataDir: dataDir,
    pluginsHomeDir: home,
  });

  try {
    const listRes = await app.inject({ method: "GET", url: "/plugins" });
    assert.equal(listRes.statusCode, 200);
    const body = listRes.json();
    // 2 virtual builtin theme plugins + the real builtin executable github plugin.
    assert.equal(body.plugins.filter((p: { scope: string }) => p.scope === "builtin").length, 3);
    const github = body.plugins.find((p: { id: string }) => p.id === "conflux.github");
    assert.ok(github, "builtin github plugin discovered");
    assert.equal(github.kind, "executable");
    assert.equal(github.category, "tool");
    assert.equal(github.tool_count, 2);
    assert.equal(body.themes.length, 2);
    assert.ok(typeof body.scanned_at === "string");

    const rescanRes = await app.inject({ method: "POST", url: "/plugins/rescan" });
    assert.equal(rescanRes.statusCode, 200);
    assert.equal(rescanRes.json().themes.length, 2);

    const createRes = await app.inject({
      method: "POST",
      url: "/plugins/themes/create",
      payload: {
        id: "user.http-theme",
        name: "HTTP 主题",
        label: "HTTP 主题",
        appearance: "light",
        colors: MINT_COLORS,
        css: "a { outline: none; }",
      },
    });
    assert.equal(createRes.statusCode, 200);
    assert.equal(createRes.json().plugin.scope, "global");
    assert.equal(createRes.json().theme.css, "a { outline: none; }");

    const dupRes = await app.inject({
      method: "POST",
      url: "/plugins/themes/create",
      payload: { id: "user.http-theme", name: "X", label: "X", appearance: "dark", colors: MINT_COLORS },
    });
    assert.equal(dupRes.statusCode, 409);

    const unsafeCreate = await app.inject({
      method: "POST",
      url: "/plugins/themes/create",
      payload: {
        id: "user.unsafe",
        name: "U",
        label: "U",
        appearance: "dark",
        colors: MINT_COLORS,
        css: "@import url(https://evil);",
      },
    });
    assert.equal(unsafeCreate.statusCode, 400);

    const toggleRes = await app.inject({
      method: "POST",
      url: "/plugins/user.http-theme/toggle",
      payload: { enabled: false },
    });
    assert.equal(toggleRes.statusCode, 200);
    assert.equal(toggleRes.json().plugin.enabled, false);
    const badToggle = await app.inject({
      method: "POST",
      url: "/plugins/missing.plugin/toggle",
      payload: { enabled: true },
    });
    assert.equal(badToggle.statusCode, 404);

    await app.inject({ method: "POST", url: "/plugins/user.http-theme/toggle", payload: { enabled: true } });

    const updateRes = await app.inject({
      method: "PUT",
      url: "/plugins/user.http-theme/theme",
      payload: { themeId: "user.http-theme", label: "HTTP 主题（改）", css: "b { margin: 0; }" },
    });
    assert.equal(updateRes.statusCode, 200);
    assert.equal(updateRes.json().theme.label, "HTTP 主题（改）");
    assert.equal(updateRes.json().theme.css, "b { margin: 0; }");

    const builtinEdit = await app.inject({
      method: "PUT",
      url: "/plugins/conflux.theme-tokyo-night/theme",
      payload: { themeId: "tokyo-night-storm", label: "H" },
    });
    assert.equal(builtinEdit.statusCode, 403);

    const builtinDelete = await app.inject({ method: "DELETE", url: "/plugins/conflux.theme-tokyo-night" });
    assert.equal(builtinDelete.statusCode, 403);

    const delRes = await app.inject({ method: "DELETE", url: "/plugins/user.http-theme" });
    assert.equal(delRes.statusCode, 200);
    const afterList = await app.inject({ method: "GET", url: "/plugins" });
    assert.equal(
      afterList.json().plugins.some((p: { id: string }) => p.id === "user.http-theme"),
      false,
    );
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
