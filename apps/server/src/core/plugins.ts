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
import { dirname, join, resolve, sep } from "node:path";
import type {
  CreatePluginThemeRequest,
  PluginCategory,
  PluginCommandContribution,
  PluginCommandInfo,
  PluginHookEvent,
  PluginHooksContribution,
  PluginInventoryEntry,
  PluginInventoryResponse,
  PluginKind,
  PluginManifest,
  PluginScope,
  PluginScopeSelection,
  PluginSettingDefinition,
  PluginThemeContribution,
  PluginThemePalette,
  PluginToolContribution,
  PluginValidationIssue,
  PluginViewContribution,
  PluginViewInfo,
  ResolvedPluginTheme,
  TogglePluginRequest,
  TrustPluginRequest,
  UpdatePluginThemeRequest,
} from "@conflux/shared";
import { PLUGIN_HOOK_EVENT_ALLOWLIST } from "@conflux/shared";
import type { DB } from "./db.js";
import { nowIso } from "./db.js";
import { publishLiveEvent } from "./event-bus.js";
import { logger } from "../log.js";
import { listProjects } from "./projects.js";
import { isSafeManifestDefaultNetworkUrl } from "./plugin-secrets.js";

export interface PluginManagerOptions {
  /** Override user home directory (used by tests to avoid touching real ~). */
  homeDir?: string;
}

export const MANIFEST_FILE = "conflux-plugin.json";
export const DEFAULT_CSS_FILE = "styles.css";
export const MAX_CSS_BYTES = 128 * 1024;
/** Hard ceiling for one web-component ESM asset served over HTTP. */
export const MAX_VIEW_ASSET_BYTES = 256 * 1024;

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
/** Decodes CSS backslash escapes (\69 mport, \75 rl, etc.) before static checks. */
const CSS_ESCAPE_RE = /\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\n\r\f0-9a-fA-F])/g;
const CSS_IMPORT_RE = /@import\b/i;
const CSS_REMOTE_URL_RE = /url\(\s*['"]?\s*(?:(?:https?:)?\/\/)/i;
const CSS_REMOTE_IMAGE_SET_RE = /image-set\(\s*[^)]*['"]\s*(?:(?:https?:)?\/\/)/i;

function decodeCssEscapes(css: string): string {
  return css.replace(CSS_ESCAPE_RE, (_match, hex: string | undefined, ch: string | undefined) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return "";
        }
      }
      return "";
    }
    return ch ?? "";
  });
}

/** Theme resolution priority when the same plugin id ships in several scopes. */
const SCOPE_PRIORITY: Record<PluginScope, number> = { builtin: 0, global: 1, project: 2 };

type IssueCode = PluginValidationIssue["code"];

function issue(code: IssueCode, message: string): PluginValidationIssue {
  return { code, message };
}

function makeHttpErr(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

/** Win32-lowercasing path normalizer shared by the plugin and skill confinement math. */
export function normKey(p: string): string {
  const resolved = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(child: string, parent: string): boolean {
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
  const stripped = decodeCssEscapes(css.replace(CSS_COMMENT_RE, " "));
  if (CSS_IMPORT_RE.test(stripped)) {
    issues.push(issue("CSS_UNSAFE", "样式表包含 @import 规则，已被安全拦截"));
  }
  if (CSS_REMOTE_URL_RE.test(stripped) || CSS_REMOTE_IMAGE_SET_RE.test(stripped)) {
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
      category: "theme",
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
      category: "theme",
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

/** Marketplace categories a manifest may explicitly declare. */
export const PLUGIN_CATEGORIES: readonly PluginCategory[] = [
  "theme",
  "tool",
  "view",
  "automation",
  "general",
];

/**
 * Infer a marketplace category from a manifest's contributions. Tool-providing
 * integrations (tools/settings, e.g. the github plugin) win over everything;
 * then hook-only automations, view/command surfaces, and themes. A manifest
 * with no contributions lands in "general".
 */
export function inferPluginCategory(manifest: PluginManifest | null): PluginCategory {
  const contributes = manifest?.contributes;
  if (!contributes) return "general";
  if ((contributes.tools?.length ?? 0) > 0 || (contributes.settings?.length ?? 0) > 0) {
    return "tool";
  }
  if (contributes.hooks && contributes.hooks.events.length > 0) return "automation";
  if ((contributes.views?.length ?? 0) > 0 || (contributes.commands?.length ?? 0) > 0) {
    return "view";
  }
  if ((contributes.themes?.length ?? 0) > 0) return "theme";
  return "general";
}

/** Explicit manifest category, or the contribution-inferred fallback. */
export function resolvePluginCategory(manifest: PluginManifest | null): PluginCategory {
  return manifest?.category ?? inferPluginCategory(manifest);
}

export interface ValidatedManifest {
  manifest: PluginManifest | null;
  issues: PluginValidationIssue[];
}

/** Validate one contributes.settings entry; failed entries make the manifest invalid. */
function validateSettingContribution(
  value: unknown,
): { setting: PluginSettingDefinition | null; message: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { setting: null, message: "设置项必须是对象" };
  }
  const src = value as Record<string, unknown>;
  const key = typeof src.key === "string" ? src.key.trim() : "";
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key)) {
    return { setting: null, message: `设置 key 非法：${JSON.stringify(src.key ?? null)}` };
  }
  const type = src.type;
  if (type !== "string" && type !== "number" && type !== "boolean" && type !== "secret") {
    return { setting: null, message: `设置 ${key} 的 type 必须是 string/number/boolean/secret` };
  }
  if (src.envFallback !== undefined && (typeof src.envFallback !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(src.envFallback))) {
    return { setting: null, message: `设置 ${key} 的 envFallback 必须是大写下划线环境变量名` };
  }
  if (src.extendsNetworkPermission !== undefined && typeof src.extendsNetworkPermission !== "boolean") {
    return { setting: null, message: `设置 ${key} 的 extendsNetworkPermission 必须是布尔值` };
  }
  if (src.extendsNetworkPermission === true && type === "secret") {
    return { setting: null, message: `设置 ${key} 不能对 secret 类型声明 extendsNetworkPermission（密钥不是 URL 前缀）` };
  }
  if (src.extendsNetworkPermission === true && type !== "string") {
    return { setting: null, message: `设置 ${key} 声明 extendsNetworkPermission 时 type 必须是 string` };
  }
  if (src.default !== undefined && type !== "secret") {
    const defaultType = Array.isArray(src.default) ? "array" : typeof src.default;
    if (defaultType !== "object" && defaultType !== type) {
      return { setting: null, message: `设置 ${key} 的 default 类型必须与 type 一致` };
    }
    if (
      src.extendsNetworkPermission === true &&
      (typeof src.default !== "string" || !isSafeManifestDefaultNetworkUrl(src.default))
    ) {
      return {
        setting: null,
        message: `设置 ${key} 声明了 extendsNetworkPermission，其 manifest default 必须是公网 https:// URL`,
      };
    }
  }
  return {
    setting: {
      key,
      type,
      ...(typeof src.label === "string" && src.label.trim() ? { label: src.label.trim() } : {}),
      ...(typeof src.description === "string" && src.description.trim()
        ? { description: src.description.trim() }
        : {}),
      ...(src.required === true ? { required: true } : {}),
      ...(src.default !== undefined ? { default: src.default } : {}),
      ...(typeof src.envFallback === "string" && src.envFallback ? { envFallback: src.envFallback } : {}),
      ...(src.extendsNetworkPermission === true ? { extendsNetworkPermission: true } : {}),
    },
    message: null,
  };
}

/** Dotted tool name accepted by the ToolRegistry (mirrors its namespace rule). */
const TOOL_CONTRIB_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9][a-zA-Z0-9_-]*)+$/;

