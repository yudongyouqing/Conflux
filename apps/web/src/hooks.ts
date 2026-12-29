import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  AgentThread,
  GitReviewScope,
  MicaScreenFrame,
  ThreadEvent,
  ToolApprovalDecision,
  ToolPolicyUpdateRequest,
} from "@conflux/shared";
import { api, THREAD_EVENTS_PAGE_SIZE } from "./api";
import { useLiveEventsConnected } from "./use-live-events";

// Warm React Query caches for a thread before the user finishes clicking it
export function prefetchThreadData(qc: QueryClient, thread: AgentThread): void {
  void qc.prefetchQuery({
    queryKey: ["thread-detail", thread.id],
    queryFn: () => api.getThreadDetail(thread.id),
    staleTime: 30_000,
  });
  if (thread.kind === "external" && thread.transcript_available) {
    void qc.prefetchQuery({
      queryKey: ["thread-transcript", thread.id],
      queryFn: () => api.getThreadTranscript(thread.id),
      staleTime: Infinity,
    });
  } else {
    void qc.prefetchQuery({
      queryKey: ["thread-events", thread.id],
      queryFn: () => fetchThreadEvents(qc, thread.id),
      staleTime: 15_000,
    });
  }
}

const MAX_CACHED_THREAD_EVENTS = 1000;
const MAX_THREAD_EVENTS_PAGES_PER_FETCH = 4;

// Monotonic incremental merge for thread event pages: appends only events the
export function mergeThreadEventsPage(current: ThreadEvent[], incoming: ThreadEvent[]): ThreadEvent[] {
  if (incoming.length === 0) return current;
  const seen = new Set(current.map((e) => e.seq));
  const merged = current.slice();
  for (const ev of incoming) {
    if (!ev || typeof ev.seq !== "number") continue;
    if (seen.has(ev.seq)) continue;
    seen.add(ev.seq);
    merged.push(ev);
  }
  merged.sort((a, b) => a.seq - b.seq);
  return merged.length > MAX_CACHED_THREAD_EVENTS ? merged.slice(-MAX_CACHED_THREAD_EVENTS) : merged;
}

// Incremental `thread-events` query function: when the cache already holds a
export async function fetchThreadEvents(
  qc: QueryClient,
  threadId: string,
): Promise<{ events: ThreadEvent[] } | null> {
  const cached = qc.getQueryData<{ events: ThreadEvent[] }>(["thread-events", threadId]);
  let events = cached && Array.isArray(cached.events) ? cached.events : [];
  let after = events.length > 0 ? Math.max(...events.map((e) => e.seq)) : 0;
  let merged = false;
  for (let page = 0; page < MAX_THREAD_EVENTS_PAGES_PER_FETCH; page++) {
    const resp = await api.listThreadEvents(threadId, after);
    if (!resp || !Array.isArray(resp.events)) {
      return merged ? { events } : resp;
    }
    if (resp.events.length === 0) break;
    events = mergeThreadEventsPage(events, resp.events);
    merged = true;
    const newest = Math.max(...resp.events.map((e) => e.seq));
    if (newest <= after) break;
    after = newest;
    if (resp.events.length < THREAD_EVENTS_PAGE_SIZE) break;
  }
  return { events };
}

// Use slow safety-net polling while `/live/events` SSE is connected (updates
function useAdaptiveRefetchInterval(sseConnectedMs: number, fallbackMs: number): number {
  const connected = useLiveEventsConnected();
  return connected ? sseConnectedMs : fallbackMs;
}

export function useWorkspaceTree() {
  const refetchInterval = useAdaptiveRefetchInterval(60_000, 12_000);
  return useQuery({
    queryKey: ["workspace-tree"],
    queryFn: api.getWorkspaceTree,
    staleTime: 5_000,
    refetchInterval,
  });
}

export function useDiscoveredProjects(enabled = true) {
  return useQuery({
    queryKey: ["discovered-projects"],
    queryFn: api.listDiscoveredProjects,
    enabled,
    staleTime: 15_000,
  });
}

export function useNetworkInfo() {
  return useQuery({
    queryKey: ["system-network"],
    // Zero-arg wrapper: react-query would otherwise pass its QueryFunctionContext
    // into the optional `refresh` parameter.
    queryFn: () => api.getNetworkInfo(),
    staleTime: 60_000,
  });
}

