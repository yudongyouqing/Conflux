import type {
  BackdropFit,
  BackdropMediaKind,
  ThemeKitColors,
  WorkspaceAppearanceConfig,
  WorkspaceBubbleRadius,
  WorkspaceSkinStyle,
} from "@conflux/shared";
import { validateThemeKit } from "@conflux/shared";

type ThemeRoot = { dataset: Record<string, string | undefined>; style: { setProperty(key: string, value: string): void; removeProperty(key: string): void } };
// 深浅同步到桌面原生控件（macOS 菜单栏/右键菜单跟随应用主题而非 OS 外观），并透传
function syncNativeChrome(mode: "dark" | "light", bgHex?: string): void {
  const bridge = (globalThis as { confluxDesktop?: { setNativeTheme?: (mode: string, bg?: string | null) => void } })
    .confluxDesktop;
  bridge?.setNativeTheme?.(mode, bgHex);
}

export const BOOT_THEME_KEY = "conflux.boot-theme";

// 把「明暗 + 纸面底色」落到 localStorage，供下次启动的首帧预载同步取用
function persistBootTheme(storage: Storage, mode: "dark" | "light", bg: string): void {
  try {
    storage.setItem(BOOT_THEME_KEY, JSON.stringify({ mode, bg }));
  } catch { /* ignore */ }
}

// 启动即按激活色板与外观配置落令牌（幂等）。
export function installTheme(win: Window = window): () => void {
  refreshTokenApplication(win.localStorage, win.document.documentElement);
  applyWorkspaceAppearance(loadWorkspaceAppearance(win.localStorage), win.document.documentElement);
  return () => {};
}

// 主题色板 = @conflux/shared 的主题套件契约（Theme Kit），全部分类缺一不可。
export type ThemeColors = ThemeKitColors;
export interface CustomTheme { name: string; colors: ThemeColors }

const HEX = /^#[0-9a-f]{6}$/i;
const COLOR_KEYS = [
  "ink",
  "rail", "paper", "surface", "elev",
  "line", "lineStrong",
  "accent", "accentDeep", "accentSoft",
  "success", "successSoft",
  "warning", "warningSoft",
  "danger", "dangerSoft",
  "info", "infoSoft",
  "neutral", "neutralSoft",
] as const satisfies readonly (keyof ThemeKitColors)[];
type ColorKey = (typeof COLOR_KEYS)[number];

const CSS_VAR: Record<ColorKey, string> = {
  ink: "--tk-ink",
  rail: "--tk-rail", paper: "--tk-paper", surface: "--tk-surface", elev: "--tk-elev",
  line: "--tk-line", lineStrong: "--tk-line-strong",
  accent: "--tk-accent", accentDeep: "--tk-accent-deep", accentSoft: "--tk-accent-soft",
  success: "--tk-success", successSoft: "--tk-success-soft",
  warning: "--tk-warning", warningSoft: "--tk-warning-soft",
  danger: "--tk-danger", dangerSoft: "--tk-danger-soft",
  info: "--tk-info", infoSoft: "--tk-info-soft",
  neutral: "--tk-neutral", neutralSoft: "--tk-neutral-soft",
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

// Use one legible foreground through both the normal and hover button states.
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

// 契约校验的唯一入口在 @conflux/shared：20 键（墨色阶 / 底色 / 分割线 / 全部语义色）
// 全部是合法 hex 才通过，缺类缺键直接判失败，绝不猜默认值。
export function normalizeThemeColors(value: unknown): ThemeColors | null {
  return validateThemeKit(value).colors;
}

type StyleTarget = ThemeRoot;

// 把整套套件色板写入 CSS 变量（契约内全部 20 键 + 派生的 on-accent）；
// null = 逐一清除覆盖，回到 :root / data-theme 默认。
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
  if (colors) root.style.setProperty("--tk-on-accent", accentForeground(colors));
  else root.style.removeProperty("--tk-on-accent");
  root.style.removeProperty("background-color");
}

