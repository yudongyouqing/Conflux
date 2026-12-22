import type {
  BackdropFit,
  BackdropMediaKind,
  WorkspaceAppearanceConfig,
  WorkspaceBubbleRadius,
  WorkspaceSkinStyle,
} from "@conflux/shared";

/** 可注入的主题根：真实 HTMLElement 或测试用的结构化替身 */
type ThemeRoot = { dataset: Record<string, string | undefined>; style: { setProperty(key: string, value: string): void; removeProperty(key: string): void } };
/** 深浅同步到桌面原生控件（macOS 菜单栏/右键菜单跟随应用主题而非 OS 外观），并透传
 *  纸面底色供桌面端同步原生窗口 Frame-0 底色；纯浏览器环境没有该桥，静默跳过 */
function syncNativeChrome(mode: "dark" | "light", bgHex?: string): void {
  const bridge = (globalThis as { confluxDesktop?: { setNativeTheme?: (mode: string, bg?: string | null) => void } })
    .confluxDesktop;
  bridge?.setNativeTheme?.(mode, bgHex);
}

/** 启动外观缓存键：首帧预载脚本（public/theme-preload.js）在页面解析前读取 */
export const BOOT_THEME_KEY = "conflux.boot-theme";

/** 把「明暗 + 纸面底色」落到 localStorage，供下次启动的首帧预载同步取用 */
function persistBootTheme(storage: Storage, mode: "dark" | "light", bg: string): void {
  try {
    storage.setItem(BOOT_THEME_KEY, JSON.stringify({ mode, bg }));
  } catch {
    /* storage unavailable */
  }
}

/** 启动即按激活色板与外观配置落令牌（幂等）。 */
export function installTheme(win: Window = window): () => void {
  refreshTokenApplication(win.localStorage, win.document.documentElement);
  applyWorkspaceAppearance(loadWorkspaceAppearance(win.localStorage), win.document.documentElement);
  return () => {};
}

// ---- 自定义主题：令牌色板可导入/可切换 -------------------------------------

export interface ThemeColors {
  ink: string;
  paper: string; surface: string;
  line: string; lineStrong: string;
  accent: string; accentDeep: string; accentSoft: string;
}
export interface CustomTheme { name: string; colors: ThemeColors }

const HEX = /^#[0-9a-f]{6}$/i;
const COLOR_KEYS = [
  "ink",
  "paper", "surface",
  "line", "lineStrong",
  "accent", "accentDeep", "accentSoft",
] as const;
type ColorKey = (typeof COLOR_KEYS)[number];

/** CSS 变量名映射（:root 里以 rgb 通道三元组存放，支持 α 修饰符） */
const CSS_VAR: Record<ColorKey, string> = {
  ink: "--tk-ink",
  paper: "--tk-paper", surface: "--tk-surface",
  line: "--tk-line", lineStrong: "--tk-line-strong",
  accent: "--tk-accent", accentDeep: "--tk-accent-deep", accentSoft: "--tk-accent-soft",
};


