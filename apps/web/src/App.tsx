import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Columns2,
  Copy,
  Folder,
  GitBranch,
  GitPullRequest,
  Globe,
  MessageSquare,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import type { IncomingCallMode, ResolvedPluginTheme, RuntimeId } from "@conflux/shared";
import { api } from "./api";
import {
  useGraph,
  useMeshCalls,
  useMicaDomains,
  useNetworkInfo,
  usePluginInventory,
  useThreadGitStatus,
  useThreadPrDetail,
  useToolApprovals,
  useWorkspaceTree,
} from "./hooks";
import { useLiveEvents } from "./use-live-events";
import {
  BUILTIN_THEMES,
  getActivePluginThemeId,
  reconcilePersistedPluginTheme,
  resetThemeSafeMode,
  setActiveCustomTheme,
  setActivePluginTheme,
} from "./theme";
import { ActivityRail, type MainScreen } from "./components/ActivityRail";
import { WorkspaceSidebar } from "./components/WorkspaceSidebar";
import { AgentWorkbench } from "./components/AgentWorkbench";
import { WorkspaceToolPane, type WorkspaceToolTab } from "./components/WorkspaceToolPane";
import { incomingModeClass, incomingModeLabel } from "./components/call-mode";
import { sessionPr } from "./components/SessionRow";
import { RuntimeGlyph, runtimeBaseLabel, sourceVariantTag } from "./components/brand-icons";
import { isMacDesktopShell, MacOsTitlebar } from "./components/MacOsTitlebar";

const AddProjectModal = lazy(() =>
  import("./components/AddProjectModal").then((m) => ({ default: m.AddProjectModal })),
);
const ImportSessionsModal = lazy(() =>
  import("./components/ImportSessionsModal").then((m) => ({ default: m.ImportSessionsModal })),
);

const LiveMeshGraph = lazy(() =>
  import("./components/LiveMeshGraph").then((m) => ({ default: m.LiveMeshGraph })),
);
const SkillsView = lazy(() =>
  import("./components/SkillsView").then((m) => ({ default: m.SkillsView })),
);
const PluginsView = lazy(() =>
  import("./components/PluginsView").then((m) => ({ default: m.PluginsView })),
);
const SettingsView = lazy(() =>
  import("./components/SettingsView").then((m) => ({ default: m.SettingsView })),
);
const NewWorkspaceModal = lazy(() =>
  import("./components/NewWorkspaceModal").then((m) => ({ default: m.NewWorkspaceModal })),
);
const ConnectRemoteModal = lazy(() =>
  import("./components/ConnectAndHistoryModals").then((m) => ({ default: m.ConnectRemoteModal })),
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);

const DEFAULT_DARK_THEME = BUILTIN_THEMES[0].name;
const DEFAULT_LIGHT_THEME = BUILTIN_THEMES[1].name;
const SPLIT_RATIO_STORAGE_KEY = "conflux.split-ratio";
const TOOL_DOCK_MODE_STORAGE_KEY = "conflux.tool-dock-mode";
const MIN_SPLIT_PCT = 28;
const MAX_SPLIT_PCT = 72;

type ToolDockMode = "top" | "side";
type LeftTab = "chat" | WorkspaceToolTab;

function loadInitialToolDockMode(): ToolDockMode {
  try {
    const raw = window.localStorage.getItem(TOOL_DOCK_MODE_STORAGE_KEY);
    if (raw === "side" || raw === "top") return raw;
  } catch {
    // ignore storage errors
  }
  return "top";
}

function clampSplitPct(value: number): number {
  if (!Number.isFinite(value)) return 49;
  return Math.min(MAX_SPLIT_PCT, Math.max(MIN_SPLIT_PCT, Math.round(value * 10) / 10));
}

function loadInitialSplitPct(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return 49;
    return clampSplitPct(Number(raw));
  } catch {
    return 49;
  }
}

function nextCallMode(m: IncomingCallMode): IncomingCallMode {
  if (m === "auto") return "ask";
  if (m === "ask") return "dnd";
  return "auto";
}