export function useDaemonStatus(enabled = true) {
  return useQuery({
    queryKey: ["system-daemon-status"],
    queryFn: () => api.getDaemonStatus(),
    enabled,
    staleTime: 30_000,
  });
}

export function useTransportStatus(enabled = true) {
  return useQuery({
    queryKey: ["system-transport-status"],
    queryFn: () => api.getTransportStatus(),
    enabled,
    staleTime: 15_000,
    retry: false,
    refetchInterval: (query) => {
      const state = query.state.data?.relay?.state;
      return state === "connecting" || state === "reconnecting" ? 1500 : false;
    },
  });
}

export function useMeshCalls(status: "active" | "history" | "all" = "all", enabled = true) {
  const refetchInterval = useAdaptiveRefetchInterval(30_000, 5_000);
  return useQuery({
    queryKey: ["mesh-calls", status],
    queryFn: () => api.listMeshCalls(status, 120),
    enabled,
    refetchInterval,
  });
}

export function useThreadDetail(threadId: string | null) {
  const refetchInterval = useAdaptiveRefetchInterval(45_000, 8_000);
  return useQuery({
    queryKey: ["thread-detail", threadId],
    queryFn: () => api.getThreadDetail(threadId!),
    enabled: Boolean(threadId),
    staleTime: 30_000,
    refetchInterval,
  });
}

export function useThreadEvents(threadId: string | null) {
  const qc = useQueryClient();
  const refetchInterval = useAdaptiveRefetchInterval(20_000, 4_000);
  return useQuery({
    queryKey: ["thread-events", threadId],
    queryFn: () => fetchThreadEvents(qc, threadId!),
    enabled: Boolean(threadId),
    staleTime: 15_000,
    refetchInterval,
  });
}

export function useThreadGitStatus(
  threadId: string | null,
  scope: GitReviewScope = "uncommitted",
) {
  const refetchInterval = useAdaptiveRefetchInterval(30_000, 10_000);
  const queryKey =
    scope === "uncommitted"
      ? ["thread-git-status", threadId]
      : ["thread-git-status", threadId, scope];
  return useQuery({
    queryKey,
    queryFn: () => api.getGitStatus(threadId!, scope),
    enabled: Boolean(threadId),
    staleTime: 30_000,
    refetchInterval,
  });
}

export function useThreadGitDiff(
  threadId: string | null,
  filePath: string | null,
  scope: GitReviewScope = "uncommitted",
) {
  const queryKey =
    scope === "uncommitted"
      ? ["thread-git-diff", threadId, filePath]
      : ["thread-git-diff", threadId, filePath, scope];
  return useQuery({
    queryKey,
    queryFn: () => api.getGitDiff(threadId!, filePath, scope),
    enabled: Boolean(threadId),
  });
}

// Poll decision for PR detail queries: no polling without live interest
export function prDetailRefetchInterval(
  data: { gh_available?: boolean } | undefined,
  docHidden: boolean,
  poll = true,
): number | false {
  if (!poll) return false;
  if (data?.gh_available === false) return false;
  if (docHidden) return false;
  return 60_000;
}

// PR detail (checks, comments, state) for the active thread. One fetch keeps
export function useThreadPrDetail(
  threadId: string | null,
  opts: { enabled?: boolean; poll?: boolean } = {},
) {
  const enabled = opts.enabled ?? true;
  const poll = opts.poll ?? true;
  return useQuery({
    queryKey: ["thread-pr-detail", threadId],
    queryFn: () => api.getPrDetail(threadId!),
    enabled: Boolean(threadId) && enabled,
    staleTime: 60_000,
    refetchInterval: (query) =>
      prDetailRefetchInterval(
        query.state.data,
        typeof document !== "undefined" && document.hidden,
        poll,
      ),
  });
}

export function useWorkspaceFiles(threadId: string | null, subPath: string) {
  return useQuery({
    queryKey: ["workspace-files", threadId, subPath],
    queryFn: () => api.listWorkspaceFiles(threadId!, subPath),
    enabled: Boolean(threadId),
  });
}