export function hexToChannels(hex: string): string | null {
  const m = HEX.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(hex.trim().slice(1), 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}

function relativeLuminance(hex: string): number {
  const channels = hexToChannels(hex)?.split(" ").map(Number) ?? [0, 0, 0];
  const linear = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

/** Use one legible foreground through both the normal and hover button states.
 * Derived at application time so imported palettes keep their eight-key format. */
function accentForeground(colors: ThemeColors): string {
  const backgrounds = [colors.accent, colors.accentDeep].map(relativeLuminance);
  const score = (foreground: string) => {
    const luminance = relativeLuminance(foreground);
    return Math.min(
      ...backgrounds.map((background) =>
        (Math.max(luminance, background) + 0.05) / (Math.min(luminance, background) + 0.05)),
    );
  };
  return score("#ffffff") >= score("#0d121c") ? "255 255 255" : "13 18 28";
}

/** 全部 8 个必需键都是合法 hex 才通过；legacy 键忽略，多退少补不猜默认值 */
export function normalizeThemeColors(value: unknown): ThemeColors | null {
  if (!value || typeof value !== "object") return null;
  const src = value as Record<string, unknown>;
  const out: Partial<Record<ColorKey, string>> = {};
  for (const key of COLOR_KEYS) {
    const v = src[key];
    if (typeof v !== "string" || !HEX.test(v.trim())) return null;
    out[key] = v.trim().toLowerCase();
  }
  return out as ThemeColors;
}

type StyleTarget = ThemeRoot;

function mixHexToChannels(hexA: string, hexB: string, weightB: number): string | null {
  const a = hexToChannels(hexA)?.split(" ").map(Number);
  const b = hexToChannels(hexB)?.split(" ").map(Number);
  if (!a || !b) return null;
  const w = Math.max(0, Math.min(1, weightB));
  const r = Math.round(a[0] * (1 - w) + b[0] * w);
  const g = Math.round(a[1] * (1 - w) + b[1] * w);
  const bl = Math.round(a[2] * (1 - w) + b[2] * w);
  return `${r} ${g} ${bl}`;
}

/** 把色板写入 CSS 变量；null = 清除覆盖，回到 :root 默认 */
export function applyThemeColors(root: StyleTarget = document.documentElement, colors: ThemeColors | null): void {
  for (const key of COLOR_KEYS) {
    const varName = CSS_VAR[key];
    if (!colors) root.style.removeProperty(varName);
    else {
      const channels = hexToChannels(colors[key]);
      if (channels) root.style.setProperty(varName, channels);
      else root.style.removeProperty(varName);
    }
  }
  if (colors) {
    const dark = isDarkPaper(colors);
    // Derive rail & elevated surface directly from the active palette so custom
    // themes (e.g. 森林树冠, 海洋深处, 终端蓝黑) tint the rail, floating composer,
    // user bubbles, and pill controls coherently instead of falling back to neutral gray.
    const rail = dark
      ? mixHexToChannels(colors.paper, "#000000", 0.18)
      : mixHexToChannels(colors.paper, colors.line, 0.38);
    const elev = dark
      ? mixHexToChannels(colors.surface, colors.lineStrong, 0.42)
      : mixHexToChannels(colors.paper, colors.surface, 0.25);
    if (rail) root.style.setProperty("--tk-rail", rail);
    else root.style.removeProperty("--tk-rail");
    if (elev) root.style.setProperty("--tk-elev", elev);
    else root.style.removeProperty("--tk-elev");
    root.style.setProperty("--tk-on-accent", accentForeground(colors));
  } else {
    root.style.removeProperty("--tk-rail");
    root.style.removeProperty("--tk-elev");
    root.style.removeProperty("--tk-on-accent");
  }
  // Clear the temporary Frame-0 preload inline background once full CSS tokens are active.
  root.style.removeProperty("background-color");
}

// 内置预设：默认采用暖炭黑深色与浅色黑白单色主操作体系
export const BUILTIN_THEMES: CustomTheme[] = [
  { name: "暗黑（默认）", colors: { ink: "#eeeef2", paper: "#17171b", surface: "#1f1f24", line: "#2e2e36", lineStrong: "#40404c", accent: "#f4f4f8", accentDeep: "#ffffff", accentSoft: "#2f2f38" } },
  { name: "浅色", colors: { ink: "#121216", paper: "#f9f9fb", surface: "#ffffff", line: "#eaebf0", lineStrong: "#d6d8e0", accent: "#121216", accentDeep: "#000000", accentSoft: "#ecedf2" } },
  { name: "汇流蓝", colors: { ink: "#111827", paper: "#f7f8fa", surface: "#ffffff", line: "#e6e8ee", lineStrong: "#cdd2df", accent: "#4353ff", accentDeep: "#3341e0", accentSoft: "#eef0ff" } },
  { name: "海洋深处", colors: { ink: "#0f2440", paper: "#eef4f8", surface: "#ffffff", line: "#d8e3ec", lineStrong: "#b9cbdc", accent: "#0e7490", accentDeep: "#0b5a6e", accentSoft: "#e0f2f7" } },
  { name: "森林树冠", colors: { ink: "#1d2a20", paper: "#f1f6f1", surface: "#ffffff", line: "#dce7dc", lineStrong: "#b9cdb9", accent: "#2f6b4f", accentDeep: "#24523c", accentSoft: "#e3f0e6" } },
  { name: "指挥台深色", colors: { ink: "#f1f5f9", paper: "#0e1015", surface: "#171a23", line: "#232836", lineStrong: "#323a4e", accent: "#10b981", accentDeep: "#059669", accentSoft: "#10362c" } },
  { name: "终端蓝黑", colors: { ink: "#eceff5", paper: "#0b0d12", surface: "#12151e", line: "#1f2432", lineStrong: "#2f374a", accent: "#7e8cff", accentDeep: "#6978ff", accentSoft: "#1b203a" } },
];

/** 纸面色亮度判定：paper 偏暗即视为深色主题（决定 data-theme 联动） */
function isDarkPaper(colors: ThemeColors): boolean {
  const channels = hexToChannels(colors.paper);
  if (!channels) return false;
  const [r, g, b] = channels.split(" ").map(Number);
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

export const CUSTOM_THEMES_KEY = "conflux.custom-themes";
export const ACTIVE_CUSTOM_THEME_KEY = "conflux.active-custom-theme";

export function listCustomThemes(storage: Storage = window.localStorage): CustomTheme[] {
  try {
    const raw = JSON.parse(storage.getItem(CUSTOM_THEMES_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((t) => {
        const colors = normalizeThemeColors((t as CustomTheme)?.colors);
        const name = typeof (t as CustomTheme)?.name === "string" ? (t as CustomTheme).name : null;
        return name && colors ? { name, colors } : null;
      })
      .filter((t): t is CustomTheme => t !== null);
  } catch {
    return [];
  }
}

export function saveCustomTheme(theme: CustomTheme, storage: Storage = window.localStorage): void {
  const rest = listCustomThemes(storage).filter((t) => t.name !== theme.name);
  try {
    storage.setItem(CUSTOM_THEMES_KEY, JSON.stringify([...rest, theme]));
  } catch {
    /* quota exceeded or private mode */
  }
}

export function deleteCustomTheme(name: string, storage: Storage = window.localStorage): void {
  try {
    storage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(listCustomThemes(storage).filter((t) => t.name !== name)));
  } catch {
    /* storage unavailable */
  }
}

export function getActiveCustomThemeName(storage: Storage = window.localStorage): string | null {
  try {
    return storage.getItem(ACTIVE_CUSTOM_THEME_KEY);
  } catch {
    return null;
  }
}

/** Temporarily suppress CSS transitions during a theme swap so colors change cleanly in 1 frame. */
function suppressThemeTransitions(root: StyleTarget): void {
  const el = root as unknown as { classList?: DOMTokenList };
  if (!el.classList || typeof window === "undefined") return;
  el.classList.add("cfx-theme-switching");
  // Force a style flush before restoring transitions on the next animation frame.
  void (typeof document !== "undefined" && document.documentElement?.offsetHeight);
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        el.classList?.remove("cfx-theme-switching");
      });
    });
  } else {
    el.classList.remove("cfx-theme-switching");
  }
}