function shortDirName(workdir: string): string {
  const cleaned = workdir.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

export default function App() {
  useLiveEvents(true);
  const qc = useQueryClient();

  const [screen, setScreenState] = useState<MainScreen>("workspace");
  const hasSwitchedScreenRef = useRef(false);
  const setScreen = useCallback((next: MainScreen) => {
    setScreenState((prev) => {
      if (prev !== next) {
        hasSwitchedScreenRef.current = true;
      }
      return next;
    });
    if (next === "workspace") {
      setSidebarCollapsed(false);
    }
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [toolDockMode, setToolDockModeState] = useState<ToolDockMode>(() =>
    loadInitialToolDockMode(),
  );
  const isSplit = toolDockMode === "side";
  const [leftTab, setLeftTab] = useState<LeftTab>("chat");
  const [rightTool, setRightTool] = useState<WorkspaceToolTab>("git");
  const [splitPct, setSplitPct] = useState<number>(() => loadInitialSplitPct());
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const splitRightRef = useRef<HTMLDivElement | null>(null);
  const splitPctRef = useRef<number>(splitPct);
  splitPctRef.current = splitPct;
  const [forkModalOpen, setForkModalOpen] = useState(false);

  const [newWsModal, setNewWsModal] = useState<{ open: boolean; prefillDir?: string; prNumber?: number }>({
    open: false,
  });
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [importModal, setImportModal] = useState<{ open: boolean; initialDir: string | null } | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const treeQuery = useWorkspaceTree();
  const graphQuery = useGraph(screen === "graph");
  const networkQuery = useNetworkInfo();
  const activeCallsQuery = useMeshCalls("active");
  const allCallsQuery = useMeshCalls("all");
  const toolApprovalsQuery = useToolApprovals(true);
  const pendingToolApprovals = toolApprovalsQuery.data?.approvals ?? [];
  const pluginsQuery = usePluginInventory(true);
  const pluginThemes = useMemo(() => pluginsQuery.data?.themes ?? [], [pluginsQuery.data]);

  const projects = treeQuery.data?.projects ?? [];
  const threads = treeQuery.data?.threads ?? [];
  const cliProbes = treeQuery.data?.cli_probes ?? [];
  const activeCalls = activeCallsQuery.data?.calls ?? [];
  const allCalls = allCallsQuery.data?.calls ?? [];
  const network = networkQuery.data;
  const localHostname = network?.hostname ?? "localhost";

  const [, setIsDark] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.documentElement.dataset.theme !== "light" : true,
  );

  // Plugin theme state: id persisted via the theme engine, reconciled against
  // the live inventory so a disabled/removed plugin gracefully falls back.
  const [activePluginThemeId, setActivePluginThemeId] = useState<string | null>(() =>
    typeof window === "undefined" ? null : getActivePluginThemeId(),
  );

  // Auto-select first live session, falling back to managed or readable history
  useEffect(() => {
    if (activeThreadId && threads.some((t) => t.id === activeThreadId)) return;
    if (threads.length > 0) {
      const preferred =
        threads.find((t) => t.live === true) ??
        threads.find((t) => t.kind === "managed") ??
        threads.find((t) => t.transcript_available === true) ??
        threads[0];
      setActiveThreadId(preferred.id);
    }
  }, [activeThreadId, threads]);

  // Global ⌘B / Ctrl+B (sidebar) and ⌘K / Ctrl+K (command palette) shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === "b") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if (key === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleStartSplitResize = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !splitContainerRef.current) return;
    e.preventDefault();
    const container = splitContainerRef.current;
    setIsResizingSplit(true);

    const onPointerMove = (ev: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const rightPx = rect.right - ev.clientX;
      const pct = clampSplitPct((rightPx / rect.width) * 100);
      splitPctRef.current = pct;
      // Mutate the CSS custom property directly during drag so resizing runs
      // with zero React re-renders; commit final percentage on pointerup.
      if (splitRightRef.current) {
        splitRightRef.current.style.setProperty("--split-w", `${pct}%`);
      } else {
        setSplitPct(pct);
      }
    };

    const onPointerUp = () => {
      setIsResizingSplit(false);
      setSplitPct(splitPctRef.current);
      try {
        window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(splitPctRef.current));
      } catch {
        // ignore storage quota failures
      }
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  }, []);

  const handleResetSplitRatio = useCallback(() => {
    setSplitPct(50);
    try {
      window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, "50");
    } catch {
      // ignore storage quota failures
    }
  }, []);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId],
  );
  const activeIsRemote = Boolean(
    activeThread && (activeThread.remote_node_id != null || activeThread.id.startsWith("remote::")),
  );
  const micaDomainsQuery = useMicaDomains(screen === "workspace" && activeIsRemote);

  const gitStatus = useThreadGitStatus(activeThread?.id ?? null);
  const prDetail = useThreadPrDetail(activeThread?.id ?? null);

  const changedCount = gitStatus.data?.files.length ?? 0;
  const diffTotals = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const f of gitStatus.data?.files ?? []) {
      add += f.additions ?? 0;
      del += f.deletions ?? 0;
    }
    return { add, del };
  }, [gitStatus.data]);

  const previewPortLabel = useMemo(() => {
    const url = activeThread?.preview_url;
    if (!url) return "";
    const m = url.match(/:(\d{2,5})/);
    return m ? ` :${m[1]}` : "";
  }, [activeThread?.preview_url]);

  const suppressThemeTransitionFrame = useCallback(() => {
    const root = document.documentElement;
    root.classList.add("cfx-theme-switching");
    void root.offsetHeight;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        root.classList.remove("cfx-theme-switching");
      });
    });
  }, []);

  const handleToggleTheme = useCallback(() => {
    suppressThemeTransitionFrame();
    setIsDark((prev) => {
      const nextDark = !prev;
      setActiveCustomTheme(nextDark ? DEFAULT_DARK_THEME : DEFAULT_LIGHT_THEME);
      setActivePluginThemeId(null);
      return nextDark;
    });
  }, [suppressThemeTransitionFrame]);

  const handleApplyThemeChoice = useCallback(
    (themeName: string | null) => {
      suppressThemeTransitionFrame();
      setActiveCustomTheme(themeName);
      setActivePluginThemeId(null);
      setIsDark(document.documentElement.dataset.theme !== "light");
    },
    [suppressThemeTransitionFrame],
  );

  // Plugin theme reconcile-once: re-apply the persisted plugin theme id when the
  // inventory arrives, or gracefully clear it if the plugin no longer contributes.
  const hasReconciledRef = useRef(false);
  useEffect(() => {
    if (hasReconciledRef.current) return;
    if (pluginsQuery.isLoading) return;
    hasReconciledRef.current = true;
    const applied = reconcilePersistedPluginTheme(pluginThemes);
    if (applied) {
      setActivePluginThemeId(applied.id);
      setIsDark(document.documentElement.dataset.theme !== "light");
    }
  }, [pluginsQuery.isLoading, pluginThemes]);

  const handleApplyPluginTheme = useCallback(
    (theme: ResolvedPluginTheme | null) => {
      suppressThemeTransitionFrame();
      setActivePluginTheme(theme);
      setActivePluginThemeId(theme ? theme.id : null);
      setIsDark(document.documentElement.dataset.theme !== "light");
    },
    [suppressThemeTransitionFrame],
  );

  const handleResetThemeSafeMode = useCallback(() => {
    suppressThemeTransitionFrame();
    resetThemeSafeMode();
    setActivePluginThemeId(null);
    setIsDark(true);
  }, [suppressThemeTransitionFrame]);

  const setToolDockMode = useCallback(
    (nextMode: ToolDockMode) => {
      setToolDockModeState(nextMode);
      try {
        window.localStorage.setItem(TOOL_DOCK_MODE_STORAGE_KEY, nextMode);
      } catch {
        // ignore storage quota failures
      }
      if (nextMode === "side") {
        if (leftTab !== "chat") {
          setRightTool(leftTab);
        }
        setLeftTab("chat");
      }
    },
    [leftTab],
  );

  const handleEnterWorkspace = useCallback(
    (threadId: string) => {
      setActiveThreadId(threadId);
      setScreen("workspace");
      if (isSplit) setLeftTab("chat");
    },
    [isSplit],
  );

  const handleCheckoutPr = (dir: string, number: number) => {
    setNewWsModal({ open: true, prefillDir: dir, prNumber: number });
  };

  const handleRefreshWorkspace = useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["workspace-tree"] }),
      qc.invalidateQueries({ queryKey: ["discovered-projects"] }),
      qc.invalidateQueries({ queryKey: ["thread-pulls"] }),
    ]);
  }, [qc]);

  const handleRemoveProject = useCallback(
    async (projectId: number) => {
      await api.deleteProject(projectId);
      await handleRefreshWorkspace();
    },
    [handleRefreshWorkspace],
  );

  const handleDismissThread = useCallback(
    async (threadId: string) => {
      await api.dismissThread(threadId);
      setActiveThreadId((prev) => (prev === threadId ? null : prev));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["workspace-tree"] }),
        qc.invalidateQueries({ queryKey: ["archive-sessions"] }),
      ]);
    },
    [qc],
  );

  const handleQuickCreateSession = useCallback(
    async (workdir: string, runtime: RuntimeId) => {
      const res = await api.createThread({
        runtime,
        workdir,
        approval_mode: "ask",
        use_worktree: false,
      });
      await qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      handleEnterWorkspace(res.thread.id);
    },
    [handleEnterWorkspace, qc],
  );

  const handleOpenAddProject = useCallback(() => setAddProjectOpen(true), []);
  const handleOpenImportSessions = useCallback(
    (dirPath?: string | null) => setImportModal({ open: true, initialDir: dirPath ?? null }),
    [],
  );
  const handleOpenCommandPalette = useCallback(() => setPaletteOpen(true), []);
  const handleOpenConnect = useCallback(() => setConnectOpen(true), []);
  const handleToggleSidebar = useCallback(() => {
    if (screen !== "workspace") {
      setScreen("workspace");
      setSidebarCollapsed(false);
      return;
    }
    setSidebarCollapsed((v) => !v);
  }, [screen]);
  const handleOpenNewWorkspace = useCallback(
    (prefillDir?: string) => setNewWsModal({ open: true, prefillDir }),
    [],
  );

  const handleToggleSplit = (force?: boolean) => {
    const next = typeof force === "boolean" ? force : !isSplit;
    setToolDockMode(next ? "side" : "top");
  };

  const handlePopToolToSide = (tool: WorkspaceToolTab) => {
    setRightTool(tool);
    setLeftTab("chat");
    setToolDockModeState("side");
    try {
      window.localStorage.setItem(TOOL_DOCK_MODE_STORAGE_KEY, "side");
    } catch {
      // ignore storage quota failures
    }
  };

  const handleCycleActiveCallMode = async () => {
    if (!activeThread) return;
    const next = nextCallMode(activeThread.incoming_call_mode ?? "auto");
    await api.setIncomingCallMode(activeThread.id, next);
    void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
    void qc.invalidateQueries({ queryKey: ["graph"] });
  };

  const handleSendPromptToActiveAgent = async (promptText: string) => {
    if (!activeThread || !promptText.trim()) return;
    if (activeThread.kind === "external") {
      await api.createMeshCall({ to_thread: activeThread.id, question: promptText.trim() });
    } else {
      await api.sendPrompt(activeThread.id, { prompt: promptText.trim(), delivery_mode: "queue" });
    }
    if (!isSplit) setLeftTab("chat");
    void qc.invalidateQueries({ queryKey: ["thread-detail", activeThread.id] });
    void qc.invalidateQueries({ queryKey: ["thread-events", activeThread.id] });
    void qc.invalidateQueries({ queryKey: ["mesh-calls"] });
  };

  const handleSelectToolFromPalette = (tool: WorkspaceToolTab) => {
    setScreen("workspace");
    if (isSplit) {
      setRightTool(tool);
    } else {
      setLeftTab(tool);
      setRightTool(tool);
    }
  };

  const toolTabDefs: Array<{
    id: WorkspaceToolTab;
    label: string;
    icon: typeof GitBranch;
  }> = [
    {
      id: "git",
      label: changedCount > 0 ? `Git & PR (${changedCount})` : "Git & PR",
      icon: GitBranch,
    },
    { id: "term", label: "终端", icon: Terminal },
    { id: "files", label: "文件", icon: Folder },
    { id: "preview", label: `预览${previewPortLabel}`, icon: Globe },
  ];

  const prChecksSummary = useMemo(() => {
    const pr = prDetail.data?.pr;
    if (!pr) return null;
    const passed = pr.checks.filter((c) => c.status === "pass").length;
    return { number: pr.number, passed, total: pr.checks.length };
  }, [prDetail.data]);

  const headerBranch = gitStatus.data?.branch || activeThread?.worktree_branch || activeThread?.base_branch;
  const headerProject = activeThread && (activeThread.project_name ||
    projects.find(p => p.id === activeThread.project_id)?.name || shortDirName(activeThread.workdir));
  const headerSource = activeThread?.kind === "external" ? sourceVariantTag(activeThread.source_variant) : null;
  const headerPr = activeThread && (prChecksSummary?.number ?? sessionPr(activeThread));
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(""), 1800);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);
  useEffect(() => setCopyStatus(""), [activeThreadId, headerBranch]);
  const copyBranch = async () => {
    if (!headerBranch) return;
    try {
      await navigator.clipboard.writeText(headerBranch);
      setCopyStatus("已复制");
    } catch {
      setCopyStatus("复制失败");
    }
  };

  const isMacDesktop = isMacDesktopShell();
  const workspaceSidebarCollapsed = sidebarCollapsed || screen !== "workspace";

  return (
    <div
      data-mac-titlebar={isMacDesktop ? "true" : undefined}
      className="flex h-screen w-screen flex-col overflow-hidden bg-rail text-ink"
    >
      {isMacDesktop && <MacOsTitlebar activeTitle={activeThread?.name} />}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 1. Far-Left 48px Activity Rail */}
        <ActivityRail
          screen={screen}
          activeCallCount={activeCalls.length}
          sidebarCollapsed={workspaceSidebarCollapsed}
          onSelectScreen={setScreen}
          onOpenCommandPalette={handleOpenCommandPalette}
          onOpenConnect={handleOpenConnect}
          onToggleTheme={handleToggleTheme}
          onToggleSidebar={handleToggleSidebar}
        />

        {/* 2. Contextual Left Sidebar: Workspace tree stays active on Workspace screen;
            Settings / Skills / Graph take over the full left-to-right canvas cleanly. */}
        <WorkspaceSidebar
          collapsed={workspaceSidebarCollapsed}
          projects={projects}
          threads={threads}
          activeCalls={activeCalls}
          activeThreadId={activeThreadId}
          localHostname={localHostname}
          curatedProjectsOnly
          cliProbes={cliProbes}
          onSelectThread={handleEnterWorkspace}
          onOpenNewWorkspace={handleOpenNewWorkspace}
          onOpenAddProject={handleOpenAddProject}
          onRemoveProject={(id) => void handleRemoveProject(id)}
          onOpenImportSessions={handleOpenImportSessions}
          onDismissThread={(id) => void handleDismissThread(id)}
          onQuickCreateSession={handleQuickCreateSession}
        />

        {/* 3. Main Area (keyed transition on screen switches; skips initial mount) */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface">
          <div
            key={screen}
            className={`flex min-h-0 flex-1 flex-col overflow-hidden ${
              hasSwitchedScreenRef.current ? "cfx-screen-enter" : ""
            }`}
          >
          {/* SCREEN A: WORKSPACE (TWO-ROW HEADER <-> SIDE SPLIT DOCKING) */}
          {screen === "workspace" && (
            <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-line bg-paper px-3 py-1.5">
                <div data-testid="workspace-top-tabstrip" className="session-header-info flex min-w-0 flex-1 items-center gap-x-3 gap-y-1">
                  <strong className="min-w-0 truncate text-sm font-semibold text-ink" title={activeThread?.name}>
                    {activeThread ? activeThread.name : "未选择工作区"}
                  </strong>
                  {activeThread && (
                    <div className="inline-flex shrink-0 items-center gap-1.5 text-xs text-ink-muted">
                      <RuntimeGlyph runtime={activeThread.runtime} size={16} />
                      {runtimeBaseLabel(activeThread.runtime)}
                      {headerSource && (
                        <span className="rounded bg-tile px-1.5 py-0.5 text-2xs font-medium">{headerSource}</span>
                      )}
                    </div>
                  )}
                  {activeThread && (
                    <button type="button" data-testid="header-branch" disabled={!headerBranch}
                      title={headerBranch ? "复制分支名 · " + headerBranch : activeThread.workdir}
                      onClick={() => void copyBranch()}
                      className="session-branch ml-auto inline-flex min-w-0 max-w-[38%] items-center gap-1.5 rounded px-1.5 py-1 text-xs text-ink-muted enabled:hover:bg-tile-hover">
                      <GitBranch className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{headerProject}{headerBranch && " / " + headerBranch}</span>
                      {headerBranch && (copyStatus === "已复制" ? <Check size={13} /> : <Copy size={13} />)}
                      <span role="status" className="shrink-0">{copyStatus}</span>
                    </button>
                  )}
                  {headerPr && !activeIsRemote && (
                    <button type="button" data-testid="header-open-pr" title="打开 Git & PR 面板"
                      className="session-pr inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-success hover:bg-tile-hover"
                      onClick={() => {
                        if (window.innerWidth < 768) handleSelectToolFromPalette("git");
                        else handlePopToolToSide("git");
                      }}>
                      <GitPullRequest size={14} />PR #{headerPr}
                    </button>
                  )}
                </div>

                {/* Right Controls: Pending tool approvals inbox + Incoming Call Mode + Single Split Toggle */}
                <div className="flex shrink-0 items-center gap-2">
                {pendingToolApprovals.length > 0 && (
                  <button
                    type="button"
                    data-testid="topbar-tool-approvals-btn"
                    onClick={() => setScreen("plugins")}
                    title="工具系统待审批（跳转到插件管理台的工具系统页签）"
                    className="inline-flex h-6 shrink-0 animate-pulse items-center gap-1.5 rounded-full border border-warning/40 bg-warning-soft px-2.5 text-2xs font-semibold text-warning hover:bg-warning-soft/80"
                  >
                    <Wrench className="h-3.5 w-3.5" />
                    <span>工具审批</span>
                    <span
                      data-testid="topbar-tool-approvals-count"
                      className="font-mono tabular-nums"
                    >
                      {pendingToolApprovals.length}
                    </span>
                  </button>
                )}
                {activeThread && (
                  <div className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-2">
                    <button
                      type="button"
                      data-testid="topbar-call-mode-btn"
                      title="切换来电策略"
                      onClick={() => void handleCycleActiveCallMode()}
                      className={`h-6 rounded-full border px-2.5 text-2xs font-medium transition-colors ${incomingModeClass(
                        activeThread.incoming_call_mode ?? "auto",
                      )}`}
                    >
                      {incomingModeLabel(activeThread.incoming_call_mode ?? "auto", true)}
                    </button>

                    <button
                      type="button"
                      data-testid="split-toggle-btn"
                      aria-pressed={isSplit}
                      title={isSplit ? "收起右侧分屏（回到顶部工具栏）" : "打开右侧分屏"}
                      onClick={() => setToolDockMode(isSplit ? "top" : "side")}
                      className={`inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-2xs transition-colors ${
                        isSplit
                          ? "cfx-tactile border-line-strong bg-elev font-semibold text-ink"
                          : "border-line bg-rail text-ink-muted hover:border-line-strong hover:bg-tile-hover hover:text-ink"
                      }`}
                    >
                      <Columns2 className="h-3.5 w-3.5" />
                      <span>分屏</span>
                    </button>
                  </div>
                )}
                </div>
              </header>

              {/* Row 2 (36px): Dedicated Tool Strip — smoothly collapses when docked to right split */}
              {activeThread && (
                <div
                  data-testid="workspace-tool-row"
                  data-docked={isSplit ? "side" : "top"}
                  className="cfx-tool-row-wrap shrink-0"
                >
                  <div className="cfx-tool-row-inner">
                    <div className="flex h-9 items-center gap-1 overflow-x-auto px-2.5">
                      <button
                        type="button"
                        data-testid="top-tab-chat"
                        onClick={() => setLeftTab("chat")}
                        className={`inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-2xs transition-colors ${
                          leftTab === "chat"
                            ? "border-line-strong bg-surface font-semibold text-ink"
                            : "border-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
                        }`}
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        <span>对话</span>
                      </button>

                      <span className="mx-1 h-4 w-px shrink-0 bg-line-strong" />

                      {toolTabDefs.map((tab) => {
                        const Icon = tab.icon;
                        const active = leftTab === tab.id;
                        return (
                          <div
                            key={tab.id}
                            className={`group inline-flex shrink-0 items-center rounded-md border transition-colors ${
                              active
                                ? "border-line-strong bg-surface"
                                : "border-transparent hover:bg-tile-hover"
                            }`}
                          >
                            <button
                              type="button"
                              data-testid={`top-tab-${tab.id}`}
                              onClick={() => {
                                setLeftTab(tab.id);
                                setRightTool(tab.id);
                              }}
                              className={`inline-flex h-6 items-center gap-1.5 whitespace-nowrap px-2 text-2xs transition-colors ${
                                active ? "font-semibold text-ink" : "text-ink-faint group-hover:text-ink"
                              }`}
                            >
                              <Icon className="h-3.5 w-3.5" />
                              <span>{tab.label}</span>
                            </button>
                            <button
                              type="button"
                              data-testid={`top-tab-pop-${tab.id}`}
                              title={`在右侧分屏打开「${tab.label}」`}
                              onClick={() => handlePopToolToSide(tab.id)}
                              className="mr-0.5 inline-flex h-5 w-5 items-center justify-center rounded text-ink-faint opacity-0 transition-opacity hover:bg-tile-active hover:text-ink group-hover:opacity-100"
                            >
                              <Columns2 className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* Workspace Split Container */}
              {!activeThread ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                  <div className="text-sm font-semibold text-ink">还没有打开的工作区</div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setNewWsModal({ open: true })}
                      className="h-8 rounded-md bg-accent px-4 text-xs font-semibold text-on-accent hover:bg-accent-deep"
                    >
                      + 新建工作区
                    </button>
                    <button
                      type="button"
                      onClick={() => handleOpenImportSessions(null)}
                      className="h-8 rounded-md border border-line-strong bg-elev px-3 text-xs text-ink-muted hover:text-ink"
                    >
                      导入会话
                    </button>
                  </div>
                </div>
              ) : (
                <div ref={splitContainerRef} className="flex min-h-0 flex-1 overflow-hidden">
                  {/* LEFT PANE */}
                  <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface">
                    <AgentWorkbench
                      threadId={activeThread.id}
                      cliProbes={cliProbes}
                      allThreads={threads}
                      peerCalls={allCalls}
                      onResolveApproval={(params) =>
                        api.resolveApproval(params.threadId, params.approvalId, {
                          decision: params.decision,
                          option_id: params.option_id,
                          answers: params.answers,
                        }).then(() => {
                          void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
                          void qc.invalidateQueries({ queryKey: ["thread-detail", params.threadId] });
                        })
                      }
                      onSelectThread={handleEnterWorkspace}
                      onOpenGraph={() => setScreen("graph")}
                      forkModalOpen={forkModalOpen}
                      onSetForkModalOpen={setForkModalOpen}
                      hidden={!isSplit && leftTab !== "chat"}
                    />

                    {!isSplit && leftTab !== "chat" && (
                      <WorkspaceToolPane
                        key={activeThread.id}
                        thread={activeThread}
                        onCheckoutPr={handleCheckoutPr}
                        onOpenThread={handleEnterWorkspace}
                        tool={leftTab}
                        layout="full"
                        micaDomains={micaDomainsQuery.data?.domains}
                        onSendPromptToAgent={handleSendPromptToActiveAgent}
                      />
                    )}
                  </div>

                  {/* DRAGGABLE RESIZE HANDLE */}
                  {isSplit && (
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="拖拽调整分屏比例，双击恢复 50/50"
                      title="拖拽调整分屏比例（双击恢复 50/50）"
                      data-testid="split-resize-handle"
                      onPointerDown={handleStartSplitResize}
                      onDoubleClick={handleResetSplitRatio}
                      className={`group relative z-10 flex w-1.5 shrink-0 cursor-col-resize select-none items-center justify-center transition-colors ${
                        isResizingSplit ? "bg-accent/40" : "bg-transparent hover:bg-line-strong"
                      }`}
                    >
                      <span
                        className={`h-8 w-[2px] rounded-full transition-colors ${
                          isResizingSplit
                            ? "bg-accent"
                            : "bg-line group-hover:bg-ink-faint"
                        }`}
                      />
                    </div>
                  )}

                  {/* RIGHT RESIZABLE SPLIT PANE (Owns Git & PR | Terminal | Files | Preview) */}
                  <div
                    ref={splitRightRef}
                    data-testid="workspace-split-right"
                    data-open={isSplit ? "true" : "false"}
                    style={{ ["--split-w" as string]: `${splitPct}%` }}
                    className={`cfx-split-right flex shrink-0 flex-col bg-paper ${
                      isResizingSplit ? "is-resizing" : ""
                    }`}
                  >
                    <div className="cfx-split-right-inner flex min-h-0 flex-1 flex-col">
                    <div className="flex h-9 shrink-0 items-center justify-between border-b border-line bg-rail px-2">
                      <div className="flex items-center gap-1 overflow-x-auto">
                        {toolTabDefs.map((tab) => {
                          const Icon = tab.icon;
                          const active = rightTool === tab.id;
                          return (
                            <button
                              key={tab.id}
                              type="button"
                              data-testid={`split-tab-${tab.id}`}
                              onClick={() => setRightTool(tab.id)}
                              className={`inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-2xs transition-colors ${
                                active
                                  ? "bg-elev font-semibold text-ink"
                                  : "text-ink-faint hover:bg-tile-hover hover:text-ink"
                              }`}
                            >
                              <Icon className="h-3.5 w-3.5" />
                              <span>{tab.label}</span>
                            </button>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        title="关闭分屏"
                        onClick={() => handleToggleSplit(false)}
                        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-tile-hover hover:text-ink"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {isSplit && (
                      <WorkspaceToolPane
                        key={activeThread.id}
                        thread={activeThread}
                        onCheckoutPr={handleCheckoutPr}
                        onOpenThread={handleEnterWorkspace}
                        tool={rightTool}
                        layout="split"
                        micaDomains={micaDomainsQuery.data?.domains}
                        onSendPromptToAgent={handleSendPromptToActiveAgent}
                      />
                    )}
                    </div>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* SCREEN B: CONFLUX LIVE MCP TOPOLOGY GRAPH */}
          {screen === "graph" && (
            <Suspense fallback={<div className="flex flex-1 items-center justify-center text-xs text-ink-faint">正在加载实时拓扑...</div>}>
              <LiveMeshGraph
                graph={graphQuery.data ?? { nodes: [], edges: [] }}
                activeCalls={activeCalls}
                allCalls={allCalls}
                localHostname={localHostname}
                onEnterWorkspace={handleEnterWorkspace}
              />
            </Suspense>
          )}

          {/* SCREEN B2: LOCAL SKILL MANAGER */}
          {screen === "skills" && (
            <Suspense fallback={<div className="flex flex-1 items-center justify-center text-xs text-ink-faint">正在加载 Skills 管理台...</div>}>
              <SkillsView onBackToWorkspace={() => setScreen("workspace")} />
            </Suspense>
          )}

          {/* SCREEN B3: PLUGIN & THEME MANAGER */}
          {screen === "plugins" && (
            <Suspense fallback={<div className="flex flex-1 items-center justify-center text-xs text-ink-faint">正在加载插件管理台...</div>}>
              <PluginsView
                onBackToWorkspace={() => setScreen("workspace")}
                onApplyPluginTheme={handleApplyPluginTheme}
                onResetThemeSafeMode={handleResetThemeSafeMode}
                activePluginThemeId={activePluginThemeId}
              />
            </Suspense>
          )}

          {/* SCREEN C: SETTINGS (incl. project directory curation) */}
          {screen === "settings" && (
            <Suspense fallback={<div className="flex flex-1 items-center justify-center text-xs text-ink-faint">正在加载设置...</div>}>
              <SettingsView
                cliProbes={cliProbes}
                onSelectTheme={handleApplyThemeChoice}
                pluginThemes={pluginThemes}
                activePluginThemeId={activePluginThemeId}
                onSelectPluginTheme={handleApplyPluginTheme}
                onResetThemeSafeMode={handleResetThemeSafeMode}
                localHostname={localHostname}
                projects={projects}
                onOpenImportModal={handleOpenImportSessions}
                onRefreshWorkspace={handleRefreshWorkspace}
                onDoneProjects={() => setScreen("workspace")}
              />
            </Suspense>
          )}
          </div>
        </main>
      </div>

      {/* 4. Bottom 24px Status Bar */}
      <footer
        data-testid="workspace-statusbar"
        className="flex h-6 shrink-0 select-none items-center justify-between gap-4 border-t border-line bg-rail px-2.5 font-mono text-2xs text-ink-faint"
      >
        <div className="flex items-center gap-3 overflow-hidden">
          <span className="truncate">
            ⎇ {gitStatus.data?.branch || activeThread?.worktree_branch || activeThread?.base_branch || "—"}
          </span>
          {(diffTotals.add > 0 || diffTotals.del > 0) && (
            <span>
              <span className="text-success">+{diffTotals.add}</span>{" "}
              <span className="text-danger">-{diffTotals.del}</span>
            </span>
          )}
          {prChecksSummary && prChecksSummary.total > 0 && (
            <span className={prChecksSummary.passed < prChecksSummary.total ? "text-warning" : "text-success"}>
              PR #{prChecksSummary.number} · {prChecksSummary.passed}/{prChecksSummary.total} checks
            </span>
          )}

        </div>

        <div className="hidden items-center gap-3 sm:flex">
          <span
            className="text-success"
            title={network ? `${network.preferred_ip}:${network.port}` : "localhost:9527"}
          >
            ● MCP 已就绪
          </span>
        </div>
      </footer>

      {/* Modals (lazy-loaded on first open so they never bloat initial startup) */}
      <Suspense fallback={null}>
        {newWsModal.open && (
          <NewWorkspaceModal
            open={newWsModal.open}
            onClose={() => setNewWsModal({ open: false })}
            projects={projects}
            defaultDir={newWsModal.prefillDir}
            defaultPrNumber={newWsModal.prNumber}
            threads={threads}
            cliProbes={cliProbes}
            onCreated={(thread) => {
              void handleRefreshWorkspace();
              handleEnterWorkspace(thread.id);
            }}
          />
        )}

        {addProjectOpen && (
          <AddProjectModal
            open={addProjectOpen}
            projects={projects}
            onClose={() => setAddProjectOpen(false)}
            onChanged={handleRefreshWorkspace}
          />
        )}

        {/* Keep the lazy dialog mounted after first use so closing it preserves active imports. */}
        {importModal && (
          <ImportSessionsModal
            open={importModal.open}
            initialDir={importModal.initialDir}
            projects={projects}
            cliProbes={cliProbes}
            onClose={() => setImportModal({ ...importModal, open: false })}
            onImported={(threadId) => {
              void handleRefreshWorkspace();
              handleEnterWorkspace(threadId);
            }}
          />
        )}

        {connectOpen && (
          <ConnectRemoteModal
            open={connectOpen}
            onClose={() => setConnectOpen(false)}
            network={network}
          />
        )}

        {paletteOpen && (
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            threads={threads}
            activeThreadId={activeThreadId}
            localHostname={localHostname}
            isSplit={isSplit}
            sidebarCollapsed={sidebarCollapsed}
            onSelectThread={handleEnterWorkspace}
            onSelectTool={handleSelectToolFromPalette}
            onSelectScreen={setScreen}
            onOpenNewWorkspace={() => setNewWsModal({ open: true })}
            onOpenConnect={() => setConnectOpen(true)}
            onToggleSplit={() => handleToggleSplit()}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onToggleTheme={handleToggleTheme}
            onResetThemeSafeMode={handleResetThemeSafeMode}
          />
        )}
      </Suspense>
    </div>
  );
}