// 内置主题即完整套件：与 index.css 的 :root / data-theme="dark" 基线逐通道对齐，
// 其余主题在保持语义色可辨的前提下按品牌色手工调配。
export const BUILTIN_THEMES: CustomTheme[] = [
  {
    name: "暗黑（默认）",
    colors: {
      ink: "#eeeef2", rail: "#141417", paper: "#17171b", surface: "#1f1f24", elev: "#2b2b32",
      line: "#2e2e36", lineStrong: "#40404c",
      accent: "#f4f4f8", accentDeep: "#ffffff", accentSoft: "#2f2f38",
      success: "#22c55e", successSoft: "#142c1e",
      warning: "#f59e0b", warningSoft: "#362710",
      danger: "#f87171", dangerSoft: "#38171a",
      info: "#818cf8", infoSoft: "#1e213e",
      neutral: "#a1a1aa", neutralSoft: "#27272e",
    },
  },
  {
    name: "浅色",
    colors: {
      ink: "#121216", rail: "#f3f3f6", paper: "#f9f9fb", surface: "#ffffff", elev: "#f4f4f7",
      line: "#eaebf0", lineStrong: "#d6d8e0",
      accent: "#121216", accentDeep: "#000000", accentSoft: "#ecedf2",
      success: "#15803d", successSoft: "#dcfce7",
      warning: "#b45309", warningSoft: "#fef3c7",
      danger: "#b91c1c", dangerSoft: "#fee2e2",
      info: "#4f46e5", infoSoft: "#eef2ff",
      neutral: "#71717a", neutralSoft: "#f4f4f5",
    },
  },
  {
    name: "汇流蓝",
    colors: {
      ink: "#111827", rail: "#eceef3", paper: "#f7f8fa", surface: "#ffffff", elev: "#f0f1f6",
      line: "#e6e8ee", lineStrong: "#cdd2df",
      accent: "#4353ff", accentDeep: "#3341e0", accentSoft: "#eef0ff",
      success: "#15803d", successSoft: "#dcfce7",
      warning: "#b45309", warningSoft: "#fef3c7",
      danger: "#b91c1c", dangerSoft: "#fee2e2",
      info: "#0ea5e9", infoSoft: "#e0f2fe",
      neutral: "#71717a", neutralSoft: "#f4f4f5",
    },
  },
  {
    name: "海洋深处",
    colors: {
      ink: "#0f2440", rail: "#e2ecf3", paper: "#eef4f8", surface: "#ffffff", elev: "#eaf2f7",
      line: "#d8e3ec", lineStrong: "#b9cbdc",
      accent: "#0e7490", accentDeep: "#0b5a6e", accentSoft: "#e0f2f7",
      success: "#15803d", successSoft: "#dcfce7",
      warning: "#b45309", warningSoft: "#fef3c7",
      danger: "#b91c1c", dangerSoft: "#fee2e2",
      info: "#4f46e5", infoSoft: "#eef2ff",
      neutral: "#71717a", neutralSoft: "#f4f4f5",
    },
  },
  {
    name: "森林树冠",
    colors: {
      ink: "#1d2a20", rail: "#e6efe6", paper: "#f1f6f1", surface: "#ffffff", elev: "#ebf3eb",
      line: "#dce7dc", lineStrong: "#b9cdb9",
      accent: "#2f6b4f", accentDeep: "#24523c", accentSoft: "#e3f0e6",
      success: "#15803d", successSoft: "#dcfce7",
      warning: "#b45309", warningSoft: "#fef3c7",
      danger: "#b91c1c", dangerSoft: "#fee2e2",
      info: "#4f46e5", infoSoft: "#eef2ff",
      neutral: "#71717a", neutralSoft: "#f4f4f5",
    },
  },
  {
    name: "指挥台深色",
    colors: {
      ink: "#f1f5f9", rail: "#0b0d11", paper: "#0e1015", surface: "#171a23", elev: "#1d2230",
      line: "#232836", lineStrong: "#323a4e",
      accent: "#10b981", accentDeep: "#059669", accentSoft: "#10362c",
      success: "#22c55e", successSoft: "#142c1e",
      warning: "#f59e0b", warningSoft: "#362710",
      danger: "#f87171", dangerSoft: "#38171a",
      info: "#818cf8", infoSoft: "#1e213e",
      neutral: "#a1a1aa", neutralSoft: "#27272e",
    },
  },
  {
    name: "终端蓝黑",
    colors: {
      ink: "#eceff5", rail: "#080a0e", paper: "#0b0d12", surface: "#12151e", elev: "#181c28",
      line: "#1f2432", lineStrong: "#2f374a",
      accent: "#7e8cff", accentDeep: "#6978ff", accentSoft: "#1b203a",
      success: "#22c55e", successSoft: "#142c1e",
      warning: "#f59e0b", warningSoft: "#362710",
      danger: "#f87171", dangerSoft: "#38171a",
      info: "#38bdf8", infoSoft: "#0e2733",
      neutral: "#a1a1aa", neutralSoft: "#27272e",
    },
  },
];

// 纸面色亮度判定：paper 偏暗即视为深色主题（决定 data-theme 联动）
function isDarkPaper(colors: ThemeColors): boolean {
  const channels = hexToChannels(colors.paper);
  if (!channels) return false;
  const [r, g, b] = channels.split(" ").map(Number);
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

export const CUSTOM_THEMES_KEY = "conflux.custom-themes";
export const ACTIVE_CUSTOM_THEME_KEY = "conflux.active-custom-theme";

// 兼容策略：旧版 localStorage 里只存 8 键的自定义主题不满足套件契约，读取时直接
// 静默剔除（不迁移、不猜默认值）；若激活名指向被剔除的条目，refreshTokenApplication
// 自然回落默认暗色。应用不崩溃，导入入口会给出分类级报错引导重新导入完整套件。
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
  } catch { /* ignore */ }
}