function validateToolContribution(
  value: unknown,
): { tool: PluginToolContribution | null; message: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { tool: null, message: "工具贡献必须是对象" };
  }
  const src = value as Record<string, unknown>;
  const name = typeof src.name === "string" ? src.name.trim() : "";
  if (!name || name.length > 128 || !TOOL_CONTRIB_NAME_RE.test(name) || name.includes("__")) {
    return { tool: null, message: `工具名必须是带命名空间的点分标识符（不允许 “__”）：${JSON.stringify(src.name ?? null)}` };
  }
  const title = typeof src.title === "string" ? src.title.trim() : "";
  if (!title) return { tool: null, message: `工具 ${name} 缺少 title` };
  const description = typeof src.description === "string" ? src.description.trim() : "";
  if (!description) return { tool: null, message: `工具 ${name} 缺少 description` };
  if (src.riskLevel !== "read" && src.riskLevel !== "write" && src.riskLevel !== "destructive") {
    return { tool: null, message: `工具 ${name} 的 riskLevel 必须是 read/write/destructive` };
  }
  const inputSchema = src.inputSchema;
  if (
    !inputSchema ||
    typeof inputSchema !== "object" ||
    Array.isArray(inputSchema)
  ) {
    return { tool: null, message: `工具 ${name} 的 inputSchema 必须是 JSON Schema 对象` };
  }
  if (src.exposeToMcp !== undefined && typeof src.exposeToMcp !== "boolean") {
    return { tool: null, message: `工具 ${name} 的 exposeToMcp 必须是布尔值` };
  }
  if (src.timeoutMs !== undefined && (typeof src.timeoutMs !== "number" || !Number.isFinite(src.timeoutMs) || src.timeoutMs < 100)) {
    return { tool: null, message: `工具 ${name} 的 timeoutMs 必须是不小于 100 的数字` };
  }
  return {
    tool: {
      name,
      title,
      description,
      riskLevel: src.riskLevel,
      ...(src.exposeToMcp !== undefined ? { exposeToMcp: src.exposeToMcp } : {}),
      inputSchema: inputSchema as Record<string, unknown>,
      ...(src.timeoutMs !== undefined ? { timeoutMs: src.timeoutMs } : {}),
    },
    message: null,
  };
}

/** Slash/palette command name (no leading slash, no dots). */
const COMMAND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/** Custom element tag must be lowercase with at least one inner hyphen. */
const VIEW_TAG_NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;

function validateCommandContribution(
  value: unknown,
): { command: PluginCommandContribution | null; message: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { command: null, message: "命令贡献必须是对象" };
  }
  const src = value as Record<string, unknown>;
  const name = typeof src.name === "string" ? src.name.trim().replace(/^\/+/, "") : "";
  if (!COMMAND_NAME_RE.test(name)) {
    return { command: null, message: `命令名非法（字母开头，可含数字/下划线/连字符）：${JSON.stringify(src.name ?? null)}` };
  }
  const title = typeof src.title === "string" ? src.title.trim() : "";
  if (!title) return { command: null, message: `命令 ${name} 缺少 title` };
  if (src.slashCommand !== undefined && typeof src.slashCommand !== "boolean") {
    return { command: null, message: `命令 ${name} 的 slashCommand 必须是布尔值` };
  }
  if (src.toolName !== undefined && (typeof src.toolName !== "string" || !TOOL_CONTRIB_NAME_RE.test(src.toolName.trim()))) {
    return { command: null, message: `命令 ${name} 的 toolName 必须是带命名空间的点分工具名` };
  }
  return {
    command: {
      name,
      title,
      ...(typeof src.description === "string" && src.description.trim()
        ? { description: src.description.trim() }
        : {}),
      ...(typeof src.argumentHint === "string" && src.argumentHint.trim()
        ? { argumentHint: src.argumentHint.trim() }
        : {}),
      ...(src.slashCommand !== undefined ? { slashCommand: src.slashCommand } : {}),
      ...(typeof src.toolName === "string" && src.toolName.trim()
        ? { toolName: src.toolName.trim() }
        : {}),
    },
    message: null,
  };
}

