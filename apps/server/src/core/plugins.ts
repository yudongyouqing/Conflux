import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type {
  CreatePluginThemeRequest,
  PluginInventoryEntry,
  PluginInventoryResponse,
  PluginKind,
  PluginManifest,
  PluginScope,
  PluginThemeContribution,
  PluginThemePalette,
  PluginValidationIssue,
  ResolvedPluginTheme,
  TogglePluginRequest,
  UpdatePluginThemeRequest,
} from "@conflux/shared";
import type { DB } from "./db.js";
import { nowIso } from "./db.js";
import { publishLiveEvent } from "./event-bus.js";
import { logger } from "../log.js";
import { listProjects } from "./projects.js";

export interface PluginManagerOptions {
  /** Override user home directory (used by tests to avoid touching real ~). */
  homeDir?: string;
}

export const MANIFEST_FILE = "conflux-plugin.json";
export const DEFAULT_CSS_FILE = "styles.css";
export const MAX_CSS_BYTES = 128 * 1024;

const HEX_RE = /^#[0-9a-f]{6}$/i;
const THEME_COLOR_KEYS: Array<keyof PluginThemePalette> = [
  "ink",
  "paper",
  "surface",
  "line",
  "lineStrong",
  "accent",
  "accentDeep",
  "accentSoft",
];
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]*$/;
const THEME_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
/** Strips block comments first so tokens hidden inside comments cannot dodge the guards. */
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const CSS_IMPORT_RE = /@import\b/i;
const CSS_REMOTE_URL_RE = /url\(\s*['"]?\s*(?:(?:https?:)?\/\/)/i;

/** Theme resolution priority when the same plugin id ships in several scopes. */
const SCOPE_PRIORITY: Record<PluginScope, number> = { builtin: 0, global: 1, project: 2 };

type IssueCode = PluginValidationIssue["code"];

function issue(code: IssueCode, message: string): PluginValidationIssue {
  return { code, message };
}

function makeHttpErr(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function normKey(p: string): string {
  const resolved = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInside(child: string, parent: string): boolean {
  const c = normKey(child);
  const p = normKey(parent);
  return c === p || c.startsWith(p + sep);
}

/** Absolute-looking CSS paths (POSIX root or Windows drive) are never relative. */
function isAbsolutePathish(p: string): boolean {
  return p.startsWith("/") || p.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(p);
}

/** True when the relative path has no `..`, `.`, empty, or absolute segments. */
function isSafeRelativePath(p: string): boolean {
  if (!p || p.includes("\0") || isAbsolutePathish(p)) return false;
  const segments = p.split(/[\\/]+/);
  return segments.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function validThemeColors(value: unknown): PluginThemePalette | null {
  if (!value || typeof value !== "object") return null;
  const src = value as Record<string, unknown>;
  const out: Partial<Record<keyof PluginThemePalette, string>> = {};
  for (const key of THEME_COLOR_KEYS) {
    const v = src[key];
    if (typeof v !== "string" || !HEX_RE.test(v.trim())) return null;
    out[key] = v.trim().toLowerCase();
  }
  return out as PluginThemePalette;
}

// ---------------------------------------------------------------------------
// Static CSS safety guard: blocks @import and remote url(http/https/…) so
// mounted plugin CSS can never become a silent data-exfiltration channel.
// ---------------------------------------------------------------------------

export function sanitizePluginCss(css: string): { css: string | null; issues: PluginValidationIssue[] } {
  const issues: PluginValidationIssue[] = [];
  const stripped = css.replace(CSS_COMMENT_RE, " ");
  if (CSS_IMPORT_RE.test(stripped)) {
    issues.push(issue("CSS_UNSAFE", "样式表包含 @import 规则，已被安全拦截"));
  }
  if (CSS_REMOTE_URL_RE.test(stripped)) {
    issues.push(issue("CSS_UNSAFE", "样式表包含外部远程 url(http/https/…) 引用，已被安全拦截"));
  }
  return { css: issues.length === 0 ? css : null, issues };
}

// ---------------------------------------------------------------------------
// Built-in sample UI theme plugins (virtual: embedded manifests + CSS, never
// writable or deletable on disk).
// ---------------------------------------------------------------------------

interface BuiltinPluginDef {
  manifest: PluginManifest;
  css: string;
}

const BUILTIN_PLUGINS: BuiltinPluginDef[] = [
  {
    manifest: {
      id: "conflux.theme-tokyo-night",
      name: "Tokyo Night Storm",
      version: "1.0.0",
      description: "内置深色主题：东京夜色风暴蓝紫色谱，附带滚动条与选中态润色样式。",
      author: "Conflux",
      kind: "declarative",
      contributes: {
        themes: [
          {
            id: "tokyo-night-storm",
            label: "Tokyo Night Storm",
            appearance: "dark",
            colors: {
              ink: "#a9b1d6",
              paper: "#24283b",
              surface: "#2f334d",
              line: "#3b4261",
              lineStrong: "#565f89",
              accent: "#7aa2f7",
              accentDeep: "#5d7fd6",
              accentSoft: "#2b3a5e",
            },
            cssFile: "styles.css",
          },
        ],
      },
    },
    css: [
      "/* Tokyo Night Storm — subtle scrollbar & selection polish */",
      "::selection { background: #7aa2f7; color: #1a1b26; }",
      "::-webkit-scrollbar { width: 10px; height: 10px; }",
      "::-webkit-scrollbar-thumb { background: #3b4261; border-radius: 6px; }",
      "::-webkit-scrollbar-thumb:hover { background: #565f89; }",
      "::-webkit-scrollbar-track { background: transparent; }",
      "::-webkit-scrollbar-corner { background: transparent; }",
      "",
    ].join("\n"),
  },
  {
    manifest: {
      id: "conflux.theme-rose-pine-dawn",
      name: "Rosé Pine Dawn",
      version: "1.0.0",
      description: "内置浅色主题：玫瑰松林晨光暖色谱，附带滚动条与选中态润色样式。",
      author: "Conflux",
      kind: "declarative",
      contributes: {
        themes: [
          {
            id: "rose-pine-dawn",
            label: "Rosé Pine Dawn",
            appearance: "light",
            colors: {
              ink: "#575279",
              paper: "#faf4ed",
              surface: "#fffaf3",
              line: "#e3d9d0",
              lineStrong: "#c3b7bf",
              accent: "#907aa9",
              accentDeep: "#735f96",
              accentSoft: "#ece3f5",
            },
            cssFile: "styles.css",
          },
        ],
      },
    },
    css: [
      "/* Rosé Pine Dawn — subtle scrollbar & selection polish */",
      "::selection { background: #907aa9; color: #faf4ed; }",
      "::-webkit-scrollbar { width: 10px; height: 10px; }",
      "::-webkit-scrollbar-thumb { background: #e3d9d0; border-radius: 6px; }",
      "::-webkit-scrollbar-thumb:hover { background: #c3b7bf; }",
      "::-webkit-scrollbar-track { background: transparent; }",
      "::-webkit-scrollbar-corner { background: transparent; }",
      "",
    ].join("\n"),
  },
];

// ---------------------------------------------------------------------------
// Manifest validation
// ---------------------------------------------------------------------------

export interface ValidatedManifest {
  manifest: PluginManifest | null;
  issues: PluginValidationIssue[];
}

/** Parse + strictly validate a conflux-plugin.json document (non-fatal). */
export function validatePluginManifest(raw: string): ValidatedManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      manifest: null,
      issues: [issue("MANIFEST_PARSE", `conflux-plugin.json 不是合法 JSON：${(err as Error).message}`)],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { manifest: null, issues: [issue("MANIFEST_INVALID", "manifest 根节点必须是对象")] };
  }
  const src = parsed as Record<string, unknown>;
  const issues: PluginValidationIssue[] = [];

  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!PLUGIN_ID_RE.test(id)) {
    issues.push(
      issue("MANIFEST_INVALID", `id 必须是小写 kebab/dot 标识符，收到：${JSON.stringify(src.id ?? null)}`),
    );
  }
  const name = typeof src.name === "string" ? src.name.trim() : "";
  if (!name) issues.push(issue("MANIFEST_INVALID", "name 不能为空"));
  const version = typeof src.version === "string" ? src.version.trim() : "";
  if (!version) issues.push(issue("MANIFEST_INVALID", "version 不能为空"));
  if (src.kind !== "declarative" && src.kind !== "executable") {
    issues.push(
      issue("MANIFEST_INVALID", `kind 必须是 declarative 或 executable，收到：${JSON.stringify(src.kind ?? null)}`),
    );
  }
  // `main` is metadata-only in this phase: typed check, never executed.
  if (src.main !== undefined && typeof src.main !== "string") {
    issues.push(issue("MANIFEST_INVALID", "main 必须是字符串（仅元数据校验，当前阶段不会执行）"));
  }

  const themes: PluginThemeContribution[] = [];
  const contributes = src.contributes;
  if (contributes !== undefined) {
    if (!contributes || typeof contributes !== "object" || Array.isArray(contributes)) {
      issues.push(issue("MANIFEST_INVALID", "contributes 必须是对象"));
    } else {
      const rawThemes = (contributes as Record<string, unknown>).themes;
      if (rawThemes !== undefined) {
        if (!Array.isArray(rawThemes)) {
          issues.push(issue("MANIFEST_INVALID", "contributes.themes 必须是数组"));
        } else {
          rawThemes.forEach((t, idx) => {
            const guard = validateThemeContribution(t);
            if (!guard.theme) {
              if (guard.issue) issues.push(guard.issue);
              return;
            }
            if (themes.some((existing) => existing.id === guard.theme!.id)) {
              issues.push(issue("THEME_INVALID", `第 ${idx + 1} 个主题 id 重复：${guard.theme!.id}`));
              return;
            }
            themes.push(guard.theme);
          });
        }
      }
    }
  }

  if (issues.some((i) => i.code === "MANIFEST_INVALID" || i.code === "MANIFEST_PARSE")) {
    return { manifest: null, issues };
  }

  const kind: PluginKind = src.kind === "executable" ? "executable" : "declarative";
  const manifest: PluginManifest = {
    id,
    name,
    version,
    ...(typeof src.description === "string" && src.description.trim()
      ? { description: src.description.trim() }
      : {}),
    ...(typeof src.author === "string" && src.author.trim() ? { author: src.author.trim() } : {}),
    kind,
    ...(typeof src.main === "string" && src.main.trim() ? { main: src.main.trim() } : {}),
    ...(themes.length > 0 ? { contributes: { themes } } : {}),
  };
  return { manifest, issues };
}

/** Validate one contributes.themes entry; a failed entry is skipped (non-fatal). */
function validateThemeContribution(
  value: unknown,
): { theme: PluginThemeContribution | null; issue: PluginValidationIssue | null } {
  const bad = (message: string) => ({ theme: null, issue: issue("THEME_INVALID", message) });
  if (!value || typeof value !== "object") return bad("主题贡献必须是对象");
  const src = value as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!THEME_ID_RE.test(id)) {
    return bad(`主题 id 非法：${JSON.stringify(src.id ?? null)}`);
  }
  const label = typeof src.label === "string" ? src.label.trim() : "";
  if (!label) return bad(`主题 ${id} 缺少 label`);
  if (src.appearance !== "dark" && src.appearance !== "light") {
    return bad(`主题 ${id} 的 appearance 必须是 dark 或 light`);
  }
  const colors = validThemeColors(src.colors);
  if (!colors) return bad(`主题 ${id} 的 colors 必须是 8 个 #rrggbb 色值`);
  if (src.cssFile !== undefined) {
    if (typeof src.cssFile !== "string" || !isSafeRelativePath(src.cssFile.trim())) {
      return bad(`主题 ${id} 的 cssFile 必须是插件目录内的安全相对路径`);
    }
  }
  return {
    theme: {
      id,
      label,
      appearance: src.appearance,
      colors,
      ...(typeof src.cssFile === "string" && src.cssFile.trim() ? { cssFile: src.cssFile.trim() } : {}),
    },
    issue: null,
  };
}

// ---------------------------------------------------------------------------
// Path confinement for plugin assets
// ---------------------------------------------------------------------------

function realPathOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Resolve a relative CSS file strictly inside the plugin directory. Rejects
 * `..` traversal, absolute paths, symlink escapes, and oversized payloads.
 */
function resolveConfinedCssFile(
  pluginDir: string,
  cssFile: string,
): { path: string | null; issues: PluginValidationIssue[] } {
  if (!isSafeRelativePath(cssFile)) {
    return {
      path: null,
      issues: [issue("CSS_FILE_INVALID", `cssFile 必须是插件目录内的安全相对路径，收到：${JSON.stringify(cssFile)}`)],
    };
  }
  const pluginReal = realPathOrNull(pluginDir);
  if (!pluginReal) {
    return { path: null, issues: [issue("CSS_FILE_INVALID", "插件目录不存在")] };
  }
  const resolved = resolve(pluginDir, cssFile);
  if (!isPathInside(resolved, pluginDir)) {
    return { path: null, issues: [issue("CSS_FILE_INVALID", `cssFile 解析后越出插件目录：${cssFile}`)] };
  }
  const fileReal = realPathOrNull(resolved);
  if (!fileReal) {
    return { path: null, issues: [issue("CSS_FILE_INVALID", `cssFile 不存在：${cssFile}`)] };
  }
  // Symlinks must not escape: the real file has to live inside the real plugin dir.
  if (!isPathInside(fileReal, pluginReal)) {
    return { path: null, issues: [issue("CSS_FILE_INVALID", `cssFile 符号链接越出插件目录：${cssFile}`)] };
  }
  const st = statSync(fileReal);
  if (!st.isFile()) {
    return { path: null, issues: [issue("CSS_FILE_INVALID", `cssFile 不是普通文件：${cssFile}`)] };
  }
  if (st.size > MAX_CSS_BYTES) {
    return { path: null, issues: [issue("CSS_TOO_LARGE", `cssFile 超过 128 KB 上限（${st.size} 字节）`)] };
  }
  return { path: fileReal, issues: [] };
}

function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    rmSync(file, { force: true });
    renameSync(tmp, file);
  }
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

