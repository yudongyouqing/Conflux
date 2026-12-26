import { lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  Check,
  Compass,
  Copy,
  Download,
  Folder,
  GitBranch,
  GitPullRequest,
  Globe,
  Maximize2,
  Minimize2,
  PanelRight,
  Plus,
  Send,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AgentThread,
  IncomingCallMode,
  Project,
  RemoteNodeWorkspaceResponse,
  ResolvedPluginTheme,
  RuntimeId,
} from "@conflux/shared";
import { api } from "./api";
import {
  isVisibleInMachineWorkspace,
  machineIdForRemoteThreadId,
  machineIdForThread,
  pickThreadForMachine,
} from "./machine-scope";
import {
  prefetchThreadData,
  useFederationNodes,
  useGraph,
  useMeshCalls,
  useMicaDomains,
  useNetworkInfo,
  usePluginInventory,
  useRemoteNodeWorkspace,
  useThreadDetail,
  useThreadGitStatus,
  useThreadPrDetail,
  useToolApprovals,
  useWorkspaceTree,
} from "./hooks";
import { useLiveEvents } from "./use-live-events";
import {
  checkForUpdates,
  getAutoCheckEnabled,
  getSkippedVersion,
  isDesktopUpdaterAvailable,
  subscribeUpdaterStatus,
} from "./updater";
import {
  APPEARANCE_CHANGED_EVENT,
  applyWorkspaceAppearance,
  BUILTIN_THEMES,
  getActivePluginThemeId,
  loadWorkspaceAppearance,
  reconcilePersistedPluginTheme,
  resetThemeSafeMode,
  setActiveCustomTheme,
  setActivePluginTheme,
} from "./theme";
import { ActivityRail, type MainScreen } from "./components/ActivityRail";
import { ScreenStatusBar } from "./components/ScreenStatusBar";
import { WorkspaceBackdrop } from "./components/WorkspaceBackdrop";
import {
  loadSavedMachineFilter,
  saveMachineFilter,
  WorkspaceSidebar,
} from "./components/WorkspaceSidebar";
import { AgentWorkbench } from "./components/AgentWorkbench";
import { ComposerBtwCard, type SideQuestionEntry } from "./components/ComposerBtwCard";
import {
  loadOverviewSectionPrefs,
  saveOverviewSectionPrefs,
  WorkspaceOverviewPane,
  WorkspaceOverviewPopover,
  type OverviewSectionId,
  type OverviewSectionPrefs,
  type OverviewSubagentItem,
} from "./components/WorkspaceOverviewPane";
import { WorkspaceToolPane, type WorkspaceToolTab } from "./components/WorkspaceToolPane";
import { incomingModeClass, incomingModeLabel } from "./components/call-mode";
import { sessionPr } from "./components/SessionRow";
import { sourceVariantTag } from "./components/brand-icons";
import { isMacDesktopShell, MacOsTitlebar } from "./components/MacOsTitlebar";
import type { SettingsTab } from "./components/SettingsView";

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

/** Stable empty array so `remoteProjects ?? EMPTY_PROJECTS` keeps one identity. */
const EMPTY_PROJECTS: Project[] = [];

type SidePanelTab = "overview" | WorkspaceToolTab;

interface OpenPanelTab {
  id: string;
  kind: SidePanelTab;
}

interface PanelState {
  open: boolean;
  expanded: boolean;
  tabs: OpenPanelTab[];
  activeTabId: string | null;
  nextSeq: number;
}

type PanelAction =
  | { type: "set_open"; open: boolean }
  | { type: "toggle_open" }
  | { type: "set_expanded"; expanded: boolean }
  | { type: "toggle_expanded" }
  | { type: "select_tab"; id: string }
  | { type: "open_new_overview" }
  | { type: "open_kind"; kind: SidePanelTab; replaceActiveOverview?: boolean }
  | { type: "close_tab"; id: string };

interface ThreadPanelStore {
  byThread: Record<string, PanelState>;
  hydratedInitial: boolean;
}

type ThreadPanelAction =
  | (PanelAction & { threadId: string })
  | { type: "hydrate_initial"; threadId: string; open: boolean }
  | { type: "prune_thread"; threadId: string };

function createThreadPanelState(open = false): PanelState {
  return {
    open,
    expanded: false,
    tabs: [{ id: "tab-overview-1", kind: "overview" }],
    activeTabId: "tab-overview-1",
    nextSeq: 2,
  };
}

const DEFAULT_CLOSED_PANEL_STATE: PanelState = createThreadPanelState(false);

function createInitialThreadPanelStore(): ThreadPanelStore {
  return {
    byThread: {},
    hydratedInitial: false,
  };
}

function threadPanelStoreReducer(
  store: ThreadPanelStore,
  action: ThreadPanelAction,
): ThreadPanelStore {
  if (action.type === "hydrate_initial") {
    if (store.hydratedInitial) return store;
    if (!action.open || store.byThread[action.threadId]) {
      return { ...store, hydratedInitial: true };
    }
    return {
      hydratedInitial: true,
      byThread: {
        ...store.byThread,
        [action.threadId]: createThreadPanelState(true),
      },
    };
  }
  if (action.type === "prune_thread") {
    if (!(action.threadId in store.byThread)) return store;
    const nextByThread = { ...store.byThread };
    delete nextByThread[action.threadId];
    return { ...store, byThread: nextByThread };
  }
  const current = store.byThread[action.threadId] ?? DEFAULT_CLOSED_PANEL_STATE;
  const next = panelReducer(current, action);
  if (next === current && action.threadId in store.byThread) return store;
  return {
    ...store,
    byThread: {
      ...store.byThread,
      [action.threadId]: next,
    },
  };
}

function ensureOverviewWhenOpening(state: PanelState): PanelState {
  if (state.tabs.length > 0) {
    return {
      ...state,
      open: true,
      activeTabId: state.activeTabId ?? state.tabs[0].id,
    };
  }
  const id = `tab-${state.nextSeq}`;
  return {
    ...state,
    open: true,
    tabs: [{ id, kind: "overview" }],
    activeTabId: id,
    nextSeq: state.nextSeq + 1,
  };
}

function panelReducer(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case "set_open":
      return action.open ? ensureOverviewWhenOpening(state) : { ...state, open: false, expanded: false };
    case "toggle_open":
      return state.open ? { ...state, open: false, expanded: false } : ensureOverviewWhenOpening(state);
    case "set_expanded":
      return state.open ? { ...state, expanded: action.expanded } : { ...state, expanded: false };
    case "toggle_expanded":
      return state.open ? { ...state, expanded: !state.expanded } : state;
    case "select_tab":
      return state.tabs.some((t) => t.id === action.id) ? { ...state, activeTabId: action.id } : state;
    case "open_new_overview": {
      const id = `tab-${state.nextSeq}`;
      return {
        ...state,
        open: true,
        tabs: [...state.tabs, { id, kind: "overview" }],
        activeTabId: id,
        nextSeq: state.nextSeq + 1,
      };
    }
    case "open_kind": {
      const { kind, replaceActiveOverview } = action;
      const curIdx = state.tabs.findIndex((t) => t.id === state.activeTabId);
      if (replaceActiveOverview && curIdx >= 0 && state.tabs[curIdx].kind === "overview" && kind !== "overview") {
        const existingGit = kind === "git" ? state.tabs.find((t) => t.kind === "git") : undefined;
        if (existingGit) {
          return {
            ...state,
            open: true,
            tabs: state.tabs.filter((t) => t.id !== state.tabs[curIdx].id),
            activeTabId: existingGit.id,
          };
        }
        const nextTabs = [...state.tabs];
        nextTabs[curIdx] = { ...nextTabs[curIdx], kind };
        return { ...state, open: true, tabs: nextTabs, activeTabId: nextTabs[curIdx].id };
      }
      const existing = state.tabs.find((t) => t.kind === kind);
      if (existing) {
        return { ...state, open: true, activeTabId: existing.id };
      }
      if (curIdx >= 0 && state.tabs[curIdx].kind === "overview" && kind !== "overview") {
        const nextTabs = [...state.tabs];
        nextTabs[curIdx] = { ...nextTabs[curIdx], kind };
        return { ...state, open: true, tabs: nextTabs, activeTabId: nextTabs[curIdx].id };
      }
      const id = `tab-${state.nextSeq}`;
      return {
        ...state,
        open: true,
        tabs: [...state.tabs, { id, kind }],
        activeTabId: id,
        nextSeq: state.nextSeq + 1,
      };
    }
    case "close_tab": {
      const idx = state.tabs.findIndex((t) => t.id === action.id);
      if (idx < 0) return state;
      const nextTabs = state.tabs.filter((t) => t.id !== action.id);
      if (nextTabs.length === 0) {
        return { ...state, open: false, expanded: false, tabs: [], activeTabId: null };
      }
      const nextActive =
        state.activeTabId === action.id ? nextTabs[Math.max(0, idx - 1)].id : state.activeTabId;
      return { ...state, tabs: nextTabs, activeTabId: nextActive };
    }
  }
}

