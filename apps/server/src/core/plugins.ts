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
  InstallPluginFromMarketplaceResponse,
  PluginBackdropContribution,
  PluginCategory,
  PluginCommandContribution,
  PluginCommandInfo,
  PluginHookEvent,
  PluginHooksContribution,
  PluginInventoryEntry,
  PluginInventoryResponse,
  PluginKind,
  PluginManifest,
  PluginMarketplaceResponse,
  PluginScope,
  PluginScopeSelection,
  PluginSettingDefinition,
  PluginSkinContribution,
  PluginThemeContribution,
  PluginToolContribution,
  PluginValidationIssue,
  PluginViewContribution,
  PluginViewInfo,
  ResolvedPluginBackdrop,
  ResolvedPluginSkin,
  ResolvedPluginTheme,
  ThemeKitColors,
  TogglePluginRequest,
  TrustPluginRequest,
  UpdatePluginThemeRequest,
} from "@conflux/shared";
import {
  PLUGIN_APPEARANCE_MAX_CSS_BYTES,
  PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND,
  PLUGIN_APPEARANCE_PERMISSIONS,
  PLUGIN_BACKDROP_ALLOWED_EXTENSIONS,
  PLUGIN_BACKDROP_EXT_TO_MIME,
  PLUGIN_BACKDROP_MAX_ASSET_BYTES,
  PLUGIN_HOOK_EVENT_ALLOWLIST,
  PLUGIN_SKIN_STYLE_ID_RE,
  formatThemeKitDiagnostics,
  validateThemeKit,
} from "@conflux/shared";
import {
  PREINSTALLED_PACKS,
  materializePreinstalledPack,
  preinstalledPackIds,
  preinstalledPackSizeBytes,
} from "./preinstalled-plugins.js";
import type { DB } from "./db.js";
import { nowIso } from "./db.js";
import { publishLiveEvent } from "./event-bus.js";
import { logger } from "../log.js";
import { listProjects } from "./projects.js";
import { isSafeManifestDefaultNetworkUrl } from "./plugin-secrets.js";

export interface PluginManagerOptions {
  homeDir?: string;
}

export const MANIFEST_FILE = "conflux-plugin.json";
export const DEFAULT_CSS_FILE = "styles.css";
// 主题/皮肤 CSS 上限的单一真相源在 @conflux/shared（plugin-sdk 再导出同一份）。
export const MAX_CSS_BYTES = PLUGIN_APPEARANCE_MAX_CSS_BYTES;
export const MAX_VIEW_ASSET_BYTES = 256 * 1024;

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]*$/;
const THEME_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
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

const SCOPE_PRIORITY: Record<PluginScope, number> = { builtin: 0, global: 1, project: 2 };

type IssueCode = PluginValidationIssue["code"];

function issue(code: IssueCode, message: string): PluginValidationIssue {
  return { code, message };
}