/** 激活某个主题（写偏好并立即应用）；null 回到默认汇流蓝。
 *  深色色板会联动 data-theme（原生控件 color-scheme 跟随）。
 *  显式选择内置/自定义主题会同时退出插件主题（卸载插件 CSS）。 */
export function setActiveCustomTheme(name: string | null, storage: Storage = window.localStorage, root: StyleTarget = document.documentElement): void {
  suppressThemeTransitions(root);
  clearActivePluginTheme(storage);
  if (name !== null) {
    const theme = listCustomThemes(storage).find((t) => t.name === name) ?? BUILTIN_THEMES.find((t) => t.name === name);
    if (!theme) return;
    try {
      storage.setItem(ACTIVE_CUSTOM_THEME_KEY, name);
    } catch {
      /* still apply in-memory for this session */
    }
    const mode = isDarkPaper(theme.colors) ? "dark" : "light";
    root.dataset.theme = mode;
    persistBootTheme(storage, mode, theme.colors.paper);
    syncNativeChrome(mode, theme.colors.paper);
    applyThemeColors(root, theme.colors);
    return;
  }
  try {
    storage.removeItem(ACTIVE_CUSTOM_THEME_KEY);
  } catch {
    /* ignore */
  }
  refreshTokenApplication(storage, root);
}

/** 启动时恢复上次激活的自定义主题（无则保持 :root 默认） */
export function applySavedCustomTheme(storage: Storage = window.localStorage, root: StyleTarget = document.documentElement): void {
  refreshTokenApplication(storage, root);
}