export function useWorkspaceFileContent(threadId: string | null, filePath: string | null) {
  return useQuery({
    queryKey: ["workspace-file-content", threadId, filePath],
    queryFn: () => api.readWorkspaceFile(threadId!, filePath!),
    enabled: Boolean(threadId && filePath),
  });
}

export function useDetectPreview(threadId: string | null) {
  return useQuery({
    queryKey: ["workspace-preview-detect", threadId],
    queryFn: () => api.detectPreviewUrls(threadId!),
    enabled: Boolean(threadId),
    refetchInterval: 20_000,
  });
}

export function useMicaStatus(enabled = true) {
  const refetchInterval = useAdaptiveRefetchInterval(45_000, 15_000);
  return useQuery({
    queryKey: ["mica-status"],
    queryFn: api.getMicaStatus,
    enabled,
    staleTime: 10_000,
    refetchInterval,
    retry: false,
  });
}

export function useMicaDomains(enabled = true) {
  const refetchInterval = useAdaptiveRefetchInterval(60_000, 20_000);
  return useQuery({
    queryKey: ["mica-domains"],
    queryFn: api.listMicaDomains,
    enabled,
    staleTime: 15_000,
    refetchInterval,
    retry: false,
  });
}

const MAX_LIVE_SCREEN_CHARS = 256 * 1024;

// Pure frame reducer for `mica-mux` v2 screen frames:
export function applyMicaScreenFrame(prevText: string, frame: MicaScreenFrame): string {
  if (frame.mode === "full") {
    return frame.text.length > MAX_LIVE_SCREEN_CHARS
      ? frame.text.slice(frame.text.length - MAX_LIVE_SCREEN_CHARS)
      : frame.text;
  }
  const base = prevText.replace(/\n+$/, "");
  const addition = frame.text.replace(/^\n+/, "");
  const combined = base ? `${base}\n${addition}` : addition;
  return combined.length > MAX_LIVE_SCREEN_CHARS
    ? combined.slice(combined.length - MAX_LIVE_SCREEN_CHARS)
    : combined;
}

interface MicaLiveScreenState {
  paneId: number | null;
  text: string;
  cols: number | null;
  rows: number | null;
  truncated: boolean;
  screenRev: number;
  streaming: boolean;
  connected: boolean;
}

const INITIAL_LIVE_SCREEN: MicaLiveScreenState = {
  paneId: null,
  text: "",
  cols: null,
  rows: null,
  truncated: false,
  screenRev: 0,
  streaming: false,
  connected: false,
};

