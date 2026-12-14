import { orderedAgents } from "../picker-utils";
import { useEffect, useMemo, useState } from "react";
import type {
  CliProbeEntry,
  DiscoveredProjectCandidate,
  Project,
  ResolvedPluginTheme,
  RuntimeSettings,
  TakeoverMode,
} from "@conflux/shared";
import {
  ArrowLeft,
  Check,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  Palette,
  Plus,
  Puzzle,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import {
  useDiscoveredProjects,
  useFederationNodes,
  useMicaStatus,
  useNetworkInfo,
  useSettings,
  useTakeoverSettings,
} from "../hooks";
import { BUILTIN_THEMES, getActiveCustomThemeName } from "../theme";
import { RuntimeBadge, RuntimeGlyph } from "./brand-icons";

type SettingsTab = "appearance" | "projects" | "sessions" | "runtimes" | "network";

interface SettingsViewProps {
  cliProbes: CliProbeEntry[];
  onSelectTheme: (themeName: string | null) => void;
  /** Enabled plugin themes shown alongside built-ins; omit to hide the section. */
  pluginThemes?: ResolvedPluginTheme[];
  activePluginThemeId?: string | null;
  onSelectPluginTheme?: (theme: ResolvedPluginTheme | null) => void;
  /** Safe Mode Reset: unmount plugin theme CSS and restore the default theme. */
  onResetThemeSafeMode?: () => void;
  /** Project-directory curation props — provide all three to enable the Projects tab. */
  localHostname?: string;
  projects?: Project[];
  onOpenImportModal?: (dirPath?: string | null) => void;
  onRefreshWorkspace?: () => Promise<void> | void;
  onDoneProjects?: () => void;
}

const TAB_LABELS: Record<SettingsTab, string> = {
  appearance: "外观",
  projects: "项目目录",
  sessions: "会话与护栏",
  runtimes: "引擎与终端",
  network: "多机联邦",
};

const RUNTIME_PATH_KEYS: Record<string, keyof RuntimeSettings> = {
  antigravity: "antigravity_path",
  claude: "claude_path",
  codex: "codex_path",
  acp: "acp_path",
  mica: "mica_path",
};

const RUNTIME_PLACEHOLDERS: Record<string, string> = {
  antigravity: "agy",
  claude: "claude",
  codex: "codex",
  acp: "例如：opencode 或 gemini",
  mica: "mica",
};

function normalizePath(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase();
}

function shortDirName(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function settingsEqual(a: RuntimeSettings | null, b: RuntimeSettings | null): boolean {
  if (!a || !b) return true;
  return (
    a.antigravity_path === b.antigravity_path &&
    a.claude_path === b.claude_path &&
    a.codex_path === b.codex_path &&
    a.acp_path === b.acp_path &&
    a.mica_path === b.mica_path &&
    a.max_autonomous_hops === b.max_autonomous_hops &&
    a.pair_cooldown_ms === b.pair_cooldown_ms
  );
}

export function SettingsView({
  cliProbes,
  onSelectTheme,
  pluginThemes,
  activePluginThemeId = null,
  onSelectPluginTheme,
  onResetThemeSafeMode,
  localHostname,
  projects,
  onRefreshWorkspace,
  onDoneProjects,
}: SettingsViewProps) {
  const qc = useQueryClient();
  const settingsQuery = useSettings();
  const micaStatus = useMicaStatus();
  const takeoverQuery = useTakeoverSettings();
  const networkQuery = useNetworkInfo();
  const federationQuery = useFederationNodes();

  const hasProjectsTab = Boolean(
    projects !== undefined && localHostname !== undefined && onRefreshWorkspace,
  );
  const [activeTab, setActiveTab] = useState<SettingsTab>("appearance");

  const [takeoverMode, setTakeoverMode] = useState<TakeoverMode | null>(null);
  const [takeoverSaving, setTakeoverSaving] = useState(false);
  const effectiveTakeoverMode: TakeoverMode =
    takeoverMode ?? takeoverQuery.data?.takeover_mode ?? "resume_wait";

  useEffect(() => {
    if (takeoverQuery.data?.takeover_mode && takeoverMode === null) {
      setTakeoverMode(takeoverQuery.data.takeover_mode);
    }
  }, [takeoverQuery.data, takeoverMode]);

  const [form, setForm] = useState<RuntimeSettings | null>(null);
  const [baseline, setBaseline] = useState<RuntimeSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedRuntime, setExpandedRuntime] = useState<Record<string, boolean>>({});
  const [activeThemeName, setActiveThemeName] = useState<string>(
    () => getActiveCustomThemeName() ?? BUILTIN_THEMES[0].name,
  );

  useEffect(() => {
    if (settingsQuery.data?.settings) {
      setBaseline(settingsQuery.data.settings);
      setForm((prev) => prev ?? settingsQuery.data!.settings);
    }
  }, [settingsQuery.data]);

  const isDirty = useMemo(() => !settingsEqual(form, baseline), [form, baseline]);

  // Auto-dismiss transient feedback toast
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Projects tab state (only fetch discovered candidates when Projects tab is active)
  const discoveredQuery = useDiscoveredProjects(hasProjectsTab && activeTab === "projects");
  const [projectSearch, setProjectSearch] = useState("");
  const [addPathOpen, setAddPathOpen] = useState(false);
  const [customDirPath, setCustomDirPath] = useState("");
  const [customCandidates, setCustomCandidates] = useState<DiscoveredProjectCandidate[]>([]);
  const [projectBusyKey, setProjectBusyKey] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);

  const projectsByKey = useMemo(
    () => new Map((projects ?? []).map((p) => [normalizePath(p.root_path), p])),
    [projects],
  );

  const projectCandidates = useMemo(() => {
    const byKey = new Map<string, DiscoveredProjectCandidate>();
    for (const c of customCandidates) {
      byKey.set(normalizePath(c.root_path), c);
    }
    for (const p of projects ?? []) {
      const key = normalizePath(p.root_path);
      if (!byKey.has(key)) {
        byKey.set(key, {
          root_path: p.root_path,
          name: p.name,
          is_git_repo: p.is_git_repo,
          default_branch: p.default_branch,
          project_id: p.id,
          runtimes: [],
          session_count: 0,
          recent_session_count: 0,
          last_activity_at: p.updated_at,
        });
      }
    }
    for (const c of discoveredQuery.data?.projects ?? []) {
      const key = normalizePath(c.root_path);
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, c);
      } else if (existing.runtimes.length === 0 && c.runtimes.length > 0) {
        byKey.set(key, { ...existing, runtimes: c.runtimes, default_branch: existing.default_branch ?? c.default_branch });
      }
    }
    return Array.from(byKey.values());
  }, [customCandidates, discoveredQuery.data?.projects, projects]);

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projectCandidates;
    return projectCandidates.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.root_path.toLowerCase().includes(q) ||
        (c.default_branch ?? "").toLowerCase().includes(q),
    );
  }, [projectCandidates, projectSearch]);

  const hasNativePicker = Boolean(
    typeof window !== "undefined" &&
      (window.confluxDesktop?.pickProjectDirectory || window.confluxDesktop?.pickDirectory),
  );

  const handleToggleProjectPin = async (candidate: DiscoveredProjectCandidate) => {
    const key = normalizePath(candidate.root_path);
    const existing = projectsByKey.get(key);
    setProjectBusyKey(key);
    setProjectError(null);
    try {
      if (existing) {
        await api.deleteProject(existing.id);
        setNotice(`已从工作区移出 ${candidate.name}`);
      } else {
        await api.createProject({ root_path: candidate.root_path, name: candidate.name });
        setNotice(`已固定 ${candidate.name} 到工作区`);
      }
      await onRefreshWorkspace?.();
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectBusyKey(null);
    }
  };

  const handleAddCustomProject = async (rawDir?: string) => {
    const trimmed = (rawDir ?? customDirPath).trim().replace(/[\\/]+$/, "");
    if (!trimmed) return;
    setProjectError(null);
    try {
      const res = await api.createProject({ root_path: trimmed });
      const proj = res.project;
      const entry: DiscoveredProjectCandidate = {
        root_path: proj.root_path,
        name: proj.name || shortDirName(proj.root_path),
        is_git_repo: proj.is_git_repo,
        default_branch: proj.default_branch,
        project_id: proj.id,
        runtimes: [],
        session_count: 0,
        recent_session_count: 0,
        last_activity_at: proj.updated_at,
      };
      setCustomCandidates((prev) => [
        entry,
        ...prev.filter((c) => normalizePath(c.root_path) !== normalizePath(proj.root_path)),
      ]);
      setCustomDirPath("");
      setAddPathOpen(false);
      await onRefreshWorkspace?.();
      setNotice(`已添加目录：${entry.name}`);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickNativeDir = async () => {
    const picker =
      window.confluxDesktop?.pickProjectDirectory ?? window.confluxDesktop?.pickDirectory;
    if (!picker) return;
    const picked = await picker();
    if (picked) {
      setCustomDirPath(picked);
      await handleAddCustomProject(picked);
    }
  };

  const handleTakeoverModeChange = async (mode: TakeoverMode) => {
    setTakeoverMode(mode);
    setTakeoverSaving(true);
    setNotice(null);
    try {
      await api.saveTakeoverSettings(mode);
      void qc.invalidateQueries({ queryKey: ["takeover-settings"] });
      setNotice(mode === "resume_wait" ? "接管策略：Resume 原会话" : "接管策略：Worktree 新开会话");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setTakeoverSaving(false);
    }
  };

  const handleSaveSettings = async () => {
    if (!form) return;
    setSaving(true);
    setNotice(null);
    try {
      const res = await api.saveSettings(form);
      setForm(res.settings);
      setBaseline(res.settings);
      setNotice("配置已保存");
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      void qc.invalidateQueries({ queryKey: ["mica-status"] });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleResetForm = () => {
    if (baseline) setForm(baseline);
  };

  const handleReprobe = async () => {
    setProbing(true);
    try {
      await api.probeRuntimes(true);
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      void qc.invalidateQueries({ queryKey: ["mica-status"] });
      setNotice("已完成本机 CLI 探测");
    } finally {
      setProbing(false);
    }
  };

  const tailscale = networkQuery.data?.tailscale;
  const [serveBusy, setServeBusy] = useState(false);
  const [federationSecret, setFederationSecret] = useState<string | null>(null);
  const [peerDraft, setPeerDraft] = useState("");

  const handleTailscaleServeToggle = async (enable: boolean) => {
    setServeBusy(true);
    setNotice(null);
    try {
      const res = await api.setTailscaleServe(enable);
      setNotice(res.message);
      void qc.invalidateQueries({ queryKey: ["system-network"] });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setServeBusy(false);
    }
  };

  const handleSaveFederation = async (patch: {
    manual_peers?: string[];
    federation_secret?: string;
  }) => {
    setNotice(null);
    try {
      await api.saveFederationSettings(patch);
      void qc.invalidateQueries({ queryKey: ["federation-nodes"] });
      setNotice("联邦配置已保存");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFederationRescan = async () => {
    setNotice(null);
    try {
      await api.refreshFederationDiscovery();
      void qc.invalidateQueries({ queryKey: ["federation-nodes"] });
      setNotice("已触发同 Tailnet 节点扫描");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  // Per-node connectivity probe: authenticated RTT against the peer's info
  // endpoint (a 403 means the shared secret mismatched).
  const [nodeTestState, setNodeTestState] = useState<
    Record<
      string,
      | "testing"
      | {
          ok: boolean;
          rtt_ms: number;
          secret_valid: boolean | null;
          version: string | null;
          active_threads: number | null;
          error?: string;
        }
    >
  >({});

  const handleTestNode = async (nodeId: string, baseUrl: string) => {
    setNodeTestState((prev) => ({ ...prev, [nodeId]: "testing" }));
    try {
      const res = await api.testFederationNode(baseUrl);
      setNodeTestState((prev) => ({
        ...prev,
        [nodeId]: {
          ok: res.ok,
          rtt_ms: res.rtt_ms,
          secret_valid: res.secret_valid,
          version: res.version ?? null,
          active_threads: res.active_threads ?? null,
          ...(res.error ? { error: res.error } : {}),
        },
      }));
    } catch (err) {
      setNodeTestState((prev) => ({
        ...prev,
        [nodeId]: {
          ok: false,
          rtt_ms: -1,
          secret_valid: null,
          version: null,
          active_threads: null,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const generalTabs: Array<{ id: SettingsTab; label: string; icon: typeof Palette }> = [
    { id: "appearance", label: "外观", icon: Palette },
    ...(hasProjectsTab ? [{ id: "projects" as const, label: "项目目录", icon: Folder }] : []),
    { id: "sessions", label: "会话与护栏", icon: GitBranch },
  ];

  const integrationTabs: Array<{ id: SettingsTab; label: string; icon: typeof Terminal; dot?: boolean }> = [
    {
      id: "runtimes",
      label: "引擎与终端",
      icon: Terminal,
      dot: cliProbes.some((p) => p.available),
    },
    { id: "network", label: "多机联邦", icon: Globe },
  ];

  const allTabs = [...generalTabs, ...integrationTabs];

  return (
    <div
      data-testid="settings-view"
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface md:flex-row"
    >
      {/* Contextual Left Sidebar (md+): directly replaces WorkspaceSidebar next to ActivityRail */}
      <aside
        aria-label="设置分组导航"
        className="cfx-sidebar-swap hidden w-[272px] shrink-0 flex-col border-r border-line bg-paper md:flex"
      >
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
          <span className="text-xs font-semibold text-ink-muted">系统设置</span>
          {onDoneProjects && (
            <button
              type="button"
              data-testid="settings-back-workspace-btn"
              onClick={onDoneProjects}
              className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs font-medium text-ink-faint hover:bg-tile-hover hover:text-ink transition-colors"
            >
              <ArrowLeft className="h-3 w-3" />
              <span>工作区</span>
            </button>
          )}
        </div>

        <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2.5 py-3">
          <div className="px-2.5 pb-1 text-2xs font-semibold text-ink-faint">通用</div>
          {generalTabs.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`settings-nav-${item.id}`}
                onClick={() => setActiveTab(item.id)}
                className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
                  active
                    ? "cfx-tactile border-line-strong bg-elev font-semibold text-ink"
                    : "border-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0 opacity-80" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}

          <div className="px-2.5 pb-1 pt-4 text-2xs font-semibold text-ink-faint">集成</div>
          {integrationTabs.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`settings-nav-${item.id}`}
                onClick={() => setActiveTab(item.id)}
                className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
                  active
                    ? "cfx-tactile border-line-strong bg-elev font-semibold text-ink"
                    : "border-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0 opacity-80" />
                <span className="truncate">{item.label}</span>
                {item.dot && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-success" />}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* Right Main Column */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top 40px Header aligned with left sidebar header */}
        <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-line bg-paper px-4">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <strong className="font-semibold text-ink md:hidden">系统设置</strong>
            <span className="text-ink-faint md:hidden">/</span>
            <span className="truncate font-semibold text-ink">{TAB_LABELS[activeTab]}</span>
          </div>
          {notice && (
            <span
              role="status"
              data-testid="settings-notice"
              className="shrink-0 rounded-md bg-success-soft px-2.5 py-0.5 text-2xs font-medium text-success"
            >
              {notice}
            </span>
          )}
        </header>

        {/* Narrow-viewport horizontal tab strip (< md) so 390px never overflows */}
        <nav
          aria-label="设置分类"
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-paper/70 px-3 py-1.5 md:hidden"
        >
          {allTabs.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-2xs font-medium transition-colors ${
                  active
                    ? "cfx-tactile border-line-strong bg-elev font-semibold text-ink"
                    : "border-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Right Focused Content Canvas */}
        <div className="min-w-0 flex-1 overflow-y-auto px-5 py-6 pb-20 sm:px-9">
          <div key={activeTab} className="cfx-panel-enter mx-auto max-w-2xl space-y-6">
            {/* TAB 1: Appearance */}
            {activeTab === "appearance" && (
              <section data-testid="settings-appearance-section" className="space-y-5">
                <div className="border-b border-line pb-4">
                  <h1 className="text-[15px] font-semibold text-ink">外观</h1>
                  <p className="mt-1 text-xs text-ink-faint">
                    选择全局色彩主题；原生桌面标题栏与系统控件会自动跟随明暗。
                  </p>
                </div>

                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-ink">内置主题</div>
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                    {BUILTIN_THEMES.map((t) => {
                      const selected = activeThemeName === t.name;
                      const c = t.colors;
                      return (
                        <button
                          key={t.name}
                          type="button"
                          data-testid={`theme-preset-${t.name}`}
                          onClick={() => {
                            setActiveThemeName(t.name);
                            onSelectTheme(t.name === BUILTIN_THEMES[0].name ? null : t.name);
                          }}
                          className={`flex flex-col gap-2 rounded-xl border p-2 text-left transition-colors ${
                            selected
                              ? "cfx-tactile border-accent bg-elev"
                              : "border-line bg-paper hover:border-line-strong"
                          }`}
                        >
                          <div
                            aria-hidden="true"
                            className="flex h-14 overflow-hidden rounded-md border border-line"
                            style={{ background: c.surface }}
                          >
                            <div
                              className="flex w-3 flex-col items-center gap-1 pt-1.5"
                              style={{ background: c.paper, borderRight: `1px solid ${c.line}` }}
                            >
                              <span
                                className="h-1.5 w-1.5 rounded-sm"
                                style={{ background: c.accent }}
                              />
                              <span
                                className="h-1 w-1 rounded-full opacity-30"
                                style={{ background: c.ink }}
                              />
                            </div>
                            <div
                              className="flex w-1/3 flex-col gap-1 p-1.5"
                              style={{ background: c.paper, borderRight: `1px solid ${c.line}` }}
                            >
                              <span
                                className="h-1 w-3/4 rounded-full opacity-45"
                                style={{ background: c.ink }}
                              />
                              <span
                                className="h-1 w-full rounded-full opacity-25"
                                style={{ background: c.ink }}
                              />
                              <span
                                className="h-1 w-2/3 rounded-full opacity-25"
                                style={{ background: c.ink }}
                              />
                            </div>
                            <div className="flex flex-1 flex-col justify-between p-1.5">
                              <div className="space-y-1">
                                <span
                                  className="block h-1 w-1/2 rounded-full opacity-50"
                                  style={{ background: c.ink }}
                                />
                                <span
                                  className="block h-1 w-5/6 rounded-full opacity-25"
                                  style={{ background: c.ink }}
                                />
                              </div>
                              <span
                                className="h-1.5 w-6 self-end rounded-sm"
                                style={{ background: c.accent }}
                              />
                            </div>
                          </div>
                          <div className="flex items-center justify-between px-0.5">
                            <span className="truncate text-xs font-medium text-ink">{t.name}</span>
                            {selected && (
                              <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent">
                                <Check className="h-2.5 w-2.5" strokeWidth={3} />
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Plugin themes contributed by enabled plugins */}
                {pluginThemes && pluginThemes.length > 0 && (
                  <div data-testid="settings-plugin-themes" className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                        <Puzzle className="h-3.5 w-3.5 text-ink-muted" />
                        插件主题
                      </div>
                      <span className="text-2xs text-ink-faint">来自已启用插件的 themes 贡献</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                      {pluginThemes.map((theme) => {
                        const selected = activePluginThemeId === theme.id;
                        const c = theme.colors;
                        return (
                          <button
                            key={theme.id}
                            type="button"
                            data-testid={`plugin-theme-preset-${theme.theme_id}`}
                            onClick={() => onSelectPluginTheme?.(selected ? null : theme)}
                            className={`flex flex-col gap-2 rounded-xl border p-2 text-left transition-colors ${
                              selected
                                ? "cfx-tactile border-accent bg-elev"
                                : "border-line bg-paper hover:border-line-strong"
                            }`}
                          >
                            <div
                              aria-hidden="true"
                              className="flex h-14 overflow-hidden rounded-md border border-line"
                              style={{ background: c.surface }}
                            >
                              <div
                                className="flex w-3 flex-col items-center gap-1 pt-1.5"
                                style={{ background: c.paper, borderRight: `1px solid ${c.line}` }}
                              >
                                <span
                                  className="h-1.5 w-1.5 rounded-sm"
                                  style={{ background: c.accent }}
                                />
                                <span
                                  className="h-1 w-1 rounded-full opacity-30"
                                  style={{ background: c.ink }}
                                />
                              </div>
                              <div
                                className="flex w-1/3 flex-col gap-1 p-1.5"
                                style={{ background: c.paper, borderRight: `1px solid ${c.line}` }}
                              >
                                <span
                                  className="h-1 w-3/4 rounded-full opacity-45"
                                  style={{ background: c.ink }}
                                />
                                <span
                                  className="h-1 w-full rounded-full opacity-25"
                                  style={{ background: c.ink }}
                                />
                                <span
                                  className="h-1 w-2/3 rounded-full opacity-25"
                                  style={{ background: c.ink }}
                                />
                              </div>
                              <div className="flex flex-1 flex-col justify-between p-1.5">
                                <div className="space-y-1">
                                  <span
                                    className="block h-1 w-1/2 rounded-full opacity-50"
                                    style={{ background: c.ink }}
                                  />
                                  <span
                                    className="block h-1 w-5/6 rounded-full opacity-25"
                                    style={{ background: c.ink }}
                                  />
                                </div>
                                <span
                                  className="h-1.5 w-6 self-end rounded-sm"
                                  style={{ background: c.accent }}
                                />
                              </div>
                            </div>
                            <div className="flex items-center justify-between gap-1 px-0.5">
                              <span className="truncate text-xs font-medium text-ink">
                                {theme.label}
                              </span>
                              {selected && (
                                <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent">
                                  <Check className="h-2.5 w-2.5" strokeWidth={3} />
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* One-click Safe Mode Reset for plugin theme recovery */}
                {onResetThemeSafeMode && (
                  <div
                    data-testid="settings-theme-safe-mode"
                    className="flex items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3.5 py-3"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-ink">安全模式重置</div>
                      <div className="mt-0.5 text-2xs text-ink-faint">
                        插件自定义 CSS 破坏布局时，一键卸载并恢复内置默认主题。
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="settings-theme-safe-mode-btn"
                      onClick={onResetThemeSafeMode}
                      className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-warning/40 bg-warning-soft px-2.5 text-2xs font-medium text-warning hover:bg-warning-soft/80"
                    >
                      <ShieldAlert className="h-3 w-3" />
                      <span>重置默认主题</span>
                    </button>
                  </div>
                )}
              </section>
            )}

            {/* TAB 2: Projects (Flat, Direct, Instant Toggle Switches, Zero Counts) */}
            {activeTab === "projects" && hasProjectsTab && (
              <section data-testid="settings-projects-section" className="space-y-5">
                <div className="border-b border-line pb-4">
                  <h1 className="text-[15px] font-semibold text-ink">项目目录</h1>
                  <p className="mt-1 text-xs text-ink-faint">
                    管理固定在左侧工作区的本机目录；开启或关闭后立即生效。
                  </p>
                </div>

                {projectError && (
                  <div className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                    {projectError}
                  </div>
                )}

                <div className="overflow-hidden rounded-xl border border-line bg-paper">
                  <div className="flex flex-wrap items-center gap-2 border-b border-line bg-elev/60 px-3 py-2.5">
                    <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-line-strong bg-surface px-2.5 focus-within:ring-1 focus-within:ring-ink/25">
                      <Search className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                      <input
                        type="text"
                        data-testid="settings-project-search-input"
                        value={projectSearch}
                        onChange={(e) => setProjectSearch(e.target.value)}
                        placeholder="筛选目录或分支..."
                        className="w-full bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
                      />
                    </div>
                    <button
                      type="button"
                      data-testid="settings-project-add-toggle"
                      onClick={() => setAddPathOpen((v) => !v)}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
                    >
                      <Plus className="h-3 w-3" />
                      <span>添加目录</span>
                    </button>
                  </div>

                  {addPathOpen && (
                    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface px-3 py-2.5">
                      <input
                        type="text"
                        data-testid="settings-project-custom-path-input"
                        value={customDirPath}
                        onChange={(e) => setCustomDirPath(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleAddCustomProject();
                          }
                        }}
                        placeholder="输入完整路径，如 ~/code/my-app"
                        className="h-7 min-w-0 flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                      />
                      {hasNativePicker && (
                        <button
                          type="button"
                          onClick={() => void handlePickNativeDir()}
                          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-2xs text-ink hover:bg-tile-hover"
                        >
                          <FolderOpen className="h-3 w-3" />
                          <span>浏览…</span>
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="settings-project-custom-add-btn"
                        disabled={!customDirPath.trim()}
                        onClick={() => void handleAddCustomProject()}
                        className="cfx-tactile-primary inline-flex h-7 shrink-0 items-center rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-45"
                      >
                        添加
                      </button>
                    </div>
                  )}

                  <div className="divide-y divide-line">
                    {discoveredQuery.isLoading && projectCandidates.length === 0 ? (
                      <div className="px-4 py-6 text-center text-xs text-ink-faint">扫描中...</div>
                    ) : filteredProjects.length === 0 ? (
                      <div className="px-4 py-6 text-center text-xs text-ink-faint">无匹配目录</div>
                    ) : (
                      filteredProjects.map((c) => {
                        const key = normalizePath(c.root_path);
                        const pinned = projectsByKey.has(key);
                        const busy = projectBusyKey === key;
                        return (
                          <div
                            key={c.root_path}
                            data-testid={`settings-project-row-${c.name}`}
                            className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="truncate font-mono text-xs font-semibold text-ink">
                                  {c.name}
                                </span>
                                {c.is_git_repo && c.default_branch && (
                                  <span className="shrink-0 rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-faint">
                                    ⎇ {c.default_branch}
                                  </span>
                                )}
                                {c.runtimes.length > 0 && (
                                  <span className="inline-flex shrink-0 items-center gap-1">
                                    {c.runtimes.map((rt) => (
                                      <RuntimeBadge key={rt} runtime={rt} size="xs" />
                                    ))}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-2xs text-ink-faint">
                                {c.root_path}
                              </div>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={pinned}
                              aria-label={`在工作区展示 ${c.name}`}
                              data-testid={`settings-project-toggle-${c.name}`}
                              disabled={busy}
                              onClick={() => void handleToggleProjectPin(c)}
                              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:opacity-50 ${
                                pinned ? "bg-accent" : "bg-line-strong"
                              }`}
                            >
                              <span
                                className={`block h-4 w-4 rounded-full transition-transform ${
                                  pinned
                                    ? "translate-x-4 bg-on-accent"
                                    : "translate-x-0 bg-surface"
                                }`}
                              />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </section>
            )}

            {/* TAB 3: Sessions & Guardrails */}
            {activeTab === "sessions" && (
              <section data-testid="settings-sessions-section" className="space-y-6">
                <div className="border-b border-line pb-4">
                  <h1 className="text-[15px] font-semibold text-ink">会话与护栏</h1>
                  <p className="mt-1 text-xs text-ink-faint">
                    控制接管外部 CLI 会话的默认方式，以及多 Agent 自主互调的安全边界。
                  </p>
                </div>

                <div className="space-y-2.5">
                  <div className="text-xs font-semibold text-ink">外部会话接管策略</div>
                  <p className="text-2xs text-ink-faint">
                    向本机探测到的 Claude / Codex / AGY 外部会话发消息时的默认动作。
                  </p>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <button
                      type="button"
                      data-testid="takeover-mode-resume-wait"
                      disabled={takeoverSaving}
                      onClick={() => void handleTakeoverModeChange("resume_wait")}
                      className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-left transition-colors ${
                        effectiveTakeoverMode === "resume_wait"
                          ? "cfx-tactile border-accent bg-elev"
                          : "border-line bg-paper hover:border-line-strong"
                      }`}
                    >
                      <span
                        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          effectiveTakeoverMode === "resume_wait"
                            ? "border-accent"
                            : "border-line-strong"
                        }`}
                      >
                        {effectiveTakeoverMode === "resume_wait" && (
                          <span className="h-2 w-2 rounded-full bg-accent" />
                        )}
                      </span>
                      <div>
                        <div className="text-xs font-medium text-ink">Resume 原会话</div>
                        <div className="mt-0.5 text-2xs text-ink-faint">
                          沿用原目录与会话 ID 续聊；目标运行中时上锁等待结束，避免抢占。
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      data-testid="takeover-mode-worktree-fork"
                      disabled={takeoverSaving}
                      onClick={() => void handleTakeoverModeChange("worktree_fork")}
                      className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-left transition-colors ${
                        effectiveTakeoverMode === "worktree_fork"
                          ? "cfx-tactile border-accent bg-elev"
                          : "border-line bg-paper hover:border-line-strong"
                      }`}
                    >
                      <span
                        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          effectiveTakeoverMode === "worktree_fork"
                            ? "border-accent"
                            : "border-line-strong"
                        }`}
                      >
                        {effectiveTakeoverMode === "worktree_fork" && (
                          <span className="h-2 w-2 rounded-full bg-accent" />
                        )}
                      </span>
                      <div>
                        <div className="text-xs font-medium text-ink">Worktree 新开会话</div>
                        <div className="mt-0.5 text-2xs text-ink-faint">
                          在独立 Git Worktree 分叉新会话，不打扰正在运行的原终端。
                        </div>
                      </div>
                    </button>
                  </div>
                </div>

                {form && (
                  <div className="space-y-2.5">
                    <div className="text-xs font-semibold text-ink">自主互调防循环护栏</div>
                    <div className="divide-y divide-line rounded-xl border border-line bg-paper">
                      <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-ink">最大互调跳数</div>
                          <div className="mt-0.5 text-2xs text-ink-faint">
                            单次调用链（trace_id）允许的最大连续转发次数。
                          </div>
                        </div>
                        <input
                          type="number"
                          min={1}
                          max={50}
                          aria-label="最大互调跳数"
                          value={form.max_autonomous_hops}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              max_autonomous_hops: Number(e.target.value) || 5,
                            })
                          }
                          className="h-7 w-24 shrink-0 rounded-md border border-line-strong bg-elev px-2.5 text-right font-mono text-xs text-ink focus:border-ink-muted focus:outline-none"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-ink">
                            同对 Agent 互调冷却（ms）
                          </div>
                          <div className="mt-0.5 text-2xs text-ink-faint">
                            相同两个会话连续互相呼叫之间的最小间隔时间。
                          </div>
                        </div>
                        <input
                          type="number"
                          min={0}
                          step={500}
                          aria-label="同对 Agent 互调冷却"
                          value={form.pair_cooldown_ms}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              pair_cooldown_ms: Number(e.target.value) || 0,
                            })
                          }
                          className="h-7 w-24 shrink-0 rounded-md border border-line-strong bg-elev px-2.5 text-right font-mono text-xs text-ink focus:border-ink-muted focus:outline-none"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* TAB 4: Runtimes & Mica (Merged Probe + Inline Path Editor) */}
            {activeTab === "runtimes" && (
              <section data-testid="settings-runtimes-section" className="space-y-5">
                <div className="flex items-start justify-between gap-4 border-b border-line pb-4">
                  <div>
                    <h1 className="text-[15px] font-semibold text-ink">引擎与终端</h1>
                    <p className="mt-1 text-xs text-ink-faint">
                      查看本机探测到的 AI CLI 与 Mica 终端；仅在需要覆盖默认命令时展开修改路径。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={probing}
                    onClick={() => void handleReprobe()}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${probing ? "animate-spin" : ""}`} />
                    <span>重新探测</span>
                  </button>
                </div>

                <div className="divide-y divide-line rounded-xl border border-line bg-paper">
                  {orderedAgents(cliProbes).map((p) => {
                    const pathKey = RUNTIME_PATH_KEYS[p.runtime];
                    const isOpen = Boolean(expandedRuntime[p.runtime]);
                    return (
                      <div key={p.runtime}>
                        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <RuntimeGlyph
                              runtime={p.runtime}
                              size={15}
                              className="shrink-0 text-ink-muted"
                            />
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-ink">{p.label}</div>
                              <div className="truncate font-mono text-2xs text-ink-faint">
                                {p.resolved_path ?? (p.executable || "未配置（可选第三方 ACP CLI）")}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span
                              className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-2xs ${
                                p.available
                                  ? "bg-success-soft text-success"
                                  : "bg-tile text-ink-faint"
                              }`}
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  p.available ? "bg-success" : "bg-neutral"
                                }`}
                              />
                              <span>{p.available ? (p.version ?? "可用") : "未配置"}</span>
                            </span>
                            {form && pathKey && (
                              <button
                                type="button"
                                data-testid={`runtime-path-toggle-${p.runtime}`}
                                onClick={() =>
                                  setExpandedRuntime((prev) => ({
                                    ...prev,
                                    [p.runtime]: !prev[p.runtime],
                                  }))
                                }
                                className="h-6 rounded-md px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
                              >
                                {isOpen ? "收起" : "路径"}
                              </button>
                            )}
                          </div>
                        </div>
                        {form && pathKey && isOpen && (
                          <div className="px-3.5 pb-3 pl-10">
                            <input
                              type="text"
                              aria-label={`${p.label} 路径`}
                              data-testid={`runtime-path-input-${p.runtime}`}
                              value={String(form[pathKey] ?? "")}
                              placeholder={RUNTIME_PLACEHOLDERS[p.runtime] ?? ""}
                              onChange={(e) =>
                                setForm({ ...form, [pathKey]: e.target.value } as RuntimeSettings)
                              }
                              className="h-7 w-full rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Mica terminal row */}
                  <div data-testid="settings-mica-probe">
                    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-tile font-mono text-2xs font-semibold text-ink-muted">
                          M
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-ink">Mica 终端</div>
                          <div className="truncate font-mono text-2xs text-ink-faint">
                            {micaStatus.data?.executable || form?.mica_path || "mica"}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-2xs ${
                            micaStatus.data?.available
                              ? "bg-success-soft text-success"
                              : "bg-tile text-ink-faint"
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              micaStatus.data?.available ? "bg-success" : "bg-neutral"
                            }`}
                          />
                          <span>{micaStatus.data?.available ? "已安装" : "未安装"}</span>
                        </span>
                        {form && (
                          <button
                            type="button"
                            data-testid="runtime-path-toggle-mica"
                            onClick={() =>
                              setExpandedRuntime((prev) => ({ ...prev, mica: !prev.mica }))
                            }
                            className="h-6 rounded-md px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
                          >
                            {expandedRuntime.mica ? "收起" : "路径"}
                          </button>
                        )}
                      </div>
                    </div>
                    {form && expandedRuntime.mica && (
                      <div className="px-3.5 pb-3 pl-10">
                        <input
                          type="text"
                          aria-label="Mica 终端路径"
                          data-testid="runtime-path-input-mica"
                          value={form.mica_path}
                          placeholder="mica"
                          onChange={(e) => setForm({ ...form, mica_path: e.target.value })}
                          className="h-7 w-full rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                        />
                      </div>
                    )}
                  </div>
                </div>
              </section>
            )}

            {/* TAB 5: Network & Multi-node Federation (Zero meaningless counts) */}
            {activeTab === "network" && (
              <section data-testid="settings-network-section" className="space-y-6">
                <div className="flex items-start justify-between gap-4 border-b border-line pb-4">
                  <div>
                    <h1 className="text-[15px] font-semibold text-ink">多机联邦</h1>
                    <p className="mt-1 text-xs text-ink-faint">
                      通过 Tailscale 或手动地址聚合多台设备上的 Conflux 工作区。
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="federation-rescan-btn"
                    onClick={() => void handleFederationRescan()}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>扫描节点</span>
                  </button>
                </div>

                {/* Tailscale card */}
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-ink">Tailscale 组网</div>
                  <div
                    data-testid="tailscale-status-panel"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3.5 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Globe className="h-4 w-4 shrink-0 text-ink-muted" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-medium text-ink">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              tailscale?.running
                                ? "bg-success"
                                : tailscale?.installed
                                  ? "bg-warning"
                                  : "bg-neutral"
                            }`}
                          />
                          <span>
                            {tailscale?.running
                              ? `已连接（${tailscale.backend_state ?? "Running"}）`
                              : tailscale?.installed
                                ? `已安装未就绪（${tailscale.backend_state ?? "未登录"}）`
                                : networkQuery.isLoading
                                  ? "检测中..."
                                  : "未安装"}
                          </span>
                        </div>
                        {(tailscale?.self_ip || tailscale?.magic_dns) && (
                          <div className="mt-0.5 truncate font-mono text-2xs text-ink-faint">
                            {[tailscale?.self_ip, tailscale?.magic_dns].filter(Boolean).join(" · ")}
                            {tailscale?.https_url ? ` · ${tailscale.https_url}` : ""}
                          </div>
                        )}
                      </div>
                    </div>
                    {tailscale?.installed && (
                      <button
                        type="button"
                        disabled={serveBusy}
                        data-testid="tailscale-serve-toggle"
                        onClick={() => void handleTailscaleServeToggle(!tailscale?.https_url)}
                        className={`inline-flex h-7 shrink-0 items-center rounded-md border px-2.5 text-2xs font-medium transition-colors disabled:opacity-50 ${
                          tailscale?.https_url
                            ? "border-line-strong bg-elev text-ink-muted hover:bg-tile-hover hover:text-ink"
                            : "border-accent/50 bg-accent-soft text-accent hover:bg-accent/15"
                        }`}
                      >
                        {tailscale?.https_url ? "关闭 HTTPS" : "开启 HTTPS（tailscale serve）"}
                      </button>
                    )}
                  </div>
                </div>

                {/* Discovered / connected remote nodes */}
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-ink">远程节点</div>
                  <div className="divide-y divide-line rounded-xl border border-line bg-paper">
                    {(federationQuery.data?.nodes ?? []).map((node) => {
                      const testState = nodeTestState[node.node_id];
                      return (
                        <div
                          key={node.node_id}
                          data-testid="federation-node-row"
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-2xs"
                        >
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink">
                            {node.base_url}
                          </span>
                          <span
                            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                              node.connected
                                ? "bg-success-soft text-success"
                                : "bg-danger-soft text-danger"
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                node.connected ? "bg-success" : "bg-danger"
                              }`}
                            />
                            {node.connected ? "在线" : "断开"}
                          </span>
                          <button
                            type="button"
                            data-testid="federation-test-btn"
                            disabled={testState === "testing"}
                            onClick={() => void handleTestNode(node.node_id, node.base_url)}
                            className="h-6 shrink-0 rounded-md border border-line-strong bg-elev px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-50"
                          >
                            {testState === "testing" ? "测试中…" : "测试"}
                          </button>
                          {testState && testState !== "testing" && (
                            <span
                              data-testid="federation-test-result"
                              className={`shrink-0 font-mono ${
                                testState.ok
                                  ? "text-success"
                                  : testState.secret_valid === false
                                    ? "text-warning"
                                    : "text-danger"
                              }`}
                              title={
                                testState.error ??
                                (testState.ok && testState.version
                                  ? `版本 ${testState.version}`
                                  : undefined)
                              }
                            >
                              {testState.ok
                                ? `${testState.rtt_ms}ms${testState.version ? ` · v${testState.version.replace(/^v/, "")}` : ""}`
                                : testState.secret_valid === false
                                  ? "密钥不符"
                                  : "失败"}
                            </span>
                          )}
                        </div>
                      );
                    })}
                    {(federationQuery.data?.nodes ?? []).length === 0 && (
                      <div className="px-3.5 py-3 text-2xs text-ink-faint">
                        暂未发现远程 Conflux 节点；在另一台设备启动 Conflux 后会自动聚合。
                      </div>
                    )}
                  </div>
                </div>

                {/* Manual peers & shared secret */}
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-ink">手动接入与密钥</div>
                  <div className="divide-y divide-line rounded-xl border border-line bg-paper">
                    <div className="space-y-2 px-3.5 py-3">
                      <div>
                        <label
                          htmlFor="federation-peer-input"
                          className="block text-xs font-medium text-ink"
                        >
                          手动添加节点地址
                        </label>
                        <div className="mt-0.5 text-2xs text-ink-faint">
                          局域网或 Tailnet 中另一台 Conflux 的 HTTP 地址（http://host:port）。
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <input
                          id="federation-peer-input"
                          type="text"
                          data-testid="federation-peer-input"
                          value={peerDraft}
                          onChange={(e) => setPeerDraft(e.target.value)}
                          placeholder="http://100.101.102.103:9527"
                          className="h-7 min-w-0 flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                        />
                        <button
                          type="button"
                          data-testid="federation-peer-add-btn"
                          disabled={!peerDraft.trim()}
                          onClick={() => {
                            const next = [
                              ...new Set([
                                ...(federationQuery.data?.settings?.manual_peers ?? []),
                                peerDraft.trim(),
                              ]),
                            ];
                            setPeerDraft("");
                            void handleSaveFederation({ manual_peers: next });
                          }}
                          className="cfx-tactile-primary h-7 shrink-0 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
                        >
                          添加
                        </button>
                      </div>
                      {(federationQuery.data?.settings?.manual_peers ?? []).length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {federationQuery.data?.settings?.manual_peers.map((peer) => (
                            <button
                              key={peer}
                              type="button"
                              title="点击移除"
                              onClick={() => {
                                const next = (
                                  federationQuery.data?.settings?.manual_peers ?? []
                                ).filter((p) => p !== peer);
                                void handleSaveFederation({ manual_peers: next });
                              }}
                              className="rounded-md border border-line bg-elev px-2 py-0.5 font-mono text-2xs text-ink-muted hover:border-danger/40 hover:text-danger"
                            >
                              {peer} ×
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2 px-3.5 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <label
                            htmlFor="federation-secret-input"
                            className="block text-xs font-medium text-ink"
                          >
                            联邦共享密钥
                          </label>
                          <div className="mt-0.5 text-2xs text-ink-faint">
                            可选，多人共用 Tailnet 时启用；留空保持已有密钥不变。
                          </div>
                        </div>
                        {federationQuery.data?.settings?.has_secret && (
                          <button
                            type="button"
                            data-testid="federation-secret-clear-btn"
                            onClick={() => void handleSaveFederation({ federation_secret: "" })}
                            className="h-6 shrink-0 rounded-md px-2 text-2xs text-ink-muted hover:bg-danger-soft hover:text-danger"
                          >
                            清除密钥
                          </button>
                        )}
                      </div>
                      <div className="flex gap-2">
                        <input
                          id="federation-secret-input"
                          type="password"
                          data-testid="federation-secret-input"
                          value={federationSecret ?? ""}
                          onChange={(e) => setFederationSecret(e.target.value)}
                          onBlur={() => {
                            if (federationSecret && federationSecret.trim()) {
                              void handleSaveFederation({
                                federation_secret: federationSecret.trim(),
                              });
                              setFederationSecret("");
                            }
                          }}
                          placeholder={
                            federationQuery.data?.settings?.has_secret
                              ? "已配置密钥（输入新值更换，留空保持不变）"
                              : "留空表示不校验（仅限本机 / 内网 / Tailnet 网段）"
                          }
                          className="h-7 min-w-0 flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={!federationSecret || !federationSecret.trim()}
                          onClick={() => {
                            if (federationSecret && federationSecret.trim()) {
                              void handleSaveFederation({
                                federation_secret: federationSecret.trim(),
                              });
                              setFederationSecret("");
                            }
                          }}
                          className="h-7 shrink-0 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-40"
                        >
                          更新
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </section>
            )}
          </div>
        </div>

        {/* Unified Floating Frosted Unsaved-Changes Bar */}
        {isDirty && form && (
          <div
            data-testid="settings-save-bar"
            className="cfx-savebar-enter pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-4"
          >
            <div className="cfx-glass pointer-events-auto flex items-center gap-3 rounded-xl border border-line-strong px-3.5 py-2 text-xs">
              <span className="text-ink-muted">有未保存的配置更改</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="settings-reset-btn"
                  onClick={handleResetForm}
                  className="h-7 rounded-md px-2.5 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
                >
                  还原
                </button>
                <button
                  type="button"
                  data-testid="settings-save-btn"
                  disabled={saving}
                  onClick={() => void handleSaveSettings()}
                  className="cfx-tactile-primary inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                >
                  <Save className="h-3 w-3" />
                  <span>{saving ? "保存中..." : "保存更改"}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