export function deleteCustomTheme(name: string, storage: Storage = window.localStorage): void {
  try {
    storage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(listCustomThemes(storage).filter((t) => t.name !== name)));
  } catch { /* ignore */ }
}

export function getActiveCustomThemeName(storage: Storage = window.localStorage): string | null {
  try {
    return storage.getItem(ACTIVE_CUSTOM_THEME_KEY);
  } catch {
    return null;
  }
}

// Temporarily suppress CSS transitions during a theme swap so colors change cleanly in 1 frame.
function suppressThemeTransitions(root: StyleTarget): void {
  const el = root as unknown as { classList?: DOMTokenList };
  if (!el.classList || typeof window === "undefined") return;
  el.classList.add("cfx-theme-switching");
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

// 激活某个主题（写偏好并立即应用）；null 回到默认汇流蓝。
export function setActiveCustomTheme(name: string | null, storage: Storage = window.localStorage, root: StyleTarget = document.documentElement): void {
  suppressThemeTransitions(root);
  clearActivePluginTheme(storage);
  if (name !== null) {
    const theme = listCustomThemes(storage).find((t) => t.name === name) ?? BUILTIN_THEMES.find((t) => t.name === name);
    if (!theme) {
      // 名称指向不存在的主题（如被剔除的旧版 8 键条目）：清掉残留指针并回落默认。
      try {
        storage.removeItem(ACTIVE_CUSTOM_THEME_KEY);
      } catch { /* ignore */ }
      refreshTokenApplication(storage, root);
      return;
    }
    try {
      storage.setItem(ACTIVE_CUSTOM_THEME_KEY, name);
    } catch { /* ignore */ }
    const mode = isDarkPaper(theme.colors) ? "dark" : "light";
    root.dataset.theme = mode;
    persistBootTheme(storage, mode, theme.colors.paper);
    syncNativeChrome(mode, theme.colors.paper);
    applyThemeColors(root, theme.colors);
    return;
  }
  try {
    storage.removeItem(ACTIVE_CUSTOM_THEME_KEY);
  } catch { /* ignore */ }
  refreshTokenApplication(storage, root);
}

// 启动时恢复上次激活的自定义主题（无则保持 :root 默认）
export function applySavedCustomTheme(storage: Storage = window.localStorage, root: StyleTarget = document.documentElement): void {
  refreshTokenApplication(storage, root);
}

// 令牌应用的唯一入口：色板是明暗的唯一真相源。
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

export const PLUGIN_THEME_CSS_ID = "conflux-plugin-theme-css";

export const ACTIVE_PLUGIN_THEME_KEY = "conflux.active-plugin-theme";

export interface PluginThemeInput {
  id: string;
  label?: string;
  appearance: "dark" | "light";
  colors: ThemeColors;
  css?: string | null;
}

type PluginDoc = { createElement: (tag: string) => HTMLElement; getElementById: (id: string) => HTMLElement | null; head: HTMLElement };

function pluginDoc(): PluginDoc {
  return document;
}

// 立即卸载插件主题 CSS（若挂载过）；不改动色板与偏好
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

// 读取持久化的激活插件主题 id（无则 null）
export function getActivePluginThemeId(storage: Storage = window.localStorage): string | null {
  try {
    return storage.getItem(ACTIVE_PLUGIN_THEME_KEY);
  } catch {
    return null;
  }
}

// 应用一个插件主题：整套套件色板 + 挂载安全 CSS；保留 Frame-0 预载与原生 chrome 同步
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
  } catch { /* ignore */ }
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

// 退出插件主题（卸载 CSS、清除持久化 id），回到内置主题应用逻辑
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
  } catch { /* ignore */ }
  if (doc || typeof document !== "undefined") {
    clearPluginThemeCss(doc ?? document);
  }
}

// 安全模式：一键卸载插件 CSS 并恢复内置默认主题（暗黑）。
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
  } catch { /* ignore */ }
  refreshTokenApplication(storage, root);
  applyWorkspaceAppearance(DEFAULT_WORKSPACE_APPEARANCE, root);
  emitWorkspaceAppearanceChanged(DEFAULT_WORKSPACE_APPEARANCE);
}

// 启动/刷新时对账：持久化的插件主题 id 若仍存在于（且来自启用插件的）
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
  } catch { /* ignore */ }
  applyWorkspaceAppearance(normalized, root);
  emitWorkspaceAppearanceChanged(normalized);
  return normalized;
}