/**
 * 令牌应用的唯一入口：色板是明暗的唯一真相源。
 * - 激活深色色板 → 内联令牌 + data-theme=dark（原生控件跟随）
 * - 激活浅色色板 → 内联令牌 + data-theme=light
 * - 无激活色板 → 清内联走默认深色（暗黑（默认））；旧 conflux.theme 偏好不再读取
 * 同时把启动外观（明暗 + 纸面底色）写入 conflux.boot-theme，供下次启动首帧预载取用。
 */
export function refreshTokenApplication(storage: Storage = window.localStorage, root: StyleTarget = document.documentElement): void {
  const name = getActiveCustomThemeName(storage);
  const theme = name === null || name === BUILTIN_THEMES[0].name
    ? null
    : listCustomThemes(storage).find((t) => t.name === name) ?? BUILTIN_THEMES.find((t) => t.name === name) ?? null;
  if (theme) {
    const mode = isDarkPaper(theme.colors) ? "dark" : "light";
    root.dataset.theme = mode;
    persistBootTheme(storage, mode, theme.colors.paper);
    syncNativeChrome(mode, theme.colors.paper);
    applyThemeColors(root, theme.colors);
    return;
  }
  root.dataset.theme = "dark";
  persistBootTheme(storage, "dark", "#17171b");
  syncNativeChrome("dark", "#17171b");
  applyThemeColors(root, null);
}

// ---- 插件主题：8 键色板 + 可选 styles.css 挂载 / 安全模式恢复 ----------------

/** 插件自定义 CSS 的唯一挂载点（data-conflux-plugin-theme 记录来源主题） */
export const PLUGIN_THEME_CSS_ID = "conflux-plugin-theme-css";

/** 当前激活的插件主题 id 持久化键（仅存 id，主题数据每次从服务端拉取校验） */
export const ACTIVE_PLUGIN_THEME_KEY = "conflux.active-plugin-theme";

/** 与服务端 ResolvedPluginTheme 结构兼容的输入（不引入反向依赖） */
export interface PluginThemeInput {
  id: string;
  label?: string;
  appearance: "dark" | "light";
  colors: ThemeColors;
  css?: string | null;
}

/** 可注入的 DOM 文档（测试用 JSDOM 替身） */
type PluginDoc = { createElement: (tag: string) => HTMLElement; getElementById: (id: string) => HTMLElement | null; head: HTMLElement };

function pluginDoc(): PluginDoc {
  return document;
}

/** 立即卸载插件主题 CSS（若挂载过）；不改动色板与偏好 */
export function clearPluginThemeCss(doc: PluginDoc = pluginDoc()): void {
  const el = doc.getElementById(PLUGIN_THEME_CSS_ID);
  if (el) el.remove();
}

function mountPluginThemeCss(themeId: string, css: string, doc: PluginDoc): void {
  clearPluginThemeCss(doc);
  const style = doc.createElement("style");
  style.id = PLUGIN_THEME_CSS_ID;
  style.setAttribute("data-conflux-plugin-theme", themeId);
  style.textContent = css;
  doc.head.appendChild(style);
}

/** 读取持久化的激活插件主题 id（无则 null） */
export function getActivePluginThemeId(storage: Storage = window.localStorage): string | null {
  try {
    return storage.getItem(ACTIVE_PLUGIN_THEME_KEY);
  } catch {
    return null;
  }
}

/** 应用一个插件主题：8 键色板 + 挂载安全 CSS；保留 Frame-0 预载与原生 chrome 同步 */
export function applyPluginTheme(
  theme: PluginThemeInput,
  storage: Storage = window.localStorage,
  root: StyleTarget = document.documentElement,
  doc: PluginDoc = pluginDoc(),
): void {
  suppressThemeTransitions(root);
  try {
    storage.setItem(ACTIVE_PLUGIN_THEME_KEY, theme.id);
    storage.removeItem(ACTIVE_CUSTOM_THEME_KEY);
  } catch {
    /* still apply in-memory for this session */
  }
  const mode = theme.appearance === "light" ? "light" : "dark";
  root.dataset.theme = mode;
  persistBootTheme(storage, mode, theme.colors.paper);
  syncNativeChrome(mode, theme.colors.paper);
  applyThemeColors(root, theme.colors);
  if (typeof theme.css === "string" && theme.css.length > 0) {
    mountPluginThemeCss(theme.id, theme.css, doc);
  } else {
    clearPluginThemeCss(doc);
  }
}