function validateViewContribution(
  value: unknown,
): { view: PluginViewContribution | null; message: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { view: null, message: "视图贡献必须是对象" };
  }
  const src = value as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!THEME_ID_RE.test(id)) {
    return { view: null, message: `视图 id 非法：${JSON.stringify(src.id ?? null)}` };
  }
  const title = typeof src.title === "string" ? src.title.trim() : "";
  if (!title) return { view: null, message: `视图 ${id} 缺少 title` };
  if (src.location !== "right-inspector" && src.location !== "plugins-panel") {
    return { view: null, message: `视图 ${id} 的 location 必须是 right-inspector 或 plugins-panel` };
  }
  if (src.renderer !== "declarative" && src.renderer !== "web-component") {
    return { view: null, message: `视图 ${id} 的 renderer 必须是 declarative 或 web-component` };
  }
  if (src.uiFile !== undefined && (typeof src.uiFile !== "string" || !isSafeRelativePath(src.uiFile.trim()))) {
    return { view: null, message: `视图 ${id} 的 uiFile 必须是插件目录内的安全相对路径` };
  }
  if (src.tagName !== undefined && (typeof src.tagName !== "string" || !VIEW_TAG_NAME_RE.test(src.tagName.trim()))) {
    return { view: null, message: `视图 ${id} 的 tagName 必须是含连字符的小写自定义元素名` };
  }
  if (src.renderer === "web-component" && (typeof src.uiFile !== "string" || !src.uiFile.trim() || typeof src.tagName !== "string" || !src.tagName.trim())) {
    return { view: null, message: `web-component 视图 ${id} 必须同时提供 uiFile 与 tagName` };
  }
  return {
    view: {
      id,
      title,
      location: src.location,
      renderer: src.renderer,
      ...(typeof src.uiFile === "string" && src.uiFile.trim() ? { uiFile: src.uiFile.trim() } : {}),
      ...(typeof src.tagName === "string" && src.tagName.trim() ? { tagName: src.tagName.trim() } : {}),
      ...(typeof src.icon === "string" && src.icon.trim() ? { icon: src.icon.trim() } : {}),
    },
    message: null,
  };
}

function validateHooksContribution(
  value: unknown,
): { hooks: PluginHooksContribution | null; message: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray((value as { events?: unknown }).events)) {
    return { hooks: null, message: "contributes.hooks 必须是包含 events 数组的对象" };
  }
  const allowlist: readonly string[] = PLUGIN_HOOK_EVENT_ALLOWLIST;
  const events: PluginHookEvent[] = [];
  for (const raw of (value as { events: unknown[] }).events) {
    if (typeof raw !== "string" || !allowlist.includes(raw.trim())) {
      return { hooks: null, message: `hooks.events 条目不在允许列表内：${JSON.stringify(raw ?? null)}` };
    }
    const ev = raw.trim() as PluginHookEvent;
    if (!events.includes(ev)) events.push(ev);
  }
  return { hooks: { events }, message: null };
}

