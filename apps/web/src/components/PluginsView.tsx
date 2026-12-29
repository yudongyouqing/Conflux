import { useEffect, useMemo, useState } from "react";
import { ModalShell } from "./ModalShell";
import { useQueryClient } from "@tanstack/react-query";
import type {
  PluginCategory,
  PluginInventoryEntry,
  PluginMarketplaceEntry,
  PluginScope,
  PluginSettingView,
  PluginThemePalette,
  PluginViewInfo,
  ResolvedPluginBackdrop,
  ResolvedPluginSkin,
  ResolvedPluginTheme,
  ToolRiskLevel,
} from "@conflux/shared";
import { validateThemeKit } from "@conflux/shared";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Download,
  Folder,
  Globe,
  Image as ImageIcon,
  KeyRound,
  LayoutDashboard,
  Loader2,
  Palette,
  Plus,
  Power,
  Puzzle,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Wrench,
} from "lucide-react";
import { api, apiUrl } from "../api";
import {
  usePluginInventory,
  usePluginMarketplace,
  usePluginSettings,
  usePluginViews,
  useToolApprovals,
} from "../hooks";
import { applyPluginTheme, type PluginThemeInput } from "../theme";
import { PluginViewRenderer } from "./PluginViewRenderer";
import { ToolsSystemView } from "./ToolsSystemView";

const SCOPE_META: Record<PluginScope, { label: string; tone: string }> = {
  builtin: { label: "内置", tone: "border-line-strong bg-elev text-ink" },
  global: { label: "全局", tone: "border-success/35 bg-success-soft text-success" },
  project: { label: "项目", tone: "border-info/35 bg-info-soft text-info" },
};

// Same-id plugins live in several scopes: selection targets the exact slot.
function pluginSlotKey(p: PluginInventoryEntry): string {
  return `${p.scope}:${p.project_id ?? "global"}:${p.id}`;
}

const CATEGORY_META: Record<PluginCategory, { label: string; tone: string }> = {
  theme: { label: "主题包", tone: "border-accent/35 bg-accent-soft text-accent" },
  skin: { label: "皮肤包", tone: "border-info/35 bg-info-soft text-info" },
  backdrop: { label: "背景包", tone: "border-success/35 bg-success-soft text-success" },
  tool: { label: "工具与集成", tone: "border-line bg-elev text-ink-muted" },
  view: { label: "面板与命令", tone: "border-line bg-elev text-ink-muted" },
  automation: { label: "自动化与 Hook", tone: "border-line bg-elev text-ink-muted" },
  general: { label: "通用", tone: "border-line bg-elev text-ink-muted" },
};

// Runtime-safe category read: an older server's rows degrade to "general".
function pluginCategoryOf(plugin: PluginInventoryEntry): PluginCategory {
  return CATEGORY_META[plugin.category] ? plugin.category : "general";
}

// 主题套件色板按契约分类分组展示；一套主题必须带全部分类，缺类无法保存。
const PALETTE_GROUPS: Array<{
  label: string;
  keys: Array<{ key: keyof PluginThemePalette; label: string }>;
}> = [
  {
    label: "纸面与磁贴底色",
    keys: [
      { key: "rail", label: "导航轨 rail" },
      { key: "paper", label: "纸面 paper" },
      { key: "surface", label: "表面 surface" },
      { key: "elev", label: "浮层 elev" },
    ],
  },
  { label: "墨色阶", keys: [{ key: "ink", label: "墨色 ink" }] },
  {
    label: "分割线",
    keys: [
      { key: "line", label: "分割线 line" },
      { key: "lineStrong", label: "强分割线 lineStrong" },
    ],
  },
  {
    label: "语义色（强调）",
    keys: [
      { key: "accent", label: "主色 accent" },
      { key: "accentDeep", label: "深主色 accentDeep" },
      { key: "accentSoft", label: "柔主色 accentSoft" },
    ],
  },
  {
    label: "语义色（成功）",
    keys: [
      { key: "success", label: "成功 success" },
      { key: "successSoft", label: "柔成功 successSoft" },
    ],
  },
  {
    label: "语义色（警告）",
    keys: [
      { key: "warning", label: "警告 warning" },
      { key: "warningSoft", label: "柔警告 warningSoft" },
    ],
  },
  {
    label: "语义色（危险）",
    keys: [
      { key: "danger", label: "危险 danger" },
      { key: "dangerSoft", label: "柔危险 dangerSoft" },
    ],
  },
  {
    label: "语义色（信息）",
    keys: [
      { key: "info", label: "信息 info" },
      { key: "infoSoft", label: "柔信息 infoSoft" },
    ],
  },
  {
    label: "语义色（中性）",
    keys: [
      { key: "neutral", label: "中性 neutral" },
      { key: "neutralSoft", label: "柔中性 neutralSoft" },
    ],
  },
];

const DEFAULT_DRAFT_COLORS: PluginThemePalette = {
  ink: "#e6edf3",
  rail: "#10151c",
  paper: "#161b22",
  surface: "#1c2128",
  elev: "#222933",
  line: "#2d333b",
  lineStrong: "#444c56",
  accent: "#58a6ff",
  accentDeep: "#388bfd",
  accentSoft: "#1c2d42",
  success: "#3fb950",
  successSoft: "#173622",
  warning: "#d29922",
  warningSoft: "#342a15",
  danger: "#f85149",
  dangerSoft: "#3e1a1c",
  info: "#a371f7",
  infoSoft: "#251a38",
  neutral: "#8b949e",
  neutralSoft: "#21262d",
};

const HEX_RE = /^#[0-9a-f]{6}$/i;

function isValidPalette(value: PluginThemePalette): boolean {
  return validateThemeKit(value).ok;
}

interface ThemeKitPaletteFieldsProps {
  colors: PluginThemePalette;
  testIdPrefix: string;
  ariaPrefix: string;
  onChange: (key: keyof PluginThemePalette, value: string) => void;
}