/** 退出插件主题（卸载 CSS、清除持久化 id），回到内置主题应用逻辑 */
export function setActivePluginTheme(
  theme: PluginThemeInput | null,
  storage: Storage = window.localStorage,
  root: StyleTarget = document.documentElement,
  doc: PluginDoc = pluginDoc(),
): void {
  if (theme) {
    applyPluginTheme(theme, storage, root, doc);
    return;
  }
  clearActivePluginTheme(storage, doc);
  refreshTokenApplication(storage, root);
}

function clearActivePluginTheme(storage: Storage, doc?: PluginDoc): void {
  try {
    storage.removeItem(ACTIVE_PLUGIN_THEME_KEY);
  } catch {
    /* ignore */
  }
  if (doc || typeof document !== "undefined") {
    clearPluginThemeCss(doc ?? document);
  }
}

/**
 * 安全模式：一键卸载插件 CSS 并恢复内置默认主题（暗黑）。
 * 同时清空插件主题与自定义主题偏好，保证回到已知可用状态。
 */
export function resetThemeSafeMode(
  storage: Storage = window.localStorage,
  root: StyleTarget = document.documentElement,
  doc: PluginDoc = pluginDoc(),
): void {
  clearPluginThemeCss(doc);
  try {
    storage.removeItem(ACTIVE_PLUGIN_THEME_KEY);
    storage.removeItem(ACTIVE_CUSTOM_THEME_KEY);
    storage.removeItem(WORKSPACE_APPEARANCE_KEY);
  } catch {
    /* ignore */
  }
  refreshTokenApplication(storage, root);
  applyWorkspaceAppearance(DEFAULT_WORKSPACE_APPEARANCE, root);
  emitWorkspaceAppearanceChanged(DEFAULT_WORKSPACE_APPEARANCE);
}

/**
 * 启动/刷新时对账：持久化的插件主题 id 若仍存在于（且来自启用插件的）
 * 服务端主题列表则重新应用，否则优雅回退并清除残留偏好。
 */
export function reconcilePersistedPluginTheme(
  themes: PluginThemeInput[],
  storage: Storage = window.localStorage,
  root: StyleTarget = document.documentElement,
  doc: PluginDoc = pluginDoc(),
): PluginThemeInput | null {
  const persisted = getActivePluginThemeId(storage);
  if (!persisted) return null;
  const found = themes.find((t) => t.id === persisted);
  if (!found) {
    clearActivePluginTheme(storage, doc);
    return null;
  }
  applyPluginTheme(found, storage, root, doc);
  return found;
}

// ---- 工作区表层皮肤与媒体背景配置（仅存轻量偏好，二进制媒体由服务端托管） ----

export const WORKSPACE_APPEARANCE_KEY = "conflux.workspace-appearance";
export const APPEARANCE_CHANGED_EVENT = "conflux:appearance-changed";

const VALID_SKIN_STYLES = new Set<WorkspaceSkinStyle>(["default", "glass", "bordered", "soft"]);
const VALID_BUBBLE_RADII = new Set<WorkspaceBubbleRadius>(["sharp", "default", "round"]);
const VALID_FITS = new Set<BackdropFit>(["cover", "contain"]);
const VALID_MEDIA_KINDS = new Set<BackdropMediaKind>(["image", "video"]);

export const DEFAULT_WORKSPACE_APPEARANCE: WorkspaceAppearanceConfig = {
  mediaId: null,
  mediaKind: null,
  mediaUrl: null,
  mediaName: null,
  scrimOpacity: 58,
  mediaBlur: 0,
  surfaceOpacity: 82,
  fit: "cover",
  skinStyle: "default",
  bubbleRadius: "default",
  pauseVideoOnBlur: true,
  lowPowerStatic: false,
};

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function isSafeMediaUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return trimmed.startsWith("/appearance/media/") || trimmed.startsWith("blob:");
}