/** Permission tokens: `name:detail` where detail may be a URL prefix (`network:https://host`). */
const PERMISSION_RE = /^[a-z0-9][a-z0-9.:/-]*$/i;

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
  const kind: PluginKind = src.kind === "executable" ? "executable" : "declarative";
  const category =
    typeof src.category === "string" ? (src.category.trim().toLowerCase() as PluginCategory) : undefined;
  if (src.category !== undefined && (category === undefined || !PLUGIN_CATEGORIES.includes(category))) {
    issues.push(
      issue("MANIFEST_INVALID", `category 必须是 ${PLUGIN_CATEGORIES.join(" / ")}，收到：${JSON.stringify(src.category ?? null)}`),
    );
  }
  const main = typeof src.main === "string" ? src.main.trim() : "";
  if (src.main !== undefined && typeof src.main !== "string") {
    issues.push(issue("MANIFEST_INVALID", "main 必须是字符串"));
  }
  if (kind === "executable" && src.main !== undefined && main && !isSafeRelativePath(main)) {
    issues.push(issue("MANIFEST_INVALID", `main 必须是插件目录内的安全相对路径：${JSON.stringify(src.main)}`));
  }

  const permissions: string[] = [];
  if (src.permissions !== undefined) {
    if (!Array.isArray(src.permissions)) {
      issues.push(issue("PERMISSIONS_INVALID", "permissions 必须是字符串数组"));
    } else {
      for (const rawPermission of src.permissions) {
        if (typeof rawPermission !== "string" || !PERMISSION_RE.test(rawPermission.trim())) {
          issues.push(
            issue("PERMISSIONS_INVALID", `权限声明非法：${JSON.stringify(rawPermission ?? null)}`),
          );
        } else {
          permissions.push(rawPermission.trim());
        }
      }
    }
  }

  const activationEvents: string[] = [];
  if (src.activationEvents !== undefined) {
    if (!Array.isArray(src.activationEvents)) {
      issues.push(issue("MANIFEST_INVALID", "activationEvents 必须是字符串数组"));
    } else {
      for (const ev of src.activationEvents) {
        if (typeof ev !== "string" || !ev.trim()) {
          issues.push(issue("MANIFEST_INVALID", `activationEvents 条目非法：${JSON.stringify(ev ?? null)}`));
        } else {
          activationEvents.push(ev.trim());
        }
      }
    }
  }

  const themes: PluginThemeContribution[] = [];
  const settings: PluginSettingDefinition[] = [];
  const tools: PluginToolContribution[] = [];
  const commands: PluginCommandContribution[] = [];
  const views: PluginViewContribution[] = [];
  let hooks: PluginHooksContribution | null = null;
  const contributes = src.contributes;
  if (contributes !== undefined) {
    if (!contributes || typeof contributes !== "object" || Array.isArray(contributes)) {
      issues.push(issue("MANIFEST_INVALID", "contributes 必须是对象"));
    } else {
      const c = contributes as Record<string, unknown>;
      if (c.themes !== undefined) {
        if (!Array.isArray(c.themes)) {
          issues.push(issue("MANIFEST_INVALID", "contributes.themes 必须是数组"));
        } else {
          c.themes.forEach((t, idx) => {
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
      if (c.settings !== undefined) {
        if (!Array.isArray(c.settings)) {
          issues.push(issue("SETTINGS_INVALID", "contributes.settings 必须是数组"));
        } else {
          for (const rawSetting of c.settings) {
            const guard = validateSettingContribution(rawSetting);
            if (!guard.setting) {
              issues.push(issue("SETTINGS_INVALID", guard.message ?? "设置项非法"));
              continue;
            }
            if (settings.some((existing) => existing.key === guard.setting!.key)) {
              issues.push(issue("SETTINGS_INVALID", `设置 key 重复：${guard.setting!.key}`));
              continue;
            }
            settings.push(guard.setting);
          }
        }
      }
      if (c.tools !== undefined) {
        if (!Array.isArray(c.tools)) {
          issues.push(issue("TOOLS_INVALID", "contributes.tools 必须是数组"));
        } else {
          if (kind !== "executable") {
            issues.push(issue("TOOLS_INVALID", "contributes.tools 仅允许出现在 executable 插件中"));
          }
          for (const rawTool of c.tools) {
            const guard = validateToolContribution(rawTool);
            if (!guard.tool) {
              issues.push(issue("TOOLS_INVALID", guard.message ?? "工具项非法"));
              continue;
            }
            if (tools.some((existing) => existing.name === guard.tool!.name)) {
              issues.push(issue("TOOLS_INVALID", `工具名重复：${guard.tool!.name}`));
              continue;
            }
            tools.push(guard.tool);
          }
        }
      }
      if (c.commands !== undefined) {
        if (!Array.isArray(c.commands)) {
          issues.push(issue("COMMANDS_INVALID", "contributes.commands 必须是数组"));
        } else {
          if (kind !== "executable") {
            issues.push(issue("COMMANDS_INVALID", "contributes.commands 仅允许出现在 executable 插件中"));
          }
          for (const rawCommand of c.commands) {
            const guard = validateCommandContribution(rawCommand);
            if (!guard.command) {
              issues.push(issue("COMMANDS_INVALID", guard.message ?? "命令项非法"));
              continue;
            }
            if (commands.some((existing) => existing.name === guard.command!.name)) {
              issues.push(issue("COMMANDS_INVALID", `命令名重复：${guard.command!.name}`));
              continue;
            }
            commands.push(guard.command);
          }
        }
      }
      if (c.views !== undefined) {
        if (!Array.isArray(c.views)) {
          issues.push(issue("VIEWS_INVALID", "contributes.views 必须是数组"));
        } else {
          if (kind !== "executable") {
            issues.push(issue("VIEWS_INVALID", "contributes.views 仅允许出现在 executable 插件中"));
          }
          for (const rawView of c.views) {
            const guard = validateViewContribution(rawView);
            if (!guard.view) {
              issues.push(issue("VIEWS_INVALID", guard.message ?? "视图项非法"));
              continue;
            }
            if (views.some((existing) => existing.id === guard.view!.id)) {
              issues.push(issue("VIEWS_INVALID", `视图 id 重复：${guard.view!.id}`));
              continue;
            }
            views.push(guard.view);
          }
        }
      }
      if (c.hooks !== undefined) {
        const guard = validateHooksContribution(c.hooks);
        if (!guard.hooks) {
          issues.push(issue("HOOKS_INVALID", guard.message ?? "hooks 非法"));
        } else {
          hooks = guard.hooks;
        }
      }
    }
  }
  if (tools.length > 0 && kind === "executable" && !main) {
    issues.push(issue("TOOLS_INVALID", "声明 contributes.tools 的 executable 插件必须提供 main 入口"));
  }

  if (issues.some((i) => i.code === "MANIFEST_INVALID" || i.code === "MANIFEST_PARSE")) {
    return { manifest: null, issues };
  }

  const manifest: PluginManifest = {
    id,
    name,
    version,
    ...(typeof src.description === "string" && src.description.trim()
      ? { description: src.description.trim() }
      : {}),
    ...(typeof src.author === "string" && src.author.trim() ? { author: src.author.trim() } : {}),
    kind,
    ...(category !== undefined && PLUGIN_CATEGORIES.includes(category) ? { category } : {}),
    ...(main ? { main } : {}),
    ...(permissions.length > 0 ? { permissions } : {}),
    ...(activationEvents.length > 0 ? { activationEvents } : {}),
    ...(themes.length > 0 || settings.length > 0 || tools.length > 0 || commands.length > 0 || views.length > 0 || hooks !== null
      ? {
          contributes: {
            ...(themes.length > 0 ? { themes } : {}),
            ...(settings.length > 0 ? { settings } : {}),
            ...(tools.length > 0 ? { tools } : {}),
            ...(commands.length > 0 ? { commands } : {}),
            ...(views.length > 0 ? { views } : {}),
            ...(hooks !== null ? { hooks } : {}),
          },
        }
      : {}),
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

/**
 * Resolve a web-component `uiFile` strictly inside the plugin directory and
 * under the 256 KB serving ceiling. Rejects the same escape hatches as CSS
 * files: `..` traversal, absolute paths, symlink escapes, oversized payloads.
 */
export function resolveConfinedViewAsset(
  pluginDir: string,
  uiFile: string,
): { path: string | null; error: string | null } {
  if (!pluginDir || !isSafeRelativePath(uiFile)) {
    return { path: null, error: `uiFile 必须是插件目录内的安全相对路径，收到：${JSON.stringify(uiFile)}` };
  }
  const pluginReal = realPathOrNull(pluginDir);
  if (!pluginReal) return { path: null, error: "插件目录不存在" };
  const resolved = resolve(pluginDir, uiFile);
  if (!isPathInside(resolved, pluginDir)) {
    return { path: null, error: `uiFile 解析后越出插件目录：${uiFile}` };
  }
  const fileReal = realPathOrNull(resolved);
  if (!fileReal) return { path: null, error: `uiFile 不存在：${uiFile}` };
  if (!isPathInside(fileReal, pluginReal)) {
    return { path: null, error: `uiFile 符号链接越出插件目录：${uiFile}` };
  }
  const st = statSync(fileReal);
  if (!st.isFile()) return { path: null, error: `uiFile 不是普通文件：${uiFile}` };
  if (st.size > MAX_VIEW_ASSET_BYTES) {
    return { path: null, error: `uiFile 超过 256 KB 上限（${st.size} 字节）` };
  }
  return { path: fileReal, error: null };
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

/**
 * A discovered plugin: the HTTP inventory entry plus its parsed manifest.
 * Consumed by the Extension Host to decide activation eligibility.
 */
export interface DiscoveredPlugin {
  entry: PluginInventoryEntry;
  manifest: PluginManifest | null;
}

function globalPluginsRoot(opts: PluginManagerOptions): string {
  const home = resolve(opts.homeDir ?? homedir());
  return join(home, ".muiltchat", "plugins");
}

/** Real (on-disk) builtin plugins shipped with the server build. */
function builtinPluginsRoot(): string {
  const sibling = join(__dirname, "builtin-plugins");
  if (existsSync(sibling)) return sibling;
  return join(__dirname, "core", "builtin-plugins");
}

interface PluginStateRow {
  scope: string;
  projectId: number;
  enabled: boolean;
  trusted: boolean;
  lastError: string | null;
}

/**
 * Composite state key mirroring the `plugin_states` PK: one row per
 * (plugin, scope, project). `project_id` 0 is the scope-less sentinel.
 */
function pluginStateKey(pluginId: string, scope: string, projectId: number | null): string {
  return `${pluginId}\u0000${scope}\u0000${projectId ?? 0}`;
}

function loadPluginStateRows(db: DB): Map<string, PluginStateRow> {
  const rows = db
    .prepare(`SELECT plugin_id, scope, project_id, enabled, trusted, last_error FROM plugin_states`)
    .all() as Array<{
    plugin_id: string;
    scope: string;
    project_id: number;
    enabled: number;
    trusted: number;
    last_error: string | null;
  }>;
  return new Map(
    rows.map((r) => [
      pluginStateKey(r.plugin_id, r.scope ?? "", r.project_id),
      {
        scope: r.scope ?? "",
        projectId: r.project_id,
        enabled: r.enabled === 1,
        trusted: r.trusted === 1,
        lastError: r.last_error ?? null,
      },
    ]),
  );
}

/**
 * State lookup for one (plugin, scope, project) slot. `exact` is the row written
 * for that exact slot; `legacy` is a pre-composite-PK general row (empty scope)
 * that older databases may still carry. Enabled/last_error honor either, while
 * trust only ever comes from the exact slot — a project plugin must never
 * inherit a builtin/global row's `trusted = 1` by colliding on plugin_id.
 */
function lookupPluginState(
  states: Map<string, PluginStateRow>,
  pluginId: string,
  scope: PluginScope,
  projectId: number | null,
): { exact: PluginStateRow | null; general: PluginStateRow | null } {
  const exact = states.get(pluginStateKey(pluginId, scope, projectId)) ?? null;
  const legacy = states.get(pluginStateKey(pluginId, "", 0)) ?? null;
  return { exact, general: exact ?? legacy };
}

/**
 * Default trust for a plugin with no persisted state: project-local
 * executables start untrusted; builtin/global plugins are pre-trusted.
 */
function defaultTrusted(scope: PluginScope): boolean {
  return scope !== "project";
}

function scanBuiltin(states: Map<string, PluginStateRow>): LoadedPlugin[] {
  return BUILTIN_PLUGINS.map((def) => {
    const guard = sanitizePluginCss(def.css);
    const cssByTheme = new Map<string, { css: string | null; issues: PluginValidationIssue[] }>();
    for (const theme of def.manifest.contributes?.themes ?? []) {
      cssByTheme.set(theme.id, guard.css !== null ? { css: guard.css, issues: [] } : { css: null, issues: guard.issues });
    }
    const { general } = lookupPluginState(states, def.manifest.id, "builtin", null);
    return {
      entry: {
        id: def.manifest.id,
        name: def.manifest.name,
        version: def.manifest.version,
        description: def.manifest.description ?? null,
        author: def.manifest.author ?? null,
        kind: def.manifest.kind,
        category: resolvePluginCategory(def.manifest),
        scope: "builtin",
        project_id: null,
        project_name: null,
        dir: "",
        manifest_path: "",
        main: def.manifest.main ?? null,
        enabled: general?.enabled ?? true,
        valid: true,
        issues: [],
        theme_count: def.manifest.contributes?.themes?.length ?? 0,
        tool_count: 0,
        settings_count: 0,
        command_count: 0,
        view_count: 0,
        permissions: def.manifest.permissions ?? [],
        trusted: general?.trusted ?? defaultTrusted("builtin"),
        trust_required: false,
        last_error: general?.lastError ?? null,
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
  states: Map<string, PluginStateRow>,
): LoadedPlugin[] {
  if (!existsSync(rootDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(rootDir);
  } catch (err) {
    logger.debug({ err, rootDir }, "plugin scan failed to read directory");
    return [];
  }

  const rootReal = realPathOrNull(rootDir) ?? resolve(rootDir);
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
      if (!real || !isPathInside(real, rootReal)) {
        logger.warn({ fullDir }, "skipping plugin symlink escaping plugins root");
        continue;
      }
    } else if (!lst.isDirectory()) {
      continue;
    }

    const dirReal = realPathOrNull(fullDir);
    if (!dirReal) continue;
    const manifestPath = join(fullDir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) continue;
    const manifestReal = realPathOrNull(manifestPath);
    if (!manifestReal || !isPathInside(manifestReal, dirReal)) {
      logger.warn({ manifestPath }, "skipping plugin manifest symlink escaping plugin directory");
      continue;
    }

    try {
      const raw = readFileSync(manifestReal, "utf8");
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
      const kind = manifest?.kind ?? "declarative";
      const trustRequired = kind === "executable" && scope === "project";
      // Scope-bound state: only the row written for this exact (plugin, scope,
      // project) slot applies — other scopes' rows for the same plugin_id are
      // independent since the composite-PK migration.
      const { exact, general } = lookupPluginState(states, id, scope, projectId);
      out.push({
        entry: {
          id,
          name: manifest?.name ?? entryName,
          version: manifest?.version ?? "0.0.0",
          description: manifest?.description ?? null,
          author: manifest?.author ?? null,
          kind,
          // A manifest that failed to parse has nothing to infer from.
          category: manifest ? resolvePluginCategory(manifest) : "general",
          scope,
          project_id: projectId,
          project_name: projectName,
          dir: fullDir,
          manifest_path: manifestPath,
          main: manifest?.main ?? null,
          enabled: general ? general.enabled : true,
          valid: manifest !== null && issues.length === 0,
          issues,
          theme_count: manifest?.contributes?.themes?.length ?? 0,
          tool_count: manifest?.contributes?.tools?.length ?? 0,
          settings_count: manifest?.contributes?.settings?.length ?? 0,
          command_count: manifest?.contributes?.commands?.length ?? 0,
          view_count: manifest?.contributes?.views?.length ?? 0,
          permissions: manifest?.permissions ?? [],
          trusted: exact ? exact.trusted : defaultTrusted(scope),
          trust_required: trustRequired,
          last_error: general ? general.lastError : null,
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
  const states = loadPluginStateRows(db);
  const builtins: LoadedPlugin[] = [
    ...scanBuiltin(states),
    // Real pre-bundled plugins shipped next to the compiled core (read-only).
    ...scanDirectory(builtinPluginsRoot(), "builtin", null, null, states),
  ];
  const builtinIds = new Set(builtins.map((p) => p.entry.id));

  const external: LoadedPlugin[] = [
    ...scanDirectory(globalPluginsRoot(opts), "global", null, null, states),
  ];

  const seenRoots = new Set<string>();
  for (const proj of listProjects(db)) {
    if (!proj.root_path || !existsSync(proj.root_path)) continue;
    const root = resolve(proj.root_path);
    const key = normKey(root);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    external.push(
      ...scanDirectory(join(root, ".conflux", "plugins"), "project", proj.id, proj.name, states),
    );
  }

  // Prevent global/project plugins from shadowing reserved builtin plugin IDs
  // (which would hijack builtin trust, secrets, or tools).
  for (const plugin of external) {
    if (builtinIds.has(plugin.entry.id)) {
      plugin.entry.valid = false;
      plugin.entry.trusted = false;
      plugin.entry.trust_required = true;
      plugin.entry.issues.push(
        issue("MANIFEST_INVALID", `不允许覆盖内置插件 ID：${plugin.entry.id}`),
      );
    }
  }

  return [...builtins, ...external];
}

/** Full discovery result (inventory entries + parsed manifests). */
export function listDiscoveredPlugins(db: DB, opts: PluginManagerOptions = {}): DiscoveredPlugin[] {
  return scanPlugins(db, opts).map(({ entry, manifest }) => ({ entry, manifest }));
}

function pickWinningPlugin<T extends { entry: PluginInventoryEntry; manifest: PluginManifest | null }>(
  matches: T[],
): T | null {
  if (matches.length === 0) return null;
  // Builtin plugins can never be shadowed by global/project plugins sharing their id.
  const builtin = matches.find((p) => p.entry.scope === "builtin" && p.entry.valid);
  if (builtin) return builtin;
  const ordered = [...matches].sort(
    (a, b) => SCOPE_PRIORITY[b.entry.scope] - SCOPE_PRIORITY[a.entry.scope],
  );
  // Prefer the highest-priority copy that could actually serve the id — valid,
  // enabled, and (for executables) activation-eligible — so the winner matches
  // what command/view aggregation activates when same-id deployments carry
  // divergent per-scope state; an id with no serving copy still resolves to
  // its top-priority entry for inventory display.
  return (
    ordered.find(
      (p) =>
        p.entry.valid &&
        p.entry.enabled &&
        (p.entry.kind !== "executable" ||
          pluginActivationEligible({ entry: p.entry, manifest: p.manifest })),
    ) ?? ordered[0]
  );
}

/** Look up one discovered plugin by id (builtin wins over shadow; else most specific scope). */
export function findDiscoveredPlugin(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions = {},
  sel: { scope?: PluginScope; project_id?: number | null } = {},
): DiscoveredPlugin | null {
  const matches = listDiscoveredPlugins(db, opts).filter(
    (p) => p.entry.id === pluginId && entryMatchesScopeSelection(p.entry, sel),
  );
  return pickWinningPlugin(matches);
}

/**
 * Activation eligibility shared by the Extension Host and HTTP routes:
 * valid executable manifest with an entry file that is enabled and either
 * pre-trusted or explicitly trusted by the user.
 */
export function pluginActivationEligible(plugin: DiscoveredPlugin): boolean {
  return (
    plugin.manifest !== null &&
    plugin.entry.valid &&
    plugin.entry.kind === "executable" &&
    typeof plugin.manifest.main === "string" &&
    plugin.manifest.main.trim() !== "" &&
    plugin.entry.enabled &&
    (!plugin.entry.trust_required || plugin.entry.trusted)
  );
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

// ---------------------------------------------------------------------------
// Command / view aggregation (enabled plugins only)
// ---------------------------------------------------------------------------

/** Enabled, valid, AND activation-eligible (trusted) executable plugins. */
function enabledExecutablePlugins(db: DB, opts: PluginManagerOptions): Array<{
  entry: PluginInventoryEntry;
  manifest: PluginManifest;
}> {
  const byId = new Map<string, { entry: PluginInventoryEntry; manifest: PluginManifest }>();
  const loaded = scanPlugins(db, opts).sort(
    (a, b) => SCOPE_PRIORITY[b.entry.scope] - SCOPE_PRIORITY[a.entry.scope],
  );
  for (const plugin of loaded) {
    if (byId.has(plugin.entry.id)) continue;
    if (!plugin.manifest) continue;
    if (!pluginActivationEligible({ entry: plugin.entry, manifest: plugin.manifest })) continue;
    byId.set(plugin.entry.id, { entry: plugin.entry, manifest: plugin.manifest });
  }
  return [...byId.values()].sort((a, b) => a.entry.id.localeCompare(b.entry.id));
}

/** Commands contributed by enabled executable plugins (HTTP + palette). */
export function listPluginCommands(db: DB, opts: PluginManagerOptions = {}): PluginCommandInfo[] {
  const out: PluginCommandInfo[] = [];
  for (const { entry, manifest } of enabledExecutablePlugins(db, opts)) {
    for (const command of manifest.contributes?.commands ?? []) {
      out.push({
        plugin_id: entry.id,
        plugin_name: entry.name,
        name: command.name,
        title: command.title,
        description: command.description ?? null,
        argument_hint: command.argumentHint ?? null,
        slash_command: command.slashCommand !== false,
        tool_name: command.toolName ?? null,
      });
    }
  }
  return out;
}

/** Lightweight views contributed by enabled executable plugins. */
export function listPluginViews(db: DB, opts: PluginManagerOptions = {}): PluginViewInfo[] {
  const out: PluginViewInfo[] = [];
  for (const { entry, manifest } of enabledExecutablePlugins(db, opts)) {
    for (const view of manifest.contributes?.views ?? []) {
      out.push({
        plugin_id: entry.id,
        plugin_name: entry.name,
        id: view.id,
        title: view.title,
        location: view.location,
        renderer: view.renderer,
        ...(view.uiFile !== undefined ? { uiFile: view.uiFile } : {}),
        ...(view.tagName !== undefined ? { tagName: view.tagName } : {}),
        ...(view.icon !== undefined ? { icon: view.icon } : {}),
      });
    }
  }
  return out;
}

/**
 * Validate + normalize an optional scope discriminator. Accepts typed request
 * bodies as well as loosely-shaped objects; every field is re-validated at
 * runtime (callers converting query strings must hand over a real number for
 * `project_id`).
 */
function parseScopeSelection(
  raw: { scope?: unknown; project_id?: unknown } | PluginScopeSelection | undefined,
): {
  scope?: PluginScope;
  project_id?: number | null;
} {
  if (!raw) return {};
  const scope = raw.scope;
  if (scope !== undefined && scope !== "builtin" && scope !== "global" && scope !== "project") {
    throw makeHttpErr(400, `scope 必须是 builtin/global/project：${JSON.stringify(scope)}`);
  }
  const projectId = raw.project_id;
  if (
    projectId !== undefined &&
    projectId !== null &&
    (typeof projectId !== "number" || !Number.isInteger(projectId) || projectId < 1)
  ) {
    throw makeHttpErr(400, `project_id 必须是正整数：${JSON.stringify(projectId)}`);
  }
  // scope=project without a project_id would target "whichever project comes
  // first" — an arbitrary slot. Refuse instead of guessing.
  if (scope === "project" && (projectId === undefined || projectId === null)) {
    throw makeHttpErr(400, "scope=project 时必须同时提供 project_id");
  }
  // A project_id paired with a non-project scope is contradictory: the caller
  // believes they named a project slot while the server would act on another.
  if (scope !== undefined && scope !== "project" && projectId !== undefined && projectId !== null) {
    throw makeHttpErr(400, `project_id 仅在 scope=project 时有效：${JSON.stringify(scope)}`);
  }
  // A project_id with no scope at all is equally contradictory — silently
  // ignoring it would act on a slot the caller did not name.
  if (scope === undefined && projectId !== undefined && projectId !== null) {
    throw makeHttpErr(400, "project_id 必须与 scope=project 一起提供");
  }
  return { scope, project_id: projectId };
}

function entryMatchesScopeSelection(
  entry: PluginInventoryEntry,
  sel: { scope?: PluginScope; project_id?: number | null },
): boolean {
  if (sel.scope === undefined) return true;
  if (entry.scope !== sel.scope) return false;
  if (sel.scope === "project" && typeof sel.project_id === "number") {
    return (entry.project_id ?? null) === sel.project_id;
  }
  return true;
}

function loadedPluginMatches(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions,
  sel: { scope?: PluginScope; project_id?: number | null },
): LoadedPlugin[] {
  return scanPlugins(db, opts).filter(
    (p) => p.entry.id === pluginId && entryMatchesScopeSelection(p.entry, sel),
  );
}

function findLoadedPlugin(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions = {},
  sel: { scope?: PluginScope; project_id?: number | null } = {},
): LoadedPlugin | null {
  return pickWinningPlugin(loadedPluginMatches(db, pluginId, opts, sel));
}

/**
 * Same-id deployments in several scopes make a scope-less write ambiguous:
 * refuse instead of silently acting on an arbitrary slot. Invalid entries
 * (e.g. a repo's vendored copy of a builtin id) do not count — the winner
 * resolves cleanly without them.
 */
function requireUnambiguousSelection(
  sel: { scope?: PluginScope },
  matches: LoadedPlugin[],
): void {
  if (sel.scope !== undefined || matches.filter((m) => m.entry.valid).length <= 1) return;
  throw makeHttpErr(400, "该插件 ID 存在于多个作用域，操作时必须提供 scope（scope=project 还需 project_id）");
}

/**
 * Shared resolution for every mutating plugin action: parse the scope
 * selection, refuse ambiguous id-only requests, resolve the target slot.
 * The HTTP layer calls the exported pre-flight wrapper to reject requests
 * before any side effect; the action functions call this internally so the
 * two can never drift apart.
 */
function resolveForMutation(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions,
  rawSel: { scope?: unknown; project_id?: unknown } | PluginScopeSelection,
): { sel: { scope?: PluginScope; project_id?: number | null }; found: LoadedPlugin } {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  const sel = parseScopeSelection(rawSel);
  const matches = loadedPluginMatches(db, pluginId, opts, sel);
  requireUnambiguousSelection(sel, matches);
  const found = pickWinningPlugin(matches);
  if (!found) throw makeHttpErr(404, `plugin not found: ${pluginId}`);
  return { sel, found };
}

/** Scope guards every deletion path enforces (shared by core + pre-flight). */
function assertDeletable(found: LoadedPlugin): void {
  if (found.entry.scope === "builtin") {
    throw makeHttpErr(403, "内置插件不可删除");
  }
  if (found.entry.scope === "project") {
    throw makeHttpErr(400, "项目级插件请在仓库的 .conflux/plugins 目录中手动管理");
  }
}

/**
 * Side-effect-free pre-flight for mutating HTTP routes: everything
 * {@link resolveForMutation} validates, plus (for delete) the same scope
 * guards deletePlugin enforces — so a request that will be refused can never
 * have killed a worker first. Returns the resolved target slot.
 */
export function resolvePluginForAction(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions,
  rawSel: { scope?: unknown; project_id?: unknown } | PluginScopeSelection = {},
  action: "toggle" | "trust" | "delete" = "toggle",
): { scope: PluginScope; projectId: number | null } {
  const { found } = resolveForMutation(db, pluginId, opts, rawSel);
  if (action === "delete") {
    assertDeletable(found);
  }
  return { scope: found.entry.scope, projectId: found.entry.project_id };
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
  const { sel, found } = resolveForMutation(db, pluginId, opts, req);
  const enabled = Boolean(req?.enabled);
  // Composite-key upsert: only this (plugin, scope, project) slot is written,
  // so toggling a plugin in one project or scope never resets another's state.
  db.prepare(
    `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, trusted, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(plugin_id, scope, project_id) DO UPDATE SET
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
  ).run(
    pluginId,
    found.entry.scope,
    found.entry.project_id ?? 0,
    enabled ? 1 : 0,
    found.entry.trusted ? 1 : 0,
    nowIso(),
  );
  publishLiveEvent({
    type: "plugin.updated",
    payload: { plugin_id: pluginId, action: "toggled", enabled },
  });
  const refreshed = findLoadedPlugin(db, pluginId, opts, sel);
  return { plugin: refreshed?.entry ?? { ...found.entry, enabled } };
}

/**
 * Workspace trust approval for project-local executable plugins. Trusting is
 * what allows the Extension Host to activate the plugin's code at all.
 */
export function trustPlugin(
  db: DB,
  pluginId: string,
  req: TrustPluginRequest,
  opts: PluginManagerOptions = {},
): { plugin: PluginInventoryEntry } {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  if (typeof req?.trusted !== "boolean") throw makeHttpErr(400, "trusted 必须是布尔值");
  const { sel, found } = resolveForMutation(db, pluginId, opts, req);
  if (found.entry.kind !== "executable") {
    throw makeHttpErr(400, `仅可执行插件支持信任审批：${pluginId}`);
  }
  // Composite-key upsert: trust is recorded against this plugin's own scope
  // slot only, so trusting a project-local copy never trusts another
  // project's (or a builtin/global) deployment of the same id.
  db.prepare(
    `INSERT INTO plugin_states (plugin_id, scope, project_id, enabled, trusted, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(plugin_id, scope, project_id) DO UPDATE SET
       trusted = excluded.trusted,
       updated_at = excluded.updated_at`,
  ).run(
    pluginId,
    found.entry.scope,
    found.entry.project_id ?? 0,
    found.entry.enabled ? 1 : 0,
    req.trusted ? 1 : 0,
    nowIso(),
  );
  publishLiveEvent({
    type: "plugin.updated",
    payload: { plugin_id: pluginId, action: "trusted", trusted: req.trusted },
  });
  const refreshed = findLoadedPlugin(db, pluginId, opts, sel);
  return { plugin: refreshed?.entry ?? { ...found.entry, trusted: req.trusted } };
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

  // Same-id deployments in several scopes need an explicit target: a theme
  // edit rewrites manifest/CSS files on disk, so guessing the slot would
  // silently edit another deployment.
  const { found } = resolveForMutation(db, pluginId, opts, body);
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
    const dirReal = realPathOrNull(found.entry.dir);
    if (!dirReal) {
      throw makeHttpErr(400, "插件目录不存在");
    }
    const cssPath = resolve(found.entry.dir, target.cssFile);
    if (!isPathInside(cssPath, found.entry.dir)) {
      throw makeHttpErr(400, `cssFile 解析后越出插件目录：${target.cssFile}`);
    }
    const parentReal = realPathOrNull(dirname(cssPath));
    if (!parentReal || !isPathInside(parentReal, dirReal)) {
      throw makeHttpErr(400, `cssFile 目录符号链接越出插件目录：${target.cssFile}`);
    }
    if (existsSync(cssPath)) {
      const existingReal = realPathOrNull(cssPath);
      if (!existingReal || !isPathInside(existingReal, dirReal)) {
        throw makeHttpErr(400, `cssFile 符号链接越出插件目录：${target.cssFile}`);
      }
    }
    writeFileAtomic(cssPath, cssPayload);
  }
  publishLiveEvent({
    type: "plugin.updated",
    payload: { plugin_id: pluginId, action: "theme_updated", theme_id: themeId },
  });

  const refreshed = findLoadedPlugin(db, pluginId, opts, body);
  const theme = refreshed ? resolveThemes([refreshed]).find((t) => t.theme_id === themeId) : null;
  if (!theme) throw makeHttpErr(500, "更新后未能重新解析主题");
  return { theme };
}

export function deletePlugin(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions = {},
  rawSel: { scope?: unknown; project_id?: unknown } | PluginScopeSelection = {},
): { deleted: string } {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  const { found } = resolveForMutation(db, pluginId, opts, rawSel);
  assertDeletable(found);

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
  // Drop this scope slot's state row; same-id plugins in other scopes (e.g.
  // project-local copies) keep their own enable/trust state.
  db.prepare(`DELETE FROM plugin_states WHERE plugin_id = ? AND scope = ? AND project_id = ?`).run(
    pluginId,
    found.entry.scope,
    found.entry.project_id ?? 0,
  );
  // Settings/secrets and tool policies are keyed by plugin id (no scope
  // column): wipe them only when this was the last deployment of the id —
  // a surviving same-id copy in another scope still reads them. A leftover
  // scoped state slot for an id whose project root is temporarily unscannable
  // also counts as a survivor, so a remounted copy never finds its secrets
  // gone; the legacy scope-less row alone does not (it is deleted here too).
  const remaining = loadedPluginMatches(db, pluginId, opts, {});
  const survivor = pickWinningPlugin(remaining);
  const scopedStateSlots = db
    .prepare(`SELECT COUNT(*) AS n FROM plugin_states WHERE plugin_id = ? AND scope != ''`)
    .get(pluginId) as { n: number };
  if (!survivor && scopedStateSlots.n === 0) {
    db.prepare(`DELETE FROM plugin_settings WHERE plugin_id = ?`).run(pluginId);
    // Last deployment gone: remove every state row for the id (including the
    // legacy scope-less row) so a reinstall starts from clean defaults.
    db.prepare(`DELETE FROM plugin_states WHERE plugin_id = ?`).run(pluginId);
    for (const tool of found.manifest?.contributes?.tools ?? []) {
      db.prepare(`DELETE FROM tool_policies WHERE tool_name = ?`).run(tool.name);
    }
  } else if (survivor) {
    // Survivors keep id-wide settings, but policies for tools none of them
    // still declares must not linger for a future reinstall.
    const survivorTools = new Set(
      remaining.flatMap((m) => m.manifest?.contributes?.tools?.map((t) => t.name) ?? []),
    );
    for (const tool of found.manifest?.contributes?.tools ?? []) {
      if (!survivorTools.has(tool.name)) {
        db.prepare(`DELETE FROM tool_policies WHERE tool_name = ?`).run(tool.name);
      }
    }
  }
  // else: an invisible survivor (scoped state row whose project root is not
  // scannable right now) — keep settings AND policies untouched rather than
  // resetting customizations a remounted copy still relies on.
  publishLiveEvent({ type: "plugin.updated", payload: { plugin_id: pluginId, action: "deleted" } });
  return { deleted: found.entry.dir };
}