function makeHttpErr(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

// Win32-lowercasing path normalizer shared by the plugin and skill confinement math.
export function normKey(p: string): string {
  const resolved = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(child: string, parent: string): boolean {
  const c = normKey(child);
  const p = normKey(parent);
  return c === p || c.startsWith(p + sep);
}

// Absolute-looking CSS paths (POSIX root or Windows drive) are never relative.
function isAbsolutePathish(p: string): boolean {
  return p.startsWith("/") || p.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(p);
}

// True when the relative path has no `..`, `.`, empty, or absolute segments.
function isSafeRelativePath(p: string): boolean {
  if (!p || p.includes("\0") || isAbsolutePathish(p)) return false;
  const segments = p.split(/[\\/]+/);
  return segments.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

// 主题套件契约校验：色板必须带全部分类（墨色阶 / 底面 / 分割线 / 全部语义色），
// 缺类缺键都在诊断里点名；失败信息直接给用户看，不做静默补全。
function themeKitRejection(value: unknown): string | null {
  const result = validateThemeKit(value);
  if (result.ok) return null;
  return formatThemeKitDiagnostics(result.diagnostics);
}

function validThemeColors(value: unknown): ThemeKitColors | null {
  return validateThemeKit(value).colors;
}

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

// 原先以内存常量形式存在的两套内置主题（Tokyo Night / Rosé Pine Dawn）连同
// Web 侧内置色板、会话皮肤与背景预设，全部改由 PREINSTALLED_PACKS 目录
// 以「预装插件」的形式物化到全局插件根目录——同一套校验、同一套状态存储、
// 同一个插件市场，可禁用、可卸载、可恢复安装。

export const PLUGIN_CATEGORIES: readonly PluginCategory[] = [
  "theme",
  "skin",
  "backdrop",
  "tool",
  "view",
  "automation",
  "general",
];

// Infer a marketplace category from a manifest's contributions. Tool-providing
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
  if ((contributes.skins?.length ?? 0) > 0) return "skin";
  if ((contributes.backdrops?.length ?? 0) > 0) return "backdrop";
  return "general";
}

// Explicit manifest category, or the contribution-inferred fallback.
export function resolvePluginCategory(manifest: PluginManifest | null): PluginCategory {
  return manifest?.category ?? inferPluginCategory(manifest);
}

export interface ValidatedManifest {
  manifest: PluginManifest | null;
  issues: PluginValidationIssue[];
}

// Validate one contributes.settings entry; failed entries make the manifest invalid.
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

const COMMAND_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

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

const PERMISSION_RE = /^[a-z0-9][a-z0-9.:/-]*$/i;

// Parse + strictly validate a conflux-plugin.json document (non-fatal).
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
  const skins: PluginSkinContribution[] = [];
  const backdrops: PluginBackdropContribution[] = [];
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
      if (c.skins !== undefined) {
        if (!Array.isArray(c.skins)) {
          issues.push(issue("SKINS_INVALID", "contributes.skins 必须是数组"));
        } else {
          c.skins.forEach((rawSkin, idx) => {
            const guard = validateSkinContribution(rawSkin);
            if (!guard.skin) {
              issues.push(issue("SKINS_INVALID", `第 ${idx + 1} 个皮肤非法：${guard.message ?? "皮肤项非法"}`));
              return;
            }
            if (skins.some((existing) => existing.id === guard.skin!.id)) {
              issues.push(issue("SKINS_INVALID", `第 ${idx + 1} 个皮肤 id 重复：${guard.skin!.id}`));
              return;
            }
            skins.push(guard.skin);
          });
        }
      }
      if (c.backdrops !== undefined) {
        if (!Array.isArray(c.backdrops)) {
          issues.push(issue("BACKDROPS_INVALID", "contributes.backdrops 必须是数组"));
        } else {
          c.backdrops.forEach((rawBackdrop, idx) => {
            const guard = validateBackdropContribution(rawBackdrop);
            if (!guard.backdrop) {
              issues.push(issue("BACKDROPS_INVALID", `第 ${idx + 1} 个背景非法：${guard.message ?? "背景项非法"}`));
              return;
            }
            if (backdrops.some((existing) => existing.id === guard.backdrop!.id)) {
              issues.push(issue("BACKDROPS_INVALID", `第 ${idx + 1} 个背景 id 重复：${guard.backdrop!.id}`));
              return;
            }
            backdrops.push(guard.backdrop);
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
  // 外观扩展点权限铁律：提供主题/皮肤/背景任一类外观资源，都必须在 permissions
  // 里显式声明对应的 appearance:* 权限；缺声明直接拒收全部对应贡献并点名原因。
  if (themes.length > 0 && !permissions.includes(PLUGIN_APPEARANCE_PERMISSIONS.themes)) {
    issues.push(
      issue(
        "PERMISSIONS_INVALID",
        `提供主题需要在 permissions 声明 ${PLUGIN_APPEARANCE_PERMISSIONS.themes}（外观主题/主题包/预装主题包均需声明）`,
      ),
    );
    themes.length = 0;
  }
  if (skins.length > 0 && !permissions.includes(PLUGIN_APPEARANCE_PERMISSIONS.skins)) {
    issues.push(
      issue("PERMISSIONS_INVALID", `提供皮肤需要在 permissions 声明 ${PLUGIN_APPEARANCE_PERMISSIONS.skins}`),
    );
    skins.length = 0;
  }
  if (backdrops.length > 0 && !permissions.includes(PLUGIN_APPEARANCE_PERMISSIONS.backdrops)) {
    issues.push(
      issue("PERMISSIONS_INVALID", `提供背景需要在 permissions 声明 ${PLUGIN_APPEARANCE_PERMISSIONS.backdrops}`),
    );
    backdrops.length = 0;
  }
  // 外观资源数量上限：单插件每类贡献不得超过共享常量，超出截断并点名。
  if (themes.length > PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND) {
    issues.push(
      issue("THEME_INVALID", `contributes.themes 超过单插件上限（${PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND} 个），已截断`),
    );
    themes.length = PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND;
  }
  if (skins.length > PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND) {
    issues.push(
      issue("SKINS_INVALID", `contributes.skins 超过单插件上限（${PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND} 个），已截断`),
    );
    skins.length = PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND;
  }
  if (backdrops.length > PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND) {
    issues.push(
      issue("BACKDROPS_INVALID", `contributes.backdrops 超过单插件上限（${PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND} 个），已截断`),
    );
    backdrops.length = PLUGIN_APPEARANCE_MAX_ITEMS_PER_KIND;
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
    ...(
      themes.length > 0 ||
      skins.length > 0 ||
      backdrops.length > 0 ||
      settings.length > 0 ||
      tools.length > 0 ||
      commands.length > 0 ||
      views.length > 0 ||
      hooks !== null
        ? {
            contributes: {
              ...(themes.length > 0 ? { themes } : {}),
              ...(skins.length > 0 ? { skins } : {}),
              ...(backdrops.length > 0 ? { backdrops } : {}),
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

// Validate one contributes.themes entry; a failed entry is skipped (non-fatal).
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
  if (!colors) {
    return bad(`主题 ${id} 的 colors 不符合主题套件契约：${themeKitRejection(src.colors) ?? "色值缺失"}`);
  }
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

function realPathOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

// Validate one contributes.skins entry; failed entries are skipped (non-fatal).
function validateSkinContribution(
  value: unknown,
): { skin: PluginSkinContribution | null; message: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { skin: null, message: "皮肤贡献必须是对象" };
  }
  const src = value as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!THEME_ID_RE.test(id)) {
    return { skin: null, message: `皮肤 id 非法：${JSON.stringify(src.id ?? null)}` };
  }
  const label = typeof src.label === "string" ? src.label.trim() : "";
  if (!label) {
    return { skin: null, message: `皮肤 ${id} 缺少 label` };
  }
  const style = typeof src.style === "string" ? src.style.trim() : "";
  if (!PLUGIN_SKIN_STYLE_ID_RE.test(style)) {
    return {
      skin: null,
      message: `皮肤 ${id} 的 style 必须是小写字母开头的短横线标识符：${JSON.stringify(src.style ?? null)}`,
    };
  }
  if (
    src.bubbleRadius !== undefined &&
    src.bubbleRadius !== "sharp" &&
    src.bubbleRadius !== "default" &&
    src.bubbleRadius !== "round"
  ) {
    return { skin: null, message: `皮肤 ${id} 的 bubbleRadius 必须是 sharp/default/round` };
  }
  if (src.cssFile !== undefined) {
    if (typeof src.cssFile !== "string" || !isSafeRelativePath(src.cssFile.trim())) {
      return { skin: null, message: `皮肤 ${id} 的 cssFile 必须是插件目录内的安全相对路径` };
    }
  }
  return {
    skin: {
      id,
      label,
      style,
      ...(src.bubbleRadius !== undefined ? { bubbleRadius: src.bubbleRadius } : {}),
      ...(typeof src.cssFile === "string" && src.cssFile.trim() ? { cssFile: src.cssFile.trim() } : {}),
    },
    message: null,
  };
}

// Validate one contributes.backdrops entry; failed entries are skipped (non-fatal).
function validateBackdropContribution(
  value: unknown,
): { backdrop: PluginBackdropContribution | null; message: string | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { backdrop: null, message: "背景贡献必须是对象" };
  }
  const src = value as Record<string, unknown>;
  const id = typeof src.id === "string" ? src.id.trim() : "";
  if (!THEME_ID_RE.test(id)) {
    return { backdrop: null, message: `背景 id 非法：${JSON.stringify(src.id ?? null)}` };
  }
  const label = typeof src.label === "string" ? src.label.trim() : "";
  if (!label) {
    return { backdrop: null, message: `背景 ${id} 缺少 label` };
  }
  const asset = typeof src.asset === "string" ? src.asset.trim() : "";
  if (!isSafeRelativePath(asset)) {
    return { backdrop: null, message: `背景 ${id} 的 asset 必须是插件目录内的安全相对路径` };
  }
  const ext = asset.slice(asset.lastIndexOf(".") + 1).toLowerCase();
  const allowedExts = PLUGIN_BACKDROP_ALLOWED_EXTENSIONS as readonly string[];
  if (!allowedExts.includes(ext)) {
    return {
      backdrop: null,
      message: `背景 ${id} 的 asset 扩展名必须是 ${PLUGIN_BACKDROP_ALLOWED_EXTENSIONS.join(" / ")}`,
    };
  }
  if (src.kind !== "image" && src.kind !== "video") {
    return { backdrop: null, message: `背景 ${id} 的 kind 必须是 image 或 video` };
  }
  const expectedMime = PLUGIN_BACKDROP_EXT_TO_MIME[ext as keyof typeof PLUGIN_BACKDROP_EXT_TO_MIME];
  const mime = typeof src.mime === "string" ? src.mime.trim().toLowerCase() : "";
  if (mime !== expectedMime) {
    return { backdrop: null, message: `背景 ${id} 的 mime 必须与 asset 扩展名一致（${ext} 对应 ${expectedMime}）` };
  }
  if (expectedMime.split("/")[0] !== src.kind) {
    return { backdrop: null, message: `背景 ${id} 的 kind 与 mime 前缀不一致` };
  }
  if (src.fit !== undefined && src.fit !== "cover" && src.fit !== "contain") {
    return { backdrop: null, message: `背景 ${id} 的 fit 必须是 cover 或 contain` };
  }
  if (src.scrimOpacity !== undefined) {
    const scrim = src.scrimOpacity;
    if (typeof scrim !== "number" || !Number.isFinite(scrim) || scrim < 0 || scrim > 90) {
      return { backdrop: null, message: `背景 ${id} 的 scrimOpacity 必须是 0-90 的数字` };
    }
  }
  if (src.mediaBlur !== undefined) {
    const blur = src.mediaBlur;
    if (typeof blur !== "number" || !Number.isFinite(blur) || blur < 0 || blur > 16) {
      return { backdrop: null, message: `背景 ${id} 的 mediaBlur 必须是 0-16 的数字` };
    }
  }
  return {
    backdrop: {
      id,
      label,
      asset,
      kind: src.kind,
      mime: expectedMime,
      ...(src.fit !== undefined ? { fit: src.fit } : {}),
      ...(src.scrimOpacity !== undefined ? { scrimOpacity: src.scrimOpacity as number } : {}),
      ...(src.mediaBlur !== undefined ? { mediaBlur: src.mediaBlur as number } : {}),
    },
    message: null,
  };
}

// Resolve a relative CSS file strictly inside the plugin directory. Rejects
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

// Resolve a web-component `uiFile` strictly inside the plugin directory and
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

// Resolve a backdrop asset strictly inside the plugin directory: safe relative
// path only, extension allowlist, size cap, and (for SVG) a static scan that
// rejects scripts / event handlers / remote references before anything is served.
export function resolveConfinedBackdropAsset(
  pluginDir: string,
  asset: string,
): { path: string | null; mime: string; sizeBytes: number; issues: PluginValidationIssue[] } {
  const fail = (i: PluginValidationIssue) => ({ path: null, mime: "", sizeBytes: 0, issues: [i] });
  if (!pluginDir || !isSafeRelativePath(asset)) {
    return fail(
      issue("ASSET_INVALID", `背景资源必须是插件目录内的安全相对路径，收到：${JSON.stringify(asset)}`),
    );
  }
  const ext = asset.slice(asset.lastIndexOf(".") + 1).toLowerCase();
  const allowedExts = PLUGIN_BACKDROP_ALLOWED_EXTENSIONS as readonly string[];
  if (!allowedExts.includes(ext)) {
    return fail(
      issue("ASSET_INVALID", `背景资源扩展名必须是 ${PLUGIN_BACKDROP_ALLOWED_EXTENSIONS.join(" / ")}`),
    );
  }
  const pluginReal = realPathOrNull(pluginDir);
  if (!pluginReal) {
    return fail(issue("ASSET_INVALID", "插件目录不存在"));
  }
  const resolved = resolve(pluginDir, asset);
  if (!isPathInside(resolved, pluginDir)) {
    return fail(issue("ASSET_INVALID", `背景资源解析后越出插件目录：${asset}`));
  }
  const fileReal = realPathOrNull(resolved);
  if (!fileReal) {
    return fail(issue("ASSET_INVALID", `背景资源不存在：${asset}`));
  }
  if (!isPathInside(fileReal, pluginReal)) {
    return fail(issue("ASSET_INVALID", `背景资源符号链接越出插件目录：${asset}`));
  }
  const st = statSync(fileReal);
  if (!st.isFile()) {
    return fail(issue("ASSET_INVALID", `背景资源不是普通文件：${asset}`));
  }
  if (st.size > PLUGIN_BACKDROP_MAX_ASSET_BYTES) {
    const mb = Math.round(PLUGIN_BACKDROP_MAX_ASSET_BYTES / (1024 * 1024));
    return fail(issue("ASSET_TOO_LARGE", `背景资源超过 ${mb} MB 上限（${st.size} 字节）`));
  }
  const mime = PLUGIN_BACKDROP_EXT_TO_MIME[ext as keyof typeof PLUGIN_BACKDROP_EXT_TO_MIME];
  if (ext === "svg") {
    const svgIssues = sanitizeBackdropSvg(readFileSync(fileReal, "utf8"), asset);
    if (svgIssues.length > 0) {
      return { path: null, mime: "", sizeBytes: 0, issues: svgIssues };
    }
  }
  return { path: fileReal, mime, sizeBytes: st.size, issues: [] };
}

// SVG 背景静态消毒：脚本、事件处理器、外链引用一律拒绝，防止把资源当页面直接打开时执行代码。
function sanitizeBackdropSvg(svg: string, asset: string): PluginValidationIssue[] {
  const issues: PluginValidationIssue[] = [];
  if (/<script[\s>]/i.test(svg)) {
    issues.push(issue("ASSET_UNSAFE", `SVG 背景包含脚本（<script>），已被安全拦截：${asset}`));
  }
  if (/javascript:/i.test(svg)) {
    issues.push(issue("ASSET_UNSAFE", `SVG 背景包含 javascript: 引用，已被安全拦截：${asset}`));
  }
  if (/\son[a-z]+\s*=/i.test(svg)) {
    issues.push(issue("ASSET_UNSAFE", `SVG 背景包含事件处理器属性（on*），已被安全拦截：${asset}`));
  }
  if (/<foreignObject[\s>]/i.test(svg)) {
    issues.push(issue("ASSET_UNSAFE", `SVG 背景包含 <foreignObject>，已被安全拦截：${asset}`));
  }
  if (/(?:xlink:)?href\s*=\s*["']\s*(?:(?:https?:)?\/\/|data:)/i.test(svg)) {
    issues.push(issue("ASSET_UNSAFE", `SVG 背景包含外部或 data: 引用，已被安全拦截：${asset}`));
  }
  return issues;
}

// 背景资源的服务地址（URL 路径逐段编码，禁止裸中文/空格绕过 confinement）。
export function pluginBackdropAssetUrl(pluginId: string, asset: string): string {
  const encoded = asset
    .split(/[\\/]+/)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/plugins/${encodeURIComponent(pluginId)}/assets/${encoded}`;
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

interface LoadedPlugin {
  entry: PluginInventoryEntry;
  manifest: PluginManifest | null;
  cssByTheme: Map<string, { css: string | null; issues: PluginValidationIssue[] }>;
  cssBySkin: Map<string, { css: string | null; issues: PluginValidationIssue[] }>;
  /** 逐个背景贡献的受限资源解析结果：assetPath 为 null 表示校验失败（原因在 issues）。 */
  backdropAssets: Map<string, { assetPath: string | null; issues: PluginValidationIssue[] }>;
}

// Trust-review metadata derived from the manifest: names and risk levels only, never secret values.
function trustReviewSummaries(manifest: PluginManifest | null): {
  envFallbacks: string[];
  tools: PluginInventoryEntry["tools"];
  views: PluginInventoryEntry["views"];
} {
  const settings = manifest?.contributes?.settings ?? [];
  const envFallbacks = settings
    .map((s) => s.envFallback)
    .filter((name): name is string => typeof name === "string" && name !== "");
  return {
    envFallbacks,
    tools: (manifest?.contributes?.tools ?? []).map((t) => ({
      name: t.name,
      title: t.title,
      risk_level: t.riskLevel,
    })),
    views: (manifest?.contributes?.views ?? []).map((v) => ({
      id: v.id,
      title: v.title,
      renderer: v.renderer,
      ui_file: v.uiFile ?? null,
    })),
  };
}

export interface DiscoveredPlugin {
  entry: PluginInventoryEntry;
  manifest: PluginManifest | null;
}

function globalPluginsRoot(opts: PluginManagerOptions): string {
  const home = resolve(opts.homeDir ?? homedir());
  return join(home, ".muiltchat", "plugins");
}

// Real (on-disk) builtin plugins shipped with the server build.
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

// Composite state key mirroring the `plugin_states` PK: one row per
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

// State lookup for one (plugin, scope, project) slot. `exact` is the row written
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

// Default trust for a plugin with no persisted state: project-local
function defaultTrusted(scope: PluginScope): boolean {
  return scope !== "project";
}


// ---- 预装外观包生命周期（卸载标记 / 物化 / 市场目录） --------------------------

function isPreinstalledUninstalled(db: DB, pluginId: string): boolean {
  const row = db.prepare(`SELECT 1 AS mark FROM preinstalled_uninstalls WHERE plugin_id = ?`).get(pluginId);
  return row !== undefined;
}

function markPreinstalledUninstalled(db: DB, pluginId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO preinstalled_uninstalls (plugin_id, uninstalled_at) VALUES (?, ?)`,
  ).run(pluginId, nowIso());
}

function unmarkPreinstalledUninstalled(db: DB, pluginId: string): void {
  db.prepare(`DELETE FROM preinstalled_uninstalls WHERE plugin_id = ?`).run(pluginId);
}

// 物化缺失的预装包：已安装（manifest 在盘上）或被用户显式卸载（标记在）都跳过，
// 因此「首次启动自带」与「卸载后不再偷偷回来」两条行为同时成立。
export function ensurePreinstalledPlugins(db: DB, opts: PluginManagerOptions = {}): void {
  const root = globalPluginsRoot(opts);
  for (const def of PREINSTALLED_PACKS) {
    if (isPreinstalledUninstalled(db, def.manifest.id)) continue;
    if (existsSync(join(root, def.manifest.id, MANIFEST_FILE))) continue;
    try {
      materializePreinstalledPack(root, def);
    } catch (err) {
      logger.warn({ err, plugin: def.manifest.id }, "failed to materialize preinstalled plugin pack");
    }
  }
}

// 插件市场目录：预装包的安装状态 + 贡献计数 + 资源占用，供市场页浏览与恢复安装。
export function listPluginMarketplace(
  db: DB,
  opts: PluginManagerOptions = {},
): PluginMarketplaceResponse {
  const inv = listPluginInventory(db, opts);
  const entries = PREINSTALLED_PACKS.map((def) => {
    const installedEntry =
      inv.plugins.find((p) => p.id === def.manifest.id && p.scope === "global") ?? null;
    return {
      id: def.manifest.id,
      name: def.manifest.name,
      version: def.manifest.version,
      description: def.manifest.description ?? null,
      author: def.manifest.author ?? null,
      category: resolvePluginCategory(def.manifest),
      preinstalled: true as const,
      permissions: def.manifest.permissions ?? [],
      theme_count: def.manifest.contributes?.themes?.length ?? 0,
      skin_count: def.manifest.contributes?.skins?.length ?? 0,
      backdrop_count: def.manifest.contributes?.backdrops?.length ?? 0,
      size_bytes: preinstalledPackSizeBytes(def),
      installed: installedEntry !== null,
      enabled: installedEntry?.enabled ?? false,
    };
  });
  return { entries, listed_at: nowIso() };
}

// 从市场目录安装（含恢复已卸载的预装包）：清掉卸载标记后重新物化。
export function installPluginFromMarketplace(
  db: DB,
  pluginId: string,
  opts: PluginManagerOptions = {},
): InstallPluginFromMarketplaceResponse {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  const def = PREINSTALLED_PACKS.find((p) => p.manifest.id === pluginId);
  if (!def) throw makeHttpErr(404, `市场目录中没有该插件：${pluginId}`);
  const root = globalPluginsRoot(opts);
  if (existsSync(join(root, def.manifest.id, MANIFEST_FILE))) {
    throw makeHttpErr(409, `插件已安装：${def.manifest.name}`);
  }
  unmarkPreinstalledUninstalled(db, def.manifest.id);
  materializePreinstalledPack(root, def);
  publishLiveEvent({
    type: "plugin.updated",
    payload: { plugin_id: def.manifest.id, action: "installed" },
  });
  const found = findLoadedPlugin(db, def.manifest.id, opts, { scope: "global" });
  if (!found) throw makeHttpErr(500, "安装后未能重新发现插件");
  return { plugin: found.entry };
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
      // 会话皮肤 cssFile 与主题走同一套受限解析 + 消毒；背景资源按贡献逐个做
      // 路径/符号链接/扩展名/大小/SVG 消毒校验，失败均记为插件 issue（不炸别的贡献）。
      const cssBySkin = new Map<string, { css: string | null; issues: PluginValidationIssue[] }>();
      for (const skin of manifest?.contributes?.skins ?? []) {
        const skinCss = skin.cssFile
          ? resolveConfinedCssFile(fullDir, skin.cssFile)
          : null;
        if (!skinCss || !skinCss.path) {
          const skinIssues = skinCss ? skinCss.issues : [];
          cssBySkin.set(skin.id, { css: null, issues: skinIssues });
          issues.push(...skinIssues);
          continue;
        }
        const skinGuard = sanitizePluginCss(readFileSync(skinCss.path, "utf8"));
        cssBySkin.set(skin.id, { css: skinGuard.css, issues: skinGuard.issues });
        issues.push(...skinGuard.issues);
      }
      const backdropAssets = new Map<string, { assetPath: string | null; issues: PluginValidationIssue[] }>();
      for (const backdrop of manifest?.contributes?.backdrops ?? []) {
        const confined = resolveConfinedBackdropAsset(fullDir, backdrop.asset);
        if (!confined.path) {
          backdropAssets.set(backdrop.id, { assetPath: null, issues: confined.issues });
          issues.push(...confined.issues);
          continue;
        }
        backdropAssets.set(backdrop.id, { assetPath: confined.path, issues: [] });
      }
      const kind = manifest?.kind ?? "declarative";
      const trustRequired = kind === "executable" && scope === "project";
      const { exact, general } = lookupPluginState(states, id, scope, projectId);
      const trustReview = trustReviewSummaries(manifest);
      out.push({
        entry: {
          id,
          name: manifest?.name ?? entryName,
          version: manifest?.version ?? "0.0.0",
          description: manifest?.description ?? null,
          author: manifest?.author ?? null,
          kind,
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
          skin_count: manifest?.contributes?.skins?.length ?? 0,
          backdrop_count: manifest?.contributes?.backdrops?.length ?? 0,
          tool_count: manifest?.contributes?.tools?.length ?? 0,
          settings_count: manifest?.contributes?.settings?.length ?? 0,
          command_count: manifest?.contributes?.commands?.length ?? 0,
          view_count: manifest?.contributes?.views?.length ?? 0,
          permissions: manifest?.permissions ?? [],
          env_fallbacks: trustReview.envFallbacks,
          tools: trustReview.tools,
          views: trustReview.views,
          trusted: exact ? exact.trusted : defaultTrusted(scope),
          trust_required: trustRequired,
          last_error: general ? general.lastError : null,
          writable: manifest !== null && scope !== "builtin",
          preinstalled: scope === "global" && preinstalledPackIds().has(id),
        },
        manifest,
        cssByTheme,
        cssBySkin,
        backdropAssets,
      });
    } catch (err) {
      logger.debug({ err, manifestPath }, "plugin directory skipped after read failure");
    }
  }
  return out;
}

function scanPlugins(db: DB, opts: PluginManagerOptions = {}): LoadedPlugin[] {
  const states = loadPluginStateRows(db);
  // 首次扫描即物化出厂预装外观包（用户显式卸载过的除外）——预装包与第三方插件
  // 走完全相同的目录布局、manifest 校验与状态存储，市场里卸载后随时可恢复安装。
  ensurePreinstalledPlugins(db, opts);
  // builtin 作用域只保留随包发布的可执行参考插件（如 GitHub 工具）；预装外观包
  // 物化在全局根目录，与第三方插件同场竞技，靠作用域优先级解析同 id 覆盖。
  const builtins: LoadedPlugin[] = [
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

// Full discovery result (inventory entries + parsed manifests).
export function listDiscoveredPlugins(db: DB, opts: PluginManagerOptions = {}): DiscoveredPlugin[] {
  return scanPlugins(db, opts).map(({ entry, manifest }) => ({ entry, manifest }));
}

function pickWinningPlugin<T extends { entry: PluginInventoryEntry; manifest: PluginManifest | null }>(
  matches: T[],
): T | null {
  if (matches.length === 0) return null;
  const builtin = matches.find((p) => p.entry.scope === "builtin" && p.entry.valid);
  if (builtin) return builtin;
  const ordered = [...matches].sort(
    (a, b) => SCOPE_PRIORITY[b.entry.scope] - SCOPE_PRIORITY[a.entry.scope],
  );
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

// Look up one discovered plugin by id (builtin wins over shadow; else most specific scope).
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

// Activation eligibility shared by the Extension Host and HTTP routes:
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

// 主题/皮肤/背景解析共用的作用域排序（builtin → global → project，后写覆盖前写）。
function sortLoadedByScope(loaded: LoadedPlugin[]): LoadedPlugin[] {
  return [...loaded].sort(
    (a, b) => SCOPE_PRIORITY[a.entry.scope] - SCOPE_PRIORITY[b.entry.scope],
  );
}

// 会话皮肤解析：启用且有效的插件贡献的皮肤（带消毒后的可选 CSS 与圆角预设）。
function resolveSkins(loaded: LoadedPlugin[]): ResolvedPluginSkin[] {
  const bySkinId = new Map<string, ResolvedPluginSkin>();
  const ordered = sortLoadedByScope(loaded);
  for (const plugin of ordered) {
    if (!plugin.entry.enabled || !plugin.entry.valid || !plugin.manifest) continue;
    for (const skin of plugin.manifest.contributes?.skins ?? []) {
      const css = plugin.cssBySkin.get(skin.id) ?? { css: null, issues: [] };
      bySkinId.set(`${plugin.entry.id}:${skin.id}`, {
        id: `${plugin.entry.id}:${skin.id}`,
        skin_id: skin.id,
        plugin_id: plugin.entry.id,
        plugin_scope: plugin.entry.scope,
        label: skin.label,
        style: skin.style,
        bubble_radius: skin.bubbleRadius ?? null,
        css: css.css,
        css_issues: css.issues,
      });
    }
  }
  return [...bySkinId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// 背景解析：启用且有效的插件贡献的背景（受限资源经 /plugins/:id/assets 按需服务）。
function resolveBackdrops(loaded: LoadedPlugin[]): ResolvedPluginBackdrop[] {
  const byBackdropId = new Map<string, ResolvedPluginBackdrop>();
  const ordered = sortLoadedByScope(loaded);
  for (const plugin of ordered) {
    if (!plugin.entry.enabled || !plugin.entry.valid || !plugin.manifest) continue;
    for (const backdrop of plugin.manifest.contributes?.backdrops ?? []) {
      const assetInfo = plugin.backdropAssets.get(backdrop.id);
      if (!assetInfo || assetInfo.assetPath === null) continue;
      byBackdropId.set(`${plugin.entry.id}:${backdrop.id}`, {
        id: `${plugin.entry.id}:${backdrop.id}`,
        backdrop_id: backdrop.id,
        plugin_id: plugin.entry.id,
        plugin_scope: plugin.entry.scope,
        label: backdrop.label,
        kind: backdrop.kind,
        mime: backdrop.mime,
        asset_url: pluginBackdropAssetUrl(plugin.entry.id, backdrop.asset),
        fit: backdrop.fit ?? "cover",
        scrim_opacity: backdrop.scrimOpacity ?? 58,
        media_blur: backdrop.mediaBlur ?? 0,
      });
    }
  }
  return [...byBackdropId.values()].sort((a, b) => a.id.localeCompare(b.id));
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

// Scan all plugin scopes and return the full inventory plus resolved themes.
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
    skins: resolveSkins(loaded),
    backdrops: resolveBackdrops(loaded),
    scanned_at: nowIso(),
  };
}

// Enabled, valid, AND activation-eligible (trusted) executable plugins.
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

// Commands contributed by enabled executable plugins (HTTP + palette).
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

// Lightweight views contributed by enabled executable plugins.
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

// Validate + normalize an optional scope discriminator. Accepts typed request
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
  if (scope === "project" && (projectId === undefined || projectId === null)) {
    throw makeHttpErr(400, "scope=project 时必须同时提供 project_id");
  }
  if (scope !== undefined && scope !== "project" && projectId !== undefined && projectId !== null) {
    throw makeHttpErr(400, `project_id 仅在 scope=project 时有效：${JSON.stringify(scope)}`);
  }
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

// Same-id deployments in several scopes make a scope-less write ambiguous:
function requireUnambiguousSelection(
  sel: { scope?: PluginScope },
  matches: LoadedPlugin[],
): void {
  if (sel.scope !== undefined || matches.filter((m) => m.entry.valid).length <= 1) return;
  throw makeHttpErr(400, "该插件 ID 存在于多个作用域，操作时必须提供 scope（scope=project 还需 project_id）");
}

// Shared resolution for every mutating plugin action: parse the scope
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

// Scope guards every deletion path enforces (shared by core + pre-flight).
function assertDeletable(found: LoadedPlugin): void {
  if (found.entry.scope === "builtin") {
    throw makeHttpErr(403, "内置插件不可删除");
  }
  if (found.entry.scope === "project") {
    throw makeHttpErr(400, "项目级插件请在仓库的 .conflux/plugins 目录中手动管理");
  }
}

// Side-effect-free pre-flight for mutating HTTP routes: everything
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

export function togglePluginEnabled(
  db: DB,
  pluginId: string,
  req: TogglePluginRequest,
  opts: PluginManagerOptions = {},
): { plugin: PluginInventoryEntry } {
  if (!pluginId?.trim()) throw makeHttpErr(400, "plugin id is required");
  const { sel, found } = resolveForMutation(db, pluginId, opts, req);
  const enabled = Boolean(req?.enabled);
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

// Workspace trust approval for project-local executable plugins. Trusting is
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
  if (!colors) throw makeHttpErr(400, `colors 不符合主题套件契约：${themeKitRejection(body.colors) ?? "色值缺失"}`);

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
  // 出厂预装包的 id 一并保护：不允许新建插件冒用预装包 id。
  if (preinstalledPackIds().has(id)) {
    throw makeHttpErr(409, `该 id 属于出厂预装外观包：${id}（市场里可直接安装）`);
  }
  if (existsSync(targetDir) || findLoadedPlugin(db, id, opts)) {
    throw makeHttpErr(409, `插件 id 已存在：${id}`);
  }

  const manifest: PluginManifest = {
    id,
    name,
    version: "0.1.0",
    description: `用户创建的 UI 主题插件：${label}`,
    author: "Conflux 用户",
    kind: "declarative",
    permissions: [PLUGIN_APPEARANCE_PERMISSIONS.themes],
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
    if (!colors) {
      throw makeHttpErr(400, `colors 不符合主题套件契约：${themeKitRejection(body.colors) ?? "色值缺失"}`);
    }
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
  // 预装包被显式卸载：先落卸载标记，避免后续扫描（包括本函数随后的 re-scan
  // 触发的 ensurePreinstalledPlugins）把它重新物化；市场里的「恢复安装」会清掉标记。
  if (preinstalledPackIds().has(pluginId) && found.entry.scope === "global") {
    markPreinstalledUninstalled(db, pluginId);
  }
  db.prepare(`DELETE FROM plugin_states WHERE plugin_id = ? AND scope = ? AND project_id = ?`).run(
    pluginId,
    found.entry.scope,
    found.entry.project_id ?? 0,
  );
  const remaining = loadedPluginMatches(db, pluginId, opts, {});
  const survivor = pickWinningPlugin(remaining);
  const scopedStateSlots = db
    .prepare(`SELECT COUNT(*) AS n FROM plugin_states WHERE plugin_id = ? AND scope != ''`)
    .get(pluginId) as { n: number };
  if (!survivor && scopedStateSlots.n === 0) {
    db.prepare(`DELETE FROM plugin_settings WHERE plugin_id = ?`).run(pluginId);
    db.prepare(`DELETE FROM plugin_states WHERE plugin_id = ?`).run(pluginId);
    for (const tool of found.manifest?.contributes?.tools ?? []) {
      db.prepare(`DELETE FROM tool_policies WHERE tool_name = ?`).run(tool.name);
    }
  } else if (survivor) {
    const survivorTools = new Set(
      remaining.flatMap((m) => m.manifest?.contributes?.tools?.map((t) => t.name) ?? []),
    );
    for (const tool of found.manifest?.contributes?.tools ?? []) {
      if (!survivorTools.has(tool.name)) {
        db.prepare(`DELETE FROM tool_policies WHERE tool_name = ?`).run(tool.name);
      }
    }
  }
  publishLiveEvent({ type: "plugin.updated", payload: { plugin_id: pluginId, action: "deleted" } });
  return { deleted: found.entry.dir };
}