interface LoadedPlugin {
  entry: PluginInventoryEntry;
  manifest: PluginManifest | null;
  /** themeId -> sanitized CSS payload and its guard issues. */
  cssByTheme: Map<string, { css: string | null; issues: PluginValidationIssue[] }>;
}

function globalPluginsRoot(opts: PluginManagerOptions): string {
  const home = resolve(opts.homeDir ?? homedir());
  return join(home, ".muiltchat", "plugins");
}

function loadEnabledStates(db: DB): Map<string, boolean> {
  const rows = db.prepare(`SELECT plugin_id, enabled FROM plugin_states`).all() as Array<{
    plugin_id: string;
    enabled: number;
  }>;
  return new Map(rows.map((r) => [r.plugin_id, r.enabled === 1]));
}

function scanBuiltin(enabledStates: Map<string, boolean>): LoadedPlugin[] {
  return BUILTIN_PLUGINS.map((def) => {
    const guard = sanitizePluginCss(def.css);
    const cssByTheme = new Map<string, { css: string | null; issues: PluginValidationIssue[] }>();
    for (const theme of def.manifest.contributes?.themes ?? []) {
      cssByTheme.set(theme.id, guard.css !== null ? { css: guard.css, issues: [] } : { css: null, issues: guard.issues });
    }
    return {
      entry: {
        id: def.manifest.id,
        name: def.manifest.name,
        version: def.manifest.version,
        description: def.manifest.description ?? null,
        author: def.manifest.author ?? null,
        kind: def.manifest.kind,
        scope: "builtin",
        project_id: null,
        project_name: null,
        dir: "",
        manifest_path: "",
        main: def.manifest.main ?? null,
        enabled: enabledStates.get(def.manifest.id) ?? true,
        valid: true,
        issues: [],
        theme_count: def.manifest.contributes?.themes?.length ?? 0,
        writable: false,
      } satisfies PluginInventoryEntry,
      manifest: def.manifest,
      cssByTheme,
    };
  });
}

