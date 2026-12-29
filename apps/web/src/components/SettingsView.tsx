import { orderedAgents } from "../picker-utils";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  BackdropMediaEntry,
  BackdropMediaListResponse,
  CliProbeEntry,
  DiscoveredProjectCandidate,
  PairingTokenResponse,
  Project,
  ResolvedPluginBackdrop,
  ResolvedPluginSkin,
  ResolvedPluginTheme,
  RuntimeSettings,
  WorkspaceAppearanceConfig,
  WorkspaceBubbleRadius,
} from "@conflux/shared";
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  Film,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  Image as ImageIcon,
  Palette,
  Plus,
  Puzzle,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { api, apiUrl } from "../api";
import {
  useBackdropMedia,
  useDaemonStatus,
  useDiscoveredProjects,
  useFederationNodes,
  useMicaStatus,
  useNetworkInfo,
  useSettings,
  useTakeoverSettings,
  useTransportStatus,
} from "../hooks";
import {
  hasNativeDirectoryPicker,
  pickNativeDirectory,
  syncNativeDesktopTheme,
} from "../desktop-bridge";
import {
  APPEARANCE_CHANGED_EVENT,
  BUILTIN_THEMES,
  DEFAULT_WORKSPACE_APPEARANCE,
  deleteCustomTheme,
  getActiveCustomThemeName,
  listCustomThemes,
  loadWorkspaceAppearance,
  saveCustomTheme,
  saveWorkspaceAppearance,
  type CustomTheme,
} from "../theme";
import { formatThemeKitDiagnostics, validateThemeKit } from "@conflux/shared";
import {
  InlineErrorAlert,
  openErrorModal,
  splitRawErrorMessage,
  type ReportErrorOptions,
} from "../errors";
import { SmoothDisclosure } from "./SmoothDisclosure";
import { ModalShell } from "./ModalShell";
import {
  checkForUpdates,
  downloadAndInstallUpdate,
  getAutoCheckEnabled,
  getSkippedVersion,
  getUpdaterStatus,
  isDesktopUpdaterAvailable,
  setAutoCheckEnabled,
  skipUpdateVersion,
  subscribeUpdaterStatus,
  type UpdaterSnapshot,
} from "../updater";
import { RuntimeBadge, RuntimeGlyph } from "./brand-icons";
import {
  OVERVIEW_SECTIONS_CHANGED_EVENT,
  loadOverviewSectionPrefs,
  saveOverviewSectionPrefs,
  type OverviewSectionId,
  type OverviewSectionPrefs,
} from "./WorkspaceOverviewPane";

export type SettingsTab =
  | "appearance"
  | "projects"
  | "sessions"
  | "runtimes"
  | "network"
  | "update"
  | "storage";

interface SettingsViewProps {
  cliProbes: CliProbeEntry[];
  onSelectTheme: (themeName: string | null) => void;
  pluginThemes?: ResolvedPluginTheme[];
  pluginSkins?: ResolvedPluginSkin[];
  pluginBackdrops?: ResolvedPluginBackdrop[];
  activePluginThemeId?: string | null;
  activePluginSkinId?: string | null;
  onSelectPluginTheme?: (theme: ResolvedPluginTheme | null) => void;
  onSelectPluginSkin?: (skin: ResolvedPluginSkin | null) => void;
  onApplyPluginBackdrop?: (backdrop: ResolvedPluginBackdrop | null) => void;
  onResetThemeSafeMode?: () => void;
  onOpenPluginMarket?: () => void;
  localHostname?: string;
  projects?: Project[];
  onOpenImportModal?: (dirPath?: string | null) => void;
  onRefreshWorkspace?: () => Promise<void> | void;
  onDoneProjects?: () => void;
  focusTab?: SettingsTab | null;
  onFocusTabConsumed?: () => void;
  onAfterResetAll?: () => void;
}

const TAB_LABELS: Record<SettingsTab, string> = {
  appearance: "外观",
  projects: "项目目录",
  sessions: "会话与护栏",
  runtimes: "引擎与终端",
  network: "多机联邦",
  update: "软件更新",
  storage: "数据与重置",
};

const SECTION_ORDER: SettingsTab[] = [
  "appearance",
  "projects",
  "sessions",
  "runtimes",
  "network",
  "update",
  "storage",
];

const SECTION_SCROLL_OFFSET_PX = 24;
const SPY_THRESHOLD_PX = 80;
const SCROLL_LOCK_MS = 500;
const SCROLL_TARGET_EPSILON_PX = 4;
const SCROLL_TARGET_MAX_MS = 1600;

function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

// requestAnimationFrame with a jsdom-safe synchronous fallback.
function scheduleFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(callback);
  else callback();
}

const UPDATER_STATUS_LABELS: Record<string, string> = {
  idle: "未检查",
  checking: "检查中…",
  available: "有可用更新",
  up_to_date: "已是最新版本",
  downloading: "正在下载",
  ready: "下载完成",
  installing: "正在安装",
  error: "更新失败",
  unsupported: "浏览器模式",
};

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function formatPubDate(raw: string | null): string {
  if (!raw) return "";
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toISOString().slice(0, 10);
}