// Visibility-scoped SSE hook for live plain-text Mica screen streaming.
export function useMicaScreenStream(
  threadId: string | null,
  paneId: number | null,
  active: boolean,
  transport?: "mux_v2" | "cli_v1",
): MicaLiveScreenState {
  const [state, setState] = useState<MicaLiveScreenState>(INITIAL_LIVE_SCREEN);
  const [docVisible, setDocVisible] = useState<boolean>(() =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden",
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setDocVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const shouldStream =
    active &&
    docVisible &&
    Boolean(threadId) &&
    paneId != null &&
    transport === "mux_v2" &&
    typeof EventSource !== "undefined";

  useEffect(() => {
    if (!shouldStream || !threadId || paneId == null) {
      setState((prev) =>
        prev.streaming || prev.connected || prev.paneId !== paneId
          ? {
              ...(prev.paneId === paneId ? prev : INITIAL_LIVE_SCREEN),
              paneId,
              streaming: false,
              connected: false,
            }
          : prev,
      );
      return;
    }

    let closed = false;
    const url = api.micaScreenStreamUrl(threadId, { throttle_ms: 250, scrollback_lines: 200 });
    const es = new EventSource(url);

    setState((prev) => ({
      ...(prev.paneId === paneId ? prev : INITIAL_LIVE_SCREEN),
      paneId,
      streaming: false,
      connected: true,
    }));

    const onFrame = (ev: MessageEvent<string>) => {
      if (closed) return;
      let frame: MicaScreenFrame;
      try {
        frame = JSON.parse(ev.data) as MicaScreenFrame;
      } catch {
        return;
      }
      if (frame.pane_id !== paneId || typeof frame.text !== "string") return;
      setState((prev) => ({
        paneId,
        text: applyMicaScreenFrame(prev.paneId === paneId ? prev.text : "", frame),
        cols: frame.cols,
        rows: frame.rows,
        truncated: frame.truncated,
        screenRev: frame.screen_rev,
        streaming: true,
        connected: true,
      }));
    };

    const onError = () => {
      if (closed) return;
      setState((prev) => (prev.streaming ? { ...prev, streaming: false } : prev));
    };

    es.addEventListener("screen_frame", onFrame as EventListener);
    es.onerror = onError;

    return () => {
      closed = true;
      es.removeEventListener("screen_frame", onFrame as EventListener);
      es.close();
    };
  }, [shouldStream, threadId, paneId]);

  return state;
}

export function useMicaSnapshot(threadId: string | null, active: boolean) {
  return useQuery({
    queryKey: ["mica-snapshot", threadId],
    queryFn: () => api.readMicaSnapshot(threadId!, { scrollback: true, lines: 200 }),
    enabled: Boolean(threadId) && active,
    refetchInterval: 4_000,
  });
}

export function useContextEntries(opts: { project_id?: number; room_id?: number }) {
  return useQuery({
    queryKey: ["context", opts.project_id ?? null, opts.room_id ?? null],
    queryFn: () => api.queryContext(opts),
    enabled: opts.project_id !== undefined || opts.room_id !== undefined,
  });
}

export function useGraph(enabled = true) {
  const refetchInterval = useAdaptiveRefetchInterval(45_000, 6_000);
  return useQuery({
    queryKey: ["graph"],
    queryFn: api.getGraph,
    enabled,
    refetchInterval,
  });
}

export function useSettings() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: api.getSettings,
    staleTime: 30_000,
  });
}

export function useThreadTranscript(threadId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["thread-transcript", threadId],
    queryFn: () => api.getThreadTranscript(threadId!),
    enabled: Boolean(threadId) && enabled,
    refetchInterval: false,
    staleTime: Infinity,
  });
}

export function useTakeoverSettings() {
  return useQuery({
    queryKey: ["takeover-settings"],
    queryFn: api.getTakeoverSettings,
    staleTime: 30_000,
  });
}

export function useFederationNodes(enabled = true) {
  const refetchInterval = useAdaptiveRefetchInterval(45_000, 8_000);
  return useQuery({
    queryKey: ["federation-nodes"],
    queryFn: api.getFederationNodes,
    enabled,
    staleTime: 15_000,
    refetchInterval,
  });
}

export function useRemoteNodeWorkspace(nodeId: string | null, enabled = true) {
  return useQuery({
    queryKey: ["remote-node-workspace", nodeId],
    queryFn: () => api.getRemoteNodeWorkspace(nodeId!),
    enabled: Boolean(nodeId) && enabled,
    staleTime: 15_000,
    retry: false,
  });
}

export function useSkillsInventory(enabled = true) {
  return useQuery({
    queryKey: ["skills-inventory"],
    queryFn: api.listSkills,
    enabled,
    staleTime: 10_000,
  });
}

export function useBackdropMedia(enabled = true) {
  return useQuery({
    queryKey: ["appearance-media"],
    queryFn: api.listBackdropMedia,
    enabled,
    staleTime: 15_000,
  });
}