function scanDirectory(
  rootDir: string,
  scope: PluginScope,
  projectId: number | null,
  projectName: string | null,
  enabledStates: Map<string, boolean>,
): LoadedPlugin[] {
  if (!existsSync(rootDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(rootDir);
  } catch (err) {
    logger.debug({ err, rootDir }, "plugin scan failed to read directory");
    return [];
  }

  const out: LoadedPlugin[] = [];
  for (const entryName of entries) {
    if (entryName.startsWith(".")) continue;
    const fullDir = join(rootDir, entryName);
    let lst;
    try {
      lst = lstatSync(fullDir);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      // Followed symlinks must still resolve inside the scanned root.
      const real = realPathOrNull(fullDir);
      if (!real || !isPathInside(real, rootDir)) {
        logger.warn({ fullDir }, "skipping plugin symlink escaping plugins root");
        continue;
      }
    } else if (!lst.isDirectory()) {
      continue;
    }

    const manifestPath = join(fullDir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) continue;

    try {
      const raw = readFileSync(manifestPath, "utf8");
      const { manifest, issues } = validatePluginManifest(raw);
      const id = manifest?.id ?? entryName;
      const cssByTheme = new Map<string, { css: string | null; issues: PluginValidationIssue[] }>();
      for (const theme of manifest?.contributes?.themes ?? []) {
        if (!theme.cssFile) {
          cssByTheme.set(theme.id, { css: null, issues: [] });
          continue;
        }
        const confined = resolveConfinedCssFile(fullDir, theme.cssFile);
        if (!confined.path) {
          cssByTheme.set(theme.id, { css: null, issues: confined.issues });
          issues.push(...confined.issues);
          continue;
        }
        const guard = sanitizePluginCss(readFileSync(confined.path, "utf8"));
        cssByTheme.set(theme.id, { css: guard.css, issues: guard.issues });
        issues.push(...guard.issues);
      }
      out.push({
        entry: {
          id,
          name: manifest?.name ?? entryName,
          version: manifest?.version ?? "0.0.0",
          description: manifest?.description ?? null,
          author: manifest?.author ?? null,
          kind: manifest?.kind ?? "declarative",
          scope,
          project_id: projectId,
          project_name: projectName,
          dir: fullDir,
          manifest_path: manifestPath,
          main: manifest?.main ?? null,
          enabled: enabledStates.get(id) ?? true,
          valid: manifest !== null && issues.length === 0,
          issues,
          theme_count: manifest?.contributes?.themes?.length ?? 0,
          writable: manifest !== null && scope !== "builtin",
        },
        manifest,
        cssByTheme,
      });
    } catch (err) {
      logger.debug({ err, manifestPath }, "plugin directory skipped after read failure");
    }
  }
  return out;
}

function scanPlugins(db: DB, opts: PluginManagerOptions = {}): LoadedPlugin[] {
  const enabledStates = loadEnabledStates(db);
  const loaded: LoadedPlugin[] = [
    ...scanBuiltin(enabledStates),
    ...scanDirectory(globalPluginsRoot(opts), "global", null, null, enabledStates),
  ];

  const seenRoots = new Set<string>();
  for (const proj of listProjects(db)) {
    if (!proj.root_path || !existsSync(proj.root_path)) continue;
    const root = resolve(proj.root_path);
    const key = normKey(root);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    loaded.push(
      ...scanDirectory(join(root, ".conflux", "plugins"), "project", proj.id, proj.name, enabledStates),
    );
  }
  return loaded;
}

function resolveThemes(loaded: LoadedPlugin[]): ResolvedPluginTheme[] {
  const byThemeId = new Map<string, ResolvedPluginTheme>();
  const ordered = [...loaded].sort(
    (a, b) => SCOPE_PRIORITY[a.entry.scope] - SCOPE_PRIORITY[b.entry.scope],
  );
  for (const plugin of ordered) {
    if (!plugin.entry.enabled || !plugin.entry.valid || !plugin.manifest) continue;
    for (const theme of plugin.manifest.contributes?.themes ?? []) {
      const css = plugin.cssByTheme.get(theme.id) ?? { css: null, issues: [] };
      byThemeId.set(`${plugin.entry.id}:${theme.id}`, {
        id: `${plugin.entry.id}:${theme.id}`,
        theme_id: theme.id,
        plugin_id: plugin.entry.id,
        plugin_scope: plugin.entry.scope,
        label: theme.label,
        appearance: theme.appearance,
        colors: theme.colors,
        css: css.css,
        css_issues: css.issues,
      });
    }
  }
  return [...byThemeId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Scan all plugin scopes and return the full inventory plus resolved themes. */
export function listPluginInventory(
  db: DB,
  opts: PluginManagerOptions = {},
): PluginInventoryResponse {
  const loaded = scanPlugins(db, opts);
  return {
    plugins: loaded
      .map((p) => p.entry)
      .sort((a, b) => a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id)),
    themes: resolveThemes(loaded),
    scanned_at: nowIso(),
  };
}

function findLoadedPlugin(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions = {},
): LoadedPlugin | null {
  const matches = scanPlugins(db, opts).filter((p) => p.entry.id === pluginId);
  if (matches.length === 0) return null;
  // Same id shipped in several scopes: the most specific scope wins.
  return matches.sort((a, b) => SCOPE_PRIORITY[b.entry.scope] - SCOPE_PRIORITY[a.entry.scope])[0];
}

// ---------------------------------------------------------------------------
// Lifecycle: enable/disable, create, update, delete
// ---------------------------------------------------------------------------

export function togglePluginEnabled(
  db: DB,
  pluginId: string,
  req: TogglePluginRequest,
  opts: PluginManagerOptions = {},
): { plugin: PluginInventoryEntry } {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  const found = findLoadedPlugin(db, pluginId, opts);
  if (!found) throw makeHttpErr(404, `plugin not found: ${pluginId}`);
  const enabled = Boolean(req?.enabled);
  db.prepare(
    `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(plugin_id) DO UPDATE SET
       enabled = excluded.enabled,
       scope = excluded.scope,
       project_id = excluded.project_id,
       updated_at = excluded.updated_at`,
  ).run(pluginId, found.entry.scope, found.entry.project_id, enabled ? 1 : 0, nowIso());
  publishLiveEvent({
    type: "plugin.updated",
    payload: { plugin_id: pluginId, action: "toggled", enabled },
  });
  const refreshed = findLoadedPlugin(db, pluginId, opts);
  return { plugin: refreshed?.entry ?? { ...found.entry, enabled } };
}

export function createThemePlugin(
  db: DB,
  req: CreatePluginThemeRequest,
  opts: PluginManagerOptions = {},
): { plugin: PluginInventoryEntry; theme: ResolvedPluginTheme } {
  const body = req ?? ({} as CreatePluginThemeRequest);
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!PLUGIN_ID_RE.test(id)) {
    throw makeHttpErr(400, `插件 id 必须是小写 kebab/dot 标识符，收到：${JSON.stringify(body.id ?? null)}`);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) throw makeHttpErr(400, "插件名称 name 不能为空");
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!label) throw makeHttpErr(400, "主题显示名 label 不能为空");
  if (body.appearance !== "dark" && body.appearance !== "light") {
    throw makeHttpErr(400, "appearance 必须是 dark 或 light");
  }
  const colors = validThemeColors(body.colors);
  if (!colors) throw makeHttpErr(400, "colors 必须是完整的 8 个 #rrggbb 色值");

  let css: string;
  if (body.css !== undefined && body.css !== null) {
    if (typeof body.css !== "string") throw makeHttpErr(400, "css 必须是字符串");
    const guard = sanitizePluginCss(body.css);
    if (guard.css === null) {
      throw makeHttpErr(
        400,
        `自定义 CSS 未通过安全校验：${guard.issues.map((i) => i.message).join("；")}`,
      );
    }
    css = body.css;
  } else {
    css = `/* ${label} — 自定义样式（禁止 @import 与远程 url） */\n`;
  }

  const root = globalPluginsRoot(opts);
  const targetDir = join(root, id);
  if (
    existsSync(targetDir) ||
    BUILTIN_PLUGINS.some((b) => b.manifest.id === id) ||
    findLoadedPlugin(db, id, opts)
  ) {
    throw makeHttpErr(409, `插件 id 已存在：${id}`);
  }

  const manifest: PluginManifest = {
    id,
    name,
    version: "0.1.0",
    description: `用户创建的 UI 主题插件：${label}`,
    author: "Conflux 用户",
    kind: "declarative",
    contributes: {
      themes: [{ id, label, appearance: body.appearance, colors, cssFile: DEFAULT_CSS_FILE }],
    },
  };
  mkdirSync(targetDir, { recursive: true });
  writeFileAtomic(join(targetDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileAtomic(join(targetDir, DEFAULT_CSS_FILE), css);
  publishLiveEvent({ type: "plugin.updated", payload: { plugin_id: id, action: "created" } });

  const created = findLoadedPlugin(db, id, opts);
  if (!created) throw makeHttpErr(500, "创建后未能重新发现插件");
  const theme = resolveThemes([created])[0];
  if (!theme) throw makeHttpErr(500, "创建后未能解析主题");
  return { plugin: created.entry, theme };
}

export function updatePluginTheme(
  db: DB,
  pluginId: string,
  req: UpdatePluginThemeRequest,
  opts: PluginManagerOptions = {},
): { theme: ResolvedPluginTheme } {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  const body = req ?? ({} as UpdatePluginThemeRequest);
  const themeId = typeof body.themeId === "string" ? body.themeId.trim() : "";
  if (!themeId) throw makeHttpErr(400, "themeId is required");

  const found = findLoadedPlugin(db, pluginId, opts);
  if (!found) throw makeHttpErr(404, `plugin not found: ${pluginId}`);
  if (found.entry.scope === "builtin") {
    throw makeHttpErr(403, "内置插件不可编辑");
  }
  if (!found.manifest) throw makeHttpErr(400, "插件 manifest 无效，无法编辑");
  const themes = found.manifest.contributes?.themes ?? [];
  const themeIndex = themes.findIndex((t) => t.id === themeId);
  if (themeIndex < 0) throw makeHttpErr(404, `theme not found: ${themeId}`);

  const nextThemes = themes.map((t) => ({ ...t }));
  const target = nextThemes[themeIndex];

  if (body.label !== undefined) {
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) throw makeHttpErr(400, "label 不能为空");
    target.label = label;
  }
  if (body.appearance !== undefined) {
    if (body.appearance !== "dark" && body.appearance !== "light") {
      throw makeHttpErr(400, "appearance 必须是 dark 或 light");
    }
    target.appearance = body.appearance;
  }
  if (body.colors !== undefined) {
    const colors = validThemeColors(body.colors);
    if (!colors) throw makeHttpErr(400, "colors 必须是完整的 8 个 #rrggbb 色值");
    target.colors = colors;
  }

  let cssPayload: string | null = null;
  if (body.css !== undefined && body.css !== null) {
    if (typeof body.css !== "string") throw makeHttpErr(400, "css 必须是字符串");
    const guard = sanitizePluginCss(body.css);
    if (guard.css === null) {
      throw makeHttpErr(
        400,
        `自定义 CSS 未通过安全校验：${guard.issues.map((i) => i.message).join("；")}`,
      );
    }
    if (Buffer.byteLength(body.css, "utf8") > MAX_CSS_BYTES) {
      throw makeHttpErr(400, "自定义 CSS 超过 128 KB 上限");
    }
    cssPayload = body.css;
    if (!target.cssFile) target.cssFile = DEFAULT_CSS_FILE;
  }

  const nextManifest: PluginManifest = {
    ...found.manifest,
    contributes: { ...(found.manifest.contributes ?? {}), themes: nextThemes },
  };
  writeFileAtomic(found.entry.manifest_path, `${JSON.stringify(nextManifest, null, 2)}\n`);
  if (cssPayload !== null && target.cssFile) {
    if (!isSafeRelativePath(target.cssFile)) {
      throw makeHttpErr(400, `cssFile 非法：${target.cssFile}`);
    }
    const cssPath = resolve(found.entry.dir, target.cssFile);
    if (!isPathInside(cssPath, found.entry.dir)) {
      throw makeHttpErr(400, `cssFile 解析后越出插件目录：${target.cssFile}`);
    }
    writeFileAtomic(cssPath, cssPayload);
  }
  publishLiveEvent({
    type: "plugin.updated",
    payload: { plugin_id: pluginId, action: "theme_updated", theme_id: themeId },
  });

  const refreshed = findLoadedPlugin(db, pluginId, opts);
  const theme = refreshed ? resolveThemes([refreshed]).find((t) => t.theme_id === themeId) : null;
  if (!theme) throw makeHttpErr(500, "更新后未能重新解析主题");
  return { theme };
}

export function deletePlugin(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions = {},
): { deleted: string } {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  const found = findLoadedPlugin(db, pluginId, opts);
  if (!found) throw makeHttpErr(404, `plugin not found: ${pluginId}`);
  if (found.entry.scope === "builtin") {
    throw makeHttpErr(403, "内置插件不可删除");
  }
  if (found.entry.scope === "project") {
    throw makeHttpErr(400, "项目级插件请在仓库的 .conflux/plugins 目录中手动管理");
  }

  const root = globalPluginsRoot(opts);
  const rootReal = realPathOrNull(root);
  const dirReal = realPathOrNull(found.entry.dir);
  if (
    !rootReal ||
    !dirReal ||
    !isPathInside(dirReal, rootReal) ||
    normKey(dirReal) === normKey(rootReal)
  ) {
    throw makeHttpErr(403, "插件目录越出全局插件根目录，拒绝删除");
  }
  if (!existsSync(join(found.entry.dir, MANIFEST_FILE))) {
    throw makeHttpErr(400, "目标目录缺少 conflux-plugin.json，拒绝删除");
  }

  rmSync(found.entry.dir, { recursive: true, force: true });
  db.prepare(`DELETE FROM plugin_states WHERE plugin_id = ?`).run(pluginId);
  publishLiveEvent({ type: "plugin.updated", payload: { plugin_id: pluginId, action: "deleted" } });
  return { deleted: found.entry.dir };
}