// LocalStorage-backed toggle for the silent on-launch update check.
function AutoCheckToggle() {
  const [enabled, setEnabled] = useState(() => getAutoCheckEnabled());
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label="启动时自动检查更新"
      data-testid="updater-auto-check-toggle"
      onClick={() => {
        const next = !enabled;
        setEnabled(next);
        setAutoCheckEnabled(next);
      }}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
        enabled ? "bg-accent" : "bg-line-strong"
      }`}
    >
      <span
        className={`block h-4 w-4 rounded-full transition-transform ${
          enabled ? "translate-x-4 bg-on-accent" : "translate-x-0 bg-surface"
        }`}
      />
    </button>
  );
}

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

const MIN_AUTONOMOUS_HOPS = 1;
const MAX_AUTONOMOUS_HOPS = 20;
const MIN_PAIR_COOLDOWN_MS = 0;
const MAX_PAIR_COOLDOWN_MS = 60_000;

const OVERVIEW_SETTING_SECTIONS: Array<{ id: OverviewSectionId; label: string; hint?: string }> = [
  { id: "pulls", label: "Pull Requests", hint: "默认展示前 4 个，其余可通过 See all 展开" },
  { id: "files", label: "Changed Files" },
  { id: "subagents", label: "Subagents" },
  { id: "tasks", label: "Background Tasks" },
];

function normalizePath(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase();
}

function shortDirName(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

interface TailscaleServeAdminGuide {
  suggested_command: string;
  message: string;
  raw_error: string | null;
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

interface SettingsErrorNotice {
  summary: string;
  detail: string | null;
}

// Re-export the shared raw-error splitter so SettingsView and all other views
// share one single error-normalization implementation.
export function buildErrorNotice(raw: string): SettingsErrorNotice {
  return splitRawErrorMessage(raw);
}

export function SettingsView({
  cliProbes,
  onSelectTheme,
  pluginThemes,
  pluginSkins,
  pluginBackdrops,
  activePluginThemeId = null,
  activePluginSkinId = null,
  onSelectPluginTheme,
  onSelectPluginSkin,
  onApplyPluginBackdrop,
  onResetThemeSafeMode,
  onOpenPluginMarket,
  localHostname,
  projects,
  onRefreshWorkspace,
  onDoneProjects,
  focusTab,
  onFocusTabConsumed,
  onAfterResetAll,
}: SettingsViewProps) {
  const qc = useQueryClient();
  const [resetAllOpen, setResetAllOpen] = useState(false);
  const [resetAllBusy, setResetAllBusy] = useState(false);
  const [resetAllError, setResetAllError] = useState<string | null>(null);
  const [resetAllFailedPaths, setResetAllFailedPaths] = useState<string[] | null>(null);
  const settingsQuery = useSettings();
  const micaStatus = useMicaStatus();
  const networkQuery = useNetworkInfo();
  const federationQuery = useFederationNodes();
  const takeoverQuery = useTakeoverSettings();

  const hasProjectsTab = Boolean(
    projects !== undefined && localHostname !== undefined && onRefreshWorkspace,
  );
  const [activeTab, setActiveTab] = useState<SettingsTab>("appearance");
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Partial<Record<SettingsTab, HTMLElement | null>>>({});
  const scrollLockUntilRef = useRef(0);
  const scrollTargetRef = useRef<{ top: number; until: number; lastDistance?: number } | null>(null);
  const stripNavRef = useRef<HTMLElement | null>(null);

  const renderedSections = useMemo(
    () => SECTION_ORDER.filter((id) => id !== "projects" || hasProjectsTab),
    [hasProjectsTab],
  );

  const scrollToSection = (id: SettingsTab) => {
    const container = scrollContainerRef.current;
    const sectionEl = sectionRefs.current[id];
    if (!container || !sectionEl) return;
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    const targetTop =
      sectionEl.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop -
      SECTION_SCROLL_OFFSET_PX;
    if (typeof container.scrollTo === "function") {
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      scrollTargetRef.current = {
        top: Math.min(Math.max(0, targetTop), maxTop),
        until: Date.now() + SCROLL_TARGET_MAX_MS,
      };
      container.scrollTo({ top: Math.max(0, targetTop), behavior });
    } else {
      sectionEl.scrollIntoView?.({ behavior, block: "start" });
    }
  };

  const handleNavClick = (id: SettingsTab) => {
    setActiveTab(id);
    scrollLockUntilRef.current = Date.now() + SCROLL_LOCK_MS;
    scrollToSection(id);
  };

  useEffect(() => {
    if (!focusTab) return;
    if (focusTab === "projects" && !hasProjectsTab) return;
    onFocusTabConsumed?.();
    setActiveTab(focusTab);
    scrollLockUntilRef.current = Date.now() + SCROLL_LOCK_MS;
    scheduleFrame(() => scrollToSection(focusTab));
  }, [focusTab, hasProjectsTab, onFocusTabConsumed]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    let frame: number | null = null;
    const runSpy = () => {
      frame = null;
      const target = scrollTargetRef.current;
      if (target) {
        const distance = Math.abs(container.scrollTop - target.top);
        if (
          Date.now() > target.until ||
          distance <= SCROLL_TARGET_EPSILON_PX ||
          (target.lastDistance !== undefined && distance > target.lastDistance + 1)
        ) {
          scrollTargetRef.current = null;
        } else {
          target.lastDistance = distance;
          return;
        }
      }
      if (Date.now() < scrollLockUntilRef.current) return;
      if (renderedSections.length === 0) return;
      if (
        container.scrollHeight - container.clientHeight > 4 &&
        container.scrollTop + container.clientHeight >= container.scrollHeight - 4
      ) {
        const lastId = renderedSections[renderedSections.length - 1]!;
        setActiveTab((prev) => (prev === lastId ? prev : lastId));
        return;
      }
      const containerTop = container.getBoundingClientRect().top;
      let current: SettingsTab = renderedSections[0]!;
      for (const id of renderedSections) {
        const el = sectionRefs.current[id];
        if (el && el.getBoundingClientRect().top - containerTop <= SPY_THRESHOLD_PX) {
          current = id;
        }
      }
      setActiveTab((prev) => (prev === current ? prev : current));
    };
    const requestSpy = () => {
      if (frame !== null) return;
      if (typeof requestAnimationFrame === "function") {
        frame = requestAnimationFrame(runSpy);
      } else {
        runSpy();
      }
    };
    container.addEventListener("scroll", requestSpy, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(requestSpy);
      observer.observe(container);
      const content = container.firstElementChild;
      if (content) observer.observe(content);
    }
    return () => {
      container.removeEventListener("scroll", requestSpy);
      observer?.disconnect();
      if (frame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frame);
      }
    };
  }, [renderedSections]);

  useEffect(() => {
    const pill = stripNavRef.current?.querySelector<HTMLElement>('[aria-current="location"]');
    pill?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, [activeTab]);

  const updaterSupported = isDesktopUpdaterAvailable();
  const [updaterState, setUpdaterState] = useState<UpdaterSnapshot | null>(null);
  const [updaterAction, setUpdaterAction] = useState<"check" | "download" | null>(null);
  const updaterBusy = Boolean(
    updaterAction ||
      (updaterState &&
        (updaterState.status === "checking" ||
          updaterState.status === "downloading" ||
          updaterState.status === "installing")),
  );

  useEffect(() => {
    let alive = true;
    const unsubscribe = subscribeUpdaterStatus((snapshot) => {
      if (alive) setUpdaterState(snapshot);
    });
    void getUpdaterStatus().then((snapshot) => {
      if (alive) setUpdaterState(snapshot);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  const handleUpdaterCheck = async () => {
    setUpdaterAction("check");
    try {
      setUpdaterState(await checkForUpdates());
    } finally {
      setUpdaterAction(null);
    }
  };

  const handleUpdaterDownload = async () => {
    setUpdaterAction("download");
    try {
      setUpdaterState(await downloadAndInstallUpdate());
    } finally {
      setUpdaterAction(null);
    }
  };

  const handleUpdaterSkip = () => {
    if (updaterState?.availableVersion) {
      skipUpdateVersion(updaterState.availableVersion);
      setUpdaterState({ ...updaterState, status: "up_to_date", error: null });
    }
  };

  const [form, setForm] = useState<RuntimeSettings | null>(null);
  const [baseline, setBaseline] = useState<RuntimeSettings | null>(null);
  const [hopsDraft, setHopsDraft] = useState<string | null>(null);
  const [cooldownDraft, setCooldownDraft] = useState<string | null>(null);
  const [guardrailHint, setGuardrailHint] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [prewarming, setPrewarming] = useState(false);
  const [prewarmStatus, setPrewarmStatus] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<SettingsErrorNotice | null>(null);
  const surfaceOperationalError = (err: unknown, opts: ReportErrorOptions = {}) => {
    const raw =
      err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : err instanceof Error
          ? err.message
          : String(err);
    setErrorNotice(buildErrorNotice(raw));
    openErrorModal(err, opts);
  };
  const [expandedRuntime, setExpandedRuntime] = useState<Record<string, boolean>>({});
  const [activeThemeName, setActiveThemeName] = useState<string>(
    () => getActiveCustomThemeName() ?? BUILTIN_THEMES[0].name,
  );
  const [customThemes, setCustomThemes] = useState<CustomTheme[]>(() => listCustomThemes());
  const themeImportInputRef = useRef<HTMLInputElement | null>(null);
  const [appearance, setAppearance] = useState<WorkspaceAppearanceConfig>(() =>
    loadWorkspaceAppearance(),
  );
  const [backdropBusy, setBackdropBusy] = useState(false);
  const [backdropError, setBackdropError] = useState<string | null>(null);
  const backdropInputRef = useRef<HTMLInputElement | null>(null);
  const backdropMediaQuery = useBackdropMedia(true);
  const backdropItems = backdropMediaQuery.data?.items ?? [];

  useEffect(() => {
    const syncAppearance = (ev: Event) => {
      const detail = (ev as CustomEvent<WorkspaceAppearanceConfig>).detail;
      setAppearance(detail ?? loadWorkspaceAppearance());
    };
    window.addEventListener(APPEARANCE_CHANGED_EVENT, syncAppearance);
    return () => window.removeEventListener(APPEARANCE_CHANGED_EVENT, syncAppearance);
  }, []);

  const updateAppearance = (patch: Partial<WorkspaceAppearanceConfig>) => {
    const next = saveWorkspaceAppearance({ ...loadWorkspaceAppearance(), ...patch });
    setAppearance(next);
  };

  const applyBackdropEntry = (entry: BackdropMediaEntry) => {
    setBackdropError(null);
    updateAppearance({
      mediaId: entry.id,
      mediaKind: entry.kind,
      mediaUrl: entry.url,
      mediaName: entry.name,
    });
  };

  const clearBackdropMedia = () => {
    setBackdropError(null);
    updateAppearance({
      mediaId: null,
      mediaKind: null,
      mediaUrl: null,
      mediaName: null,
    });
  };

  // 导入即校验：套件缺任何分类/键都被拒之门外，报错点名缺失分类，不落库不猜默认值。
  const handleImportThemeFile = async (file: File | undefined) => {
    if (themeImportInputRef.current) themeImportInputRef.current.value = "";
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { name?: unknown; colors?: unknown };
      const fallbackName = file.name.replace(/\.[^.]*$/, "").trim();
      const name =
        typeof parsed?.name === "string" && parsed.name.trim() ? parsed.name.trim() : fallbackName;
      if (!name) {
        setErrorNotice(buildErrorNotice("主题文件缺少名称"));
        return;
      }
      const kit = validateThemeKit(parsed?.colors);
      if (!kit.ok) {
        setErrorNotice(
          buildErrorNotice(`主题「${name}」不完整：${formatThemeKitDiagnostics(kit.diagnostics)}`),
        );
        return;
      }
      saveCustomTheme({ name, colors: kit.colors });
      setCustomThemes(listCustomThemes());
      setNotice(`已导入主题「${name}」`);
    } catch {
      setErrorNotice(buildErrorNotice("主题文件不是合法 JSON"));
    }
  };

  const handleDeleteCustomTheme = (name: string) => {
    deleteCustomTheme(name);
    setCustomThemes(listCustomThemes());
    if (getActiveCustomThemeName() === name) {
      setActiveThemeName(BUILTIN_THEMES[0].name);
      onSelectTheme(null);
    }
  };

  const handleUploadBackdrop = async (file: File | undefined) => {
    if (!file) return;
    setBackdropBusy(true);
    setBackdropError(null);
    try {
      const res = await api.uploadBackdropMedia(file, file.name);
      await qc.cancelQueries({ queryKey: ["appearance-media"] });
      qc.setQueryData<BackdropMediaListResponse>(["appearance-media"], (prev) => ({
        items: [res.item, ...(prev?.items ?? []).filter((entry) => entry.id !== res.item.id)],
      }));
      applyBackdropEntry(res.item);
      void qc.invalidateQueries({ queryKey: ["appearance-media"] });
    } catch (err) {
      setBackdropError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackdropBusy(false);
      if (backdropInputRef.current) backdropInputRef.current.value = "";
    }
  };

  const handleDeleteBackdrop = async (entry: BackdropMediaEntry) => {
    setBackdropError(null);
    try {
      await api.deleteBackdropMedia(entry.id);
      if (appearance.mediaId === entry.id) {
        clearBackdropMedia();
      }
      await qc.cancelQueries({ queryKey: ["appearance-media"] });
      qc.setQueryData<BackdropMediaListResponse>(["appearance-media"], (prev) => ({
        items: (prev?.items ?? []).filter((item) => item.id !== entry.id),
      }));
      void qc.invalidateQueries({ queryKey: ["appearance-media"] });
    } catch (err) {
      setBackdropError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (settingsQuery.data?.settings) {
      setBaseline(settingsQuery.data.settings);
      setForm((prev) => prev ?? settingsQuery.data!.settings);
    }
  }, [settingsQuery.data]);

  const isDirty = useMemo(() => !settingsEqual(form, baseline), [form, baseline]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const discoveredQuery = useDiscoveredProjects(hasProjectsTab);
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

  const hasNativePicker = hasNativeDirectoryPicker();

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
    const picked = await pickNativeDirectory();
    if (picked) {
      setCustomDirPath(picked);
      await handleAddCustomProject(picked);
    }
  };

  const handleSaveSettings = async () => {
    if (!form) return;
    setSaving(true);
    setNotice(null);
    setErrorNotice(null);
    setGuardrailHint(null);
    try {
      const res = await api.saveSettings(form);
      setForm(res.settings);
      setBaseline(res.settings);
      setNotice("配置已保存");
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      void qc.invalidateQueries({ queryKey: ["mica-status"] });
    } catch (err) {
      setErrorNotice(buildErrorNotice(err instanceof Error ? err.message : String(err)));
    } finally {
      setSaving(false);
    }
  };

  const handleResetForm = () => {
    if (baseline) setForm(baseline);
    setHopsDraft(null);
    setCooldownDraft(null);
    setGuardrailHint(null);
  };

  const commitHopsDraft = () => {
    if (hopsDraft === null) return;
    const raw = hopsDraft.trim();
    setHopsDraft(null);
    if (!raw) {
      setGuardrailHint("最大互调跳数不能为空，已保留原值");
      return;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed)) {
      setGuardrailHint(
        `最大互调跳数需为 ${MIN_AUTONOMOUS_HOPS}-${MAX_AUTONOMOUS_HOPS} 的整数，已保留原值`,
      );
      return;
    }
    const clamped = Math.min(MAX_AUTONOMOUS_HOPS, Math.max(MIN_AUTONOMOUS_HOPS, parsed));
    setGuardrailHint(
      clamped !== parsed
        ? `最大互调跳数已调整为 ${clamped}（允许 ${MIN_AUTONOMOUS_HOPS}-${MAX_AUTONOMOUS_HOPS}）`
        : null,
    );
    setForm((prev) => (prev ? { ...prev, max_autonomous_hops: clamped } : prev));
  };

  const commitCooldownDraft = () => {
    if (cooldownDraft === null) return;
    const raw = cooldownDraft.trim();
    setCooldownDraft(null);
    if (!raw) {
      setGuardrailHint("互调冷却不能为空，已保留原值");
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      setGuardrailHint(
        `互调冷却需为 ${MIN_PAIR_COOLDOWN_MS}-${MAX_PAIR_COOLDOWN_MS} 的毫秒数，已保留原值`,
      );
      return;
    }
    const clamped = Math.min(
      MAX_PAIR_COOLDOWN_MS,
      Math.max(MIN_PAIR_COOLDOWN_MS, Math.floor(parsed)),
    );
    setGuardrailHint(
      clamped !== parsed
        ? `互调冷却已调整为 ${clamped} ms（允许 ${MIN_PAIR_COOLDOWN_MS}-${MAX_PAIR_COOLDOWN_MS}）`
        : null,
    );
    setForm((prev) => (prev ? { ...prev, pair_cooldown_ms: clamped } : prev));
  };

  const handleSaveTakeoverMode = async (mode: "resume_wait" | "worktree_fork") => {
    setNotice(null);
    setErrorNotice(null);
    try {
      await api.saveTakeoverSettings(mode);
      void qc.invalidateQueries({ queryKey: ["takeover-settings"] });
      setNotice(mode === "resume_wait" ? "接管方式：原地恢复" : "接管方式：Worktree 分叉");
    } catch (err) {
      setErrorNotice(buildErrorNotice(err instanceof Error ? err.message : String(err)));
    }
  };

  const [overviewPrefs, setOverviewPrefs] = useState<OverviewSectionPrefs>(() =>
    loadOverviewSectionPrefs(),
  );
  useEffect(() => {
    const onPrefsChanged = (e: Event) =>
      setOverviewPrefs((e as CustomEvent<OverviewSectionPrefs>).detail);
    window.addEventListener(OVERVIEW_SECTIONS_CHANGED_EVENT, onPrefsChanged);
    return () => window.removeEventListener(OVERVIEW_SECTIONS_CHANGED_EVENT, onPrefsChanged);
  }, []);

  const handleToggleOverviewSection = (id: OverviewSectionId) => {
    const current = loadOverviewSectionPrefs();
    const next = { ...current, [id]: !current[id] };
    saveOverviewSectionPrefs(next);
    setOverviewPrefs(next);
    const label = OVERVIEW_SETTING_SECTIONS.find((s) => s.id === id)?.label ?? "";
    setNotice(next[id] ? `概览已显示 ${label}` : `概览已隐藏 ${label}`);
  };

  const handleReprobe = async () => {
    setProbing(true);
    setNotice(null);
    setErrorNotice(null);
    try {
      await api.probeRuntimes(true);
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      void qc.invalidateQueries({ queryKey: ["mica-status"] });
      setNotice("已完成本机 CLI 探测");
    } catch (err) {
      surfaceOperationalError(err);
    } finally {
      setProbing(false);
    }
  };

  const daemonStatusQuery = useDaemonStatus();
  const [autostartBusy, setAutostartBusy] = useState(false);
  const handleToggleDaemonAutostart = async (enabled: boolean) => {
    setAutostartBusy(true);
    setNotice(null);
    setErrorNotice(null);
    try {
      const res = await api.setDaemonAutostart(enabled);
      void qc.invalidateQueries({ queryKey: ["system-daemon-status"] });
      setNotice(res.autostart.enabled ? "已开启后台服务登录自启" : "已关闭后台服务登录自启");
    } catch (err) {
      surfaceOperationalError(err);
    } finally {
      setAutostartBusy(false);
    }
  };

  const transportQuery = useTransportStatus();
  const [relayUrlDraft, setRelayUrlDraft] = useState<string | null>(null);
  const [relaySecretDraft, setRelaySecretDraft] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [pairingLabelDraft, setPairingLabelDraft] = useState("");
  const [pairingBusy, setPairingBusy] = useState(false);
  const [latestPairing, setLatestPairing] = useState<PairingTokenResponse | null>(null);
  const [pairingCopied, setPairingCopied] = useState(false);
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null);

  const transportRelay = transportQuery.data?.relay;
  const transportIdentity = transportQuery.data?.identity;
  const transportDevices = Array.isArray(transportQuery.data?.paired_devices)
    ? transportQuery.data.paired_devices
    : [];
  const transportPaths = Array.isArray(transportQuery.data?.paths)
    ? transportQuery.data.paths
    : [];
  const [pathProbeBusy, setPathProbeBusy] = useState(false);
  const [connectPairingDraft, setConnectPairingDraft] = useState("");
  const [connectPeerBusy, setConnectPeerBusy] = useState(false);
  const effectiveRelayUrl = relayUrlDraft ?? transportRelay?.relay_url ?? "";

  const handleConnectPairedPeer = async () => {
    const trimmed = connectPairingDraft.trim();
    if (!trimmed) return;
    setConnectPeerBusy(true);
    setNotice(null);
    setErrorNotice(null);
    try {
      const res = await api.connectPairedPeer({ pairing_url: trimmed });
      setConnectPairingDraft("");
      void qc.invalidateQueries({ queryKey: ["system-transport-status"] });
      setNotice(
        `已通过 ${res.telemetry.path_kind} 通道接入远程主机${res.telemetry.rtt_ms != null ? `（${res.telemetry.rtt_ms}ms）` : ""}`,
      );
    } catch (err) {
      surfaceOperationalError(err);
    } finally {
      setConnectPeerBusy(false);
    }
  };

  const handleProbeTransportPaths = async () => {
    setPathProbeBusy(true);
    setNotice(null);
    setErrorNotice(null);
    try {
      await api.probeTransportPaths();
      void qc.invalidateQueries({ queryKey: ["system-transport-status"] });
      setNotice("已完成多路径探测与延迟评估");
    } catch (err) {
      surfaceOperationalError(err);
    } finally {
      setPathProbeBusy(false);
    }
  };

  const handleSaveRelayConfig = async (patch: {
    enabled?: boolean;
    relay_url?: string | null;
    ticket_secret?: string | null;
  }) => {
    setRelayBusy(true);
    setNotice(null);
    setErrorNotice(null);
    try {
      const updated = await api.updateRelayConfig(patch);
      qc.setQueryData(["system-transport-status"], updated);
      setRelayUrlDraft(null);
      if (patch.ticket_secret !== undefined) setRelaySecretDraft("");
      setNotice(updated.relay.enabled ? "已启用 E2EE 跨网中继" : "已更新中继配置");
    } catch (err) {
      surfaceOperationalError(err);
    } finally {
      setRelayBusy(false);
    }
  };

  const handleCreatePairingLink = async () => {
    setPairingBusy(true);
    setNotice(null);
    setErrorNotice(null);
    try {
      const res = await api.createPairingToken({
        ...(effectiveRelayUrl.trim() ? { relay_url: effectiveRelayUrl.trim() } : {}),
        ...(pairingLabelDraft.trim() ? { label: pairingLabelDraft.trim() } : {}),
      });
      setLatestPairing(res);
      setPairingLabelDraft("");
      setNotice("已生成一次性配对链接（公钥与凭证仅位于 #fragment，不经过中继）");
    } catch (err) {
      surfaceOperationalError(err);
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCopyPairingUrl = async (url: string) => {
    try {
      await navigator.clipboard?.writeText(url);
      setPairingCopied(true);
      window.setTimeout(() => setPairingCopied(false), 1600);
    } catch { /* clipboard unavailable */ }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    setRevokingDeviceId(deviceId);
    setNotice(null);
    setErrorNotice(null);
    try {
      await api.revokePairedDevice(deviceId);
      void qc.invalidateQueries({ queryKey: ["system-transport-status"] });
      setNotice("已吊销该设备配对授权并断开其加密通道");
    } catch (err) {
      surfaceOperationalError(err);
    } finally {
      setRevokingDeviceId(null);
    }
  };

  const tailscale = networkQuery.data?.tailscale;
  const servePortMismatch = tailscale?.serve_port_mismatch ?? null;
  const [serveBusy, setServeBusy] = useState(false);
  const [serveAdminGuide, setServeAdminGuide] = useState<TailscaleServeAdminGuide | null>(null);
  const [serveCopied, setServeCopied] = useState(false);
  const [serveRefreshing, setServeRefreshing] = useState(false);
  const [serveToggleSucceeded, setServeToggleSucceeded] = useState(false);
  const [federationSecret, setFederationSecret] = useState<string | null>(null);
  const [peerDraft, setPeerDraft] = useState("");

  const handleTailscaleServeToggle = async (enable: boolean) => {
    setServeBusy(true);
    setNotice(null);
    setErrorNotice(null);
    try {
      const res = await api.setTailscaleServe(enable);
      if (res.requires_admin && res.suggested_command) {
        // Admin guidance lives inside the Tailscale card, never in the header pill.
        setServeAdminGuide({
          suggested_command: res.suggested_command,
          message: res.message,
          raw_error: res.raw_error ?? null,
        });
        return;
      }
      if (!res.ok) {
        setErrorNotice(buildErrorNotice(res.message));
        openErrorModal(res.app_error ?? res.message, {
          retryLabel: "重试",
          onRetry: () => handleTailscaleServeToggle(enable),
        });
        void qc.invalidateQueries({ queryKey: ["system-network"] });
        return;
      }
      setServeAdminGuide(null);
      setServeToggleSucceeded(true);
      setNotice(res.message);
      void qc.invalidateQueries({ queryKey: ["system-network"] });
    } catch (err) {
      surfaceOperationalError(err, {
        retryLabel: "重试",
        onRetry: () => handleTailscaleServeToggle(enable),
      });
    } finally {
      setServeBusy(false);
    }
  };

  const handleCopyServeCommand = async (command: string) => {
    try {
      await navigator.clipboard?.writeText(command);
      setServeCopied(true);
      window.setTimeout(() => setServeCopied(false), 1600);
    } catch { /* clipboard unavailable */ }
  };

  const handleServeStatusRefresh = async () => {
    setServeRefreshing(true);
    try {
      const data = await api.getNetworkInfo(true);
      qc.setQueryData(["system-network"], data);
    } catch { /* keep last known state */ } finally {
      setServeRefreshing(false);
    }
  };

  // Guidance from a 401 response wins; the non-elevated pre-check hint only
  // speaks up while serve is off (enabling is the blocked action) and stays
  // silent once a real toggle proved the process can manage serve.
  const servePort = networkQuery.data?.port;
  const activeServeGuide: TailscaleServeAdminGuide | null = (() => {
    if (serveAdminGuide) {
      const wantsEnable = serveAdminGuide.suggested_command.includes("--bg");
      const served = Boolean(tailscale?.https_url);
      return wantsEnable === served ? null : serveAdminGuide;
    }
    if (
      serveToggleSucceeded ||
      !servePort ||
      tailscale?.installed !== true ||
      tailscale?.can_manage_serve !== false ||
      tailscale?.https_url
    ) {
      return null;
    }
    return {
      suggested_command: `tailscale serve --bg ${servePort}`,
      message:
        "Windows 上修改 Tailscale Serve 需要本地管理员权限，当前进程未提权，一键开关会失败。请以管理员身份打开 PowerShell 执行一次下面的命令；配置会持久保存，重启后仍生效，执行后点击“刷新状态”即可自动识别。",
      raw_error: null,
    };
  })();

  const handleSaveFederation = async (patch: {
    manual_peers?: string[];
    federation_secret?: string;
  }) => {
    setNotice(null);
    setErrorNotice(null);
    try {
      await api.saveFederationSettings(patch);
      void qc.invalidateQueries({ queryKey: ["federation-nodes"] });
      setNotice("联邦配置已保存");
    } catch (err) {
      surfaceOperationalError(err);
    }
  };

  const handleFederationRescan = async () => {
    setNotice(null);
    setErrorNotice(null);
    try {
      await api.refreshFederationDiscovery();
      void qc.invalidateQueries({ queryKey: ["federation-nodes"] });
      setNotice("已触发同 Tailnet 节点扫描");
    } catch (err) {
      surfaceOperationalError(err, { retryLabel: "重新扫描", onRetry: handleFederationRescan });
    }
  };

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

  const closeResetAllDialog = () => {
    if (resetAllBusy) return;
    setResetAllOpen(false);
    setResetAllFailedPaths(null);
  };

  const reloadAfterResetAll = () => {
    setResetAllFailedPaths(null);
    setResetAllOpen(false);
    if (onAfterResetAll) {
      onAfterResetAll();
    } else {
      window.location.reload();
    }
  };

  const handleConfirmResetAll = async () => {
    setResetAllBusy(true);
    setResetAllError(null);
    try {
      const res = await api.resetAllSettingsAndStorage();
      try {
        window.localStorage.clear();
      } catch { /* ignore */ }
      try {
        window.sessionStorage.clear();
      } catch { /* ignore */ }
      qc.clear();
      onResetThemeSafeMode?.();
      try {
        syncNativeDesktopTheme("dark", "#09090b");
      } catch { /* ignore */ }
      if (res.failed_paths && res.failed_paths.length > 0) {
        setResetAllFailedPaths(res.failed_paths);
        return;
      }
      reloadAfterResetAll();
    } catch (err) {
      setResetAllError(err instanceof Error ? err.message : String(err));
    } finally {
      setResetAllBusy(false);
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

  const systemTabs: Array<{ id: SettingsTab; label: string; icon: typeof Download }> = [
    { id: "update", label: "软件更新", icon: Download },
    { id: "storage", label: "数据与重置", icon: Trash2 },
  ];

  const navGroups: Array<{
    label: string;
    items: Array<{ id: SettingsTab; label: string; icon: typeof Palette; dot?: boolean }>;
  }> = [
    { label: "通用", items: generalTabs },
    { label: "集成", items: integrationTabs },
    { label: "系统", items: systemTabs },
  ];

  const allTabs = [...generalTabs, ...integrationTabs, ...systemTabs];

  return (
    <div
      data-testid="settings-view"
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface md:flex-row"
    >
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

        <nav
          aria-label="设置导航"
          className="flex flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-2.5 py-3"
        >
          {navGroups.map((group, groupIdx) => (
            <div key={group.label} className="contents">
              <div className={`px-2.5 pb-1 text-2xs font-semibold text-ink-faint ${groupIdx > 0 ? "pt-4" : ""}`}>
                {group.label}
              </div>
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`settings-nav-${item.id}`}
                    aria-current={active ? "location" : undefined}
                    onClick={() => handleNavClick(item.id)}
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
            </div>
          ))}
        </nav>
      </aside>

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-line bg-paper px-4">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <strong className="font-semibold text-ink md:hidden">系统设置</strong>
            <span className="text-ink-faint md:hidden">/</span>
            <h1
              data-testid="settings-active-section-title"
              className="m-0 truncate text-xs font-semibold text-ink"
            >
              {TAB_LABELS[activeTab]}
            </h1>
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

        <nav
          ref={stripNavRef}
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
                aria-current={active ? "location" : undefined}
                onClick={() => handleNavClick(item.id)}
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

        <div
          ref={scrollContainerRef}
          data-testid="settings-scroll-container"
          className="min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-6 pb-24 sm:px-9"
        >
          <div className="mx-auto max-w-2xl space-y-8">
            <InlineErrorAlert
              error={errorNotice}
              onDismiss={() => setErrorNotice(null)}
              testIds={{
                root: "settings-error-notice",
                summary: "settings-error-summary",
                copy: "settings-error-copy",
                dismiss: "settings-error-dismiss",
                detail: "settings-error-detail",
                raw: "settings-error-raw",
              }}
            />
            <section
              id="settings-section-appearance"
              aria-labelledby="settings-heading-appearance"
              data-testid="settings-appearance-section"
              ref={(el) => {
                sectionRefs.current.appearance = el;
              }}
              className="scroll-mt-6 space-y-6"
            >
              <h2 id="settings-heading-appearance" className="m-0 text-[15px] font-semibold text-ink">
                {TAB_LABELS.appearance}
              </h2>
              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-ink">主题</div>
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
                    {(pluginThemes ?? []).map((theme) => {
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
                {(pluginThemes ?? []).length === 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3.5 py-3 text-xs text-ink-faint">
                    <span>主题包已卸载或被禁用，只剩默认基线</span>
                    {onOpenPluginMarket && (
                      <button
                        type="button"
                        data-testid="theme-market-link"
                        onClick={onOpenPluginMarket}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
                      >
                        <Puzzle className="h-3 w-3" />
                        打开主题包市场
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div data-testid="settings-custom-themes" className="space-y-2.5 border-t border-line pt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-ink">自定义主题</span>
                  <input
                    ref={themeImportInputRef}
                    type="file"
                    data-testid="theme-import-input"
                    accept="application/json,.json"
                    onChange={(e) => void handleImportThemeFile(e.target.files?.[0])}
                    className="hidden"
                  />
                  <button
                    type="button"
                    data-testid="theme-import-btn"
                    onClick={() => themeImportInputRef.current?.click()}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
                  >
                    <Upload className="h-3 w-3" />
                    <span>导入 JSON</span>
                  </button>
                </div>
                {customThemes.length > 0 && (
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                    {customThemes.map((t) => {
                      const selected = activeThemeName === t.name;
                      const c = t.colors;
                      return (
                        <div key={t.name} className="group relative">
                          <button
                            type="button"
                            data-testid={`theme-custom-${t.name}`}
                            onClick={() => {
                              setActiveThemeName(t.name);
                              onSelectTheme(t.name);
                            }}
                            className={`flex w-full flex-col gap-2 rounded-xl border p-2 text-left transition-colors ${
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
                              </div>
                              <div className="flex flex-1 flex-col justify-between p-1.5">
                                <div className="space-y-1">
                                  <span
                                    className="block h-1 w-1/2 rounded-full opacity-50"
                                    style={{ background: c.ink }}
                                  />
                                  <span
                                    className="block h-1 w-5/6 rounded-full opacity-25"
                                    style={{ background: c.success }}
                                  />
                                  <span
                                    className="block h-1 w-2/3 rounded-full opacity-40"
                                    style={{ background: c.danger }}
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
                          <button
                            type="button"
                            data-testid={`theme-custom-delete-${t.name}`}
                            aria-label={`删除主题 ${t.name}`}
                            onClick={() => handleDeleteCustomTheme(t.name)}
                            className="absolute right-1.5 top-1.5 inline-flex h-5 w-5 items-center justify-center rounded bg-paper/85 text-ink-faint opacity-0 transition-opacity hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>


              <div data-testid="settings-skin-section" className="space-y-3 border-t border-line pt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-ink">会话皮肤</span>
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      data-testid="skin-style-default"
                      aria-pressed={activePluginSkinId === null}
                      onClick={() => onSelectPluginSkin?.(null)}
                      className={`h-7 rounded-md border px-2.5 text-2xs font-medium transition-colors ${
                        activePluginSkinId === null
                          ? "border-accent bg-elev text-ink"
                          : "border-transparent bg-tile text-ink-muted hover:text-ink"
                      }`}
                    >
                      默认
                    </button>
                    {(pluginSkins ?? []).map((skin) => {
                      const active = activePluginSkinId === skin.id;
                      return (
                        <button
                          key={skin.id}
                          type="button"
                          data-testid={`skin-style-${skin.style}`}
                          aria-pressed={active}
                          onClick={() => onSelectPluginSkin?.(skin)}
                          className={`h-7 rounded-md border px-2.5 text-2xs font-medium transition-colors ${
                            active
                              ? "border-accent bg-elev text-ink"
                              : "border-transparent bg-tile text-ink-muted hover:text-ink"
                          }`}
                        >
                          {skin.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {(pluginSkins ?? []).length === 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3.5 py-3 text-xs text-ink-faint">
                    <span>皮肤包已卸载或被禁用，只有默认皮肤可用</span>
                    {onOpenPluginMarket && (
                      <button
                        type="button"
                        data-testid="skin-market-link"
                        onClick={onOpenPluginMarket}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
                      >
                        <Puzzle className="h-3 w-3" />
                        打开插件市场
                      </button>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2.5">
                  <span className="text-xs text-ink-muted">消息与输入框圆角</span>
                  <div className="flex items-center gap-1">
                    {(
                      [
                        ["sharp", "方正"],
                        ["default", "标准"],
                        ["round", "圆润"],
                      ] as Array<[WorkspaceBubbleRadius, string]>
                    ).map(([value, label]) => {
                      const active = appearance.bubbleRadius === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          data-testid={`skin-radius-${value}`}
                          aria-pressed={active}
                          onClick={() => updateAppearance({ bubbleRadius: value })}
                          className={`h-6 rounded-md border px-2 text-2xs font-medium transition-colors ${
                            active
                              ? "border-accent bg-elev text-ink"
                              : "border-transparent bg-tile text-ink-muted hover:text-ink"
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div data-testid="settings-backdrop-section" className="space-y-3 border-t border-line pt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ImageIcon className="h-3.5 w-3.5 text-ink-muted" />
                    <span className="text-xs font-semibold text-ink">工作区背景</span>
                    {appearance.mediaName && (
                      <span className="max-w-[180px] truncate font-mono text-2xs text-ink-faint">
                        {appearance.mediaName}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={backdropInputRef}
                      type="file"
                      data-testid="backdrop-upload-input"
                      accept="image/png,image/jpeg,image/webp,image/gif,image/avif,video/mp4,video/webm"
                      onChange={(e) => void handleUploadBackdrop(e.target.files?.[0])}
                      className="hidden"
                    />
                    <button
                      type="button"
                      data-testid="backdrop-upload-btn"
                      disabled={backdropBusy}
                      onClick={() => backdropInputRef.current?.click()}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-50"
                    >
                      <Upload className="h-3 w-3" />
                      <span>{backdropBusy ? "上传中…" : "选择图片或视频"}</span>
                    </button>
                    {appearance.mediaUrl && (
                      <button
                        type="button"
                        data-testid="backdrop-clear-btn"
                        onClick={clearBackdropMedia}
                        className="inline-flex h-7 items-center rounded-md px-2 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
                      >
                        清除背景
                      </button>
                    )}
                  </div>
                </div>

                {backdropError && (
                  <div
                    data-testid="backdrop-error"
                    className="rounded-lg border border-danger/30 bg-danger-soft px-2.5 py-2 text-2xs text-danger"
                  >
                    {backdropError}
                  </div>
                )}

                {backdropItems.length > 0 && (
                  <div data-testid="backdrop-media-grid" className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                    {backdropItems.map((item) => {
                      const selected = appearance.mediaId === item.id;
                      return (
                        <div
                          key={item.id}
                          className={`group relative overflow-hidden rounded-lg border transition-colors ${
                            selected ? "border-accent ring-1 ring-accent/40" : "border-line hover:border-line-strong"
                          }`}
                        >
                          <button
                            type="button"
                            data-testid={`backdrop-media-item-${item.id}`}
                            onClick={() => applyBackdropEntry(item)}
                            className="block w-full text-left"
                            title={item.name}
                          >
                            {item.kind === "image" ? (
                              <img
                                src={apiUrl(item.url)}
                                alt={item.name}
                                loading="lazy"
                                decoding="async"
                                className="h-14 w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-14 w-full flex-col items-center justify-center gap-1 bg-tile text-ink-muted">
                                <Film className="h-4 w-4" />
                                <span className="font-mono text-2xs uppercase">
                                  {item.mime.split("/")[1] || "video"}
                                </span>
                              </div>
                            )}
                            <div className="truncate bg-paper/90 px-1.5 py-1 text-2xs text-ink-muted">
                              {item.name}
                            </div>
                          </button>
                          <button
                            type="button"
                            data-testid={`backdrop-media-delete-${item.id}`}
                            aria-label={`删除 ${item.name}`}
                            onClick={() => void handleDeleteBackdrop(item)}
                            className="absolute right-1 top-1 inline-flex h-5 w-5 items-center justify-center rounded bg-paper/85 text-ink-muted opacity-0 transition-opacity hover:text-danger group-hover:opacity-100 focus:opacity-100"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {(pluginBackdrops ?? []).length > 0 && (
                  <div data-testid="plugin-backdrops-grid" className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                    {(pluginBackdrops ?? []).map((item) => {
                      const selected = appearance.mediaId === item.id;
                      return (
                        <div
                          key={item.id}
                          className={`relative overflow-hidden rounded-lg border transition-colors ${
                            selected ? "border-accent ring-1 ring-accent/40" : "border-line hover:border-line-strong"
                          }`}
                        >
                          <button
                            type="button"
                            data-testid={`plugin-backdrop-item-${item.backdrop_id}`}
                            onClick={() => onApplyPluginBackdrop?.(item)}
                            className="block w-full text-left"
                            title={item.label}
                          >
                            {item.kind === "image" ? (
                              <img
                                src={apiUrl(item.asset_url)}
                                alt={item.label}
                                loading="lazy"
                                decoding="async"
                                className="h-14 w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-14 w-full flex-col items-center justify-center gap-1 bg-tile text-ink-muted">
                                <Film className="h-4 w-4" />
                                <span className="font-mono text-2xs uppercase">
                                  {item.mime.split("/")[1] || "video"}
                                </span>
                              </div>
                            )}
                            <div className="truncate bg-paper/90 px-1.5 py-1 text-2xs text-ink-muted">
                              {item.label}
                            </div>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {(pluginBackdrops ?? []).length === 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3.5 py-3 text-xs text-ink-faint">
                    <span>背景包已卸载或被禁用，仍可上传本地图片或视频</span>
                    {onOpenPluginMarket && (
                      <button
                        type="button"
                        data-testid="backdrop-market-link"
                        onClick={onOpenPluginMarket}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
                      >
                        <Puzzle className="h-3 w-3" />
                        打开插件市场
                      </button>
                    )}
                  </div>
                )}

                {appearance.mediaUrl && (
                  <div data-testid="backdrop-tuning-controls" className="space-y-2.5 border-t border-line/60 pt-2.5">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      <label className="space-y-1 text-2xs text-ink-muted">
                        <div className="flex items-center justify-between">
                          <span>遮罩压暗</span>
                          <span className="font-mono tabular-nums">{appearance.scrimOpacity}%</span>
                        </div>
                        <input
                          type="range"
                          data-testid="backdrop-scrim-slider"
                          min={0}
                          max={90}
                          step={2}
                          value={appearance.scrimOpacity}
                          onChange={(e) => updateAppearance({ scrimOpacity: Number(e.target.value) })}
                          className="w-full accent-accent"
                        />
                      </label>
                      <label className="space-y-1 text-2xs text-ink-muted">
                        <div className="flex items-center justify-between">
                          <span>背景模糊</span>
                          <span className="font-mono tabular-nums">{appearance.mediaBlur}px</span>
                        </div>
                        <input
                          type="range"
                          data-testid="backdrop-blur-slider"
                          min={0}
                          max={16}
                          step={1}
                          value={appearance.mediaBlur}
                          onChange={(e) => updateAppearance({ mediaBlur: Number(e.target.value) })}
                          className="w-full accent-accent"
                        />
                      </label>
                      <label className="space-y-1 text-2xs text-ink-muted">
                        <div className="flex items-center justify-between">
                          <span>面板不透明度</span>
                          <span className="font-mono tabular-nums">{appearance.surfaceOpacity}%</span>
                        </div>
                        <input
                          type="range"
                          data-testid="backdrop-surface-slider"
                          min={50}
                          max={100}
                          step={2}
                          value={appearance.surfaceOpacity}
                          onChange={(e) => updateAppearance({ surfaceOpacity: Number(e.target.value) })}
                          className="w-full accent-accent"
                        />
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex items-center gap-1">
                        <span className="mr-1 text-2xs text-ink-muted">画面填充</span>
                        {(
                          [
                            ["cover", "铺满"],
                            ["contain", "完整"],
                          ] as const
                        ).map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            data-testid={`backdrop-fit-${value}`}
                            aria-pressed={appearance.fit === value}
                            onClick={() => updateAppearance({ fit: value })}
                            className={`h-6 rounded-md border px-2 text-2xs font-medium transition-colors ${
                              appearance.fit === value
                                ? "border-accent bg-elev text-ink"
                                : "border-transparent bg-tile text-ink-muted hover:text-ink"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>

                      {appearance.mediaKind === "video" && (
                        <div className="flex flex-wrap items-center gap-3">
                          <label className="inline-flex items-center gap-1.5 text-2xs text-ink-muted">
                            <input
                              type="checkbox"
                              data-testid="backdrop-pause-blur-toggle"
                              checked={appearance.pauseVideoOnBlur}
                              onChange={(e) => updateAppearance({ pauseVideoOnBlur: e.target.checked })}
                            />
                            <span>失焦自动暂停</span>
                          </label>
                          <label className="inline-flex items-center gap-1.5 text-2xs text-ink-muted">
                            <input
                              type="checkbox"
                              data-testid="backdrop-low-power-toggle"
                              checked={appearance.lowPowerStatic}
                              onChange={(e) => updateAppearance({ lowPowerStatic: e.target.checked })}
                            />
                            <span>静态省电</span>
                          </label>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {onResetThemeSafeMode && (
                <div
                  data-testid="settings-theme-safe-mode"
                  className="flex items-center justify-between gap-3 border-t border-line pt-5"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-ink">安全模式重置</div>
                    <div className="mt-0.5 text-2xs text-ink-faint">
                      自定义样式或背景影响观感时，一键清除并恢复内置默认主题。
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="settings-theme-safe-mode-btn"
                    onClick={() => {
                      setAppearance({ ...DEFAULT_WORKSPACE_APPEARANCE });
                      setActiveThemeName(BUILTIN_THEMES[0].name);
                      onResetThemeSafeMode();
                    }}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-warning/40 bg-warning-soft px-2.5 text-2xs font-medium text-warning hover:bg-warning-soft/80"
                  >
                    <ShieldAlert className="h-3 w-3" />
                    <span>重置默认主题</span>
                  </button>
                </div>
              )}
            </section>

            {hasProjectsTab && (
              <section
                id="settings-section-projects"
                aria-labelledby="settings-heading-projects"
                data-testid="settings-projects-section"
                ref={(el) => {
                  sectionRefs.current.projects = el;
                }}
                className="scroll-mt-6 space-y-5 border-t border-line pt-8"
              >
                <h2 id="settings-heading-projects" className="m-0 text-[15px] font-semibold text-ink">
                  {TAB_LABELS.projects}
                </h2>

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

            <section
              id="settings-section-sessions"
              aria-labelledby="settings-heading-sessions"
              data-testid="settings-sessions-section"
              ref={(el) => {
                sectionRefs.current.sessions = el;
              }}
              className="scroll-mt-6 space-y-6 border-t border-line pt-8"
            >
              <h2 id="settings-heading-sessions" className="m-0 text-[15px] font-semibold text-ink">
                {TAB_LABELS.sessions}
              </h2>

              {!form && settingsQuery.isError && (
                <div
                  role="alert"
                  data-testid="settings-load-error"
                  className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                >
                  设置加载失败，请刷新页面重试。
                </div>
              )}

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
                        min={MIN_AUTONOMOUS_HOPS}
                        max={MAX_AUTONOMOUS_HOPS}
                        aria-label="最大互调跳数"
                        aria-describedby={guardrailHint ? "settings-guardrail-hint" : undefined}
                        data-testid="settings-max-hops-input"
                        value={hopsDraft ?? String(form.max_autonomous_hops)}
                        onChange={(e) => {
                          setHopsDraft(e.target.value);
                          setGuardrailHint(null);
                        }}
                        onBlur={commitHopsDraft}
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
                        min={MIN_PAIR_COOLDOWN_MS}
                        max={MAX_PAIR_COOLDOWN_MS}
                        step={500}
                        aria-label="同对 Agent 互调冷却"
                        aria-describedby={guardrailHint ? "settings-guardrail-hint" : undefined}
                        data-testid="settings-pair-cooldown-input"
                        value={cooldownDraft ?? String(form.pair_cooldown_ms)}
                        onChange={(e) => {
                          setCooldownDraft(e.target.value);
                          setGuardrailHint(null);
                        }}
                        onBlur={commitCooldownDraft}
                        className="h-7 w-24 shrink-0 rounded-md border border-line-strong bg-elev px-2.5 text-right font-mono text-xs text-ink focus:border-ink-muted focus:outline-none"
                      />
                    </div>
                  </div>
                  {guardrailHint && (
                    <p
                      id="settings-guardrail-hint"
                      role="alert"
                      data-testid="settings-guardrail-hint"
                      className="m-0 text-2xs text-warning"
                    >
                      {guardrailHint}
                    </p>
                  )}
                </div>
              )}

              <div className="space-y-2.5" data-testid="settings-takeover-section">
                <div className="text-xs font-semibold text-ink">接管方式（本地发现的会话）</div>
                <div className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-rail p-1">
                  {(
                    [
                      { id: "resume_wait", label: "原地恢复", hint: "在原目录恢复原会话，执行期间锁定" },
                      { id: "worktree_fork", label: "Worktree 分叉", hint: "独立 Worktree 新开会话，原会话不受干扰" },
                    ] as const
                  ).map((opt) => {
                    const active = (takeoverQuery.data?.takeover_mode ?? "resume_wait") === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`settings-takeover-${opt.id}`}
                        aria-pressed={active}
                        title={opt.hint}
                        onClick={() => void handleSaveTakeoverMode(opt.id)}
                        className={`h-7 rounded-md text-xs transition-colors ${
                          active
                            ? "bg-elev font-semibold text-ink shadow-card"
                            : "text-ink-faint hover:text-ink"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-2xs text-ink-faint">
                  在外部终端发现的历史会话中发送第一条消息时按此方式接管；发送按钮旁的「改用 Worktree」仍可临时覆盖。
                </p>
              </div>

              <div className="space-y-2.5" data-testid="settings-overview-section">
                <div className="text-xs font-semibold text-ink">工作区概览默认显示</div>
                <div className="divide-y divide-line rounded-xl border border-line bg-paper">
                  {OVERVIEW_SETTING_SECTIONS.map((sec) => {
                    const on = overviewPrefs[sec.id];
                    return (
                      <div key={sec.id} className="flex items-center justify-between gap-4 px-3.5 py-3">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-ink">{sec.label}</div>
                          {sec.hint && (
                            <div className="mt-0.5 text-2xs text-ink-faint">{sec.hint}</div>
                          )}
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={on}
                          aria-label={`概览显示 ${sec.label}`}
                          data-testid={`settings-overview-toggle-${sec.id}`}
                          onClick={() => handleToggleOverviewSection(sec.id)}
                          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                            on ? "bg-accent" : "bg-line-strong"
                          }`}
                        >
                          <span
                            className={`block h-4 w-4 rounded-full transition-transform ${
                              on ? "translate-x-4 bg-on-accent" : "translate-x-0 bg-surface"
                            }`}
                          />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            <section
              id="settings-section-runtimes"
              aria-labelledby="settings-heading-runtimes"
              data-testid="settings-runtimes-section"
              ref={(el) => {
                sectionRefs.current.runtimes = el;
              }}
              className="scroll-mt-6 space-y-5 border-t border-line pt-8"
            >
              <div className="flex items-start justify-between gap-4">
                <h2 id="settings-heading-runtimes" className="m-0 text-[15px] font-semibold text-ink">
                  {TAB_LABELS.runtimes}
                </h2>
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
                          {p.runtime === "claude" && p.available && (
                            <button
                              type="button"
                              data-testid="runtime-prewarm-claude-btn"
                              disabled={prewarming}
                              onClick={() => {
                                setPrewarming(true);
                                setPrewarmStatus(null);
                                void api
                                  .prewarmRuntime()
                                  .then((res) =>
                                    setPrewarmStatus(
                                      res.prewarmed ? "已预热" : res.reason || "已跳过",
                                    ),
                                  )
                                  .catch((err) =>
                                    setPrewarmStatus(err instanceof Error ? err.message : String(err)),
                                  )
                                  .finally(() => setPrewarming(false));
                              }}
                              className="h-6 rounded-md border border-line-strong bg-elev px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-45"
                            >
                              {prewarming ? "预热中…" : prewarmStatus ? `预热·${prewarmStatus}` : "预热"}
                            </button>
                          )}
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

            <section
              id="settings-section-network"
              aria-labelledby="settings-heading-network"
              data-testid="settings-network-section"
              ref={(el) => {
                sectionRefs.current.network = el;
              }}
              className="scroll-mt-6 space-y-6 border-t border-line pt-8"
            >
              <div className="flex items-start justify-between gap-4">
                <h2 id="settings-heading-network" className="m-0 text-[15px] font-semibold text-ink">
                  {TAB_LABELS.network}
                </h2>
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

              <div className="space-y-2">
                <div className="text-xs font-semibold text-ink">本地后台服务（Daemon）</div>
                <div
                  data-testid="daemon-status-panel"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2 text-xs font-medium text-ink">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          daemonStatusQuery.data?.running ? "bg-success" : "bg-neutral"
                        }`}
                      />
                      <span>
                        {daemonStatusQuery.data?.running
                          ? `运行中（PID ${daemonStatusQuery.data.runtime?.pid ?? "-"} · 端口 ${daemonStatusQuery.data.runtime?.port ?? networkQuery.data?.port ?? 9527}）`
                          : daemonStatusQuery.isLoading
                            ? "检测中..."
                            : "已连接本地服务"}
                      </span>
                    </div>
                    {daemonStatusQuery.data?.runtime_path && (
                      <div
                        data-testid="daemon-runtime-path"
                        className="truncate font-mono text-2xs text-ink-faint"
                        title={daemonStatusQuery.data.runtime_path}
                      >
                        {daemonStatusQuery.data.runtime_path}
                      </div>
                    )}
                  </div>
                  {daemonStatusQuery.data?.autostart?.supported && (
                    <button
                      type="button"
                      disabled={autostartBusy}
                      data-testid="daemon-autostart-toggle"
                      onClick={() =>
                        void handleToggleDaemonAutostart(!daemonStatusQuery.data?.autostart?.enabled)
                      }
                      className={`inline-flex h-7 shrink-0 items-center rounded-md border px-2.5 text-2xs font-medium transition-colors disabled:opacity-50 ${
                        daemonStatusQuery.data.autostart.enabled
                          ? "border-line-strong bg-elev text-ink-muted hover:bg-tile-hover hover:text-ink"
                          : "border-accent/50 bg-accent-soft text-accent hover:bg-accent/15"
                      }`}
                    >
                      {daemonStatusQuery.data.autostart.enabled ? "关闭登录自启" : "开启登录自启"}
                    </button>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-ink">跨网 E2EE 中继与设备配对</div>
                <div
                  data-testid="transport-relay-panel"
                  className="divide-y divide-line rounded-xl border border-line bg-paper"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2 text-xs font-medium text-ink">
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            transportRelay?.state === "connected"
                              ? "bg-success"
                              : transportRelay?.state === "error"
                                ? "bg-danger"
                                : transportRelay?.enabled
                                  ? "bg-warning"
                                  : "bg-neutral"
                          }`}
                        />
                        <span data-testid="transport-relay-state">
                          {transportRelay?.state === "connected"
                            ? `中继已连接（活跃加密会话 ${transportRelay.active_sessions}）`
                            : transportRelay?.state === "connecting" ||
                                transportRelay?.state === "reconnecting"
                              ? "正在连接中继..."
                              : transportRelay?.state === "error"
                                ? "中继连接异常"
                                : "未启用出站中继"}
                        </span>
                      </div>
                      {transportIdentity?.fingerprint && (
                        <div
                          data-testid="transport-identity-fingerprint"
                          className="truncate font-mono text-2xs text-ink-faint"
                          title={transportIdentity.node_id}
                        >
                          设备指纹：{transportIdentity.fingerprint}
                        </div>
                      )}
                      {transportRelay?.last_error && (
                        <div className="text-2xs text-danger">
                          {transportRelay.last_error}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={relayBusy}
                      data-testid="transport-relay-toggle"
                      onClick={() =>
                        void handleSaveRelayConfig({
                          enabled: !transportRelay?.enabled,
                          relay_url: effectiveRelayUrl.trim() || null,
                          ...(relaySecretDraft.trim()
                            ? { ticket_secret: relaySecretDraft.trim() }
                            : {}),
                        })
                      }
                      className={`inline-flex h-7 shrink-0 items-center rounded-md border px-2.5 text-2xs font-medium transition-colors disabled:opacity-50 ${
                        transportRelay?.enabled
                          ? "border-line-strong bg-elev text-ink-muted hover:bg-tile-hover hover:text-ink"
                          : "border-accent/50 bg-accent-soft text-accent hover:bg-accent/15"
                      }`}
                    >
                      {transportRelay?.enabled ? "关闭中继" : "启用中继"}
                    </button>
                  </div>

                  <div className="space-y-2 px-3.5 py-3">
                    <div className="flex flex-wrap gap-2">
                      <input
                        type="text"
                        data-testid="transport-relay-url-input"
                        value={effectiveRelayUrl}
                        onChange={(e) => setRelayUrlDraft(e.target.value)}
                        placeholder="https://relay.example.com 或 ws://127.0.0.1:8787"
                        aria-label="中继服务地址"
                        className="h-7 min-w-[200px] flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                      />
                      <input
                        type="password"
                        data-testid="transport-relay-secret-input"
                        value={relaySecretDraft}
                        onChange={(e) => setRelaySecretDraft(e.target.value)}
                        placeholder={
                          transportRelay?.has_ticket_secret
                            ? "已配置准入密钥（输入以更新）"
                            : "可选：中继准入密钥"
                        }
                        aria-label="中继准入密钥"
                        className="h-7 w-44 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={relayBusy}
                        data-testid="transport-relay-save-btn"
                        onClick={() =>
                          void handleSaveRelayConfig({
                            relay_url: effectiveRelayUrl.trim() || null,
                            ...(relaySecretDraft.trim()
                              ? { ticket_secret: relaySecretDraft.trim() }
                              : {}),
                          })
                        }
                        className="h-7 shrink-0 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-40"
                      >
                        保存
                      </button>
                      {transportRelay?.has_ticket_secret && (
                        <button
                          type="button"
                          disabled={relayBusy}
                          data-testid="transport-relay-secret-clear-btn"
                          onClick={() => void handleSaveRelayConfig({ ticket_secret: null })}
                          className="h-7 shrink-0 rounded-md px-2 text-2xs text-ink-muted hover:bg-danger-soft hover:text-danger disabled:opacity-40"
                        >
                          清除密钥
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2 px-3.5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        data-testid="transport-pairing-label-input"
                        value={pairingLabelDraft}
                        onChange={(e) => setPairingLabelDraft(e.target.value)}
                        placeholder="新设备名称（例如：随身笔记本）"
                        aria-label="新设备名称"
                        className="h-7 min-w-[180px] flex-1 rounded-md border border-line-strong bg-elev px-2.5 text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={pairingBusy}
                        data-testid="transport-pairing-create-btn"
                        onClick={() => void handleCreatePairingLink()}
                        className="cfx-tactile-primary h-7 shrink-0 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
                      >
                        {pairingBusy ? "生成中..." : "生成一次性配对链接"}
                      </button>
                    </div>
                    {latestPairing && (
                      <div
                        data-testid="transport-pairing-output"
                        className="flex items-center gap-2 rounded-lg bg-tile px-2.5 py-2"
                      >
                        <code
                          data-testid="transport-pairing-url"
                          className="min-w-0 flex-1 overflow-x-auto overscroll-contain whitespace-nowrap font-mono text-2xs text-ink"
                        >
                          {latestPairing.pairing_url}
                        </code>
                        <button
                          type="button"
                          data-testid="transport-pairing-copy-btn"
                          onClick={() => void handleCopyPairingUrl(latestPairing.pairing_url)}
                          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-hover"
                        >
                          {pairingCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                          <span>{pairingCopied ? "已复制" : "复制"}</span>
                        </button>
                      </div>
                    )}
                    {transportDevices.length > 0 && (
                      <div className="divide-y divide-line rounded-lg bg-tile">
                        {transportDevices.map((dev) => (
                          <div
                            key={dev.device_id}
                            data-testid="transport-paired-device-row"
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-2xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-ink">{dev.label}</div>
                              <div className="truncate font-mono text-ink-faint">
                                {dev.fingerprint}
                              </div>
                            </div>
                            {dev.revoked_at ? (
                              <span
                                data-testid="transport-device-revoked-badge"
                                className="rounded-full bg-danger-soft px-2 py-0.5 text-danger"
                              >
                                已吊销
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={revokingDeviceId === dev.device_id}
                                data-testid="transport-device-revoke-btn"
                                onClick={() => void handleRevokeDevice(dev.device_id)}
                                className="h-6 shrink-0 rounded-md px-2 text-2xs text-ink-muted hover:bg-danger-soft hover:text-danger disabled:opacity-40"
                              >
                                吊销
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2 px-3.5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        data-testid="transport-connect-pairing-input"
                        value={connectPairingDraft}
                        onChange={(e) => setConnectPairingDraft(e.target.value)}
                        placeholder="粘贴另一台主机的配对链接（https://.../pair#...）"
                        aria-label="远程主机配对链接"
                        className="h-7 min-w-[200px] flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={connectPeerBusy || !connectPairingDraft.trim()}
                        data-testid="transport-connect-pairing-btn"
                        onClick={() => void handleConnectPairedPeer()}
                        className="h-7 shrink-0 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-40"
                      >
                        {connectPeerBusy ? "接入中..." : "通过配对链接接入"}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2 px-3.5 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-medium text-ink">连接路径与延迟诊断</div>
                      <button
                        type="button"
                        disabled={pathProbeBusy}
                        data-testid="transport-paths-probe-btn"
                        onClick={() => void handleProbeTransportPaths()}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${pathProbeBusy ? "animate-spin" : ""}`} />
                        <span>{pathProbeBusy ? "探测中..." : "探测路径"}</span>
                      </button>
                    </div>
                    {transportPaths.length > 0 ? (
                      <div
                        data-testid="transport-paths-list"
                        className="divide-y divide-line rounded-lg bg-tile"
                      >
                        {transportPaths.map((entry) => {
                          const badgeTone =
                            entry.path_kind === "direct"
                              ? "bg-success-soft text-success"
                              : entry.path_kind === "p2p"
                                ? "bg-accent-soft text-accent"
                                : "bg-warning-soft text-warning";
                          const pathLabel =
                            entry.path_kind === "direct"
                              ? "直连 direct"
                              : entry.path_kind === "p2p"
                                ? "穿透 p2p"
                                : "中继 relay";
                          return (
                            <div
                              key={entry.peer_id}
                              data-testid="transport-path-row"
                              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-2xs"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium text-ink">
                                  {entry.peer_label || entry.peer_id}
                                </div>
                                <div
                                  className="truncate font-mono text-ink-faint"
                                  title={entry.switch_reason}
                                >
                                  {[entry.endpoint, entry.switch_reason].filter(Boolean).join(" · ")}
                                </div>
                              </div>
                              <span
                                data-testid="transport-path-kind-badge"
                                className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-mono font-medium ${badgeTone}`}
                              >
                                {pathLabel}
                              </span>
                              <span
                                data-testid="transport-path-rtt"
                                className="shrink-0 font-mono text-ink-muted"
                              >
                                {entry.rtt_ms != null ? `${entry.rtt_ms}ms` : "—"}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="text-2xs text-ink-faint">
                        暂无活跃跨机路径记录；点击「探测路径」可按直连 → P2P → 中继顺序评估延迟。
                      </div>
                    )}
                  </div>
                </div>
              </div>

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
                {servePortMismatch && !tailscale?.https_url && (
                  <div
                    data-testid="tailscale-serve-port-mismatch"
                    className="space-y-2.5 rounded-xl border border-warning/40 bg-warning-soft px-3.5 py-3"
                  >
                    <div className="flex items-start gap-2">
                      <ShieldAlert className="mt-px h-3.5 w-3.5 shrink-0 text-warning" />
                      <p className="m-0 text-xs leading-relaxed text-ink">
                        检测到本机 443 HTTPS 代理当前指向{" "}
                        <code className="font-mono text-2xs">{servePortMismatch.configured_target}</code>
                        ，但 Conflux 实际监听在端口{" "}
                        <code className="font-mono text-2xs">{servePortMismatch.expected_port}</code>
                        。其他设备连接本机时会收到 HTTP 502，请更新代理目标端口。
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <code
                        data-testid="tailscale-serve-mismatch-command"
                        className="min-w-0 flex-1 overflow-x-auto overscroll-contain whitespace-nowrap rounded-md border border-line-strong bg-elev px-2.5 py-1.5 font-mono text-2xs text-ink"
                      >
                        {servePortMismatch.suggested_command}
                      </code>
                      <button
                        type="button"
                        data-testid="tailscale-serve-mismatch-copy-btn"
                        onClick={() => void handleCopyServeCommand(servePortMismatch.suggested_command)}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-hover"
                      >
                        {serveCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{serveCopied ? "已复制" : "复制"}</span>
                      </button>
                      {tailscale?.can_manage_serve !== false && (
                        <button
                          type="button"
                          disabled={serveBusy}
                          data-testid="tailscale-serve-mismatch-fix-btn"
                          onClick={() => void handleTailscaleServeToggle(true)}
                          className="inline-flex h-7 shrink-0 items-center rounded-md bg-accent px-2.5 text-2xs font-medium text-on-accent hover:opacity-90 disabled:opacity-50"
                        >
                          一键指向当前端口
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {activeServeGuide && (
                  <div
                    data-testid="tailscale-serve-admin-guide"
                    className="space-y-2.5 rounded-xl border border-line bg-tile px-3.5 py-3"
                  >
                    <div className="flex items-start gap-2">
                      <span title={activeServeGuide.raw_error ?? undefined} className="contents">
                        <ShieldAlert className="mt-px h-3.5 w-3.5 shrink-0 text-warning" />
                      </span>
                      <p className="m-0 text-xs leading-relaxed text-ink-muted">
                        {activeServeGuide.message}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <code
                        data-testid="tailscale-serve-admin-command"
                        className="min-w-0 flex-1 overflow-x-auto overscroll-contain whitespace-nowrap rounded-md border border-line-strong bg-elev px-2.5 py-1.5 font-mono text-2xs text-ink"
                      >
                        {activeServeGuide.suggested_command}
                      </code>
                      <button
                        type="button"
                        data-testid="tailscale-serve-copy-btn"
                        onClick={() => void handleCopyServeCommand(activeServeGuide.suggested_command)}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-hover"
                      >
                        {serveCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{serveCopied ? "已复制" : "复制"}</span>
                      </button>
                      <button
                        type="button"
                        data-testid="tailscale-serve-refresh-btn"
                        disabled={serveRefreshing}
                        onClick={() => void handleServeStatusRefresh()}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${serveRefreshing ? "animate-spin" : ""}`} />
                        <span>刷新状态</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-ink">远程节点</div>
                <div className="divide-y divide-line rounded-xl border border-line bg-paper">
                  {(federationQuery.data?.nodes ?? []).map((node) => {
                    const testState = nodeTestState[node.node_id];
                    const normNodeUrl = node.base_url.trim().replace(/\/+$/, "");
                    const nodePath = transportPaths.find(
                      (p) =>
                        p.peer_id === node.node_id ||
                        (p.endpoint && p.endpoint.trim().replace(/\/+$/, "") === normNodeUrl),
                    );
                    return (
                      <div
                        key={node.node_id}
                        data-testid="federation-node-row"
                        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-2xs"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink">
                          {node.base_url}
                        </span>
                        {nodePath && (
                          <span
                            data-testid="federation-node-path-badge"
                            className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-mono font-medium ${
                              nodePath.path_kind === "direct"
                                ? "bg-success-soft text-success"
                                : nodePath.path_kind === "p2p"
                                  ? "bg-accent-soft text-accent"
                                  : "bg-warning-soft text-warning"
                            }`}
                            title={nodePath.switch_reason}
                          >
                            {nodePath.path_kind}
                            {nodePath.rtt_ms != null ? ` · ${nodePath.rtt_ms}ms` : ""}
                          </span>
                        )}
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
                          共用网络时建议设置；远程节点的终端执行要求双方密钥一致。留空保持已有密钥不变。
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
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && federationSecret?.trim()) {
                            e.preventDefault();
                            void handleSaveFederation({
                              federation_secret: federationSecret.trim(),
                            });
                            setFederationSecret("");
                          }
                        }}
                        placeholder={
                          federationQuery.data?.settings?.has_secret
                            ? "已配置密钥（输入新值更换，留空保持不变）"
                            : "未设置（远程终端执行将被拒绝）"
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

            <section
              id="settings-section-update"
              aria-labelledby="settings-heading-update"
              data-testid="settings-updater-section"
              ref={(el) => {
                sectionRefs.current.update = el;
              }}
              className="scroll-mt-6 space-y-4 border-t border-line pt-8"
            >
              <h2 id="settings-heading-update" className="m-0 text-[15px] font-semibold text-ink">
                {TAB_LABELS.update}
              </h2>

              {!updaterSupported ? (
                <div
                  data-testid="updater-browser-note"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3.5 py-2.5"
                >
                  <span className="text-xs text-ink-muted">仅 Conflux 桌面应用支持自动更新</span>
                  <a
                    data-testid="updater-releases-link"
                    href="https://github.com/yudongyouqing/Conflux/releases"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
                  >
                    <Download className="h-3 w-3" />
                    <span>GitHub Releases</span>
                  </a>
                </div>
              ) : (
                <div
                  data-testid="updater-status-card"
                  className="rounded-xl border border-line bg-paper px-3.5 py-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        data-testid="updater-version-badge"
                        className="rounded-md bg-tile px-2 py-0.5 font-mono text-2xs font-semibold text-ink"
                      >
                        v{updaterState?.currentVersion ?? "…"}
                      </span>
                      <span
                        data-testid="updater-status-pill"
                        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-2xs ${
                          updaterState?.status === "available"
                            ? "bg-accent-soft text-accent"
                            : updaterState?.status === "error"
                              ? "bg-danger-soft text-danger"
                              : "bg-tile text-ink-muted"
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            updaterState?.status === "available"
                              ? "bg-accent"
                              : updaterState?.status === "error"
                                ? "bg-danger"
                                : "bg-neutral"
                          }`}
                        />
                        {UPDATER_STATUS_LABELS[updaterState?.status ?? "idle"]}
                      </span>
                      {updaterState?.status === "up_to_date" && (
                        <span
                          data-testid="updater-uptodate-note"
                          className="text-2xs text-ink-faint"
                        >
                          {getSkippedVersion()
                            ? `已跳过 v${getSkippedVersion()}`
                            : "已是最新"}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-3">
                      <div className="flex items-center gap-1.5">
                        <span className="text-2xs text-ink-muted">自动检查</span>
                        <AutoCheckToggle />
                      </div>
                      <button
                        type="button"
                        data-testid="updater-check-btn"
                        disabled={updaterBusy}
                        onClick={() => void handleUpdaterCheck()}
                        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${updaterState?.status === "checking" ? "animate-spin" : ""}`} />
                        <span>立即检查更新</span>
                      </button>
                    </div>
                  </div>

                  {updaterState?.status === "available" && updaterState.availableVersion && (
                    <div
                      data-testid="updater-available-card"
                      className="mt-2.5 space-y-2 border-t border-line/60 pt-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink">
                          <span>新版本 v{updaterState.availableVersion} 可用</span>
                          {updaterState.pubDate && (
                            <span className="font-mono text-2xs font-normal text-ink-faint">
                              {formatPubDate(updaterState.pubDate)}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            data-testid="updater-download-btn"
                            onClick={() => void handleUpdaterDownload()}
                            className="cfx-tactile-primary inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                          >
                            <Download className="h-3 w-3" />
                            <span>下载并安装</span>
                          </button>
                          {getSkippedVersion() !== updaterState.availableVersion && (
                            <button
                              type="button"
                              data-testid="updater-skip-btn"
                              onClick={handleUpdaterSkip}
                              className="inline-flex h-7 items-center rounded-md px-2 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
                            >
                              跳过此版本
                            </button>
                          )}
                        </div>
                      </div>

                      {updaterState.releaseNotes && (
                        <SmoothDisclosure
                          testId="updater-release-notes"
                          summary="更新日志"
                          summaryClassName="text-2xs font-medium text-ink-muted hover:text-ink"
                          bodyClassName="mt-1.5"
                        >
                          <div className="max-h-40 overflow-y-auto overscroll-contain whitespace-pre-wrap rounded-md bg-elev/60 px-2.5 py-2 text-2xs leading-relaxed text-ink-muted">
                            {updaterState.releaseNotes}
                          </div>
                        </SmoothDisclosure>
                      )}
                    </div>
                  )}

                  {(updaterState?.status === "downloading" ||
                    updaterState?.status === "ready" ||
                    updaterState?.status === "installing") && (
                    <div
                      data-testid="updater-progress-card"
                      className="mt-2.5 space-y-1.5 border-t border-line/60 pt-2.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-2xs">
                        <span className="font-medium text-ink">
                          {updaterState.status === "installing"
                            ? "正在安装，应用将自动重启…"
                            : updaterState.status === "ready"
                              ? "下载完成，准备安装…"
                              : "正在下载更新…"}
                        </span>
                        <span className="font-mono text-ink-faint">
                          {updaterState.totalBytes
                            ? `${formatBytes(updaterState.downloadedBytes)} / ${formatBytes(updaterState.totalBytes)}`
                            : formatBytes(updaterState.downloadedBytes)}
                        </span>
                      </div>
                      <div
                        data-testid="updater-progress"
                        data-percent={
                          updaterState.totalBytes
                            ? String(
                                Math.min(
                                  100,
                                  Math.round(
                                    (updaterState.downloadedBytes / updaterState.totalBytes) * 100,
                                  ),
                                ),
                              )
                            : ""
                        }
                        className="h-1.5 overflow-hidden rounded-full bg-tile"
                      >
                        <div
                          className={`h-full rounded-full bg-accent transition-[width] ${
                            updaterState.totalBytes ? "" : "w-1/3 animate-pulse"
                          }`}
                          style={
                            updaterState.totalBytes
                              ? {
                                  width: `${Math.min(
                                    100,
                                    Math.round(
                                      (updaterState.downloadedBytes / updaterState.totalBytes) * 100,
                                    ),
                                  )}%`,
                                }
                              : undefined
                          }
                        />
                      </div>
                    </div>
                  )}

                  {updaterState?.status === "error" && (
                    <div
                      data-testid="updater-error-card"
                      className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2.5"
                    >
                      <span className="min-w-0 break-words text-2xs text-danger">
                        更新失败：{updaterState.error || "未知错误"}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="updater-retry-btn"
                          onClick={() => void handleUpdaterCheck()}
                          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-danger/40 bg-elev px-2.5 text-2xs font-medium text-danger hover:bg-tile-hover"
                        >
                          <RefreshCw className="h-3 w-3" />
                          <span>重试</span>
                        </button>
                        <a
                          data-testid="updater-error-releases-link"
                          href="https://github.com/yudongyouqing/Conflux/releases"
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
                        >
                          <Download className="h-3 w-3" />
                          <span>手动下载</span>
                        </a>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>

            <section
              id="settings-section-storage"
              aria-labelledby="settings-heading-storage"
              data-testid="settings-storage-section"
              ref={(el) => {
                sectionRefs.current.storage = el;
              }}
              className="scroll-mt-6 space-y-4 border-t border-line pt-8"
            >
              <h2 id="settings-heading-storage" className="m-0 text-[15px] font-semibold text-ink">
                {TAB_LABELS.storage}
              </h2>

              <div
                data-testid="settings-reset-all-card"
                className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-danger/30 bg-paper px-4 py-3.5"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-xs font-semibold text-ink">清空全部设置与本地存储</div>
                  <p className="m-0 text-2xs leading-relaxed text-ink-muted">
                    清除本地项目列表、会话索引、插件配置与密钥、自定义背景及界面缓存，恢复全新初始状态。
                  </p>
                  <p className="m-0 text-2xs text-ink-faint">
                    不会修改项目代码，也不影响 Claude、Codex、Antigravity 原始记录。
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="settings-reset-all-btn"
                  onClick={() => {
                    setResetAllError(null);
                    setResetAllFailedPaths(null);
                    setResetAllOpen(true);
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-danger/40 bg-danger-soft px-3 text-xs font-medium text-danger transition-colors hover:bg-danger/15"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>清空全部数据</span>
                </button>
              </div>
            </section>
          </div>
        </div>

        <ModalShell
          open={resetAllOpen}
          onClose={closeResetAllDialog}
          testId="settings-reset-all-dialog"
          ariaLabel="确认清空全部设置与本地存储"
          dismissible={!resetAllBusy}
          panelClassName="w-full max-w-md rounded-2xl border border-line-strong p-5 space-y-4"
        >
          {resetAllFailedPaths ? (
            <>
              <div className="space-y-1.5">
                <h2 className="m-0 text-sm font-semibold text-ink">设置与记录已清空</h2>
                <p className="m-0 text-xs leading-relaxed text-ink-muted">
                  但有本地文件被其他程序占用，未能删除。
                </p>
              </div>
              <div
                role="alert"
                data-testid="settings-reset-all-partial-warning"
                className="space-y-1 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
              >
                <div className="font-medium">未能删除的文件（{resetAllFailedPaths.length} 项）</div>
                <div className="break-all font-mono leading-relaxed">
                  {resetAllFailedPaths.join("、")}
                </div>
                <div className="leading-relaxed text-ink-muted">
                  关闭占用它的程序后可重新清空，或刷新页面继续使用。
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="settings-reset-all-stay-btn"
                  onClick={closeResetAllDialog}
                  className="inline-flex h-8 items-center rounded-md border border-line-strong bg-elev px-3 text-xs font-medium text-ink transition-colors hover:bg-tile-hover"
                >
                  留在此页
                </button>
                <button
                  type="button"
                  data-testid="settings-reset-all-reload-btn"
                  onClick={reloadAfterResetAll}
                  className="inline-flex h-8 items-center rounded-md bg-accent px-3 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-deep"
                >
                  刷新页面
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-1.5">
                <h2 className="m-0 text-sm font-semibold text-ink">确认清空全部设置与本地存储？</h2>
                <p className="m-0 text-xs leading-relaxed text-ink-muted">
                  将停止正在运行的托管会话，并永久清空 Conflux 本地数据库、附件、自定义背景、插件密钥与界面偏好设置。项目源码和外部 CLI 原始记录不会被改动。
                </p>
              </div>

              {resetAllError && (
                <div
                  role="alert"
                  data-testid="settings-reset-all-error"
                  className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                >
                  清空失败：{resetAllError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="settings-reset-all-cancel-btn"
                  disabled={resetAllBusy}
                  onClick={closeResetAllDialog}
                  className="inline-flex h-8 items-center rounded-md border border-line-strong bg-elev px-3 text-xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="settings-reset-all-confirm-btn"
                  disabled={resetAllBusy}
                  onClick={() => void handleConfirmResetAll()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-danger/50 bg-danger-soft px-3 text-xs font-semibold text-danger transition-colors hover:bg-danger/20 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{resetAllBusy ? "清空中…" : "确认清空并重载"}</span>
                </button>
              </div>
            </>
          )}
        </ModalShell>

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