// 套件色板编辑器：按契约分类分组渲染，每组都是必填，缺类无法保存。
function ThemeKitPaletteFields({ colors, testIdPrefix, ariaPrefix, onChange }: ThemeKitPaletteFieldsProps) {
  return (
    <div className="grid grid-cols-2 gap-2 rounded-lg border border-line bg-paper p-3 sm:grid-cols-4">
      {PALETTE_GROUPS.map((group) => (
        <section key={group.label} className="col-span-full space-y-1.5">
          <span className="text-2xs font-semibold text-ink-muted">{group.label}</span>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {group.keys.map(({ key, label }) => (
              <label key={key} className="flex min-w-0 flex-col gap-1">
                <span className="truncate font-mono text-2xs text-ink-faint">{label}</span>
                <span className="flex items-center gap-1.5">
                  <input
                    type="color"
                    aria-label={`${ariaPrefix}${label} 取色器`}
                    data-testid={`${testIdPrefix}-${key}`}
                    value={colors[key]}
                    onChange={(e) => onChange(key, e.target.value)}
                    className="h-6 w-8 shrink-0 cursor-pointer rounded border border-line bg-surface p-0.5"
                  />
                  <input
                    type="text"
                    aria-label={`${ariaPrefix}${label} 色值`}
                    value={colors[key]}
                    onChange={(e) => onChange(key, e.target.value)}
                    className={`h-6 min-w-0 flex-1 rounded border bg-surface px-1.5 font-mono text-2xs focus-visible:ring-2 focus-visible:ring-ink/30 ${
                      HEX_RE.test(colors[key] ?? "")
                        ? "border-line text-ink"
                        : "border-danger/50 text-danger"
                    }`}
                  />
                </span>
              </label>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

interface ThemePreviewSwatchProps {
  colors: PluginThemePalette;
}

function ThemePreviewSwatch({ colors }: ThemePreviewSwatchProps) {
  return (
    <div
      aria-hidden="true"
      className="flex h-14 overflow-hidden rounded-md border border-line"
      style={{ background: colors.surface }}
    >
      <div
        className="flex w-3 flex-col items-center gap-1 pt-1.5"
        style={{ background: colors.paper, borderRight: `1px solid ${colors.line}` }}
      >
        <span className="h-1.5 w-1.5 rounded-sm" style={{ background: colors.accent }} />
        <span className="h-1 w-1 rounded-full opacity-30" style={{ background: colors.ink }} />
      </div>
      <div
        className="flex w-1/3 flex-col gap-1 p-1.5"
        style={{ background: colors.paper, borderRight: `1px solid ${colors.line}` }}
      >
        <span className="h-1 w-3/4 rounded-full opacity-45" style={{ background: colors.ink }} />
        <span className="h-1 w-full rounded-full opacity-25" style={{ background: colors.ink }} />
        <span className="h-1 w-2/3 rounded-full opacity-25" style={{ background: colors.ink }} />
      </div>
      <div className="flex flex-1 flex-col justify-between p-1.5">
        <div className="space-y-1">
          <span className="block h-1 w-1/2 rounded-full opacity-50" style={{ background: colors.ink }} />
          <span className="block h-1 w-5/6 rounded-full opacity-25" style={{ background: colors.ink }} />
        </div>
        <span className="h-1.5 w-6 self-end rounded-sm" style={{ background: colors.accent }} />
      </div>
    </div>
  );
}

interface SettingsDraft {
  plain: Record<string, string>;
  secrets: Record<string, string>;
  cleared: Record<string, boolean>;
}

function settingBadgeTone(configured: boolean): string {
  return configured
    ? "border-success/35 bg-success-soft text-success"
    : "border-line bg-elev text-ink-faint";
}

function PluginSettingsForm({ pluginId }: { pluginId: string }) {
  const settingsQuery = usePluginSettings(pluginId);
  const qc = useQueryClient();
  const [draft, setDraft] = useState<SettingsDraft>({ plain: {}, secrets: {}, cleared: {} });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const settings = useMemo(() => settingsQuery.data?.settings ?? [], [settingsQuery.data]);

  useEffect(() => {
    const plain: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    for (const item of settings) {
      if (item.type === "secret") {
        secrets[item.key] = "";
      } else {
        plain[item.key] = item.value === undefined || item.value === null ? "" : String(item.value);
      }
    }
    setDraft({ plain, secrets, cleared: {} });
  }, [settings]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const values: Record<string, unknown> = {};
      for (const item of settings) {
        if (item.type === "secret") {
          const typed = draft.secrets[item.key] ?? "";
          if (draft.cleared[item.key]) values[item.key] = null;
          else if (typed !== "") values[item.key] = typed;
        } else {
          const raw = draft.plain[item.key] ?? "";
          if (raw === "") {
            values[item.key] = null;
          } else if (item.type === "number") {
            const num = Number(raw);
            if (!Number.isFinite(num)) {
              throw new Error(`设置 ${item.key} 必须是数字`);
            }
            values[item.key] = num;
          } else if (item.type === "boolean") {
            values[item.key] = raw === "true";
          } else {
            values[item.key] = raw;
          }
        }
      }
      await api.updatePluginSettings(pluginId, { values });
      await qc.invalidateQueries({ queryKey: ["plugin-settings", pluginId] });
      setNotice("设置已保存（密钥已加密存储）");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (settingsQuery.isLoading) {
    return (
      <div data-testid="plugin-settings-section" className="rounded-lg border border-line bg-paper px-3.5 py-4 text-center text-xs text-ink-faint">
        正在加载插件设置…
      </div>
    );
  }
  if (settings.length === 0) return null;

  return (
    <div data-testid="plugin-settings-section" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xs font-semibold text-ink">设置与密钥</h2>
          <div className="text-2xs text-ink-faint">
            密钥加密存储且永不回显；留空表示保持已配置的值不变
          </div>
        </div>
        <button
          type="button"
          data-testid="plugin-settings-save-btn"
          disabled={saving}
          onClick={() => void handleSave()}
          className="cfx-tactile-primary inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
          {saving ? "保存中…" : "保存设置"}
        </button>
      </div>
      {(notice || error) && (
        <div
          className={`rounded-md border px-2.5 py-1.5 text-2xs ${
            error ? "border-danger/40 bg-danger-soft text-danger" : "border-info/35 bg-info-soft text-info"
          }`}
        >
          {error ?? notice}
        </div>
      )}
      <div className="divide-y divide-line border-t border-line">
        {settings.map((item) => (
          <PluginSettingRow
            key={item.key}
            item={item}
            draft={draft}
            onPlainChange={(key, value) =>
              setDraft((prev) => ({ ...prev, plain: { ...prev.plain, [key]: value } }))
            }
            onSecretChange={(key, value) =>
              setDraft((prev) => ({
                ...prev,
                secrets: { ...prev.secrets, [key]: value },
                cleared: { ...prev.cleared, [key]: false },
              }))
            }
            onSecretClear={(key) =>
              setDraft((prev) => ({
                ...prev,
                secrets: { ...prev.secrets, [key]: "" },
                cleared: { ...prev.cleared, [key]: true },
              }))
            }
          />
        ))}
      </div>
    </div>
  );
}

function PluginSettingRow({
  item,
  draft,
  onPlainChange,
  onSecretChange,
  onSecretClear,
}: {
  item: PluginSettingView;
  draft: SettingsDraft;
  onPlainChange: (key: string, value: string) => void;
  onSecretChange: (key: string, value: string) => void;
  onSecretClear: (key: string) => void;
}) {
  const isSecret = item.type === "secret";
  let secretStatusText = "未配置";
  if (item.source === "blocked") secretStatusText = "环境变量回退已被安全策略阻止";
  else if (item.configured) secretStatusText = `已配置（${item.source === "env" ? "环境变量" : "已加密存储"}）`;
  return (
    <label className="flex flex-col gap-1.5 py-3">
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="truncate text-xs font-medium text-ink">{item.label}</span>
        {isSecret && (
          <span
            data-testid={`plugin-setting-secret-status-${item.key}`}
            title={item.source === "blocked" ? (item.blocked_reason ?? undefined) : undefined}
            className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.2 text-2xs ${settingBadgeTone(item.configured === true)}`}
          >
            <KeyRound className="h-2.5 w-2.5" />
            {secretStatusText}
          </span>
        )}
        {item.required && (
          <span className="rounded bg-warning-soft px-1.5 py-0.2 text-2xs text-warning">必填</span>
        )}
      </span>
      {item.description && (
        <span className="text-2xs leading-relaxed text-ink-muted">{item.description}</span>
      )}
      {isSecret ? (
        <span className="flex items-center gap-2">
          <input
            type="password"
            autoComplete="new-password"
            aria-label={`${item.label} 密钥输入`}
            data-testid={`plugin-setting-input-${item.key}`}
            value={draft.secrets[item.key] ?? ""}
            onChange={(e) => onSecretChange(item.key, e.target.value)}
            placeholder={
              item.env_fallback && item.source !== "blocked"
                ? `留空保持不变；未配置时回退 ${item.env_fallback}`
                : "留空保持不变"
            }
            className="h-7 min-w-0 flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus-visible:ring-2 focus-visible:ring-ink/30"
          />
          <button
            type="button"
            data-testid={`plugin-setting-clear-btn-${item.key}`}
            onClick={() => onSecretClear(item.key)}
            title="清除已存储的密钥"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line bg-surface px-2 text-2xs text-ink-muted hover:text-ink"
          >
            清除
          </button>
        </span>
      ) : item.type === "boolean" ? (
        <select
          aria-label={`${item.label} 布尔设置`}
          data-testid={`plugin-setting-input-${item.key}`}
          value={draft.plain[item.key] ?? "false"}
          onChange={(e) => onPlainChange(item.key, e.target.value)}
          className="h-7 w-36 rounded-md border border-line-strong bg-elev px-2 text-xs text-ink focus-visible:ring-2 focus-visible:ring-ink/30"
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : (
        <input
          type="text"
          aria-label={`${item.label} 输入`}
          data-testid={`plugin-setting-input-${item.key}`}
          value={draft.plain[item.key] ?? ""}
          onChange={(e) => onPlainChange(item.key, e.target.value)}
          placeholder={item.default !== undefined ? `默认 ${String(item.default)}` : ""}
          className="h-7 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus-visible:ring-2 focus-visible:ring-ink/30"
        />
      )}
    </label>
  );
}

export interface PluginsViewProps {
  onBackToWorkspace?: () => void;
  onApplyPluginTheme: (theme: ResolvedPluginTheme | null) => void;
  onApplyPluginSkin?: (skin: ResolvedPluginSkin | null) => void;
  onApplyPluginBackdrop?: (backdrop: ResolvedPluginBackdrop | null) => void;
  onResetThemeSafeMode: () => void;
  activePluginThemeId?: string | null;
  activePluginSkinId?: string | null;
}

const VIEW_RENDERER_LABEL: Record<PluginViewInfo["renderer"], string> = {
  declarative: "声明式",
  "web-component": "Web Component",
};

// 面板预览：enabled executable 插件贡献的轻量 UI 面板（声明式 + Shadow DOM）。
function PluginViewsPanel() {
  const viewsQuery = usePluginViews(true);
  const views = useMemo(() => viewsQuery.data?.views ?? [], [viewsQuery.data]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = useMemo<PluginViewInfo | null>(() => {
    if (views.length === 0) return null;
    if (selectedKey) {
      const found = views.find((v) => `${v.plugin_id}:${v.id}` === selectedKey);
      if (found) return found;
    }
    return views[0];
  }, [views, selectedKey]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface text-ink md:flex-row">
      <aside className="cfx-sidebar-swap flex max-h-[44vh] w-full shrink-0 flex-col border-b border-line bg-paper md:max-h-none md:w-72 md:border-b-0 md:border-r lg:w-80">
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
          <LayoutDashboard className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          <span className="truncate text-xs font-semibold text-ink-muted">面板预览</span>
        </div>
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2">
          {viewsQuery.isLoading ? (
            <div className="py-10 text-center text-xs text-ink-faint">正在加载插件面板…</div>
          ) : views.length === 0 ? (
            <div className="py-10 text-center text-xs text-ink-faint">
              没有已启用插件贡献的面板
            </div>
          ) : (
            views.map((view) => {
              const active = selected !== null && selected.plugin_id === view.plugin_id && selected.id === view.id;
              return (
                <button
                  key={`${view.plugin_id}:${view.id}`}
                  type="button"
                  data-testid={`plugin-view-row-${view.plugin_id}-${view.id}`}
                  onClick={() => setSelectedKey(`${view.plugin_id}:${view.id}`)}
                  className={`flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                    active
                      ? "border-line-strong bg-tile-active text-ink"
                      : "border-transparent bg-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-ink">{view.title}</span>
                    <span className="shrink-0 rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                      {VIEW_RENDERER_LABEL[view.renderer]}
                    </span>
                  </div>
                  <span className="truncate font-mono text-2xs text-ink-faint">
                    {view.plugin_id} · {view.id}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </aside>
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-10 shrink-0 items-center border-b border-line bg-paper px-4">
          <span className="truncate text-xs font-semibold text-ink">
            {selected ? `${selected.title}（${selected.plugin_name}）` : "插件面板"}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
          {selected ? (
            <PluginViewRenderer
              key={`${selected.plugin_id}:${selected.id}`}
              pluginId={selected.plugin_id}
              view={selected}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              <LayoutDashboard className="h-7 w-7 text-ink-faint" />
              <div className="text-sm font-medium text-ink">选择插件面板</div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

const TRUST_RISK_META: Record<ToolRiskLevel, { label: string; tone: string }> = {
  read: { label: "只读", tone: "border-info/35 bg-info-soft text-info" },
  write: { label: "写入", tone: "border-warning/40 bg-warning-soft text-warning" },
  destructive: { label: "高危", tone: "border-danger/40 bg-danger-soft text-danger" },
};

// 信任审批弹窗：先完整披露权限、环境变量、工具风险与界面脚本，确认后才真正信任。
function PluginTrustModal({
  plugin,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  plugin: PluginInventoryEntry;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const permissions = plugin.permissions ?? [];
  const envFallbacks = plugin.env_fallbacks ?? [];
  const tools = plugin.tools ?? [];
  const scriptViews = (plugin.views ?? []).filter((v) => v.renderer === "web-component");
  return (
    <ModalShell
      open
      onClose={onCancel}
      testId="plugin-trust-modal"
      ariaLabel="信任项目插件"
      panelClassName="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-xl"
    >
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
        <ShieldAlert className="h-4 w-4 shrink-0 text-warning" />
        <span className="text-xs font-semibold text-ink">信任并启用项目插件</span>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3.5">
        <div>
          <div className="text-sm font-semibold text-ink">{plugin.name}</div>
          <div className="mt-0.5 font-mono text-2xs text-ink-faint">
            {plugin.id} · v{plugin.version}
          </div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-2xs text-ink-muted">
            <Folder className="h-2.5 w-2.5 shrink-0" />
            <span className="shrink-0">{plugin.project_name ?? "项目插件"}</span>
            <span className="min-w-0 truncate font-mono text-ink-faint" title={plugin.dir}>
              {plugin.dir}
            </span>
          </div>
        </div>

        <div
          data-testid="plugin-trust-notice"
          className="rounded-lg border border-warning/40 bg-warning-soft/60 px-3 py-2.5 text-2xs leading-relaxed text-ink-muted"
        >
          <span className="font-semibold text-warning">信任后会在本机运行它的代码。</span>
          若包含自定义界面脚本，脚本可完全访问当前 Conflux 窗口；请只信任来源可靠的插件。
        </div>

        {permissions.length > 0 && (
          <div data-testid="plugin-trust-permissions" className="space-y-1.5">
            <div className="text-2xs font-semibold text-ink-faint">声明的权限</div>
            <div className="flex flex-wrap gap-1">
              {permissions.map((permission) => {
                const sensitive =
                  permission.startsWith("network:") || permission === "secrets:read";
                return (
                  <span
                    key={permission}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.2 font-mono text-2xs ${
                      sensitive
                        ? "border border-warning/40 bg-warning-soft text-warning"
                        : "bg-tile text-ink-muted"
                    }`}
                  >
                    {permission.startsWith("network:") && <Globe className="h-2.5 w-2.5 shrink-0" />}
                    {permission === "secrets:read" && <KeyRound className="h-2.5 w-2.5 shrink-0" />}
                    {permission}
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {envFallbacks.length > 0 && (
          <div data-testid="plugin-trust-env-fallbacks" className="space-y-1.5">
            <div className="text-2xs font-semibold text-ink-faint">可读取的环境变量（密钥未配置时的回退）</div>
            <div className="flex flex-wrap gap-1">
              {envFallbacks.map((name) => (
                <span
                  key={name}
                  className="rounded bg-tile px-1.5 py-0.2 font-mono text-2xs text-ink-muted"
                >
                  {name}
                </span>
              ))}
            </div>
          </div>
        )}

        {tools.length > 0 && (
          <div data-testid="plugin-trust-tools" className="space-y-1.5">
            <div className="text-2xs font-semibold text-ink-faint">提供的工具</div>
            <div className="space-y-1">
              {tools.map((tool) => {
                const meta = TRUST_RISK_META[tool.risk_level] ?? TRUST_RISK_META.read;
                return (
                  <div
                    key={tool.name}
                    className="flex items-center justify-between gap-2 rounded bg-tile px-2.5 py-1.5"
                  >
                    <span className="min-w-0 truncate font-mono text-2xs text-ink">{tool.name}</span>
                    <span className={`shrink-0 rounded border px-1.5 py-0.2 text-2xs ${meta.tone}`}>
                      {meta.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {scriptViews.length > 0 && (
          <div data-testid="plugin-trust-views" className="space-y-1.5">
            <div className="text-2xs font-semibold text-ink-faint">自定义界面脚本（Web Component）</div>
            {scriptViews.map((view) => (
              <div
                key={view.id}
                className="flex min-w-0 items-center justify-between gap-2 rounded bg-tile px-2.5 py-1.5"
              >
                <span className="min-w-0 truncate text-2xs text-ink">{view.title}</span>
                <span className="shrink-0 truncate font-mono text-2xs text-ink-faint">
                  {view.ui_file}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line bg-paper/70 px-4 py-2.5">
        {error && (
          <span className="mr-auto min-w-0 truncate font-mono text-2xs text-danger">{error}</span>
        )}
        <button
          type="button"
          data-testid="plugin-trust-cancel"
          disabled={busy}
          onClick={onCancel}
          className="h-7 rounded-md border border-line-strong bg-elev px-3 text-2xs font-medium text-ink-muted hover:text-ink disabled:opacity-45"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="plugin-trust-confirm"
          disabled={busy}
          onClick={onConfirm}
          className="cfx-tactile-primary inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-45"
        >
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <ShieldCheck className="h-3 w-3" />}
          {busy ? "正在信任…" : "信任并启用"}
        </button>
      </div>
    </ModalShell>
  );
}

export function PluginsView({
  onBackToWorkspace,
  onApplyPluginTheme,
  onApplyPluginSkin,
  onApplyPluginBackdrop,
  onResetThemeSafeMode,
  activePluginThemeId = null,
  activePluginSkinId = null,
}: PluginsViewProps) {
  const qc = useQueryClient();
  const inventoryQuery = usePluginInventory(true);
  const plugins = useMemo(() => inventoryQuery.data?.plugins ?? [], [inventoryQuery.data]);
  const themes = useMemo(() => inventoryQuery.data?.themes ?? [], [inventoryQuery.data]);
  const skins = useMemo(() => inventoryQuery.data?.skins ?? [], [inventoryQuery.data]);
  const backdrops = useMemo(() => inventoryQuery.data?.backdrops ?? [], [inventoryQuery.data]);
  const marketplaceQuery = usePluginMarketplace(true);
  const catalogEntries = useMemo(() => marketplaceQuery.data?.entries ?? [], [marketplaceQuery.data]);
  const toolApprovalsQuery = useToolApprovals(true);
  const pendingToolApprovals = toolApprovalsQuery.data?.approvals ?? [];

  const [sectionTab, setSectionTab] = useState<"plugins" | "tools" | "views">("plugins");
  const [scopeFilter, setScopeFilter] = useState<PluginScope | "all">("all");
  const [categoryFilter, setCategoryFilter] = useState<PluginCategory | "all">("all");
  const [search, setSearch] = useState("");
  const [selectedPluginSlot, setSelectedPluginSlot] = useState<string | null>(null);
  const [selectedCatalogId, setSelectedCatalogId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [trustTarget, setTrustTarget] = useState<PluginInventoryEntry | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [editThemeKey, setEditThemeKey] = useState<string | null>(null);
  const [draftColors, setDraftColors] = useState<PluginThemePalette>(DEFAULT_DRAFT_COLORS);
  const [draftCss, setDraftCss] = useState("");
  const [savingTheme, setSavingTheme] = useState(false);

  const [createId, setCreateId] = useState("");
  const [createName, setCreateName] = useState("");
  const [createLabel, setCreateLabel] = useState("");
  const [createAppearance, setCreateAppearance] = useState<"dark" | "light">("dark");
  const [createColors, setCreateColors] = useState<PluginThemePalette>(DEFAULT_DRAFT_COLORS);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<PluginCategory, number>();
    for (const p of plugins) {
      const cat = pluginCategoryOf(p);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return counts;
  }, [plugins]);

  const filteredPlugins = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return plugins.filter((p) => {
      if (scopeFilter !== "all" && p.scope !== scopeFilter) return false;
      if (categoryFilter !== "all" && pluginCategoryOf(p) !== categoryFilter) return false;
      if (!needle) return true;
      const hay = [p.id, p.name, p.description ?? "", p.project_name ?? ""].join(" ").toLowerCase();
      return hay.includes(needle);
    });
  }, [plugins, scopeFilter, categoryFilter, search]);

  // 市场目录里尚未安装的预装外观包（卸载后可恢复安装）：同一列表、同一筛选，
  // 装完即转为常规全局插件行。
  const filteredCatalogEntries = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return catalogEntries.filter((entry) => {
      if (entry.installed) return false;
      if (scopeFilter !== "all" && scopeFilter !== "global") return false;
      if (categoryFilter !== "all" && entry.category !== categoryFilter) return false;
      if (!needle) return true;
      const hay = [entry.id, entry.name, entry.description ?? ""].join(" ").toLowerCase();
      return hay.includes(needle);
    });
  }, [catalogEntries, scopeFilter, categoryFilter, search]);

  const selectedCatalogEntry = useMemo<PluginMarketplaceEntry | null>(() => {
    if (!selectedCatalogId) return null;
    const found = catalogEntries.find((e) => e.id === selectedCatalogId && !e.installed);
    return found ?? null;
  }, [catalogEntries, selectedCatalogId]);

  const selectedPlugin = useMemo<PluginInventoryEntry | null>(() => {
    if (filteredPlugins.length === 0) return null;
    if (selectedPluginSlot) {
      const found = filteredPlugins.find((p) => pluginSlotKey(p) === selectedPluginSlot);
      if (found) return found;
    }
    return filteredPlugins[0];
  }, [filteredPlugins, selectedPluginSlot]);

  const pluginThemes = useMemo(
    () => (selectedPlugin ? themes.filter((t) => t.plugin_id === selectedPlugin.id) : []),
    [themes, selectedPlugin],
  );

  const pluginSkins = useMemo(
    () => (selectedPlugin ? skins.filter((s) => s.plugin_id === selectedPlugin.id) : []),
    [skins, selectedPlugin],
  );

  const pluginBackdrops = useMemo(
    () => (selectedPlugin ? backdrops.filter((b) => b.plugin_id === selectedPlugin.id) : []),
    [backdrops, selectedPlugin],
  );

  const editableTheme = useMemo<ResolvedPluginTheme | null>(
    () =>
      selectedPlugin?.writable &&
      selectedPlugin.valid &&
      pluginThemes.length > 0 &&
      pluginThemes.some((t) => t.plugin_scope === selectedPlugin.scope)
        ? pluginThemes.find((t) => `${t.plugin_id}:${t.theme_id}` === editThemeKey) ?? pluginThemes[0]
        : null,
    [selectedPlugin, pluginThemes, editThemeKey],
  );

  useEffect(() => {
    if (!editableTheme) {
      setEditThemeKey(null);
      return;
    }
    const key = `${editableTheme.plugin_id}:${editableTheme.theme_id}`;
    if (editThemeKey === key) return;
    setEditThemeKey(key);
    setDraftColors(editableTheme.colors);
    setDraftCss(editableTheme.css ?? "");
  }, [editableTheme, editThemeKey]);

  const refreshInventory = async () => {
    await qc.invalidateQueries({ queryKey: ["plugins-inventory"] });
    await qc.invalidateQueries({ queryKey: ["plugins-marketplace"] });
  };

  // 市场目录安装（含恢复已卸载的预装包）：装完目录与插件列表同时失效重取，
  // 设置 → 外观随即就能看到新主题/皮肤/背景。
  const handleInstallFromMarket = async (entry: PluginMarketplaceEntry) => {
    setBusyAction(`install:${entry.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.installPluginFromMarketplace(entry.id);
      setSelectedCatalogId(null);
      await refreshInventory();
      setNotice(`已安装：${entry.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRescan = async () => {
    setBusyAction("rescan");
    setError(null);
    try {
      await api.rescanPlugins();
      await refreshInventory();
      setNotice("已重新扫描插件目录");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggle = async (plugin: PluginInventoryEntry) => {
    setBusyAction(`toggle:${plugin.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.togglePlugin(plugin.id, {
        enabled: !plugin.enabled,
        scope: plugin.scope,
        project_id: plugin.project_id,
      });
      await refreshInventory();
      setNotice(`${plugin.name} 已${plugin.enabled ? "禁用" : "启用"}`);
      if (plugin.enabled && activePluginThemeId?.startsWith(`${plugin.id}:`)) {
        onApplyPluginTheme(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleTrust = async (plugin: PluginInventoryEntry): Promise<boolean> => {
    setBusyAction(`trust:${plugin.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.trustPlugin(plugin.id, {
        trusted: true,
        scope: plugin.scope,
        project_id: plugin.project_id,
      });
      await refreshInventory();
      setNotice(`已信任并启用 ${plugin.name}（其工具已注册到工具网关）`);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmTrust = async () => {
    if (!trustTarget) return;
    const ok = await handleTrust(trustTarget);
    if (ok) setTrustTarget(null);
  };

  const handleReload = async (plugin: PluginInventoryEntry) => {
    setBusyAction(`reload:${plugin.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await api.reloadPlugin(plugin.id);
      await refreshInventory();
      setNotice(
        res.reloaded
          ? `已热重载 ${plugin.name}（注册工具 ${res.registered_tools.length} 个）`
          : `${plugin.name} 当前未激活（禁用或未信任），已跳过热重载`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveTheme = async () => {
    if (!editableTheme) return;
    if (!isValidPalette(draftColors)) {
      setError("色板存在非法 #rrggbb 色值");
      return;
    }
    setSavingTheme(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.updatePluginTheme(editableTheme.plugin_id, {
        themeId: editableTheme.theme_id,
        colors: draftColors,
        css: draftCss,
        ...(selectedPlugin
          ? { scope: selectedPlugin.scope, project_id: selectedPlugin.project_id }
          : {}),
      });
      await refreshInventory();
      setNotice(`已保存主题 ${res.theme.label}`);
      const stillActive = activePluginThemeId === res.theme.id;
      if (stillActive) {
        onApplyPluginTheme(res.theme);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTheme(false);
    }
  };

  const handleDelete = async (plugin: PluginInventoryEntry) => {
    setBusyAction(`delete:${plugin.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.deletePlugin(plugin.id, { scope: plugin.scope, project_id: plugin.project_id });
      setConfirmDeleteId(null);
      if (selectedPluginSlot === pluginSlotKey(plugin)) setSelectedPluginSlot(null);
      if (activePluginThemeId?.startsWith(`${plugin.id}:`)) {
        onApplyPluginTheme(null);
      }
      await refreshInventory();
      setNotice(`已删除插件：${plugin.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreate = async () => {
    setBusyAction("create");
    setError(null);
    setNotice(null);
    try {
      const res = await api.createPluginTheme({
        id: createId.trim(),
        name: createName.trim(),
        label: createLabel.trim() || createName.trim(),
        appearance: createAppearance,
        colors: createColors,
      });
      setCreateOpen(false);
      setCreateId("");
      setCreateName("");
      setCreateLabel("");
      setCreateAppearance("dark");
      setCreateColors(DEFAULT_DRAFT_COLORS);
      setSelectedPluginSlot(pluginSlotKey(res.plugin));
      await refreshInventory();
      setNotice(`已创建主题插件：${res.plugin.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const safePreviewCss = (css: string): string | null => {
    const stripped = css
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\n\r\f0-9a-fA-F])/g, (_m, hex: string | undefined, ch: string | undefined) => {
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
    if (
      /@import\b/i.test(stripped) ||
      /url\(\s*['"]?\s*(?:(?:https?:)?\/\/)/i.test(stripped) ||
      /image-set\(\s*[^)]*['"]\s*(?:(?:https?:)?\/\/)/i.test(stripped)
    ) {
      return null;
    }
    return css;
  };

  const previewDraft = (next: PluginThemePalette) => {
    setDraftColors(next);
    if (!editableTheme) return;
    const draft: PluginThemeInput = {
      id: `${editableTheme.plugin_id}:${editableTheme.theme_id}`,
      appearance: editableTheme.appearance,
      colors: next,
      css: safePreviewCss(draftCss),
    };
    applyPluginTheme(draft);
  };

  const previewDraftCss = (nextCss: string) => {
    setDraftCss(nextCss);
    if (!editableTheme) return;
    const draft: PluginThemeInput = {
      id: `${editableTheme.plugin_id}:${editableTheme.theme_id}`,
      appearance: editableTheme.appearance,
      colors: draftColors,
      css: safePreviewCss(nextCss),
    };
    applyPluginTheme(draft);
  };

  return (
    <div
      data-testid="plugins-view"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface text-ink"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-rail px-3">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            data-testid="plugins-section-tab-plugins"
            onClick={() => setSectionTab("plugins")}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-2xs font-medium transition-colors ${
              sectionTab === "plugins"
                ? "border-line-strong bg-surface font-semibold text-ink"
                : "border-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
            }`}
          >
            <Puzzle className="h-3.5 w-3.5" />
            插件市场
          </button>
          <button
            type="button"
            data-testid="plugins-section-tab-tools"
            onClick={() => setSectionTab("tools")}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-2xs font-medium transition-colors ${
              sectionTab === "tools"
                ? "border-line-strong bg-surface font-semibold text-ink"
                : "border-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
            }`}
          >
            <Wrench className="h-3.5 w-3.5" />
            工具系统
            {pendingToolApprovals.length > 0 && (
              <span
                data-testid="plugins-tools-pending-badge"
                className="rounded-full bg-warning-soft px-1.5 font-mono tabular-nums text-warning"
              >
                {pendingToolApprovals.length}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="plugins-section-tab-views"
            onClick={() => setSectionTab("views")}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-2xs font-medium transition-colors ${
              sectionTab === "views"
                ? "border-line-strong bg-surface font-semibold text-ink"
                : "border-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
            }`}
          >
            <LayoutDashboard className="h-3.5 w-3.5" />
            面板预览
          </button>
        </div>
        {onBackToWorkspace && (
          <button
            type="button"
            data-testid="plugins-back-workspace-btn"
            onClick={onBackToWorkspace}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-2xs font-medium text-ink-faint hover:bg-tile-hover hover:text-ink transition-colors"
          >
            <ArrowLeft className="h-3 w-3" />
            <span>工作区</span>
          </button>
        )}
      </div>

      {sectionTab === "tools" ? (
        <ToolsSystemView initialTab="tools" />
      ) : sectionTab === "views" ? (
        <PluginViewsPanel />
      ) : (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface text-ink md:flex-row">
      <aside className="cfx-sidebar-swap flex max-h-[44vh] w-full shrink-0 flex-col border-b border-line bg-paper md:max-h-none md:w-72 md:border-b-0 md:border-r lg:w-80">
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
          <div className="flex min-w-0 items-center gap-2">
            <Puzzle className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
            <span className="truncate text-xs font-semibold text-ink-muted">插件管理</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="plugins-refresh-btn"
              aria-label="重新扫描插件目录"
              onClick={() => void handleRescan()}
              disabled={busyAction === "rescan"}
              title="重新扫描插件目录"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-faint hover:bg-tile-hover hover:text-ink disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${inventoryQuery.isFetching ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        </div>

        <div className="space-y-2 border-b border-line px-3 py-2">
          <div className="flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 focus-within:border-line-strong focus-within:ring-1 focus-within:ring-ink/25">
            <Search className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
            <input
              type="text"
              aria-label="搜索插件"
              data-testid="plugins-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索插件 id、名称或描述…"
              className="min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: "全部" },
                { id: "builtin", label: "内置" },
                { id: "global", label: "全局" },
                { id: "project", label: "项目" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`plugins-filter-scope-${item.id}`}
                onClick={() => setScopeFilter(item.id)}
                className={`inline-flex h-6 items-center rounded-md border px-2 text-2xs transition-colors ${
                  scopeFilter === item.id
                    ? "border-line-strong bg-tile-active font-semibold text-ink"
                    : "border-transparent bg-elev text-ink-muted hover:text-ink"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: "全部" },
                { id: "theme", label: CATEGORY_META.theme.label },
                { id: "skin", label: CATEGORY_META.skin.label },
                { id: "backdrop", label: CATEGORY_META.backdrop.label },
                { id: "tool", label: CATEGORY_META.tool.label },
                { id: "view", label: CATEGORY_META.view.label },
                { id: "automation", label: CATEGORY_META.automation.label },
                { id: "general", label: CATEGORY_META.general.label },
              ] as const
            ).map((item) => {
              const count =
                item.id === "all" ? plugins.length : (categoryCounts.get(item.id) ?? 0);
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`plugins-filter-category-${item.id}`}
                  onClick={() => setCategoryFilter(item.id)}
                  className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-2xs transition-colors ${
                    categoryFilter === item.id
                      ? "border-line-strong bg-tile-active font-semibold text-ink"
                      : count === 0
                        ? "border-transparent bg-elev/60 text-ink-faint opacity-60 hover:opacity-100 hover:text-ink"
                        : "border-transparent bg-elev text-ink-muted hover:text-ink"
                  }`}
                >
                  {item.label}
                  <span className="font-mono tabular-nums opacity-60">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2">
          {inventoryQuery.isLoading ? (
            <div className="py-10 text-center text-xs text-ink-faint">正在扫描插件…</div>
          ) : filteredPlugins.length === 0 && filteredCatalogEntries.length === 0 ? (
            <div className="py-10 text-center text-xs text-ink-faint">
              当前筛选条件下没有找到插件
            </div>
          ) : (
            <>
              {filteredPlugins.map((plugin) => {
                const active = selectedPlugin !== null && pluginSlotKey(selectedPlugin) === pluginSlotKey(plugin);
                const meta = SCOPE_META[plugin.scope];
                const category = pluginCategoryOf(plugin);
                return (
                  <button
                    key={pluginSlotKey(plugin)}
                    type="button"
                    data-testid={`plugin-row-${plugin.id}`}
                    onClick={() => {
                      setSelectedPluginSlot(pluginSlotKey(plugin));
                      setSelectedCatalogId(null);
                      setConfirmDeleteId(null);
                    }}
                    className={`flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                      active
                        ? "border-line-strong bg-tile-active text-ink"
                        : "border-transparent bg-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-ink">{plugin.name}</span>
                      <span className="flex shrink-0 items-center gap-1">
                        <span
                          className={`rounded border px-1.5 py-0.2 text-2xs ${CATEGORY_META[category].tone}`}
                        >
                          {CATEGORY_META[category].label}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.2 font-mono text-2xs ${meta.tone}`}
                        >
                          {meta.label}
                        </span>
                      </span>
                    </div>
                    <span className="truncate font-mono text-2xs text-ink-faint">{plugin.id}</span>
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      {!plugin.valid && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-danger-soft px-1.5 py-0.2 text-2xs text-danger">
                          <AlertTriangle className="h-2.5 w-2.5" />
                          清单异常
                        </span>
                      )}
                      {!plugin.enabled && (
                        <span className="rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                          已禁用
                        </span>
                      )}
                      {plugin.preinstalled && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-accent/35 bg-accent-soft px-1.5 py-0.2 text-2xs text-accent">
                          预装
                        </span>
                      )}
                      {plugin.theme_count > 0 && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                          <Palette className="h-2.5 w-2.5" />
                          {plugin.theme_count} 主题
                        </span>
                      )}
                      {plugin.skin_count > 0 && (
                        <span className="rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                          {plugin.skin_count} 皮肤
                        </span>
                      )}
                      {plugin.backdrop_count > 0 && (
                        <span className="rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                          {plugin.backdrop_count} 背景
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
              {filteredCatalogEntries.map((entry) => {
                const active = selectedCatalogEntry?.id === entry.id;
                return (
                  <button
                    key={`market:${entry.id}`}
                    type="button"
                    data-testid={`market-row-${entry.id}`}
                    onClick={() => {
                      setSelectedCatalogId(entry.id);
                      setConfirmDeleteId(null);
                    }}
                    className={`flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                      active
                        ? "border-line-strong bg-tile-active text-ink"
                        : "border-transparent bg-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-ink">{entry.name}</span>
                      <span className="flex shrink-0 items-center gap-1">
                        <span
                          className={`rounded border px-1.5 py-0.2 text-2xs ${CATEGORY_META[entry.category].tone}`}
                        >
                          {CATEGORY_META[entry.category].label}
                        </span>
                        <span className="inline-flex items-center gap-0.5 rounded border border-accent/35 bg-accent-soft px-1.5 py-0.2 text-2xs text-accent">
                          预装
                        </span>
                      </span>
                    </div>
                    <span className="truncate font-mono text-2xs text-ink-faint">{entry.id}</span>
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <span className="inline-flex items-center gap-0.5 rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                        <Download className="h-2.5 w-2.5" />
                        市场可安装
                      </span>
                      {entry.theme_count > 0 && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                          <Palette className="h-2.5 w-2.5" />
                          {entry.theme_count} 主题
                        </span>
                      )}
                      {entry.skin_count > 0 && (
                        <span className="rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                          {entry.skin_count} 皮肤
                        </span>
                      )}
                      {entry.backdrop_count > 0 && (
                        <span className="rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                          {entry.backdrop_count} 背景
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </>
          )}
        </div>

        <div className="shrink-0 border-t border-line px-3 py-2.5">
          <button
            type="button"
            data-testid="plugins-create-btn"
            onClick={() => setCreateOpen(true)}
            className="inline-flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-line-strong bg-elev px-3 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
          >
            <Plus className="h-3 w-3" />
            新建主题插件
          </button>
        </div>
      </aside>

      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {(error || notice) && (
          <div
            data-testid="plugins-feedback-banner"
            className={`flex items-center justify-between border-b border-line px-5 py-2 text-xs ${
              error ? "bg-danger-soft text-danger" : "bg-info-soft text-info"
            }`}
          >
            <span>{error ?? notice}</span>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setNotice(null);
              }}
              className="rounded px-1.5 py-0.5 hover:bg-tile"
            >
              关闭
            </button>
          </div>
        )}

        <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-line bg-paper px-4">
          <span className="truncate text-xs font-semibold text-ink">插件详情</span>
          <button
            type="button"
            data-testid="plugin-safe-mode-btn"
            onClick={() => {
              onResetThemeSafeMode();
              setNotice("已进入安全模式：插件 CSS 已卸载并恢复默认主题");
            }}
            title="卸载所有插件主题 CSS 并恢复内置默认主题"
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-2xs font-medium text-ink-muted transition-colors hover:bg-warning-soft hover:text-warning"
          >
            <ShieldAlert className="h-3 w-3" />
            安全模式重置
          </button>
        </div>

        {selectedCatalogEntry ? (
          <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-6 py-5">
            <div className="border-b border-line pb-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-base font-semibold text-ink">{selectedCatalogEntry.name}</h1>
                    <span className="rounded border border-line-strong bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-muted">
                      v{selectedCatalogEntry.version}
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0.2 text-2xs ${CATEGORY_META[selectedCatalogEntry.category].tone}`}
                    >
                      {CATEGORY_META[selectedCatalogEntry.category].label}
                    </span>
                    <span className="inline-flex items-center gap-0.5 rounded border border-accent/35 bg-accent-soft px-1.5 py-0.2 text-2xs text-accent">
                      预装
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-2xs text-ink-faint">
                    {selectedCatalogEntry.id}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid={`market-install-${selectedCatalogEntry.id}`}
                  disabled={busyAction !== null}
                  onClick={() => void handleInstallFromMarket(selectedCatalogEntry)}
                  className="cfx-tactile-primary inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                >
                  <Download className="h-3 w-3" />
                  安装
                </button>
              </div>
              {selectedCatalogEntry.description && (
                <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                  {selectedCatalogEntry.description}
                </p>
              )}
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-ink-faint">
                {selectedCatalogEntry.theme_count > 0 && (
                  <span>{selectedCatalogEntry.theme_count} 个主题</span>
                )}
                {selectedCatalogEntry.skin_count > 0 && (
                  <span>{selectedCatalogEntry.skin_count} 个皮肤</span>
                )}
                {selectedCatalogEntry.backdrop_count > 0 && (
                  <span>{selectedCatalogEntry.backdrop_count} 个背景</span>
                )}
                <span>
                  资源约 {Math.max(1, Math.round(selectedCatalogEntry.size_bytes / 1024))} KB
                </span>
                {selectedCatalogEntry.permissions.map((permission) => (
                  <span
                    key={permission}
                    className="rounded bg-tile px-1.5 py-0.2 font-mono text-ink-muted"
                  >
                    {permission}
                  </span>
                ))}
                <span>样式上限 128 KB · 单个背景资源上限 20 MB</span>
              </div>
            </div>
            <div className="rounded-lg border border-line bg-paper px-3.5 py-3 text-xs leading-relaxed text-ink-muted">
              安装后会出现在设置 → 外观；可随时禁用或卸载，卸载后仍能从这里恢复安装。
            </div>
          </div>
        ) : !selectedPlugin ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <Puzzle className="h-7 w-7 text-ink-faint" />
            <div className="text-sm font-medium text-ink">选择一个插件</div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-6 py-5">
            <div className="border-b border-line pb-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-base font-semibold text-ink">{selectedPlugin.name}</h1>
                    <span className="rounded border border-line-strong bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-muted">
                      v{selectedPlugin.version}
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0.2 font-mono text-2xs ${SCOPE_META[selectedPlugin.scope].tone}`}
                    >
                      {SCOPE_META[selectedPlugin.scope].label}
                    </span>
                    <span
                      data-testid={`plugin-category-badge-${selectedPlugin.id}`}
                      className={`rounded border px-1.5 py-0.2 text-2xs ${CATEGORY_META[pluginCategoryOf(selectedPlugin)].tone}`}
                    >
                      {CATEGORY_META[pluginCategoryOf(selectedPlugin)].label}
                    </span>
                    {selectedPlugin.kind === "executable" &&
                      (selectedPlugin.trust_required && !selectedPlugin.trusted ? (
                        <span
                          data-testid={`plugin-untrusted-badge-${selectedPlugin.id}`}
                          className="inline-flex items-center gap-0.5 rounded border border-warning/40 bg-warning-soft px-1.5 py-0.2 text-2xs text-warning"
                        >
                          <ShieldAlert className="h-2.5 w-2.5" />
                          未信任
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-0.5 rounded border border-success/35 bg-success-soft px-1.5 py-0.2 text-2xs text-success">
                          <ShieldCheck className="h-2.5 w-2.5" />
                          已信任
                        </span>
                      ))}
                      {selectedPlugin.preinstalled && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-accent/35 bg-accent-soft px-1.5 py-0.2 text-2xs text-accent">
                          预装
                        </span>
                      )}
                  </div>
                  <div
                    className="mt-1 truncate font-mono text-2xs text-ink-faint"
                    title={selectedPlugin.dir || undefined}
                  >
                    {selectedPlugin.id}
                    {selectedPlugin.tool_count > 0 ? ` · ${selectedPlugin.tool_count} 个工具` : ""}
                  </div>
                  {(selectedPlugin.theme_count > 0 ||
                    selectedPlugin.skin_count > 0 ||
                    selectedPlugin.backdrop_count > 0) && (
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-ink-faint">
                      {selectedPlugin.theme_count > 0 && (
                        <span>{selectedPlugin.theme_count} 个主题</span>
                      )}
                      {selectedPlugin.skin_count > 0 && (
                        <span>{selectedPlugin.skin_count} 个皮肤</span>
                      )}
                      {selectedPlugin.backdrop_count > 0 && (
                        <span>{selectedPlugin.backdrop_count} 个背景</span>
                      )}
                      {selectedPlugin.permissions
                        .filter((permission) => permission.startsWith("appearance:"))
                        .map((permission) => (
                          <span
                            key={permission}
                            className="rounded bg-tile px-1.5 py-0.2 font-mono text-ink-muted"
                          >
                            {permission}
                          </span>
                        ))}
                      <span>样式上限 128 KB · 单个背景资源上限 20 MB</span>
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {selectedPlugin.kind === "executable" && (
                    <button
                      type="button"
                      data-testid="plugin-reload-btn"
                      disabled={
                        busyAction !== null ||
                        !selectedPlugin.valid ||
                        (selectedPlugin.trust_required && !selectedPlugin.trusted)
                      }
                      onClick={() => void handleReload(selectedPlugin)}
                      title="热重载插件"
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-line bg-surface px-2 text-2xs font-medium text-ink-muted hover:text-ink disabled:opacity-50"
                    >
                      <RotateCw className="h-3 w-3" />
                      热重载
                    </button>
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={selectedPlugin.enabled}
                    aria-label={`启用或禁用 ${selectedPlugin.name}`}
                    data-testid={`plugin-toggle-${selectedPlugin.id}`}
                    disabled={busyAction !== null}
                    onClick={() => void handleToggle(selectedPlugin)}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:opacity-50 ${
                      selectedPlugin.enabled ? "bg-accent" : "bg-line-strong"
                    }`}
                  >
                    <span
                      className={`block h-4 w-4 rounded-full transition-transform ${
                        selectedPlugin.enabled
                          ? "translate-x-4 bg-on-accent"
                          : "translate-x-0 bg-surface"
                      }`}
                    />
                  </button>
                </div>
              </div>
              {selectedPlugin.description && (
                <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                  {selectedPlugin.description}
                </p>
              )}
              {selectedPlugin.trust_required && !selectedPlugin.trusted && (
                <div
                  data-testid="plugin-trust-gate"
                  className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-soft/60 px-3 py-2"
                >
                  <div className="min-w-0 text-2xs leading-relaxed text-ink-muted">
                    <span className="font-semibold text-warning">未信任的项目插件：</span>
                    信任后才会加载并运行其代码。
                  </div>
                  <button
                    type="button"
                    data-testid="plugin-trust-btn"
                    disabled={busyAction !== null}
                    onClick={() => setTrustTarget(selectedPlugin)}
                    className="cfx-tactile-primary inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    信任并启用
                  </button>
                </div>
              )}
              {selectedPlugin.last_error && (
                <div className="mt-2 rounded-md border border-danger/30 bg-danger-soft px-2.5 py-1.5 font-mono text-2xs text-danger">
                  扩展宿主：{selectedPlugin.last_error}
                </div>
              )}
              {selectedPlugin.project_name && (
                <div className="mt-1 inline-flex items-center gap-1 rounded bg-elev px-1.5 py-0.5 text-2xs text-ink-faint">
                  <Folder className="h-2.5 w-2.5" />
                  {selectedPlugin.project_name}
                </div>
              )}
            </div>

            {selectedPlugin.issues.length > 0 && (
              <div
                data-testid="plugin-issues"
                className="space-y-1 rounded-lg border border-warning/35 bg-warning-soft px-3.5 py-2.5"
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-warning">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  发现 {selectedPlugin.issues.length} 个清单/资源问题（不会中断其它插件）
                </div>
                <ul className="space-y-0.5">
                  {selectedPlugin.issues.map((item, idx) => (
                    <li key={idx} className="font-mono text-2xs text-warning">
                      [{item.code}] {item.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {selectedPlugin.settings_count > 0 && selectedPlugin.valid && (
              <PluginSettingsForm pluginId={selectedPlugin.id} />
            )}

            {(pluginThemes.length > 0 ||
              pluginCategoryOf(selectedPlugin) === "theme" ||
              selectedPlugin.theme_count > 0) && (
            <div data-testid="plugin-themes" className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold text-ink">贡献的主题</h2>
                {pluginThemes.length > 0 && (
                  <span className="text-2xs text-ink-faint">
                    {selectedPlugin.enabled ? "应用后立即生效" : "启用插件后才能应用其主题"}
                  </span>
                )}
              </div>
              {pluginThemes.length === 0 ? (
                <div className="rounded-lg border border-line bg-paper px-3.5 py-4 text-center text-xs text-ink-faint">
                  插件被禁用或清单无效，主题未参与解析
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {pluginThemes.map((theme) => {
                    const isActive = activePluginThemeId === theme.id;
                    return (
                      <div
                        key={theme.id}
                        data-testid={`plugin-theme-card-${theme.theme_id}`}
                        className={`flex flex-col gap-2 rounded-xl border p-2 text-left transition-colors ${
                          isActive
                            ? "cfx-tactile border-accent bg-elev"
                            : "border-line bg-paper hover:border-line-strong"
                        }`}
                      >
                        <ThemePreviewSwatch colors={theme.colors} />
                        <div className="flex items-center justify-between gap-2 px-0.5">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-ink">{theme.label}</div>
                            <div className="font-mono text-2xs text-ink-faint">
                              {theme.appearance === "dark" ? "深色" : "浅色"}
                              {theme.css !== null ? " · 含自定义 CSS" : ""}
                            </div>
                          </div>
                          <button
                            type="button"
                            data-testid={`plugin-theme-apply-${theme.theme_id}`}
                            disabled={!selectedPlugin.enabled}
                            onClick={() => onApplyPluginTheme(isActive ? null : theme)}
                            className={`inline-flex h-6 shrink-0 items-center gap-1 rounded border px-2 text-2xs font-medium transition-colors disabled:opacity-50 ${
                              isActive
                                ? "border-line bg-surface text-ink-muted hover:text-ink"
                                : "border-accent/50 bg-accent-soft text-accent hover:bg-accent/15"
                            }`}
                          >
                            {isActive ? <Check className="h-3 w-3" /> : <Power className="h-3 w-3" />}
                            {isActive ? "取消应用" : "应用"}
                          </button>
                        </div>
                        {theme.css_issues.length > 0 && (
                          <div className="rounded border border-danger/30 bg-danger-soft px-2 py-1 font-mono text-2xs text-danger">
                            {theme.css_issues.map((i) => i.message).join("；")}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            )}

            {(pluginSkins.length > 0 ||
              pluginCategoryOf(selectedPlugin) === "skin" ||
              selectedPlugin.skin_count > 0) && (
            <div data-testid="plugin-skins" className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold text-ink">贡献的会话皮肤</h2>
                {pluginSkins.length > 0 && (
                  <span className="text-2xs text-ink-faint">
                    {selectedPlugin.enabled ? "应用后立即生效" : "启用插件后才能应用其皮肤"}
                  </span>
                )}
              </div>
              {pluginSkins.length === 0 ? (
                <div className="rounded-lg border border-line bg-paper px-3.5 py-4 text-center text-xs text-ink-faint">
                  插件被禁用或清单无效，皮肤未参与解析
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {pluginSkins.map((skin) => {
                    const isActive = activePluginSkinId === skin.id;
                    const radiusLabel =
                      skin.bubble_radius === "round"
                        ? " · 圆润气泡"
                        : skin.bubble_radius === "sharp"
                          ? " · 方正气泡"
                          : "";
                    return (
                      <div
                        key={skin.id}
                        data-testid={`plugin-skin-card-${skin.skin_id}`}
                        className={`flex flex-col gap-2 rounded-xl border p-2 text-left transition-colors ${
                          isActive
                            ? "cfx-tactile border-accent bg-elev"
                            : "border-line bg-paper hover:border-line-strong"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 px-0.5">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-ink">{skin.label}</div>
                            <div className="font-mono text-2xs text-ink-faint">
                              {skin.style}
                              {radiusLabel}
                              {skin.css ? " · 含自定义 CSS" : ""}
                            </div>
                          </div>
                          <button
                            type="button"
                            data-testid={`plugin-skin-apply-${skin.skin_id}`}
                            disabled={!selectedPlugin.enabled}
                            onClick={() => onApplyPluginSkin?.(isActive ? null : skin)}
                            className={`inline-flex h-6 shrink-0 items-center gap-1 rounded border px-2 text-2xs font-medium transition-colors disabled:opacity-50 ${
                              isActive
                                ? "border-line bg-surface text-ink-muted hover:text-ink"
                                : "border-accent/50 bg-accent-soft text-accent hover:bg-accent/15"
                            }`}
                          >
                            {isActive ? <Check className="h-3 w-3" /> : <Power className="h-3 w-3" />}
                            {isActive ? "取消应用" : "应用"}
                          </button>
                        </div>
                        {skin.css_issues.length > 0 && (
                          <div className="rounded border border-danger/30 bg-danger-soft px-2 py-1 font-mono text-2xs text-danger">
                            {skin.css_issues.map((i) => i.message).join("；")}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            )}

            {(pluginBackdrops.length > 0 ||
              pluginCategoryOf(selectedPlugin) === "backdrop" ||
              selectedPlugin.backdrop_count > 0) && (
            <div data-testid="plugin-backdrops" className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold text-ink">贡献的工作区背景</h2>
                {pluginBackdrops.length > 0 && (
                  <span className="text-2xs text-ink-faint">
                    {selectedPlugin.enabled ? "应用后立即生效" : "启用插件后才能应用其背景"}
                  </span>
                )}
              </div>
              {pluginBackdrops.length === 0 ? (
                <div className="rounded-lg border border-line bg-paper px-3.5 py-4 text-center text-xs text-ink-faint">
                  插件被禁用或清单无效，背景未参与解析
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {pluginBackdrops.map((backdrop) => {
                    return (
                      <div
                        key={backdrop.id}
                        data-testid={`plugin-backdrop-card-${backdrop.backdrop_id}`}
                        className="flex flex-col gap-2 rounded-xl border border-line bg-paper p-2 text-left transition-colors hover:border-line-strong"
                      >
                        <img
                          src={apiUrl(backdrop.asset_url)}
                          alt={backdrop.label}
                          loading="lazy"
                          decoding="async"
                          className="h-14 w-full rounded-md border border-line object-cover"
                        />
                        <div className="flex items-center justify-between gap-2 px-0.5">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-ink">{backdrop.label}</div>
                            <div className="font-mono text-2xs text-ink-faint">
                              {backdrop.mime}
                            </div>
                          </div>
                          <button
                            type="button"
                            data-testid={`plugin-backdrop-apply-${backdrop.backdrop_id}`}
                            disabled={!selectedPlugin.enabled}
                            onClick={() => onApplyPluginBackdrop?.(backdrop)}
                            className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-accent/50 bg-accent-soft px-2 text-2xs font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-50"
                          >
                            <ImageIcon className="h-3 w-3" />
                            应用背景
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            )}
            {editableTheme && (
              <div data-testid="plugin-theme-editor" className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-xs font-semibold text-ink">在线编辑主题</h2>
                    <div className="font-mono text-2xs text-ink-faint">
                      {editableTheme.label} · 修改即时预览，保存后写入插件目录
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="plugin-theme-save-btn"
                    disabled={savingTheme}
                    onClick={() => void handleSaveTheme()}
                    className="cfx-tactile-primary inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                  >
                    <Save className="h-3 w-3" />
                    {savingTheme ? "保存中…" : "保存主题"}
                  </button>
                </div>

                <ThemeKitPaletteFields
                  colors={draftColors}
                  testIdPrefix="plugin-color"
                  ariaPrefix=""
                  onChange={(key, value) => previewDraft({ ...draftColors, [key]: value })}
                />

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-2xs text-ink-faint">styles.css（实时预览）</span>
                    <span className="font-mono text-2xs text-ink-faint">
                      禁止 @import 与远程 url；上限 128 KB
                    </span>
                  </div>
                  <div data-testid="plugin-css-skin-hooks" className="flex flex-wrap items-center gap-1">
                    <span className="text-2xs text-ink-faint">快捷皮肤挂钩：</span>
                    {(
                      [
                        [".cfx-skin-msg-user", "用户气泡"],
                        [".cfx-skin-msg-assistant", "回复块"],
                        [".cfx-skin-composer", "输入框"],
                        [".cfx-skin-sidebar", "侧边栏"],
                        [".cfx-skin-header", "顶栏"],
                      ] as const
                    ).map(([selector, label]) => (
                      <button
                        key={selector}
                        type="button"
                        data-testid={`plugin-css-hook-${selector.slice(1)}`}
                        onClick={() => {
                          const snippet = `${selector} {\n  \n}`;
                          previewDraftCss(draftCss.trim() ? `${draftCss.trimEnd()}\n\n${snippet}\n` : `${snippet}\n`);
                        }}
                        className="rounded border border-line bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-muted hover:border-line-strong hover:text-ink"
                        title={`插入 ${selector}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <textarea
                    data-testid="plugin-css-editor"
                    rows={10}
                    value={draftCss}
                    onChange={(e) => previewDraftCss(e.target.value)}
                    className="w-full rounded-lg border border-line-strong bg-paper p-3 font-mono text-xs leading-relaxed text-ink focus:border-accent"
                  />
                </div>
              </div>
            )}

            {selectedPlugin.scope === "global" && (
              <div data-testid="plugin-danger-zone" className="space-y-2 rounded-lg border border-danger/30 bg-danger-soft/50 px-3.5 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-danger">删除插件</div>
                    <div className="mt-0.5 text-2xs text-ink-muted">
                      永久删除全局插件目录及其清单、样式文件；内置与项目插件不在此管理。
                    </div>
                  </div>
                  {confirmDeleteId === selectedPlugin.id ? (
                    <div className="inline-flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        data-testid={`plugin-confirm-delete-btn-${selectedPlugin.id}`}
                        disabled={busyAction !== null}
                        onClick={() => void handleDelete(selectedPlugin)}
                        className="inline-flex h-6 items-center gap-1 rounded bg-danger px-2 text-2xs font-medium text-on-accent disabled:opacity-50"
                      >
                        <Check className="h-3 w-3" />
                        确认删除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="h-6 rounded border border-line bg-surface px-2 text-2xs text-ink-muted"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid={`plugin-delete-btn-${selectedPlugin.id}`}
                      disabled={busyAction !== null}
                      onClick={() => setConfirmDeleteId(selectedPlugin.id)}
                      title="删除该全局插件"
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-line bg-surface text-ink-faint hover:border-danger/40 hover:text-danger disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </section>
      </div>
      )}

      {trustTarget && (
        <PluginTrustModal
          plugin={trustTarget}
          busy={busyAction !== null}
          error={error}
          onCancel={() => setTrustTarget(null)}
          onConfirm={() => void handleConfirmTrust()}
        />
      )}

      <ModalShell
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        testId="plugins-create-modal"
        ariaLabel="新建主题插件"
        panelClassName="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-xl"
      >
            <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <Plus className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="text-xs font-semibold text-ink">新建主题插件</span>
              <span className="ml-auto font-mono text-2xs text-ink-faint">
                ~/.muiltchat/plugins/&lt;id&gt;/
              </span>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3.5">
              <label className="flex flex-col gap-1">
                <span className="text-2xs font-semibold text-ink-muted">插件 id（小写 kebab/dot）</span>
                <input
                  type="text"
                  data-testid="plugins-create-id-input"
                  value={createId}
                  onChange={(e) => setCreateId(e.target.value)}
                  placeholder="my-theme.brand-blue"
                  className="h-7 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus-visible:ring-2 focus-visible:ring-ink/30"
                />
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-2xs font-semibold text-ink-muted">插件名称</span>
                  <input
                    type="text"
                    data-testid="plugins-create-name-input"
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                    placeholder="我的品牌蓝"
                    className="h-7 rounded-md border border-line-strong bg-elev px-2.5 text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-2xs font-semibold text-ink-muted">主题显示名</span>
                  <input
                    type="text"
                    data-testid="plugins-create-label-input"
                    value={createLabel}
                    onChange={(e) => setCreateLabel(e.target.value)}
                    placeholder="品牌蓝（默认同名称）"
                    className="h-7 rounded-md border border-line-strong bg-elev px-2.5 text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                  />
                </label>
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-2xs font-semibold text-ink-muted">明暗外观</span>
                <select
                  data-testid="plugins-create-appearance-select"
                  value={createAppearance}
                  onChange={(e) => setCreateAppearance(e.target.value === "light" ? "light" : "dark")}
                  className="h-7 w-40 rounded-md border border-line-strong bg-elev px-2 text-xs text-ink focus-visible:ring-2 focus-visible:ring-ink/30"
                >
                  <option value="dark">深色 dark</option>
                  <option value="light">浅色 light</option>
                </select>
              </label>
              <div className="space-y-1.5">
                <span className="text-2xs font-semibold text-ink-muted">套件色板</span>
                <ThemeKitPaletteFields
                  colors={createColors}
                  testIdPrefix="plugins-create-color"
                  ariaPrefix="新建 "
                  onChange={(key, value) => setCreateColors({ ...createColors, [key]: value })}
                />
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-line bg-paper/70 px-4 py-2.5">
              <button
                type="button"
                data-testid="plugins-create-cancel-btn"
                onClick={() => setCreateOpen(false)}
                className="h-7 rounded-md border border-line-strong bg-elev px-3 text-2xs font-medium text-ink-muted hover:text-ink"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="plugins-create-submit-btn"
                disabled={
                  busyAction === "create" ||
                  !createId.trim() ||
                  !createName.trim() ||
                  !isValidPalette(createColors)
                }
                onClick={() => void handleCreate()}
                className="cfx-tactile-primary inline-flex h-7 items-center gap-1 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-45"
              >
                <Plus className="h-3 w-3" />
                {busyAction === "create" ? "创建中…" : "创建插件"}
              </button>
            </div>
      </ModalShell>
    </div>
  );
}