export function normalizeWorkspaceAppearance(raw: unknown): WorkspaceAppearanceConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_WORKSPACE_APPEARANCE };
  const src = raw as Partial<WorkspaceAppearanceConfig>;
  const hasMedia =
    isSafeMediaUrl(src.mediaUrl) &&
    typeof src.mediaKind === "string" &&
    VALID_MEDIA_KINDS.has(src.mediaKind);
  return {
    mediaId: hasMedia && typeof src.mediaId === "string" ? src.mediaId : null,
    mediaKind: hasMedia ? (src.mediaKind as BackdropMediaKind) : null,
    mediaUrl: hasMedia ? src.mediaUrl!.trim() : null,
    mediaName: hasMedia && typeof src.mediaName === "string" ? src.mediaName : null,
    scrimOpacity: clampNumber(src.scrimOpacity, 0, 90, DEFAULT_WORKSPACE_APPEARANCE.scrimOpacity),
    mediaBlur: clampNumber(src.mediaBlur, 0, 16, DEFAULT_WORKSPACE_APPEARANCE.mediaBlur),
    surfaceOpacity: clampNumber(src.surfaceOpacity, 50, 100, DEFAULT_WORKSPACE_APPEARANCE.surfaceOpacity),
    fit: typeof src.fit === "string" && VALID_FITS.has(src.fit) ? src.fit : DEFAULT_WORKSPACE_APPEARANCE.fit,
    skinStyle:
      typeof src.skinStyle === "string" && VALID_SKIN_STYLES.has(src.skinStyle)
        ? src.skinStyle
        : DEFAULT_WORKSPACE_APPEARANCE.skinStyle,
    bubbleRadius:
      typeof src.bubbleRadius === "string" && VALID_BUBBLE_RADII.has(src.bubbleRadius)
        ? src.bubbleRadius
        : DEFAULT_WORKSPACE_APPEARANCE.bubbleRadius,
    pauseVideoOnBlur:
      typeof src.pauseVideoOnBlur === "boolean"
        ? src.pauseVideoOnBlur
        : DEFAULT_WORKSPACE_APPEARANCE.pauseVideoOnBlur,
    lowPowerStatic:
      typeof src.lowPowerStatic === "boolean"
        ? src.lowPowerStatic
        : DEFAULT_WORKSPACE_APPEARANCE.lowPowerStatic,
  };
}

export function loadWorkspaceAppearance(storage: Storage = window.localStorage): WorkspaceAppearanceConfig {
  try {
    const raw = storage.getItem(WORKSPACE_APPEARANCE_KEY);
    if (!raw) return { ...DEFAULT_WORKSPACE_APPEARANCE };
    return normalizeWorkspaceAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WORKSPACE_APPEARANCE };
  }
}

export function emitWorkspaceAppearanceChanged(config: WorkspaceAppearanceConfig): void {
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") return;
  window.dispatchEvent(new CustomEvent(APPEARANCE_CHANGED_EVENT, { detail: config }));
}

export function applyWorkspaceAppearance(
  config: WorkspaceAppearanceConfig,
  root: StyleTarget = document.documentElement,
): void {
  const normalized = normalizeWorkspaceAppearance(config);
  const hasBackdrop = Boolean(normalized.mediaUrl && normalized.mediaKind);

  if (hasBackdrop) root.dataset.cfxBackdrop = "active";
  else delete root.dataset.cfxBackdrop;

  if (normalized.skinStyle !== "default") root.dataset.cfxSkin = normalized.skinStyle;
  else delete root.dataset.cfxSkin;

  if (normalized.bubbleRadius !== "default") root.dataset.cfxRadius = normalized.bubbleRadius;
  else delete root.dataset.cfxRadius;

  root.style.setProperty("--cfx-surface-alpha", (normalized.surfaceOpacity / 100).toFixed(2));
  root.style.setProperty("--cfx-scrim-alpha", (normalized.scrimOpacity / 100).toFixed(2));
  root.style.setProperty("--cfx-media-blur", `${normalized.mediaBlur}px`);
}

export function saveWorkspaceAppearance(
  config: WorkspaceAppearanceConfig,
  storage: Storage = window.localStorage,
  root: StyleTarget = document.documentElement,
): WorkspaceAppearanceConfig {
  const normalized = normalizeWorkspaceAppearance(config);
  try {
    storage.setItem(WORKSPACE_APPEARANCE_KEY, JSON.stringify(normalized));
  } catch {
    /* storage unavailable */
  }
  applyWorkspaceAppearance(normalized, root);
  emitWorkspaceAppearanceChanged(normalized);
  return normalized;
}