export function usePluginInventory(enabled = true) {
  return useQuery({
    queryKey: ["plugins-inventory"],
    queryFn: api.listPlugins,
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

// 插件市场目录（预装外观包的安装状态与元信息），与插件目录联动失效。
export function usePluginMarketplace(enabled = true) {
  return useQuery({
    queryKey: ["plugins-marketplace"],
    queryFn: api.listPluginMarketplace,
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

// Masked settings view for one plugin (secret values never leave the server).
export function usePluginSettings(pluginId: string | null) {
  return useQuery({
    queryKey: ["plugin-settings", pluginId],
    queryFn: () => api.getPluginSettings(pluginId as string),
    enabled: pluginId !== null,
    staleTime: 5_000,
    retry: false,
  });
}

export function useToolInventory(enabled = true) {
  return useQuery({
    queryKey: ["tools-inventory"],
    queryFn: api.listTools,
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useToolApprovals(enabled = true) {
  const refetchInterval = useAdaptiveRefetchInterval(30_000, 8_000);
  return useQuery({
    queryKey: ["tool-approvals"],
    queryFn: api.listToolApprovals,
    enabled,
    staleTime: 5_000,
    refetchInterval,
    retry: false,
  });
}

export function useToolInvocations(
  opts: { tool_name?: string; status?: string; limit?: number } = {},
  enabled = true,
) {
  return useQuery({
    queryKey: ["tool-invocations", opts.tool_name ?? "", opts.status ?? "", opts.limit ?? 50],
    queryFn: () => api.listToolInvocations(opts),
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function useUpdateToolPolicy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { name: string; body: ToolPolicyUpdateRequest }) =>
      api.updateToolPolicy(vars.name, vars.body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["tools-inventory"] });
    },
  });
}

export function useInvokeTool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { name: string; input: Record<string, unknown>; threadId?: string | null }) =>
      api.invokeTool(vars.name, {
        input: vars.input,
        ...(vars.threadId ? { thread_id: vars.threadId } : {}),
        async_approval: true,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["tools-inventory"] });
      void qc.invalidateQueries({ queryKey: ["tool-approvals"] });
      void qc.invalidateQueries({ queryKey: ["tool-invocations"] });
    },
  });
}

export function useDecideToolApproval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { id: number; decision: ToolApprovalDecision }) =>
      api.decideToolApproval(vars.id, vars.decision),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["tools-inventory"] });
      void qc.invalidateQueries({ queryKey: ["tool-approvals"] });
      void qc.invalidateQueries({ queryKey: ["tool-invocations"] });
    },
  });
}

// Context-window usage, cost and rate limits. Live updates arrive as streamed
export function useThreadContextUsage(threadId: string | null, enabled = true) {
  const connected = useLiveEventsConnected();
  return useQuery({
    queryKey: ["thread-context-usage", threadId],
    queryFn: () => api.getThreadContextUsage(threadId!),
    enabled: Boolean(threadId) && enabled,
    staleTime: 5_000,
    refetchInterval: connected ? false : 15_000,
  });
}

// Account summary and plan rate limits of the live session. Polled only while
export function useThreadAccount(threadId: string | null, enabled = true, active = false) {
  return useQuery({
    queryKey: ["thread-account", threadId],
    queryFn: () => api.getThreadAccount(threadId!),
    enabled: Boolean(threadId) && enabled,
    staleTime: 15_000,
    refetchInterval: active ? 30_000 : false,
    retry: false,
  });
}

// Runtime MCP server states of a live session. Refreshed over SSE after a
export function useThreadRuntimeMcp(threadId: string | null, enabled = true, active = false) {
  return useQuery({
    queryKey: ["thread-mcp-servers", threadId],
    queryFn: () => api.getThreadMcpServers(threadId!),
    enabled: Boolean(threadId) && enabled,
    staleTime: 5_000,
    refetchInterval: active ? 10_000 : false,
    retry: false,
  });
}

export function useThreadCommands(threadId: string | null, enabled = true) {
  return useQuery({
    queryKey: ["thread-commands", threadId],
    queryFn: () => api.getThreadCommands(threadId!),
    enabled: Boolean(threadId) && enabled,
    staleTime: 60_000,
  });
}

// Lightweight views contributed by enabled executable plugins.
export function usePluginViews(enabled = true) {
  return useQuery({
    queryKey: ["plugin-views"],
    queryFn: api.listPluginViews,
    enabled,
    staleTime: 15_000,
    retry: false,
  });
}

// Declarative view model for one plugin panel (re-rendered on demand).
export function usePluginViewModel(
  key: { pluginId: string; viewId: string; workdir?: string | null } | null,
  enabled = true,
) {
  return useQuery({
    queryKey: ["plugin-view-model", key?.pluginId ?? "", key?.viewId ?? "", key?.workdir ?? ""],
    queryFn: () => api.getPluginViewRender(key!.pluginId, key!.viewId, key?.workdir ?? null),
    enabled: key !== null && enabled,
    retry: false,
    staleTime: 0,
  });
}