function loadInitialPanelOpen(): boolean {
  try {
    return window.localStorage.getItem(TOOL_DOCK_MODE_STORAGE_KEY) === "side";
  } catch {
    // ignore storage errors
  }
  return false;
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
  const screenRef = useRef(screen);
  screenRef.current = screen;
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
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 768,
  );
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  activeThreadIdRef.current = activeThreadId;
  const [panelStore, dispatchPanelStore] = useReducer(
    threadPanelStoreReducer,
    undefined,
    createInitialThreadPanelStore,
  );
  const panelState = activeThreadId
    ? (panelStore.byThread[activeThreadId] ?? DEFAULT_CLOSED_PANEL_STATE)
    : DEFAULT_CLOSED_PANEL_STATE;
  const dispatchPanel = useCallback((action: PanelAction, targetThreadId?: string | null) => {
    const tid = targetThreadId ?? activeThreadIdRef.current;
    if (!tid) return;
    dispatchPanelStore({ ...action, threadId: tid });
  }, []);
  const panelOpen = panelState.open;
  const panelExpanded = panelState.expanded;
  const openTabs = panelState.tabs;
  const activeTab = useMemo(
    () => openTabs.find((t) => t.id === panelState.activeTabId) ?? openTabs[0] ?? null,
    [openTabs, panelState.activeTabId],
  );
  const panelOpenRef = useRef(panelOpen);
  panelOpenRef.current = panelOpen;
  // Automatically exit side-by-side split pane when viewport narrows below 768px
  // (also covers 200% browser zoom where effective CSS width drops to ~720px).
  useEffect(() => {
    if (typeof window === "undefined") return;
    let wasNarrow = window.innerWidth < 768;
    const onResize = () => {
      const narrow = window.innerWidth < 768;
      if (narrow && !wasNarrow && panelOpenRef.current) {
        dispatchPanel({ type: "set_open", open: false });
      }
      wasNarrow = narrow;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [dispatchPanel]);
  const [overviewPopoverOpen, setOverviewPopoverOpen] = useState(false);
  const [overviewSectionPrefs, setOverviewSectionPrefs] = useState<OverviewSectionPrefs>(() =>
    loadOverviewSectionPrefs(),
  );
  const [btwOpenByThread, setBtwOpenByThread] = useState<Record<string, boolean>>({});
  const btwOpen = activeThreadId ? Boolean(btwOpenByThread[activeThreadId]) : false;
  const setBtwOpenForThread = useCallback((nextOpen: boolean, targetThreadId?: string | null) => {
    const tid = targetThreadId ?? activeThreadIdRef.current;
    if (!tid) return;
    setBtwOpenByThread((prev) =>
      Boolean(prev[tid]) === nextOpen ? prev : { ...prev, [tid]: nextOpen },
    );
  }, []);
  const btwOpenRef = useRef(btwOpen);
  btwOpenRef.current = btwOpen;
  const [sideQuestionsByThread, setSideQuestionsByThread] = useState<
    Record<string, SideQuestionEntry[]>
  >({});
  const [pendingBtwTrigger, setPendingBtwTrigger] = useState<{ id: number; question: string } | null>(
    null,
  );
  const [maximizedPromptDraftByThread, setMaximizedPromptDraftByThread] = useState<
    Record<string, string>
  >({});
  const maximizedPromptDraft = activeThreadId ? (maximizedPromptDraftByThread[activeThreadId] ?? "") : "";
  const setMaximizedPromptDraft = useCallback((nextDraft: string) => {
    const tid = activeThreadIdRef.current;
    if (!tid) return;
    setMaximizedPromptDraftByThread((prev) =>
      (prev[tid] ?? "") === nextDraft ? prev : { ...prev, [tid]: nextDraft },
    );
  }, []);
  const [maximizedPromptBusy, setMaximizedPromptBusy] = useState(false);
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
  const federationNodesQuery = useFederationNodes();
  const activeCallsQuery = useMeshCalls("active");
  const allCallsQuery = useMeshCalls("all");
  const toolApprovalsQuery = useToolApprovals(true);
  const pendingToolApprovals = toolApprovalsQuery.data?.approvals ?? [];
  const pluginsQuery = usePluginInventory(true);
  const pluginThemes = useMemo(() => pluginsQuery.data?.themes ?? [], [pluginsQuery.data]);

  const projects = treeQuery.data?.projects ?? [];
  const threads = treeQuery.data?.threads ?? [];
  const cliProbes = treeQuery.data?.cli_probes ?? [];
  // Cold start: the first `/workspace/tree` fetch runs CLI probes and can take
  // seconds — hold a quiet skeleton instead of flashing the empty-workspace
  // CTA. `isPending` is only true before the FIRST load settles, so background
  // refetches of an already-loaded tree never flash the skeleton either.
  const treeInitialLoad = treeQuery.isPending;
  const treeLoadFailed = treeQuery.isError && !treeQuery.data;
  const federationNodes = federationNodesQuery.data?.nodes ?? [];
  const activeCalls = activeCallsQuery.data?.calls ?? [];
  const allCalls = allCallsQuery.data?.calls ?? [];
  const network = networkQuery.data;
  const localHostname = network?.hostname ?? "localhost";
  const showCallModeBtn = federationNodes.length > 0 || activeCalls.length > 0;

  const [, setIsDark] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.documentElement.dataset.theme !== "light" : true,
  );

  // Plugin theme state: id persisted via the theme engine, reconciled against
  // the live inventory so a disabled/removed plugin gracefully falls back.
  const [activePluginThemeId, setActivePluginThemeId] = useState<string | null>(() =>
    typeof window === "undefined" ? null : getActivePluginThemeId(),
  );
  const [appearanceConfig, setAppearanceConfig] = useState(() =>
    typeof window === "undefined"
      ? loadWorkspaceAppearance({
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
          clear: () => {},
          key: () => null,
          length: 0,
        })
      : loadWorkspaceAppearance(),
  );

  useEffect(() => {
    applyWorkspaceAppearance(appearanceConfig);
  }, [appearanceConfig]);

  useEffect(() => {
    const onAppearanceChanged = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      setAppearanceConfig(detail ? detail : loadWorkspaceAppearance());
    };
    window.addEventListener(APPEARANCE_CHANGED_EVENT, onAppearanceChanged);
    return () => window.removeEventListener(APPEARANCE_CHANGED_EVENT, onAppearanceChanged);
  }, []);

  // Remember the last-opened thread per machine so switching computers returns
  // to that machine's previous conversation instead of pinning a foreign one.
  const lastThreadByMachineRef = useRef<Record<string, string>>({});
  // Thread id explicitly requested via handleEnterWorkspace (e.g. fresh import or
  // remote create) before workspace-tree refetch includes it — must not be wiped
  // by the auto-pick effect while the refetch is in flight. `setAtDataUpdatedAt`
  // anchors the wait to the tree snapshot seen at request time, so a settled
  // refetch that still lacks the thread can self-heal the stale request.
  const pendingEnterThreadIdRef = useRef<{ threadId: string; setAtDataUpdatedAt: number } | null>(
    null,
  );
  // Whether the active thread was chosen by the user ("explicit": sidebar row,
  // graph, palette, import) or automatically ("auto": machine switch, empty
  // machine pick). Only auto selections get reconciled when a remote machine's
  // curated project registry finishes loading.
  const selectionSourceRef = useRef<"auto" | "explicit">("auto");
  useEffect(() => {
    if (!activeThreadId) return;
    const active = threads.find((t) => t.id === activeThreadId);
    if (!active) return;
    if (pendingEnterThreadIdRef.current?.threadId === activeThreadId) {
      pendingEnterThreadIdRef.current = null;
    }
    lastThreadByMachineRef.current[machineIdForThread(active, localHostname)] = activeThreadId;
  }, [activeThreadId, threads, localHostname]);

  // Self-heal a stale explicit navigation: once a settled workspace-tree fetch
  // newer than the request still does not contain the thread (dismissed FTS
  // hit, vanished remote session), drop the pending marker so the auto-pick
  // below can recover that machine's session instead of stranding an empty pane.
  useEffect(() => {
    const pending = pendingEnterThreadIdRef.current;
    if (!pending) return;
    if (treeQuery.isFetching) return;
    if (treeQuery.dataUpdatedAt <= pending.setAtDataUpdatedAt) return;
    if (threads.some((t) => t.id === pending.threadId)) return;
    pendingEnterThreadIdRef.current = null;
  }, [treeQuery.isFetching, treeQuery.dataUpdatedAt, threads]);

  // Hydrate initial dock preference once for the first active thread only;
  // every other thread starts isolated with its own closed panel until opened.
  useEffect(() => {
    if (!activeThreadId) return;
    dispatchPanelStore({
      type: "hydrate_initial",
      threadId: activeThreadId,
      open: loadInitialPanelOpen(),
    });
  }, [activeThreadId]);

  // Dismiss transient popovers / modals / pending triggers when switching threads
  // (skip initial null -> thread selection so passive effects cannot overwrite an immediate click).
  const prevDismissThreadIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevDismissThreadIdRef.current;
    prevDismissThreadIdRef.current = activeThreadId;
    if (!prev || prev === activeThreadId) return;
    setOverviewPopoverOpen(false);
    setPendingBtwTrigger(null);
    setForkModalOpen(false);
  }, [activeThreadId]);

  // Persist panel dock state only when the user toggles open/close on the same
  // thread (never merely from switching between threads with different layouts).
  const prevPanelStateRef = useRef<{ threadId: string | null; open: boolean } | null>(null);
  useEffect(() => {
    if (panelOpen) setOverviewPopoverOpen(false);
    const prev = prevPanelStateRef.current;
    prevPanelStateRef.current = { threadId: activeThreadId, open: panelOpen };
    if (!prev || prev.threadId !== activeThreadId || prev.open === panelOpen) {
      return;
    }
    try {
      window.localStorage.setItem(TOOL_DOCK_MODE_STORAGE_KEY, panelOpen ? "side" : "top");
    } catch {
      // ignore storage quota failures
    }
  }, [activeThreadId, panelOpen]);

  // Global AGY-aligned shortcuts:
  // - ⌘B / Ctrl+B: toggle left sidebar
  // - ⌘⇧B / Ctrl+Shift+B or ⌘\ / Ctrl+\: toggle right side panel (workspace only)
  // - ⌘⌥O / Ctrl+Alt+O: toggle Overview popover (or focus Overview tab) (workspace only)
  // - ⌘⇧M / Ctrl+Shift+M: maximize/restore right side panel (workspace only)
  // - ⌘E / Ctrl+E: toggle composer Side Question (/btw)
  // - ⌘K / Ctrl+K: command palette
  // Side-panel shortcuts never fire outside the workspace screen, so a hidden
  // workspace panel cannot be mutated from graph/skills/plugins/settings.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      const onWorkspace = screenRef.current === "workspace";
      if (key === "b" && e.shiftKey) {
        if (!onWorkspace) return;
        e.preventDefault();
        dispatchPanel({ type: "toggle_open" });
      } else if (key === "b" && !e.altKey) {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if (key === "\\") {
        if (!onWorkspace) return;
        e.preventDefault();
        dispatchPanel({ type: "toggle_open" });
      } else if (key === "o" && e.altKey) {
        if (!onWorkspace) return;
        e.preventDefault();
        if (panelOpenRef.current) {
          dispatchPanel({ type: "open_kind", kind: "overview" });
        } else {
          setOverviewPopoverOpen((v) => !v);
        }
      } else if (key === "m" && e.shiftKey) {
        if (!onWorkspace) return;
        e.preventDefault();
        dispatchPanel({ type: "toggle_expanded" });
      } else if (key === "e" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setScreen("workspace");
        const nextOpen = !btwOpenRef.current;
        setBtwOpenForThread(nextOpen);
        if (nextOpen) setPendingBtwTrigger({ id: Date.now(), question: "" });
      } else if (key === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dispatchPanel, setBtwOpenForThread, setScreen]);

  // Keep the Overview section toggles in sync when Settings (or any other
  // surface) persists new prefs and announces them on window.
  useEffect(() => {
    const syncSections = () => setOverviewSectionPrefs(loadOverviewSectionPrefs());
    window.addEventListener("conflux:overview-sections-changed", syncSections);
    return () => window.removeEventListener("conflux:overview-sections-changed", syncSections);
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

  const [activeMachine, setActiveMachine] = useState<string>(() => loadSavedMachineFilter());
  const activeFederationNode = useMemo(() => {
    if (activeMachine === "local" || activeMachine.startsWith("host:")) return null;
    return (federationNodesQuery.data?.nodes ?? []).find((n) => n.node_id === activeMachine) ?? null;
  }, [activeMachine, federationNodesQuery.data?.nodes]);
  const remoteWorkspaceQuery = useRemoteNodeWorkspace(
    activeFederationNode?.node_id ?? null,
    screen === "workspace" && Boolean(activeFederationNode?.connected),
  );
  const activeRemoteTarget = useMemo(
    () =>
      activeFederationNode
        ? {
            nodeId: activeFederationNode.node_id,
            hostname: activeFederationNode.hostname || activeFederationNode.base_url,
            connected: activeFederationNode.connected,
          }
        : null,
    [activeFederationNode],
  );
  const remoteProjects = remoteWorkspaceQuery.data?.projects ?? EMPTY_PROJECTS;
  const remoteCliProbes = remoteWorkspaceQuery.data?.cli_probes;

  // Project registry for any machine: the active federated node reads the
  // live query data; other federated nodes fall back to their cached remote
  // workspace, so a machine switch curates against the last known registry
  // instead of an always-empty guess.
  const projectsForMachine = useCallback(
    (machineId: string): Project[] => {
      if (machineId === "local" || machineId.startsWith("host:")) return EMPTY_PROJECTS;
      if (machineId === activeFederationNode?.node_id) return remoteProjects;
      return (
        qc.getQueryData<RemoteNodeWorkspaceResponse>(["remote-node-workspace", machineId])
          ?.projects ?? EMPTY_PROJECTS
      );
    },
    [activeFederationNode?.node_id, remoteProjects, qc],
  );
  const pickForMachine = useCallback(
    (machineId: string, preferredThreadId: string | null): string | null =>
      pickThreadForMachine({
        machineId,
        threads,
        localHostname,
        preferredThreadId,
        localProjects: projects,
        remoteProjects: projectsForMachine(machineId),
        curatedProjectsOnly: true,
      }),
    [threads, localHostname, projects, projectsForMachine],
  );

  // Auto-select the selected machine's session: remembered thread when still
  // visible, otherwise its top live/managed/readable session, otherwise none.
  // A machine with an empty workspace keeps the clean empty state instead of
  // silently reopening another computer's conversation.
  useEffect(() => {
    if (activeThreadId && threads.some((t) => t.id === activeThreadId)) return;
    if (activeThreadId && pendingEnterThreadIdRef.current?.threadId === activeThreadId) return;
    const picked = pickForMachine(
      activeMachine,
      activeThreadId ?? lastThreadByMachineRef.current[activeMachine],
    );
    if (picked !== activeThreadId) {
      selectionSourceRef.current = "auto";
      activeThreadIdRef.current = picked;
      setActiveThreadId(picked);
    }
    // `treeQuery.dataUpdatedAt` matters: a settled refetch with structurally
    // shared (identical) data keeps the old `threads` identity, and the
    // self-healed pending navigation above still needs this re-pick.
  }, [activeThreadId, threads, activeMachine, pickForMachine, treeQuery.dataUpdatedAt]);

  // Reconcile after startup with a persisted machine filter, or when the
  // sidebar recovers from a vanished remote node back to "local": the open
  // session must follow the selected computer. Explicit jumps (handleEnterWorkspace
  // from graph / palette / reply dock / imports) set both ids atomically, so
  // they never fight this reconciliation.
  useEffect(() => {
    if (!activeThreadId) return;
    const current = threads.find((t) => t.id === activeThreadId);
    if (!current) return;
    if (machineIdForThread(current, localHostname) === activeMachine) return;
    const picked = pickForMachine(activeMachine, lastThreadByMachineRef.current[activeMachine]);
    selectionSourceRef.current = "auto";
    activeThreadIdRef.current = picked;
    setActiveThreadId(picked);
  }, [activeThreadId, threads, activeMachine, localHostname, pickForMachine]);

  // A cold machine switch picks the remote machine's session before its
  // curated project registry loads (empty registry keeps everything visible).
  // Once the registry arrives, an auto-picked session that is not visible in
  // that machine's curated workspace is swapped for the curated pick — or a
  // clean empty state. Explicitly opened sessions are exempt: the user asked
  // for that exact thread.
  useEffect(() => {
    if (selectionSourceRef.current !== "auto") return;
    if (!activeThreadId || pendingEnterThreadIdRef.current) return;
    if (!activeFederationNode?.node_id || activeMachine !== activeFederationNode.node_id) return;
    if (!remoteWorkspaceQuery.isSuccess) return;
    const current = threads.find((t) => t.id === activeThreadId);
    if (!current) return;
    if (machineIdForThread(current, localHostname) !== activeMachine) return;
    if (
      isVisibleInMachineWorkspace(current, {
        localHostname,
        localProjects: projects,
        remoteProjects,
        activeThreadId: null,
        curatedProjectsOnly: true,
      })
    ) {
      return;
    }
    const picked = pickForMachine(activeMachine, lastThreadByMachineRef.current[activeMachine]);
    if (picked !== activeThreadId) {
      selectionSourceRef.current = "auto";
      activeThreadIdRef.current = picked;
      setActiveThreadId(picked);
    }
  }, [
    activeThreadId,
    threads,
    activeMachine,
    localHostname,
    projects,
    remoteProjects,
    activeFederationNode?.node_id,
    remoteWorkspaceQuery.isSuccess,
    pickForMachine,
  ]);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId],
  );
  const activeIsRemote = Boolean(
    activeThread && (activeThread.remote_node_id != null || activeThread.id.startsWith("remote::")),
  );
  const micaDomainsQuery = useMicaDomains(screen === "workspace" && activeIsRemote);

  // Debounce secondary Git/PR subprocess queries when rapidly switching chats
  // with the Overview / Git panel closed so they never contend with first-frame paint.
  const overviewVisible = overviewPopoverOpen || (panelOpen && activeTab?.kind === "overview");
  const gitPaneVisible = overviewVisible || (panelOpen && activeTab?.kind === "git");
  const [deferredMetaThreadId, setDeferredMetaThreadId] = useState<string | null>(
    activeThread?.id ?? null,
  );
  useEffect(() => {
    const targetId = activeThread?.id ?? null;
    if (!targetId || gitPaneVisible || deferredMetaThreadId === null) {
      setDeferredMetaThreadId(targetId);
      return;
    }
    const timer = window.setTimeout(() => setDeferredMetaThreadId(targetId), 150);
    return () => window.clearTimeout(timer);
  }, [activeThread?.id, gitPaneVisible, deferredMetaThreadId]);

  // Workspace-only metadata: git/PR subprocess polling goes quiet on other
  // screens so graph/skills/plugins/settings never query workspace git state.
  const workspaceMetaThreadId = screen === "workspace" ? deferredMetaThreadId : null;
  const gitStatus = useThreadGitStatus(workspaceMetaThreadId);
  // One PR fetch keeps the statusbar badge alive; the recurring gh polling
  // behind it only runs while the Overview popover/panel is open or the
  // thread already carries a PR (and never when gh is missing / tab hidden).
  const prDetail = useThreadPrDetail(workspaceMetaThreadId, {
    poll: overviewVisible || Boolean(activeThread?.pr_url),
  });
  const activeThreadDetail = useThreadDetail(screen === "workspace" ? (activeThread?.id ?? null) : null);
  const pullsThreadId = screen === "workspace" ? (activeThread?.id ?? null) : null;
  const pullsQuery = useQuery({
    queryKey: ["thread-pulls", pullsThreadId],
    queryFn: () => api.listPulls(pullsThreadId!, 8),
    enabled: Boolean(pullsThreadId && overviewVisible),
    staleTime: 30_000,
    retry: false,
  });

  // Background-warm the top 3 live/recent threads once workspace-tree lands so
  // the user's first clicks open from memory with 0ms wait.
  const prewarmedRef = useRef(false);
  useEffect(() => {
    if (prewarmedRef.current || threads.length <= 1) return;
    prewarmedRef.current = true;
    const candidates = threads
      .filter((t) => t.id !== activeThreadId && !t.remote_node_id && !t.id.startsWith("remote::"))
      .slice(0, 3);
    if (candidates.length === 0) return;
    const run = () => {
      for (const candidate of candidates) {
        prefetchThreadData(qc, candidate);
      }
    };
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(run, { timeout: 800 });
      return () => w.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(run, 350);
    return () => window.clearTimeout(timer);
  }, [threads, activeThreadId, qc]);

  const handlePrefetchThread = useCallback(
    (thread: AgentThread) => {
      prefetchThreadData(qc, thread);
    },
    [qc],
  );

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

  // Desktop auto-updater: non-blocking background check 5s after mount (when
  // enabled), then a subtle dismissible badge while a non-skipped update is
  // available. All Rust-side; browser mode simply never subscribes.
  const [updateBadgeVersion, setUpdateBadgeVersion] = useState<string | null>(null);
  const dismissedUpdateRef = useRef<string | null>(null);
  const startupCheckDoneRef = useRef(false);

  useEffect(() => {
    if (startupCheckDoneRef.current) return;
    startupCheckDoneRef.current = true;
    if (!isDesktopUpdaterAvailable() || !getAutoCheckEnabled()) return;
    const timer = window.setTimeout(() => {
      void checkForUpdates();
    }, 5000);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    return subscribeUpdaterStatus((snapshot) => {
      if (snapshot.status === "available" && snapshot.availableVersion) {
        if (snapshot.availableVersion === getSkippedVersion()) {
          setUpdateBadgeVersion(null);
          return;
        }
        if (snapshot.availableVersion !== dismissedUpdateRef.current) {
          setUpdateBadgeVersion(snapshot.availableVersion);
        }
      } else if (snapshot.status !== "available") {
        setUpdateBadgeVersion(null);
      }
    });
  }, []);

  // Update badge → jump straight into Settings → 软件更新.
  const [settingsFocusTab, setSettingsFocusTab] = useState<SettingsTab | null>(null);
  const handleOpenUpdaterSettings = useCallback(() => {
    const version = updateBadgeVersion;
    setUpdateBadgeVersion(null);
    if (version) dismissedUpdateRef.current = version;
    setSettingsFocusTab("update");
    setScreen("settings");
  }, [updateBadgeVersion, setScreen]);

  const handleOpenNetworkSettings = useCallback(() => {
    setSettingsFocusTab("network");
    setScreen("settings");
  }, [setScreen]);

  const setPanelOpen = useCallback(
    (nextOpen: boolean) => {
      dispatchPanel({ type: "set_open", open: nextOpen });
    },
    [dispatchPanel],
  );

  const openNewOverviewTab = useCallback(() => {
    setScreen("workspace");
    dispatchPanel({ type: "open_new_overview" });
  }, [dispatchPanel, setScreen]);

  const openPanelToTab = useCallback(
    (kind: SidePanelTab, opts?: { replaceActiveOverview?: boolean }) => {
      setScreen("workspace");
      dispatchPanel({ type: "open_kind", kind, replaceActiveOverview: opts?.replaceActiveOverview });
    },
    [dispatchPanel, setScreen],
  );

  const closePanelTab = useCallback(
    (tabId: string) => {
      dispatchPanel({ type: "close_tab", id: tabId });
    },
    [dispatchPanel],
  );

  const handleEnterWorkspace = useCallback(
    (threadId: string) => {
      activeThreadIdRef.current = threadId;
      selectionSourceRef.current = "explicit";
      const target = threads.find((t) => t.id === threadId);
      pendingEnterThreadIdRef.current = target
        ? null
        : { threadId, setAtDataUpdatedAt: treeQuery.dataUpdatedAt };
      setActiveThreadId(threadId);
      const nextMachine = target
        ? machineIdForThread(target, localHostname)
        : (machineIdForRemoteThreadId(threadId) ?? "local");
      lastThreadByMachineRef.current[nextMachine] = threadId;
      setActiveMachine(nextMachine);
      saveMachineFilter(nextMachine);
      setScreen("workspace");
    },
    [setScreen, threads, localHostname, treeQuery.dataUpdatedAt],
  );

  // Machine switcher: follow the selected computer with its own remembered or
  // top-ranked session; machines with an empty workspace fall back to a clean
  // null selection instead of keeping another machine's chat open. Federated
  // machines curate against their cached project registry so the pick is
  // curated even before the workspace query refetches.
  const handleSelectMachine = useCallback(
    (nextMachine: string) => {
      pendingEnterThreadIdRef.current = null;
      saveMachineFilter(nextMachine);
      setActiveMachine(nextMachine);
      const currentId = activeThreadIdRef.current;
      const current = currentId ? threads.find((t) => t.id === currentId) : null;
      // Re-clicking the machine that already owns the open session keeps it:
      // an explicitly opened thread must not become reconcilable from this.
      if (current && machineIdForThread(current, localHostname) === nextMachine) return;
      selectionSourceRef.current = "auto";
      const picked = pickForMachine(nextMachine, lastThreadByMachineRef.current[nextMachine]);
      activeThreadIdRef.current = picked;
      setActiveThreadId(picked);
    },
    [threads, localHostname, pickForMachine],
  );

  const handleCheckoutPr = (dir: string, number: number) => {
    setNewWsModal({ open: true, prefillDir: dir, prNumber: number });
  };

  // One shared invalidation for every flow that creates or imports sessions:
  // the workspace tree plus — for remote targets — the machine's node list and
  // curated project registry, so a freshly used remote directory shows up in
  // Zone 2 right away instead of waiting out the 15s staleTime.
  const invalidateWorkspaceQueries = useCallback(
    async (remoteNodeId?: string | null) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["workspace-tree"] }),
        qc.invalidateQueries({ queryKey: ["discovered-projects"] }),
        qc.invalidateQueries({ queryKey: ["thread-pulls"] }),
        ...(remoteNodeId
          ? [
              qc.invalidateQueries({ queryKey: ["federation-nodes"] }),
              qc.invalidateQueries({ queryKey: ["remote-node-workspace", remoteNodeId] }),
            ]
          : []),
      ]);
    },
    [qc],
  );

  const handleRefreshWorkspace = useCallback(
    () => invalidateWorkspaceQueries(),
    [invalidateWorkspaceQueries],
  );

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
      // Forget the dismissed thread as any machine's remembered session so the
      // SSE removal cannot transiently resurrect it via lastThreadByMachine.
      for (const [machine, rememberedId] of Object.entries(lastThreadByMachineRef.current)) {
        if (rememberedId === threadId) delete lastThreadByMachineRef.current[machine];
      }
      selectionSourceRef.current = "auto";
      setActiveThreadId((prev) => (prev === threadId ? null : prev));
      dispatchPanelStore({ type: "prune_thread", threadId });
      setBtwOpenByThread((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      setMaximizedPromptDraftByThread((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      setSideQuestionsByThread((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      await qc.invalidateQueries({ queryKey: ["workspace-tree"] });
    },
    [qc],
  );

  const handleRenameThread = useCallback(
    async (threadId: string, name: string) => {
      await api.renameThread(threadId, name);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["workspace-tree"] }),
        qc.invalidateQueries({ queryKey: ["thread-detail", threadId] }),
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
        ...(activeRemoteTarget ? { remote_node_id: activeRemoteTarget.nodeId } : {}),
      });
      await invalidateWorkspaceQueries(activeRemoteTarget?.nodeId);
      handleEnterWorkspace(res.thread.id);
    },
    [activeRemoteTarget, handleEnterWorkspace, invalidateWorkspaceQueries],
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

  const handleTogglePanel = (force?: boolean) => {
    const next = typeof force === "boolean" ? force : !panelOpen;
    setPanelOpen(next);
  };

  const handleCycleActiveCallMode = async () => {
    if (!activeThread) return;
    const next = nextCallMode(activeThread.incoming_call_mode ?? "auto");
    await api.setIncomingCallMode(activeThread.id, next);
    void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
    void qc.invalidateQueries({ queryKey: ["graph"] });
  };

  const handleToggleOverviewSection = useCallback((id: OverviewSectionId) => {
    setOverviewSectionPrefs((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      saveOverviewSectionPrefs(next);
      return next;
    });
  }, []);

  const handleOpenSideQuestion = useCallback(
    (question = "") => {
      setScreen("workspace");
      setBtwOpenForThread(true);
      setPendingBtwTrigger({ id: Date.now(), question });
    },
    [setBtwOpenForThread, setScreen],
  );

  const handleStopOverviewTask = useCallback(
    async (taskId: string) => {
      if (!activeThread) return;
      await api.stopThreadTask(activeThread.id, taskId);
      void qc.invalidateQueries({ queryKey: ["thread-detail", activeThread.id] });
    },
    [activeThread, qc],
  );

  const handlePromoteSideQuestion = useCallback(
    async (question: string, answer: string) => {
      if (!activeThread) return;
      const created = await api.createThread({
        runtime: activeThread.runtime,
        workdir: activeThread.workdir,
        name: question.slice(0, 48),
        approval_mode: activeThread.approval_mode ?? "ask",
        use_worktree: false,
      });
      await api.sendPrompt(created.thread.id, {
        prompt: `继续讨论刚才的旁路问题：\n\n问题：${question}\n\n已有结论：\n${answer}`,
        delivery_mode: "queue",
      });
      await qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      handleEnterWorkspace(created.thread.id);
    },
    [activeThread, handleEnterWorkspace, qc],
  );

  const handleSendPromptToActiveAgent = async (
    promptText: string,
    opts?: { keepExpanded?: boolean },
  ) => {
    if (!activeThread || !promptText.trim()) return;
    if (activeThread.kind === "external") {
      await api.createMeshCall({ to_thread: activeThread.id, question: promptText.trim() });
    } else {
      await api.sendPrompt(activeThread.id, { prompt: promptText.trim(), delivery_mode: "queue" });
    }
    if (panelExpanded && !opts?.keepExpanded) dispatchPanel({ type: "set_expanded", expanded: false });
    void qc.invalidateQueries({ queryKey: ["thread-detail", activeThread.id] });
    void qc.invalidateQueries({ queryKey: ["thread-events", activeThread.id] });
    void qc.invalidateQueries({ queryKey: ["mesh-calls"] });
  };

  const handleSelectToolFromPalette = (tool: WorkspaceToolTab) => {
    openPanelToTab(tool);
  };

  const overviewSubagents = useMemo<OverviewSubagentItem[]>(() => {
    if (!activeThread) return [];
    const items: OverviewSubagentItem[] = [];
    const seen = new Set<string>();
    const byId = new Map(threads.map((t) => [t.id, t]));
    for (const t of threads) {
      if (t.origin !== "delegated" || t.id === activeThread.id) continue;
      seen.add(t.id);
      items.push({
        id: `delegated:${t.id}`,
        name: t.name,
        status:
          t.state === "running"
            ? "running"
            : t.state === "waiting_approval"
              ? "waiting"
              : "completed",
        subtitle: "委派",
        threadId: t.id,
      });
    }
    for (const c of allCalls) {
      if (c.from_session !== activeThread.id && c.to_session !== activeThread.id) continue;
      const isOutgoing = c.from_session === activeThread.id;
      const partnerId = isOutgoing ? c.to_session : c.from_session;
      if (seen.has(partnerId)) continue;
      seen.add(partnerId);
      const partnerThread = byId.get(partnerId);
      const partnerName =
        (isOutgoing ? c.to_name : c.from_name) || partnerThread?.name || partnerId.slice(0, 8);
      const isActiveCall =
        c.status === "pending" || c.status === "seen" || c.status === "awaiting_approval";
      items.push({
        id: `call:${c.id}`,
        name: partnerName,
        status: isActiveCall ? "running" : "completed",
        subtitle: isActiveCall ? `hop ${c.hop_count}` : undefined,
        threadId: partnerId,
      });
    }
    return items;
  }, [activeThread, allCalls, threads]);
  const overviewBackgroundTasks = activeThreadDetail.data?.background_tasks ?? [];

  const renderTabMeta = (kind: SidePanelTab) => {
    switch (kind) {
      case "overview":
        return { label: "Overview", icon: Compass };
      case "git":
        return { label: "Review", icon: GitBranch };
      case "term":
        return { label: "Terminal", icon: Terminal };
      case "files":
        return { label: "Files", icon: Folder };
      case "preview":
        return { label: previewPortLabel ? `Preview${previewPortLabel}` : "Preview", icon: Globe };
    }
  };

  const prChecksSummary = useMemo(() => {
    const pr = prDetail.data?.pr;
    if (!pr) return null;
    const passed = pr.checks.filter((c) => c.status === "pass").length;
    return { number: pr.number, passed, total: pr.checks.length };
  }, [prDetail.data]);

  const headerBranch = gitStatus.data?.branch || activeThread?.worktree_branch || activeThread?.base_branch;
  const headerProject = activeThread && (activeThread.project_name ||
    projects.find(p => p.id === activeThread.project_id)?.name || shortDirName(activeThread.workdir));
  const headerSource = activeThread
    ? sourceVariantTag(activeThread.source_variant) ??
      (activeThread.kind === "managed" || activeThread.source_variant === "conflux" ? "SDK" : null)
    : null;
  const headerPr = activeThread && (prChecksSummary?.number ?? sessionPr(activeThread));
  const [copyStatus, setCopyStatus] = useState("");
  const [headerRenaming, setHeaderRenaming] = useState(false);
  const [headerNameDraft, setHeaderNameDraft] = useState("");
  const [headerRenameError, setHeaderRenameError] = useState<string | null>(null);
  const headerRenameInputRef = useRef<HTMLInputElement | null>(null);
  const headerRenameCommittedRef = useRef(false);
  useEffect(() => {
    setHeaderRenaming(false);
    setHeaderRenameError(null);
  }, [activeThreadId]);
  useEffect(() => {
    if (!headerRenaming) return;
    headerRenameInputRef.current?.focus();
    headerRenameInputRef.current?.select();
  }, [headerRenaming]);
  const startHeaderRename = () => {
    if (!activeThread || activeIsRemote) return;
    headerRenameCommittedRef.current = false;
    setHeaderNameDraft(activeThread.name);
    setHeaderRenameError(null);
    setHeaderRenaming(true);
  };
  const commitHeaderRename = () => {
    if (headerRenameCommittedRef.current) return;
    headerRenameCommittedRef.current = true;
    setHeaderRenaming(false);
    const trimmed = headerNameDraft.trim();
    if (activeThread && trimmed && trimmed !== activeThread.name) {
      const renamedId = activeThread.id;
      handleRenameThread(renamedId, trimmed).catch((err: unknown) => {
        // A slow failure landing after the user switched threads must not
        // blame the thread now shown in the header.
        if (activeThreadIdRef.current !== renamedId) return;
        const msg = err instanceof Error ? err.message : String(err);
        setHeaderRenameError(`重命名失败：${msg || "请稍后重试"}`);
      });
    }
  };
  const cancelHeaderRename = () => {
    headerRenameCommittedRef.current = true;
    setHeaderRenaming(false);
  };
  // Rename failures next to the title are transient — same rhythm as the
  // copy-branch status; the row stays on its old name either way.
  useEffect(() => {
    if (!headerRenameError) return;
    const timer = window.setTimeout(() => setHeaderRenameError(null), 4000);
    return () => window.clearTimeout(timer);
  }, [headerRenameError]);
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

  // What the main canvas shows with no open thread: a quiet cold-start
  // skeleton while the first tree fetch runs, a crisp retry state when that
  // fetch failed, and only then the real empty-workspace CTA.
  const workspaceEmptyCanvas =
    treeInitialLoad ? (
      <div
        data-testid="workspace-cold-start-skeleton"
        role="status"
        aria-busy="true"
        aria-label="正在加载工作区"
        className="flex flex-1 flex-col items-center justify-center p-8"
      >
        <div className="w-full max-w-xs space-y-2.5">
          <span className="block h-3.5 w-2/5 animate-pulse rounded bg-tile" />
          <span className="block h-3 w-full animate-pulse rounded bg-tile" />
          <span className="block h-3 w-4/5 animate-pulse rounded bg-tile" />
          <span className="block h-3 w-3/5 animate-pulse rounded bg-tile" />
        </div>
      </div>
    ) : treeLoadFailed ? (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="text-sm font-semibold text-ink">工作区加载失败</div>
        <button
          type="button"
          data-testid="workspace-retry-btn"
          onClick={() => void treeQuery.refetch()}
          className="h-8 rounded-md bg-accent px-4 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-deep"
        >
          重试
        </button>
      </div>
    ) : (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="text-sm font-semibold text-ink">还没有打开的工作区</div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => setAddProjectOpen(true)}
            className="h-8 rounded-md bg-accent px-4 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-deep"
          >
            + 添加工作区
          </button>
          <button
            type="button"
            onClick={() => setNewWsModal({ open: true })}
            className="h-8 rounded-md border border-line-strong bg-elev px-3 text-xs text-ink transition-colors hover:bg-tile-hover"
          >
            新建会话
          </button>
          <button
            type="button"
            onClick={() => handleOpenImportSessions(null)}
            className="h-8 rounded-md border border-line-strong bg-elev px-3 text-xs text-ink-muted transition-colors hover:text-ink"
          >
            导入会话
          </button>
        </div>
      </div>
    );

  const workspaceHeaderInner = (
    <>
      <div
        data-testid="workspace-top-tabstrip"
        data-tauri-drag-region={isMacDesktop ? "" : undefined}
        className="session-header-info flex min-w-0 flex-1 items-center gap-x-3 gap-y-1"
      >
        {headerRenaming && activeThread && !activeIsRemote ? (
          <input
            ref={headerRenameInputRef}
            type="text"
            maxLength={120}
            aria-label="重命名当前会话"
            data-testid="header-rename-input"
            value={headerNameDraft}
            onChange={(e) => setHeaderNameDraft(e.target.value)}
            onBlur={commitHeaderRename}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitHeaderRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelHeaderRename();
              }
            }}
            className="cfx-titlebar-no-drag min-w-[140px] max-w-[320px] rounded-lg border border-accent bg-elev px-2 py-0.5 text-sm font-semibold text-ink focus-visible:ring-2 focus-visible:ring-ink/30"
          />
        ) : (
          <h1
            data-testid="header-thread-title"
            onDoubleClick={activeThread && !activeIsRemote ? startHeaderRename : undefined}
            className={`m-0 min-w-0 truncate text-sm font-semibold text-ink ${
              activeThread && !activeIsRemote ? "cfx-titlebar-no-drag cursor-text" : ""
            }`}
            title={
              activeThread
                ? activeIsRemote
                  ? activeThread.name
                  : `${activeThread.name}（双击重命名）`
                : undefined
            }
          >
            {activeThread ? activeThread.name : "未选择工作区"}
          </h1>
        )}
        {headerRenameError && (
          <span
            role="alert"
            data-testid="header-rename-error"
            title={headerRenameError}
            className="min-w-0 shrink-0 truncate text-2xs font-medium text-danger"
          >
            {headerRenameError}
          </span>
        )}
        {headerSource && (
          <span
            data-testid="header-source-tag"
            className="inline-flex h-5 shrink-0 items-center rounded-md border border-line/70 bg-elev/80 px-1.5 font-mono text-2xs font-medium text-ink-muted"
          >
            {headerSource}
          </span>
        )}
        {activeThread && !panelOpen && (
          <button
            type="button"
            data-testid="header-branch"
            disabled={!headerBranch}
            title={headerBranch ? "复制分支名 · " + headerBranch : activeThread.workdir}
            onClick={() => void copyBranch()}
            className="cfx-titlebar-no-drag session-branch ml-auto inline-flex min-w-0 max-w-[38%] items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-ink-muted enabled:hover:bg-tile-hover"
          >
            <GitBranch className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{headerProject}{headerBranch && " / " + headerBranch}</span>
            {headerBranch && (copyStatus === "已复制" ? <Check size={13} /> : <Copy size={13} />)}
            <span role="status" className="shrink-0">{copyStatus}</span>
          </button>
        )}
        {headerPr && !activeIsRemote && !panelOpen && (
          <button
            type="button"
            data-testid="header-open-pr"
            title={`PR #${headerPr} · 打开 Git & PR 面板`}
            className="cfx-titlebar-no-drag session-pr inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-success hover:bg-tile-hover"
            onClick={() => openPanelToTab("git")}
          >
            <GitPullRequest size={14} />
            <span>PR</span>
          </button>
        )}
      </div>

      {/* Right Controls: Tool approvals + Incoming Call Mode (when mesh/calls active) + Single Split Toggle */}
      <div className="cfx-titlebar-no-drag flex shrink-0 items-center gap-2">
        {pendingToolApprovals.length > 0 && (
          <button
            type="button"
            data-testid="topbar-tool-approvals-btn"
            onClick={() => setScreen("plugins")}
            title="工具系统待审批（跳转到插件管理台的工具系统页签）"
            className="inline-flex h-7 shrink-0 animate-pulse items-center gap-1.5 rounded-full border border-warning/40 bg-warning-soft px-2.5 text-2xs font-semibold text-warning hover:bg-warning-soft/80"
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
            {showCallModeBtn && (
              <button
                type="button"
                data-testid="topbar-call-mode-btn"
                title="切换来电策略"
                onClick={() => void handleCycleActiveCallMode()}
                className={`inline-flex h-7 items-center rounded-full border px-2.5 text-2xs font-medium transition-colors ${incomingModeClass(
                  activeThread.incoming_call_mode ?? "auto",
                )}`}
              >
                {incomingModeLabel(activeThread.incoming_call_mode ?? "auto", true)}
              </button>
            )}

            {!panelOpen && (
              <button
                type="button"
                data-testid="overview-popover-btn"
                aria-expanded={overviewPopoverOpen}
                title={`切换概览面板 (${isMacDesktop ? "⌘⌥O" : "Ctrl+Alt+O"})`}
                onClick={() => setOverviewPopoverOpen((v) => !v)}
                className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-2xs transition-colors ${
                  overviewPopoverOpen
                    ? "border-line-strong bg-elev font-semibold text-ink shadow-card"
                    : "border-transparent bg-elev/70 text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <Compass className="h-3.5 w-3.5" />
                <span>概览</span>
              </button>
            )}

            <button
              type="button"
              data-testid="split-toggle-btn"
              aria-pressed={panelOpen}
              aria-label={panelOpen ? "收起右侧面板" : "展开右侧分屏面板"}
              title={
                panelOpen
                  ? `收起右侧面板 (${isMacDesktop ? "⌘⇧B" : "Ctrl+Shift+B"})`
                  : `展开右侧分屏面板 (${isMacDesktop ? "⌘⇧B" : "Ctrl+Shift+B"})`
              }
              onClick={() => handleTogglePanel()}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-full border text-2xs transition-colors ${
                panelOpen
                  ? "border-line-strong bg-elev font-semibold text-ink shadow-card"
                  : "border-transparent bg-elev/70 text-ink-muted hover:bg-tile-hover hover:text-ink"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </>
  );

  return (
    <div
      data-mac-titlebar={isMacDesktop ? "true" : undefined}
      className="cfx-skin-shell relative flex h-screen w-screen flex-col overflow-hidden bg-rail text-ink"
    >
      <WorkspaceBackdrop config={appearanceConfig} />
      {isMacDesktop && (
        <div className="relative z-10">
          <MacOsTitlebar activeTitle={activeThread?.name}>
            {screen === "workspace" ? workspaceHeaderInner : undefined}
          </MacOsTitlebar>
        </div>
      )}
      <div className="relative z-10 flex min-h-0 flex-1 overflow-hidden">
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
          isLoading={treeInitialLoad}
          loadFailed={treeLoadFailed}
          onRetryLoad={() => void treeQuery.refetch()}
          curatedProjectsOnly
          cliProbes={cliProbes}
          activeMachine={activeMachine}
          onSelectMachine={handleSelectMachine}
          remoteProjects={remoteProjects}
          remoteCliProbes={remoteCliProbes}
          onSelectThread={handleEnterWorkspace}
          onOpenNewWorkspace={handleOpenNewWorkspace}
          onOpenAddProject={handleOpenAddProject}
          onRemoveProject={handleRemoveProject}
          onOpenImportSessions={handleOpenImportSessions}
          onDismissThread={handleDismissThread}
          onRenameThread={handleRenameThread}
          onPrefetchThread={handlePrefetchThread}
          onQuickCreateSession={handleQuickCreateSession}
          onOpenNetworkSettings={handleOpenNetworkSettings}
        />

        {/* Mobile slide-over backdrop scrim so narrow viewports never leave the sidebar stuck over chat */}
        {!workspaceSidebarCollapsed && (
          <button
            type="button"
            aria-label="关闭工作区侧边栏"
            data-testid="mobile-sidebar-scrim"
            onClick={() => setSidebarCollapsed(true)}
            className="fixed inset-0 left-12 z-40 bg-scrim/45 backdrop-blur-[1px] md:hidden"
          />
        )}

        {/* 3. Main Area (keyed transition on screen switches; skips initial mount) */}
        <main className="cfx-skin-main flex min-w-0 flex-1 flex-col overflow-hidden bg-surface">
          <div
            key={screen}
            className={`flex min-h-0 flex-1 flex-col overflow-hidden ${
              hasSwitchedScreenRef.current ? "cfx-screen-enter" : ""
            }`}
          >
          {/* SCREEN A: WORKSPACE (SINGLE TOP HEADER + AGY-STYLE TOGGLE OVERVIEW PANEL) */}
          {screen === "workspace" && (
            <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {!isMacDesktop && (
                <header className="cfx-skin-header flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-surface/95 px-4 py-1.5 backdrop-blur-md">
                  {workspaceHeaderInner}
                </header>
              )}

              {/* Workspace Split Container */}
              {!activeThread ? (
                workspaceEmptyCanvas
              ) : (
                <div ref={splitContainerRef} className="flex min-h-0 flex-1 overflow-hidden">
                  {/* LEFT PANE: Primary Chat Canvas */}
                  <div
                    data-testid="workspace-chat-pane"
                    className={`flex min-w-0 flex-1 flex-col overflow-hidden bg-surface ${
                      panelOpen && panelExpanded ? "hidden" : ""
                    }`}
                  >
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
                      onAskSideQuestion={handleOpenSideQuestion}
                      composerTopSlot={
                        <ComposerBtwCard
                          key={activeThread.id}
                          open={btwOpen}
                          thread={activeThread}
                          entries={sideQuestionsByThread[activeThread.id] ?? []}
                          onEntriesChange={(updater) =>
                            setSideQuestionsByThread((prev) => ({
                              ...prev,
                              [activeThread.id]: updater(prev[activeThread.id] ?? []),
                            }))
                          }
                          pendingTrigger={pendingBtwTrigger}
                          onConsumeTrigger={() => setPendingBtwTrigger(null)}
                          onPromoteToThread={handlePromoteSideQuestion}
                          onClose={() => setBtwOpenForThread(false)}
                        />
                      }
                      forkModalOpen={forkModalOpen}
                      onSetForkModalOpen={setForkModalOpen}
                      hidden={panelOpen && panelExpanded}
                    />
                  </div>

                  {/* DOCKED RIGHT OVERVIEW DRAWER (squeezes chat pane to the left instead of occluding it) */}
                  {!panelOpen && (
                    <div
                      data-testid="workspace-overview-drawer"
                      data-open={overviewPopoverOpen ? "true" : "false"}
                      className="cfx-overview-drawer flex shrink-0 flex-col bg-paper"
                    >
                      {overviewPopoverOpen && (
                        <WorkspaceOverviewPopover
                          open={overviewPopoverOpen}
                          onClose={() => setOverviewPopoverOpen(false)}
                          onOpenFullPanel={() => openPanelToTab("overview")}
                          thread={activeThread}
                          branch={headerBranch}
                          ahead={gitStatus.data?.ahead}
                          behind={gitStatus.data?.behind}
                          isGitRepo={gitStatus.data?.is_git_repo}
                          gitFiles={gitStatus.data?.files ?? []}
                          totalAdditions={gitStatus.data?.total_additions}
                          totalDeletions={gitStatus.data?.total_deletions}
                          pr={prDetail.data?.pr}
                          pulls={pullsQuery.data?.pulls}
                          subagents={overviewSubagents}
                          backgroundTasks={overviewBackgroundTasks}
                          previewPortLabel={previewPortLabel}
                          sectionPrefs={overviewSectionPrefs}
                          onToggleSection={handleToggleOverviewSection}
                          onSelectTool={(tool) => openPanelToTab(tool)}
                          onStopTask={activeThread.kind === "managed" ? handleStopOverviewTask : undefined}
                          onSelectThread={handleEnterWorkspace}
                          onOpenGraph={() => {
                            setOverviewPopoverOpen(false);
                            setScreen("graph");
                          }}
                        />
                      )}
                    </div>
                  )}

                  {/* DRAGGABLE RESIZE HANDLE */}
                  {panelOpen && !panelExpanded && (
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="拖拽调整面板比例，双击恢复 50/50"
                      title="拖拽调整面板比例（双击恢复 50/50）"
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

                  {/* RIGHT TOGGLE OVERVIEW & TOOLS PANEL */}
                  <div
                    ref={splitRightRef}
                    data-testid="workspace-split-right"
                    data-open={panelOpen ? "true" : "false"}
                    data-expanded={panelOpen && panelExpanded ? "true" : "false"}
                    style={{ ["--split-w" as string]: `${splitPct}%` }}
                    className={`cfx-split-right flex shrink-0 flex-col bg-paper ${
                      isResizingSplit ? "is-resizing" : ""
                    }`}
                  >
                    <div className="cfx-split-right-inner relative flex min-h-0 flex-1 flex-col">
                    {/* Browser-style dynamic tab bar: only open tabs + `+` to open a new Overview tab */}
                    <div
                      data-testid="panel-dynamic-tabbar"
                      className="flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-line bg-rail px-2"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                        {openTabs.map((tab, idx) => {
                          const meta = renderTabMeta(tab.kind);
                          const Icon = meta.icon;
                          const isActive = activeTab?.id === tab.id;
                          const isFirstOfKind = openTabs.findIndex((t) => t.kind === tab.kind) === idx;
                          return (
                            <div
                              key={tab.id}
                              data-testid={isFirstOfKind ? `split-tab-${tab.kind}` : `split-tab-${tab.id}`}
                              data-active={isActive ? "true" : "false"}
                              role="tab"
                              aria-selected={isActive}
                              onClick={() => dispatchPanel({ type: "select_tab", id: tab.id })}
                              className={`group inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-2xs transition-colors ${
                                isActive
                                  ? "bg-elev font-medium text-ink shadow-card"
                                  : "text-ink-faint hover:bg-tile-hover hover:text-ink"
                              }`}
                            >
                              <Icon className="h-3.5 w-3.5 shrink-0 opacity-80" />
                              <span>{meta.label}</span>
                                <button
                                  type="button"
                                  data-testid={`panel-tab-close-${tab.id}`}
                                  aria-label={`关闭 ${meta.label}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    closePanelTab(tab.id);
                                  }}
                                  className="ml-0.5 inline-flex h-6 w-6 items-center justify-center rounded text-ink-faint opacity-60 transition-opacity hover:bg-tile-active hover:text-ink group-hover:opacity-100"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                            </div>
                          );
                        })}
                        <button
                          type="button"
                          data-testid="panel-new-tab-btn"
                          title="新建概览标签页"
                          aria-label="新建概览标签页"
                          onClick={openNewOverviewTab}
                          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5 border-l border-line/60 pl-1">
                        <button
                          type="button"
                          data-testid="panel-expand-btn"
                          aria-label={panelExpanded ? "恢复并排分屏" : "全屏展开面板"}
                          aria-pressed={panelExpanded}
                          title={
                            panelExpanded
                              ? `恢复并排分屏 (${isMacDesktop ? "⌘⇧M" : "Ctrl+Shift+M"})`
                              : `全屏展开面板 (${isMacDesktop ? "⌘⇧M" : "Ctrl+Shift+M"})`
                          }
                          onClick={() => dispatchPanel({ type: "toggle_expanded" })}
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
                        >
                          {panelExpanded ? (
                            <Minimize2 className="h-3.5 w-3.5" />
                          ) : (
                            <Maximize2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          data-testid="panel-close-btn"
                          aria-label="收起面板"
                          title={`收起面板 (${isMacDesktop ? "⌘⇧B" : "Ctrl+Shift+B"})`}
                          onClick={() => handleTogglePanel(false)}
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {panelOpen && activeTab?.kind === "overview" && (
                      <WorkspaceOverviewPane
                        key={activeThread.id}
                        thread={activeThread}
                        branch={headerBranch}
                        ahead={gitStatus.data?.ahead}
                        behind={gitStatus.data?.behind}
                        isGitRepo={gitStatus.data?.is_git_repo}
                        gitFiles={gitStatus.data?.files ?? []}
                        totalAdditions={gitStatus.data?.total_additions}
                        totalDeletions={gitStatus.data?.total_deletions}
                        pr={prDetail.data?.pr}
                        pulls={pullsQuery.data?.pulls}
                        subagents={overviewSubagents}
                        backgroundTasks={overviewBackgroundTasks}
                        previewPortLabel={previewPortLabel}
                        sectionPrefs={overviewSectionPrefs}
                        onToggleSection={handleToggleOverviewSection}
                        onSelectTool={(tool) => openPanelToTab(tool, { replaceActiveOverview: true })}
                        onStopTask={activeThread.kind === "managed" ? handleStopOverviewTask : undefined}
                        onSelectThread={handleEnterWorkspace}
                        onOpenGraph={() => setScreen("graph")}
                      />
                    )}

                    {panelOpen && activeTab && activeTab.kind !== "overview" && (
                      <WorkspaceToolPane
                        key={`${activeThread.id}-${activeTab.id}`}
                        thread={activeThread}
                        onCheckoutPr={handleCheckoutPr}
                        onOpenThread={handleEnterWorkspace}
                        tool={activeTab.kind}
                        layout={panelExpanded ? "full" : "split"}
                        micaDomains={micaDomainsQuery.data?.domains}
                        onSendPromptToAgent={handleSendPromptToActiveAgent}
                      />
                    )}

                    {/* AGY-style floating composer & status pill when the side panel is maximized */}
                    {panelOpen && panelExpanded && (
                      <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
                        <form
                          data-testid="maximized-composer-pill"
                          onSubmit={(e) => {
                            e.preventDefault();
                            const text = maximizedPromptDraft.trim();
                            if (!text || maximizedPromptBusy) return;
                            setMaximizedPromptDraft("");
                            setMaximizedPromptBusy(true);
                            void handleSendPromptToActiveAgent(text, { keepExpanded: true }).finally(
                              () => setMaximizedPromptBusy(false),
                            );
                          }}
                          className="cfx-glass-overlay pointer-events-auto flex w-full max-w-[540px] items-center gap-2 rounded-full border border-line-strong/80 px-3 py-1.5 shadow-raised"
                        >
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              (activeThread.pending_approvals ?? 0) > 0 ||
                              activeThread.state === "waiting_approval"
                                ? "bg-warning"
                                : activeThread.state === "running"
                                  ? "bg-success animate-pulse"
                                  : activeThread.live
                                    ? "bg-success"
                                    : "bg-ink-faint/60"
                            }`}
                            aria-hidden="true"
                          />
                          <span className="shrink-0 text-2xs font-medium text-ink-muted">
                            {(activeThread.pending_approvals ?? 0) > 0 ||
                            activeThread.state === "waiting_approval"
                              ? "待审批"
                              : activeThread.state === "running"
                                ? "运行中"
                                : "就绪"}
                          </span>
                          <input
                            type="text"
                            data-testid="maximized-composer-input"
                            aria-label="在全屏面板中继续发送消息"
                            placeholder={`给 ${activeThread.name} 发消息…`}
                            value={maximizedPromptDraft}
                            disabled={maximizedPromptBusy}
                            onChange={(e) => setMaximizedPromptDraft(e.target.value)}
                            className="h-7 min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
                          />
                          <button
                            type="submit"
                            data-testid="maximized-composer-send-btn"
                            disabled={maximizedPromptBusy || !maximizedPromptDraft.trim()}
                            aria-label="发送消息"
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-40"
                          >
                            <Send className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            data-testid="maximized-restore-chat-btn"
                            title="恢复并排对话视图"
                            onClick={() => dispatchPanel({ type: "set_expanded", expanded: false })}
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-elev/80 px-2.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                          >
                            <Minimize2 className="h-3 w-3" />
                            <span>对话</span>
                          </button>
                        </form>
                      </div>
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
                focusTab={settingsFocusTab}
                onFocusTabConsumed={() => setSettingsFocusTab(null)}
              />
            </Suspense>
          )}
          </div>
        </main>
      </div>

      {/* Non-intrusive update badge: appears only when a non-skipped desktop
          update is available; click opens Settings → 软件更新. */}
      {updateBadgeVersion && (
        <div
          data-testid="updater-badge"
          data-version={updateBadgeVersion}
          className="cfx-glass absolute bottom-9 right-4 z-40 flex items-center overflow-hidden rounded-full border border-accent/40 shadow-raised"
        >
          <button
            type="button"
            onClick={handleOpenUpdaterSettings}
            className="inline-flex h-7 items-center gap-1.5 px-3 text-2xs font-medium text-accent transition-colors hover:bg-accent-soft"
          >
            <Download className="h-3 w-3" />
            <span>新版本 v{updateBadgeVersion} 可用</span>
          </button>
          <button
            type="button"
            aria-label="忽略此次更新提醒"
            data-testid="updater-badge-dismiss"
            onClick={() => {
              dismissedUpdateRef.current = updateBadgeVersion;
              setUpdateBadgeVersion(null);
            }}
            className="inline-flex h-7 w-6 items-center justify-center text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* 4. Bottom 24px Status Bar — isolated per screen: workspace git/context/
          quota facts never leak into graph, skills, plugins or settings. */}
      <ScreenStatusBar
        screen={screen}
        activeThread={activeThread}
        branch={
          gitStatus.data?.branch || activeThread?.worktree_branch || activeThread?.base_branch || null
        }
        diffAdded={diffTotals.add}
        diffDeleted={diffTotals.del}
        prChecks={prChecksSummary}
        graph={
          graphQuery.data?.nodes && graphQuery.data?.edges
            ? { nodes: graphQuery.data.nodes.length, edges: graphQuery.data.edges.length }
            : null
        }
        activeCallCount={activeCalls.length}
        network={network ?? null}
        cliProbes={cliProbes}
        pluginCounts={
          pluginsQuery.data?.plugins
            ? {
                enabled: pluginsQuery.data.plugins.filter((p) => p.enabled).length,
                total: pluginsQuery.data.plugins.length,
              }
            : null
        }
      />

      {/* Modals (lazy-loaded on first open so they never bloat initial startup) */}
      <Suspense fallback={null}>
        {newWsModal.open && (
          <NewWorkspaceModal
            open={newWsModal.open}
            onClose={() => setNewWsModal({ open: false })}
            projects={activeRemoteTarget ? remoteProjects : projects}
            defaultDir={newWsModal.prefillDir}
            defaultPrNumber={newWsModal.prNumber}
            threads={threads}
            cliProbes={activeRemoteTarget ? (remoteCliProbes ?? []) : cliProbes}
            remoteTarget={activeRemoteTarget}
            onCreated={(thread) => {
              void invalidateWorkspaceQueries(activeRemoteTarget?.nodeId);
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
            onOpenImportSessions={() => {
              setAddProjectOpen(false);
              handleOpenImportSessions(null);
            }}
          />
        )}

        {/* Keep the lazy dialog mounted after first use so closing it preserves active imports. */}
        {importModal && (
          <ImportSessionsModal
            open={importModal.open}
            initialDir={importModal.initialDir}
            projects={activeRemoteTarget ? remoteProjects : projects}
            cliProbes={activeRemoteTarget ? (remoteCliProbes ?? []) : cliProbes}
            remoteTarget={activeRemoteTarget}
            onClose={() => setImportModal({ ...importModal, open: false })}
            onImported={(threadId) => {
              void invalidateWorkspaceQueries(activeRemoteTarget?.nodeId);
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
            isSplit={panelOpen}
            sidebarCollapsed={sidebarCollapsed}
            onSelectThread={handleEnterWorkspace}
            onSelectTool={handleSelectToolFromPalette}
            onOpenSideQuestion={() => handleOpenSideQuestion()}
            onSelectScreen={setScreen}
            onOpenNewWorkspace={() => setNewWsModal({ open: true })}
            onOpenConnect={() => setConnectOpen(true)}
            onToggleSplit={() => handleTogglePanel()}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onToggleTheme={handleToggleTheme}
            onResetThemeSafeMode={handleResetThemeSafeMode}
          />
        )}
      </Suspense>
    </div>
  );
}
