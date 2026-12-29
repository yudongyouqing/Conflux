import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { validateThemeKit } from "@conflux/shared";

const themeKitOk = (colors: unknown): boolean => validateThemeKit(colors).ok;
import {
  createThemePlugin,
  deletePlugin,
  inferPluginCategory,
  installPluginFromMarketplace,
  listPluginInventory,
  listPluginMarketplace,
  sanitizePluginCss,
  togglePluginEnabled,
  trustPlugin,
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
  rail: "#0b1811",
  paper: "#0f1f18",
  surface: "#142a20",
  elev: "#1a3327",
  line: "#1f3c2e",
  lineStrong: "#2f5c46",
  accent: "#34d399",
  accentDeep: "#10b981",
  accentSoft: "#1c3a2d",
  success: "#4ade80",
  successSoft: "#17361f",
  warning: "#fbbf24",
  warningSoft: "#3a2f10",
  danger: "#f87171",
  dangerSoft: "#3e1a1a",
  info: "#38bdf8",
  infoSoft: "#12313f",
  neutral: "#94a3b8",
  neutralSoft: "#1e2a24",
};

const OCEAN_COLORS = {
  ink: "#dbeafe",
  rail: "#081322",
  paper: "#0c1a2b",
  surface: "#12233a",
  elev: "#182c46",
  line: "#1e3a5f",
  lineStrong: "#2d5586",
  accent: "#60a5fa",
  accentDeep: "#3b82f6",
  accentSoft: "#1e3a5f",
  success: "#4ade80",
  successSoft: "#12291a",
  warning: "#fbbf24",
  warningSoft: "#33290e",
  danger: "#f87171",
  dangerSoft: "#3b191c",
  info: "#818cf8",
  infoSoft: "#1e213e",
  neutral: "#94a3b8",
  neutralSoft: "#1a2331",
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

function registerProject(db: DB, name: string, rootPath: string): number {
  const now = new Date().toISOString();
  return Number(
    db
      .prepare(
        `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
         VALUES (?, ?, 'main', 1, ?, ?)`,
      )
      .run(name, rootPath, now, now).lastInsertRowid,
  );
}

function mintManifest(id: string, label: string, withCssFile = true) {
  return {
    id,
    name: "薄荷",
    version: "0.2.0",
    kind: "declarative" as const,
    permissions: ["appearance:themes"],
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
  // 套件契约：缺类必须点名分类，不允许只调 accent 的主题上架。
  const badColorsMessage = badColors.issues.find((i) => i.code === "THEME_INVALID")?.message ?? "";
  assert.match(badColorsMessage, /主题套件契约/);
  assert.match(badColorsMessage, /语义色（危险）/);
  assert.match(badColorsMessage, /分割线/);
  assert.match(badColorsMessage, /ink 不是 #rrggbb 色值/);

  // 只带 accent 族的「半套」主题同样被拒，报错点名所有缺失分类。
  const accentOnly = validatePluginManifest(
    JSON.stringify({
      id: "x.accent",
      name: "A",
      version: "1.0.0",
      kind: "declarative",
      contributes: {
        themes: [
          {
            id: "t",
            label: "T",
            appearance: "dark",
            colors: { accent: "#4353ff", accentDeep: "#3341e0", accentSoft: "#eef0ff" },
          },
        ],
      },
    }),
  );
  const accentOnlyMessage = accentOnly.issues.find((i) => i.code === "THEME_INVALID")?.message ?? "";
  assert.match(accentOnlyMessage, /墨色阶/);
  assert.match(accentOnlyMessage, /纸面与磁贴底色/);
  assert.match(accentOnlyMessage, /语义色（成功）/);
  assert.equal(accentOnly.manifest?.contributes?.themes?.length ?? 0, 0);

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
    // 预装外观包按贡献推断市场分类：主题包 / 皮肤包 / 背景包。
    assert.equal(byId("conflux.theme-pack").category, "theme");
    assert.equal(byId("conflux.theme-pack").preinstalled, true);
    assert.equal(byId("conflux.skin-pack").category, "skin");
    assert.equal(byId("conflux.backdrop-pack").category, "backdrop");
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

    // 1. 预装外观包物化到全局根目录，与第三方插件走完全相同的发现管线。
    const themePack = inv.plugins.find((p) => p.id === "conflux.theme-pack")!;
    assert.equal(themePack.scope, "global");
    assert.equal(themePack.writable, true);
    assert.equal(themePack.valid, true);
    assert.equal(themePack.preinstalled, true);
    assert.equal(themePack.category, "theme");
    const tokyoTheme = inv.themes.find((t) => t.id === "conflux.theme-pack:tokyo-night-storm")!;
    assert.equal(tokyoTheme.appearance, "dark");
    assert.ok(tokyoTheme.css && tokyoTheme.css.includes("scrollbar"));
    const rose = inv.themes.find((t) => t.id === "conflux.theme-pack:rose-pine-dawn")!;
    assert.equal(rose.appearance, "light");
    // 预装包的主题本身就是完整套件（check:tokens 也做同样的静态校验）。
    for (const theme of [tokyoTheme, rose]) {
      assert.equal(themeKitOk(theme.colors), true, `${theme.id} 应满足主题套件契约`);
    }
    // 皮肤包与背景包同样物化并参与目录解析。
    assert.equal(inv.skins.length, 3);
    assert.ok(inv.skins.every((s) => s.plugin_id === "conflux.skin-pack"));
    assert.equal(inv.skins.find((s) => s.skin_id === "glass")?.style, "glass");
    assert.equal(inv.backdrops.length, 3);
    const dawnBackdrop = inv.backdrops.find((b) => b.backdrop_id === "dawn")!;
    assert.equal(dawnBackdrop.plugin_id, "conflux.backdrop-pack");
    assert.equal(
      dawnBackdrop.asset_url,
      "/plugins/conflux.backdrop-pack/assets/backdrops/dawn.svg",
    );
    assert.equal(dawnBackdrop.scrim_opacity, 62);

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
    // Preinstalled pack id collision -> 409 as well.
    assert.throws(
      () =>
        createThemePlugin(
          db,
          { id: "conflux.theme-pack", name: "X", label: "X", appearance: "dark", colors: OCEAN_COLORS },
          { homeDir: home },
        ),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
    );
    // Invalid palette -> 400, and the error names the missing categories.
    assert.throws(
      () =>
        createThemePlugin(db, { id: "user.bad", name: "B", label: "B", appearance: "dark", colors: { ink: "nope" } as never }, { homeDir: home }),
      (err: unknown) =>
        (err as { statusCode?: number }).statusCode === 400 &&
        (err as Error).message.includes("主题套件契约") &&
        (err as Error).message.includes("语义色（危险）"),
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
      () => deletePlugin(db, "conflux.github", { homeDir: home }),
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

    // --- preinstalled pack lifecycle: uninstall -> marker -> marketplace reinstall ---
    const packDeleted = deletePlugin(db, "conflux.backdrop-pack", { homeDir: home });
    assert.equal(existsSync(packDeleted.deleted), false);
    const markerRow = db
      .prepare(`SELECT COUNT(*) AS n FROM preinstalled_uninstalls WHERE plugin_id = ?`)
      .get("conflux.backdrop-pack") as { n: number };
    assert.equal(markerRow.n, 1, "卸载预装包必须落卸载标记");
    // 有标记时后续扫描不得偷偷物化回来；市场里能看到未安装状态。
    assert.equal(
      listPluginInventory(db, { homeDir: home }).plugins.some((p) => p.id === "conflux.backdrop-pack"),
      false,
    );
    const market = listPluginMarketplace(db, { homeDir: home });
    const backdropEntry = market.entries.find((e) => e.id === "conflux.backdrop-pack")!;
    assert.ok(backdropEntry, "市场目录必须始终能看到预装包");
    assert.equal(backdropEntry.installed, false);
    assert.equal(backdropEntry.enabled, false);
    assert.equal(backdropEntry.category, "backdrop");
    assert.ok(backdropEntry.size_bytes > 0);
    assert.throws(
      () => installPluginFromMarketplace(db, "missing.pack", { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );
    // 恢复安装：清标记、重新物化，背景重新进入目录。
    const reinstalled = installPluginFromMarketplace(db, "conflux.backdrop-pack", { homeDir: home });
    assert.equal(reinstalled.plugin.id, "conflux.backdrop-pack");
    assert.equal(reinstalled.plugin.scope, "global");
    assert.equal(reinstalled.plugin.preinstalled, true);
    const markerAfterInstall = db
      .prepare(`SELECT COUNT(*) AS n FROM preinstalled_uninstalls WHERE plugin_id = ?`)
      .get("conflux.backdrop-pack") as { n: number };
    assert.equal(markerAfterInstall.n, 0, "恢复安装必须清掉卸载标记");
    const afterReinstall = listPluginInventory(db, { homeDir: home });
    assert.equal(afterReinstall.plugins.some((p) => p.id === "conflux.backdrop-pack"), true);
    assert.equal(afterReinstall.backdrops.length, 3);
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
    // Only the real builtin executable github plugin keeps the builtin scope;
    // the appearance packs ship as preinstalled global plugins.
    assert.equal(body.plugins.filter((p: { scope: string }) => p.scope === "builtin").length, 1);
    const github = body.plugins.find((p: { id: string }) => p.id === "conflux.github");
    assert.ok(github, "builtin github plugin discovered");
    assert.equal(github.kind, "executable");
    assert.equal(github.category, "tool");
    assert.equal(github.tool_count, 2);
    // 8 themes from the preinstalled theme pack + 3 skins + 3 backdrops.
    assert.equal(body.themes.length, 8);
    assert.equal(body.skins.length, 3);
    assert.equal(body.backdrops.length, 3);
    assert.ok(typeof body.scanned_at === "string");
    const themePackEntry = body.plugins.find((p: { id: string }) => p.id === "conflux.theme-pack");
    assert.ok(themePackEntry, "preinstalled theme pack materialized");
    assert.equal(themePackEntry.scope, "global");
    assert.equal(themePackEntry.preinstalled, true);

    const rescanRes = await app.inject({ method: "POST", url: "/plugins/rescan" });
    assert.equal(rescanRes.statusCode, 200);
    assert.equal(rescanRes.json().themes.length, 8);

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
      url: "/plugins/conflux.github/theme",
      payload: { themeId: "tokyo-night-storm", label: "H" },
    });
    assert.equal(builtinEdit.statusCode, 403);

    const builtinDelete = await app.inject({ method: "DELETE", url: "/plugins/conflux.github" });
    assert.equal(builtinDelete.statusCode, 403);

    // Marketplace catalog routes: entries expose install state + permissions.
    const marketRes = await app.inject({ method: "GET", url: "/plugins/marketplace" });
    assert.equal(marketRes.statusCode, 200);
    const entries = marketRes.json().entries;
    assert.equal(entries.length, 3);
    const packEntry = entries.find((e: { id: string }) => e.id === "conflux.theme-pack");
    assert.ok(packEntry);
    assert.equal(packEntry.installed, true);
    assert.equal(packEntry.enabled, true);
    assert.equal(packEntry.category, "theme");
    assert.deepEqual(packEntry.permissions, ["appearance:themes"]);
    assert.equal(packEntry.theme_count, 8);
    assert.ok(packEntry.size_bytes > 0);

    // Installing an already-installed pack -> 409; unknown id -> 404.
    const dupInstall = await app.inject({ method: "POST", url: "/plugins/marketplace/conflux.skin-pack/install" });
    assert.equal(dupInstall.statusCode, 409);
    const missingInstall = await app.inject({ method: "POST", url: "/plugins/marketplace/missing.pack/install" });
    assert.equal(missingInstall.statusCode, 404);

    // Backdrop assets are served path-confined with hardening headers.
    const assetRes = await app.inject({
      method: "GET",
      url: "/plugins/conflux.backdrop-pack/assets/backdrops/dawn.svg",
    });
    assert.equal(assetRes.statusCode, 200);
    assert.equal(assetRes.headers["content-type"], "image/svg+xml");
    assert.equal(assetRes.headers["x-content-type-options"], "nosniff");
    assert.ok(assetRes.body.includes("svg"));
    const undeclaredAsset = await app.inject({
      method: "GET",
      url: "/plugins/conflux.backdrop-pack/assets/conflux-plugin.json",
    });
    assert.equal(undeclaredAsset.statusCode, 404);
    const traversalAsset = await app.inject({
      method: "GET",
      url: "/plugins/conflux.backdrop-pack/assets/..%2F..%2Fconflux-plugin.json",
    });
    assert.equal(traversalAsset.statusCode, 404);

    // Disabled packs stop serving assets (403) until re-enabled.
    await app.inject({ method: "POST", url: "/plugins/conflux.backdrop-pack/toggle", payload: { enabled: false } });
    const disabledAsset = await app.inject({
      method: "GET",
      url: "/plugins/conflux.backdrop-pack/assets/backdrops/dawn.svg",
    });
    assert.equal(disabledAsset.statusCode, 403);
    await app.inject({ method: "POST", url: "/plugins/conflux.backdrop-pack/toggle", payload: { enabled: true } });

    const delRes = await app.inject({ method: "DELETE", url: "/plugins/user.http-theme" });
    assert.equal(delRes.statusCode, 200);
    const afterList = await app.inject({ method: "GET", url: "/plugins" });
    assert.equal(
      afterList.json().plugins.some((p: { id: string }) => p.id === "user.http-theme"),
      false,
    );

    // 卸载预装主题包 → 市场显示未安装 → 恢复安装后主题重新回到目录。
    const delPack = await app.inject({ method: "DELETE", url: "/plugins/conflux.theme-pack?scope=global" });
    assert.equal(delPack.statusCode, 200);
    const marketAfter = await app.inject({ method: "GET", url: "/plugins/marketplace" });
    assert.equal(
      marketAfter.json().entries.find((e: { id: string }) => e.id === "conflux.theme-pack").installed,
      false,
    );
    const afterDeleteList = await app.inject({ method: "GET", url: "/plugins" });
    assert.equal(afterDeleteList.json().themes.length, 0);
    const installPack = await app.inject({ method: "POST", url: "/plugins/marketplace/conflux.theme-pack/install" });
    assert.equal(installPack.statusCode, 200);
    assert.equal(installPack.json().plugin.id, "conflux.theme-pack");
    const restoredList = await app.inject({ method: "GET", url: "/plugins" });
    assert.equal(restoredList.json().themes.length, 8);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("plugin state isolation: toggling/trusting one scope or project never resets another (composite PK)", () => {
  const { db, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-plugins-iso-home-");
  const projA = tempDir("cfx-plugins-iso-a-");
  const projB = tempDir("cfx-plugins-iso-b-");

  try {
    const idA = registerProject(db, "iso-alpha", projA);
    const idB = registerProject(db, "iso-beta", projB);

    const dupeManifest = (label: string) => ({
      id: "team.dupe",
      name: label,
      version: "0.3.0",
      kind: "executable" as const,
      main: "index.mjs",
      contributes: {
        tools: [
          {
            name: "team.dupe.ping",
            title: "Ping",
            description: "Ping",
            riskLevel: "read" as const,
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      },
    });
    writePlugin(join(home, ".muiltchat", "plugins", "team.dupe"), dupeManifest("全局"));
    writePlugin(join(projA, ".conflux", "plugins", "team.dupe"), dupeManifest("项目 A"));
    writePlugin(join(projB, ".conflux", "plugins", "team.dupe"), dupeManifest("项目 B"));

    const bySlot = (scope: string, projectId: number | null) =>
      listPluginInventory(db, { homeDir: home }).plugins.find(
        (p) => p.id === "team.dupe" && p.scope === scope && (p.project_id ?? null) === projectId,
      )!;

    // 1. Scope-selected disable of Project A's copy leaves B and global alone.
    const toggled = togglePluginEnabled(
      db,
      "team.dupe",
      { enabled: false, scope: "project", project_id: idA },
      { homeDir: home },
    );
    assert.equal(toggled.plugin.project_id, idA);
    assert.equal(toggled.plugin.enabled, false);
    assert.equal(bySlot("project", idA).enabled, false);
    assert.equal(bySlot("project", idB).enabled, true, "Project B must stay enabled");
    assert.equal(bySlot("global", null).enabled, true, "global copy must stay enabled");

    // 2. Toggling the global copy must not reset Project A's disable — the old
    //    single-column PK silently re-enabled the other scope's row.
    togglePluginEnabled(db, "team.dupe", { enabled: false, scope: "global" }, { homeDir: home });
    assert.equal(bySlot("global", null).enabled, false);
    assert.equal(bySlot("project", idA).enabled, false, "project A disable must survive a global toggle");
    assert.equal(bySlot("project", idB).enabled, true);
    togglePluginEnabled(db, "team.dupe", { enabled: true, scope: "global" }, { homeDir: home });
    assert.equal(bySlot("global", null).enabled, true);
    assert.equal(bySlot("project", idA).enabled, false, "re-enabling global must not leak into project A");

    // 3. Trusting Project B's copy must not trust Project A's.
    const trusted = trustPlugin(
      db,
      "team.dupe",
      { trusted: true, scope: "project", project_id: idB },
      { homeDir: home },
    );
    assert.equal(trusted.plugin.project_id, idB);
    assert.equal(trusted.plugin.trusted, true);
    assert.equal(bySlot("project", idB).trusted, true);
    assert.equal(bySlot("project", idA).trusted, false, "Project A must stay untrusted");

    // 4. One row per (plugin, scope, project) slot coexists in plugin_states.
    const rows = db
      .prepare(
        `SELECT scope, project_id, enabled, trusted FROM plugin_states WHERE plugin_id = 'team.dupe' ORDER BY project_id`,
      )
      .all() as Array<{ scope: string; project_id: number; enabled: number; trusted: number }>;
    assert.deepEqual(rows, [
      { scope: "global", project_id: 0, enabled: 1, trusted: 1 },
      { scope: "project", project_id: idA, enabled: 0, trusted: 0 },
      { scope: "project", project_id: idB, enabled: 1, trusted: 1 },
    ]);

    // 5. Selection guards: malformed scope is a 400; unknown project slot is a 404;
    //    scope-less writes on a multi-scope id and contradictory pairings are 400s.
    assert.throws(
      () =>
        togglePluginEnabled(
          db,
          "team.dupe",
          { enabled: true, scope: "everywhere" } as never,
          { homeDir: home },
        ),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.throws(
      () =>
        togglePluginEnabled(db, "team.dupe", { enabled: true }, { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.throws(
      () => trustPlugin(db, "team.dupe", { trusted: true }, { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.throws(
      () =>
        togglePluginEnabled(
          db,
          "team.dupe",
          { enabled: true, scope: "global", project_id: idA },
          { homeDir: home },
        ),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    );
    assert.throws(
      () =>
        trustPlugin(
          db,
          "team.dupe",
          { trusted: true, scope: "project", project_id: 424242 },
          { homeDir: home },
        ),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );

    // 6. Deleting the global copy (scope-selected) removes only its own state
    //    row — the project slots keep their enable/trust state, and because
    //    same-id deployments remain, their shared settings/policies survive.
    const seedTime = new Date().toISOString();
    db.prepare(
      `INSERT INTO plugin_settings (plugin_id, key, value_json, is_secret, updated_at)
       VALUES ('team.dupe', 'endpoint', '"https://api.example"', 0, ?)`,
    ).run(seedTime);
    db.prepare(
      `INSERT INTO tool_policies (tool_name, enabled, expose_to_mcp, always_trusted, updated_at)
       VALUES ('team.dupe.ping', 1, 1, 0, ?)`,
    ).run(seedTime);
    const deleted = deletePlugin(db, "team.dupe", { homeDir: home }, { scope: "global" });
    assert.ok(deleted.deleted.includes(join(home, ".muiltchat", "plugins", "team.dupe")));
    const remaining = db
      .prepare(`SELECT scope, project_id, enabled, trusted FROM plugin_states WHERE plugin_id = 'team.dupe' ORDER BY project_id`)
      .all() as Array<{ scope: string; project_id: number; enabled: number; trusted: number }>;
    assert.deepEqual(remaining, [
      { scope: "project", project_id: idA, enabled: 0, trusted: 0 },
      { scope: "project", project_id: idB, enabled: 1, trusted: 1 },
    ]);
    assert.equal(bySlot("project", idA).enabled, false, "project A stays disabled after global delete");
    assert.equal(bySlot("project", idB).trusted, true, "project B stays trusted after global delete");
    const settingsLeft = db
      .prepare(`SELECT COUNT(*) AS n FROM plugin_settings WHERE plugin_id = 'team.dupe'`)
      .get() as { n: number };
    assert.equal(settingsLeft.n, 1, "settings of the surviving same-id copies are kept");
    const policiesLeft = db
      .prepare(`SELECT COUNT(*) AS n FROM tool_policies WHERE tool_name = 'team.dupe.ping'`)
      .get() as { n: number };
    assert.equal(policiesLeft.n, 1, "tool policies of the surviving same-id copies are kept");
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(projA, { recursive: true, force: true });
    rmSync(projB, { recursive: true, force: true });
  }
});

test("legacy pre-scope plugin_states rows keep disabling their plugin but never grant trust", () => {
  const { db, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-plugins-legacy-home-");
  const proj = tempDir("cfx-plugins-legacy-proj-");

  try {
    registerProject(db, "legacy-repo", proj);

    const manifest = (id: string, label: string) => ({
      id,
      name: label,
      version: "0.4.0",
      kind: "executable" as const,
      main: "index.mjs",
      contributes: {
        tools: [
          {
            name: `${id}.ping`,
            title: "Ping",
            description: "Ping",
            riskLevel: "read" as const,
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      },
    });
    writePlugin(join(home, ".muiltchat", "plugins", "user.legacy"), manifest("user.legacy", "老全局"));
    writePlugin(
      join(proj, ".conflux", "plugins", "user.legacy"),
      manifest("user.legacy", "老项目"),
    );

    // Pre-composite-PK databases stored one general row per plugin id with an
    // empty scope. After upgrade such a row must keep the plugin disabled and
    // surface its error — but must never be read as project-scope trust.
    db.prepare(
      `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, trusted, last_error, updated_at)
       VALUES ('user.legacy', '', 0, 0, 1, 'legacy boom', ?)`,
    ).run(new Date().toISOString());

    const inv = listPluginInventory(db, { homeDir: home });
    const globalEntry = inv.plugins.find((p) => p.id === "user.legacy" && p.scope === "global")!;
    const projectEntry = inv.plugins.find((p) => p.id === "user.legacy" && p.scope === "project")!;
    assert.equal(globalEntry.enabled, false, "legacy general row keeps the global plugin disabled");
    assert.equal(globalEntry.last_error, "legacy boom");
    assert.equal(projectEntry.enabled, false, "legacy general row applies to the same-id project listing too");
    assert.equal(
      projectEntry.trusted,
      false,
      "a legacy general row must never mark a project executable trusted (scope-bound trust rule)",
    );
    assert.equal(globalEntry.trusted, true, "trusted=1 on the general row still describes the global plugin itself");
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test("appearance extension point enforces permissions, item caps, and strict contribution validation", () => {
  // 主题贡献必须声明 appearance:themes；缺声明直接拒收全部主题并给出人话诊断。
  const noPerm = validatePluginManifest(
    JSON.stringify({
      id: "x.noperm",
      name: "X",
      version: "1.0.0",
      kind: "declarative",
      contributes: { themes: [{ id: "t", label: "T", appearance: "dark", colors: MINT_COLORS }] },
    }),
  );
  assert.equal(noPerm.manifest?.contributes?.themes?.length ?? 0, 0);
  assert.ok(noPerm.issues.some((i) => i.code === "PERMISSIONS_INVALID"));
  assert.ok(
    noPerm.issues.some((i) => i.message.includes("提供主题需要在 permissions 声明 appearance:themes")),
  );

  // 皮肤与背景同理：缺权限的贡献一个都不进目录。
  const noSkinPerm = validatePluginManifest(
    JSON.stringify({
      id: "x.noskin",
      name: "S",
      version: "1.0.0",
      kind: "declarative",
      contributes: { skins: [{ id: "shiny", label: "亮面", style: "shiny" }] },
    }),
  );
  assert.equal(noSkinPerm.manifest?.contributes?.skins?.length ?? 0, 0);
  assert.ok(noSkinPerm.issues.some((i) => i.message.includes("appearance:skins")));

  const noBackdropPerm = validatePluginManifest(
    JSON.stringify({
      id: "x.nobackdrop",
      name: "B",
      version: "1.0.0",
      kind: "declarative",
      contributes: {
        backdrops: [
          {
            id: "hero",
            label: "主视觉",
            asset: "backdrops/hero.png",
            kind: "image",
            mime: "image/png",
          },
        ],
      },
    }),
  );
  assert.equal(noBackdropPerm.manifest?.contributes?.backdrops?.length ?? 0, 0);
  assert.ok(noBackdropPerm.issues.some((i) => i.message.includes("appearance:backdrops")));

  // 声明了权限的皮肤/背景贡献通过校验并进入 manifest。
  const okManifest = validatePluginManifest(
    JSON.stringify({
      id: "x.appearance",
      name: "A",
      version: "1.0.0",
      kind: "declarative",
      category: "skin",
      permissions: ["appearance:skins", "appearance:backdrops"],
      contributes: {
        skins: [
          { id: "shiny", label: "亮面", style: "shiny", bubbleRadius: "round" },
          { id: "plain", label: "素面", style: "plain" },
        ],
        backdrops: [
          {
            id: "hero",
            label: "主视觉",
            asset: "backdrops/hero.png",
            kind: "image",
            mime: "image/png",
            scrimOpacity: 55,
            mediaBlur: 2,
          },
        ],
      },
    }),
  );
  assert.deepEqual(okManifest.issues, []);
  assert.equal(okManifest.manifest?.contributes?.skins?.length, 2);
  assert.equal(okManifest.manifest?.contributes?.backdrops?.length,1);
  assert.equal(okManifest.manifest?.category, "skin");

  // 皮肤 style 必须是小写短横线标识符；圆角预设必须来自三档基线。
  const badSkin = validatePluginManifest(
    JSON.stringify({
      id: "x.badskin",
      name: "BS",
      version: "1.0.0",
      kind: "declarative",
      permissions: ["appearance:skins"],
      contributes: {
        skins: [
          { id: "weird", label: "怪皮肤", style: "Not Valid" },
          { id: "badradius", label: "怪圆角", style: "fine", bubbleRadius: "chonky" },
        ],
      },
    }),
  );
  assert.equal(badSkin.manifest?.contributes?.skins?.length ?? 0, 0);
  assert.ok(badSkin.issues.some((i) => i.code === "SKINS_INVALID"));

  // 背景 asset 拒绝穿越路径、扩展名白名单外的类型、mime/扩展名不一致与越界预设。
  const badBackdrop = (overrides: Record<string, unknown>) => {
    const manifest = validatePluginManifest(
      JSON.stringify({
        id: "x.badbackdrop",
        name: "BB",
        version: "1.0.0",
        kind: "declarative",
        permissions: ["appearance:backdrops"],
        contributes: {
          backdrops: [
            {
              id: "hero",
              label: "主视觉",
              asset: "backdrops/hero.png",
              kind: "image",
              mime: "image/png",
              ...overrides,
            },
          ],
        },
      }),
    );
    return manifest;
  };
  assert.equal(badBackdrop({ asset: "../../secrets/hero.png" }).manifest?.contributes?.backdrops?.length ?? 0, 0);
  assert.equal(badBackdrop({ asset: "backdrops/hero.exe" }).manifest?.contributes?.backdrops?.length ?? 0, 0);
  assert.equal(
    badBackdrop({ asset: "backdrops/hero.svg", mime: "image/svg+xml" }).manifest?.contributes?.backdrops?.length,
    1,
    "svg + 一致的 mime 应通过",
  );
  assert.equal(
    badBackdrop({ asset: "backdrops/hero.svg", mime: "image/png" }).manifest?.contributes?.backdrops?.length ?? 0,
    0,
    "svg 搭 png mime 必须被拒",
  );
  assert.equal(badBackdrop({ scrimOpacity: 1200 }).manifest?.contributes?.backdrops?.length ?? 0, 0);
  assert.equal(badBackdrop({ mediaBlur: -12 }).manifest?.contributes?.backdrops?.length ?? 0, 0);
  assert.equal(badBackdrop({ fit: "stretch" }).manifest?.contributes?.backdrops?.length ?? 0, 0);

  // 单插件贡献数量上限：超出上限的条目被截断并点名。
  const manyThemes = Array.from({ length: 40 }, (_, idx) => ({
    id: `t${idx}`,
    label: `T${idx}`,
    appearance: "dark",
    colors: MINT_COLORS,
  }));
  const capped = validatePluginManifest(
    JSON.stringify({
      id: "x.capped",
      name: "C",
      version: "1.0.0",
      kind: "declarative",
      permissions: ["appearance:themes"],
      contributes: { themes: manyThemes },
    }),
  );
  assert.equal(capped.manifest?.contributes?.themes?.length, 32);
  assert.ok(capped.issues.some((i) => i.message.includes("contributes.themes 超过单插件上限")));
});

test("backdrop assets are strictly confined: script-laden SVG and traversal assets never resolve", () => {
  const { db, cleanup } = makeMemoryDb();
  const home = tempDir("cfx-plugins-asset-home-");

  try {
    const globalRoot = join(home, ".muiltchat", "plugins");
    const evilDir = join(globalRoot, "x.evil-pack");
    mkdirSync(join(evilDir, "backdrops"), { recursive: true });
    writeFileSync(join(evilDir, "backdrops", "boom.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    writeFileSync(join(evilDir, "backdrops", "clean.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"><rect width="2" height="1" fill="#123456"/></svg>');
    writeFileSync(
      join(evilDir, "conflux-plugin.json"),
      JSON.stringify({
        id: "x.evil-pack",
        name: "E",
        version: "1.0.0",
        kind: "declarative",
        permissions: ["appearance:backdrops"],
        contributes: {
          backdrops: [
            { id: "boom", label: "炸弹", asset: "backdrops/boom.svg", kind: "image", mime: "image/svg+xml" },
            { id: "clean", label: "干净", asset: "backdrops/clean.svg", kind: "image", mime: "image/svg+xml" },
          ],
        },
      }),
      "utf8",
    );

    const inv = listPluginInventory(db, { homeDir: home });
    const evil = inv.plugins.find((p) => p.id === "x.evil-pack")!;
    assert.equal(evil.valid, false, "含脚本的 SVG 必须让插件清单判定无效");
    assert.ok(evil.issues.some((i) => i.code === "ASSET_UNSAFE"));
    assert.ok(evil.issues.some((i) => i.message.includes("SVG 背景包含脚本")));
    assert.equal(inv.backdrops.some((b) => b.plugin_id === "x.evil-pack"), false);
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});
