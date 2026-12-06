import { memo, useEffect, useMemo, useState } from "react";
import type { AgentThread, ArchivedSessionSummary, Message, Project, RuntimeId } from "@conflux/shared";
import { Archive, ChevronDown, Lock, Plus, Search } from "lucide-react";
import { api } from "../api";
import { useFederationNodes } from "../hooks";
import { RuntimeBadge, runtimeDisplayLabel } from "./brand-icons";

type SidebarFilter = "all" | "calling" | "approval" | "locked";

interface WorkspaceSidebarProps {
  collapsed: boolean;
  projects: Project[];
  threads: AgentThread[];
  activeCalls: Message[];
  activeThreadId: string | null;
  localHostname: string;
  onSelectThread: (threadId: string) => void;
  onOpenNewWorkspace: (prefillDir?: string) => void;
}

function dirDisplayName(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned || "workspace";
}

function baseWorkdirKey(thread: AgentThread, projectsById: Map<number, Project>): string {
  if (thread.project_id !== null) {
    const proj = projectsById.get(thread.project_id);
    if (proj?.root_path) return proj.root_path;
  }
  // Collapse .conflux-worktrees/<slug> back under its parent repository directory
  const wtIdx = thread.workdir.indexOf(".conflux-worktrees");
  if (wtIdx > 0) {
    return thread.workdir.slice(0, wtIdx).replace(/[\\/]+$/, "");
  }
  return thread.workdir;
}

function extractPrNumber(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = url.match(/\/pull\/(\d+)/);
  return match ? `#${match[1]}` : null;
}

function extractPreviewPort(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.port ? `:${parsed.port}` : null;
  } catch {
    const m = url.match(/:(\d{2,5})/);
    return m ? `:${m[1]}` : null;
  }
}

/** Running / locked threads pin to the top; the rest follow recency. */
function threadTier(thread: AgentThread): number {
  if (thread.lock?.locked || thread.state === "running" || thread.state === "waiting_approval") {
    return 0;
  }
  return 1;
}

function sortThreadRows(threads: AgentThread[]): AgentThread[] {
  return [...threads].sort(
    (a, b) =>
      threadTier(a) - threadTier(b) ||
      (Date.parse(b.last_seen_at ?? "") || 0) - (Date.parse(a.last_seen_at ?? "") || 0),
  );
}

const ARCHIVE_RUNTIME_LABELS: Partial<Record<RuntimeId, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "AGY",
};

/** On-demand search & import of sessions older than the 24h live window. */
function ArchiveSearchPanel({ onSelectThread }: { onSelectThread: (threadId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<ArchivedSessionSummary[]>([]);
  const [searching, setSearching] = useState(false);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void api
        .searchArchiveSessions(q)
        .then((res) => {
          if (!cancelled) {
            setResults(res.sessions);
            setError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, q]);

  const importSession = async (session: ArchivedSessionSummary) => {
    const key = `${session.runtime}::${session.external_session_id}`;
    setImportingKey(key);
    setError(null);
    try {
      const res = await api.importArchiveSession({
        runtime: session.runtime,
        external_session_id: session.external_session_id,
      });
      onSelectThread(res.thread.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingKey(null);
    }
  };

  return (
    <div data-testid="archive-search-panel" className="shrink-0 border-t border-line">
      <button
        type="button"
        data-testid="archive-toggle-btn"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink transition-colors"
      >
        <Archive className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
        <span className="flex-1 font-medium">历史归档（24h 前）</span>
        <ChevronDown className={`h-3 w-3 shrink-0 text-ink-faint transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="space-y-1.5 px-2 pb-2">
          <div className="flex items-center gap-1.5 rounded-md border border-line bg-elev px-2 py-1">
            <Search className="h-3 w-3 shrink-0 text-ink-faint" />
            <input
              type="text"
              data-testid="archive-search-input"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索标题 / 目录 / 会话 ID"
              className="w-full bg-transparent text-2xs text-ink placeholder:text-ink-faint focus:outline-none"
            />
          </div>
          {error && <div className="px-1 text-2xs text-danger">{error}</div>}
          {searching && <div className="px-1 text-2xs text-ink-faint">搜索中...</div>}
          {!searching && results.length === 0 && (
            <div className="px-1 py-2 text-2xs text-ink-faint">没有匹配的历史会话</div>
          )}
          <div className="max-h-56 space-y-0.5 overflow-y-auto">
            {results.map((session) => {
              const key = `${session.runtime}::${session.external_session_id}`;
              return (
                <div
                  key={key}
                  data-testid="archive-result-row"
                  className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-tile-hover"
                >
                  <RuntimeBadge
                    runtime={session.runtime}
                    sourceVariant={session.source_variant}
                    size="xs"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-2xs font-medium text-ink">{session.title}</div>
                    <div className="truncate font-mono text-2xs text-ink-faint">
                      {ARCHIVE_RUNTIME_LABELS[session.runtime] ?? session.runtime} ·{" "}
                      {new Date(session.last_activity_at).toLocaleString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="archive-import-btn"
                    disabled={importingKey === key}
                    onClick={() => void importSession(session)}
                    className="inline-flex h-5 shrink-0 items-center rounded bg-accent px-1.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                  >
                    {importingKey === key ? "导入中" : "导入"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export const WorkspaceSidebar = memo(function WorkspaceSidebar({
  collapsed,
  projects,
  threads,
  activeCalls,
  activeThreadId,
  localHostname,
  onSelectThread,
  onOpenNewWorkspace,
}: WorkspaceSidebarProps) {
  const [filter, setFilter] = useState<SidebarFilter>("all");
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({});
  // Node scoping: all machines, this machine only, or one federation node.
  const [nodeFilter, setNodeFilter] = useState<string>("all");
  const federationQuery = useFederationNodes();
  const federationNodes = federationQuery.data?.nodes ?? [];

  const projectsById = useMemo(() => {
    const m = new Map<number, Project>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  const callPartnerByThread = useMemo(() => {
    const map = new Map<string, { partnerName: string; status: Message["status"]; hop: number }>();
    for (const c of activeCalls) {
      if (!map.has(c.from_session)) {
        map.set(c.from_session, {
          partnerName: c.to_name || c.to_session.slice(0, 8),
          status: c.status,
          hop: c.hop_count,
        });
      }
      if (!map.has(c.to_session)) {
        map.set(c.to_session, {
          partnerName: c.from_name || c.from_session.slice(0, 8),
          status: c.status,
          hop: c.hop_count,
        });
      }
    }
    return map;
  }, [activeCalls]);

  const pendingCallThreadIds = useMemo(() => {
    const set = new Set<string>();
    for (const c of activeCalls) {
      if (c.status === "awaiting_approval") set.add(c.to_session);
    }
    return set;
  }, [activeCalls]);

  // Only keep online/live workspaces plus active selected thread so closed sessions never clutter
  const visibleThreads = useMemo(() => {
    const online = threads.filter((t) => t.live !== false || t.id === activeThreadId || t.kind === "managed");
    const scoped =
      nodeFilter === "all"
        ? online
        : nodeFilter === "local"
          ? online.filter((t) => !t.id.startsWith("remote::") && !t.remote_node_id)
          : online.filter((t) => t.remote_node_id === nodeFilter);
    if (filter === "locked") {
      return scoped.filter(
        (t) => t.lock?.locked === true || t.state === "running" || t.state === "waiting_approval",
      );
    }
    if (filter === "calling") {
      return scoped.filter((t) => callPartnerByThread.has(t.id));
    }
    if (filter === "approval") {
      return scoped.filter(
        (t) => (t.pending_approvals ?? 0) > 0 || pendingCallThreadIds.has(t.id),
      );
    }
    return scoped;
  }, [threads, activeThreadId, filter, nodeFilter, callPartnerByThread, pendingCallThreadIds]);

  // Server-driven verdict only: a session is online when the server says so
  // (fresh heartbeat / live executor). Single pass over threads avoids 4
  // throwaway array allocations per render.
  const { totalOnlineCount, totalCallingCount, totalLockedCount, totalApprovalCount } =
    useMemo(() => {
      let online = 0;
      let calling = 0;
      let locked = 0;
      let approval = 0;
      for (const t of threads) {
        if (t.live === true || (t.live !== false && t.remote_node_id)) online++;
        if (callPartnerByThread.has(t.id)) calling++;
        if (t.lock?.locked === true || t.state === "running" || t.state === "waiting_approval") {
          locked++;
        }
        if ((t.pending_approvals ?? 0) > 0 || pendingCallThreadIds.has(t.id)) approval++;
      }
      return {
        totalOnlineCount: online,
        totalCallingCount: calling,
        totalLockedCount: locked,
        totalApprovalCount: approval,
      };
    }, [threads, callPartnerByThread, pendingCallThreadIds]);

  // Strict Host -> Directory -> Session hierarchy. Device identity is the
  // federation node id for remote-aggregated threads (same-name hosts on
  // different nodes never merge), while locally-labeled hosts — including the
  // legacy `localhost` rows — all group under this machine.
  const hostTree = useMemo(() => {
    const localLabel = localHostname || "localhost";
    const isLocalHostLabel = (h: string | null | undefined) =>
      !h?.trim() || h.trim().toLowerCase() === "localhost" || h.trim().toLowerCase() === localLabel.toLowerCase();
    const hosts = new Map<
      string,
      {
        key: string;
        nodeId: string | null;
        host: string;
        isRemote: boolean;
        dirs: Map<string, { dirPath: string; dirName: string; threads: AgentThread[] }>;
      }
    >();
    const entryFor = (thread: AgentThread) => {
      const nodeKey = thread.remote_node_id
        ? `node:${thread.remote_node_id}`
        : isLocalHostLabel(thread.host)
          ? "local"
          : `host:${thread.host.trim().toLowerCase()}`;
      let hostEntry = hosts.get(nodeKey);
      if (!hostEntry) {
        const displayName = thread.remote_node_id
          ? (federationNodes.find((n) => n.node_id === thread.remote_node_id)?.hostname ||
              thread.host ||
              "remote node")
          : nodeKey === "local"
            ? localLabel
            : (thread.host?.trim() || "unknown host");
        hostEntry = {
          key: nodeKey,
          nodeId: thread.remote_node_id ?? null,
          host: displayName,
          isRemote: nodeKey !== "local",
          dirs: new Map(),
        };
        hosts.set(nodeKey, hostEntry);
      }
      return hostEntry;
    };

    // Ensure registered local projects show up even before their first workspace is created
    if (filter === "all") {
      for (const proj of projects) {
        let hostEntry = hosts.get("local");
        if (!hostEntry) {
          hostEntry = {
            key: "local",
            nodeId: null,
            host: localLabel,
            isRemote: false,
            dirs: new Map(),
          };
          hosts.set("local", hostEntry);
        }
        if (!hostEntry.dirs.has(proj.root_path)) {
          hostEntry.dirs.set(proj.root_path, {
            dirPath: proj.root_path,
            dirName: proj.name || dirDisplayName(proj.root_path),
            threads: [],
          });
        }
      }
    }

    for (const thread of visibleThreads) {
      const hostEntry = entryFor(thread);
      const dirPath = baseWorkdirKey(thread, projectsById);
      let dirEntry = hostEntry.dirs.get(dirPath);
      if (!dirEntry) {
        const matchedProj = thread.project_id ? projectsById.get(thread.project_id) : null;
        dirEntry = {
          dirPath,
          dirName: matchedProj?.name || dirDisplayName(dirPath),
          threads: [],
        };
        hostEntry.dirs.set(dirPath, dirEntry);
      }
      dirEntry.threads.push(thread);
    }

    const ordered = Array.from(hosts.values()).sort(
      (a, b) => Number(a.isRemote) - Number(b.isRemote),
    );
    for (const host of ordered) {
      for (const dir of host.dirs.values()) {
        dir.threads = sortThreadRows(dir.threads);
      }
    }
    return ordered;
  }, [visibleThreads, projects, projectsById, localHostname, filter, federationNodes]);

  const toggleGroup = (key: string) => {
    setClosedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <aside
      data-testid="workspace-sidebar"
      className={`cfx-sidebar select-none border-r border-line bg-paper ${
        collapsed ? "is-collapsed" : ""
      }`}
    >
      <div className="cfx-sidebar-inner flex flex-col">
        {/* Top Header */}
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
          <span className="text-xs font-semibold text-ink-muted">工作区</span>
          <button
            type="button"
            data-testid="sidebar-new-workspace-btn"
            onClick={() => onOpenNewWorkspace()}
            className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-2xs font-semibold text-on-accent hover:bg-accent-deep transition-colors"
          >
            <Plus className="h-3 w-3" />
            <span>新建</span>
          </button>
        </div>

        {/* 4-Way Compact Filter */}
        <div className="grid grid-cols-4 gap-1 border-b border-line px-2 py-1.5">
          {(
            [
              { id: "all", label: `在线 ${totalOnlineCount}`, accent: false },
              { id: "locked", label: `已锁 ${totalLockedCount}`, accent: totalLockedCount > 0 },
              { id: "calling", label: `通话 ${totalCallingCount}`, accent: false },
              { id: "approval", label: `待批 ${totalApprovalCount}`, accent: totalApprovalCount > 0 },
            ] as const
          ).map((item) => {
            const active = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`sidebar-filter-${item.id}`}
                onClick={() => setFilter(item.id)}
                className={`h-6 rounded-[5px] border text-2xs transition-colors ${
                  active
                    ? "border-line-strong bg-elev font-semibold text-ink"
                    : item.accent
                      ? "border-transparent text-warning hover:bg-tile-hover"
                      : "border-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Node scoping pills: only once federation peers exist */}
        {federationNodes.length > 0 && (
          <div
            data-testid="node-filter-pills"
            className="flex items-center gap-1 overflow-x-auto border-b border-line px-2 py-1.5"
          >
            {(
              [
                { id: "all", label: "全部节点" },
                { id: "local", label: "本机" },
                ...federationNodes.map((node) => ({
                  id: node.node_id,
                  label: node.hostname || node.base_url.replace(/^https?:\/\//, ""),
                  connected: node.connected,
                })),
              ] as const
            ).map((pill) => {
              const active = nodeFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  data-testid={`node-filter-${pill.id === "all" || pill.id === "local" ? pill.id : "node"}`}
                  onClick={() => setNodeFilter(pill.id)}
                  title={pill.id === "local" || pill.id === "all" ? undefined : pill.label}
                  className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-2xs transition-colors ${
                    active
                      ? "border-line-strong bg-elev font-semibold text-ink"
                      : "border-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
                  }`}
                >
                  {"connected" in pill && (
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        pill.connected ? "bg-success animate-pulse" : "bg-danger"
                      }`}
                    />
                  )}
                  <span className="max-w-[130px] truncate font-mono">{pill.label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Host -> Directory -> Session Tree */}
        <div className="flex-1 space-y-1.5 overflow-y-auto px-1.5 py-2">
          {hostTree.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-ink-faint">
              暂无匹配的工作区，点击右上角「+ 新建」开始。
            </div>
          )}

          {hostTree.map((hostGroup) => {
            const hostKey = hostGroup.key;
            const hostOpen = !closedGroups[hostKey];
            const hostCount = Array.from(hostGroup.dirs.values()).reduce(
              (sum, d) => sum + d.threads.length,
              0,
            );
            return (
              <div
                key={hostKey}
                data-testid={`sidebar-host-${hostGroup.host}`}
                data-open={hostOpen ? "true" : "false"}
                className="cfx-acc-group"
              >
                <div className="cfx-acc-head">
                  <button
                    type="button"
                    onClick={() => toggleGroup(hostKey)}
                    className="flex w-full items-center justify-between gap-1.5 rounded-[5px] px-1.5 py-1 text-left text-xs hover:bg-tile-hover transition-colors"
                  >
                    <span
                      className={`inline-flex min-w-0 items-center gap-1.5 font-semibold ${
                        hostGroup.isRemote ? "text-info" : "text-ink"
                      }`}
                    >
                      <ChevronDown className="cfx-acc-chevron h-3 w-3 shrink-0 text-ink-faint" />
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          hostGroup.isRemote ? "bg-info" : "bg-success"
                        }`}
                      />
                      <span className="truncate">
                        {hostGroup.host} · {hostGroup.isRemote ? "远程" : "本机"}
                      </span>
                      {hostGroup.isRemote &&
                        federationNodes.some(
                          (n) =>
                            !n.connected &&
                            (hostGroup.nodeId ? n.node_id === hostGroup.nodeId : n.hostname === hostGroup.host),
                        ) && (
                          <span className="shrink-0 rounded bg-danger-soft px-1 py-0.5 text-2xs font-medium text-danger">
                            已断线 · 只读锁定
                          </span>
                        )}
                    </span>
                    <span className="font-mono text-2xs text-ink-faint tabular-nums">
                      {hostCount}
                    </span>
                  </button>
                </div>

                <div className="cfx-acc-body">
                  <div className="cfx-acc-inner">
                    <div className="space-y-1 pt-0.5">
                      {Array.from(hostGroup.dirs.values()).map((dirGroup) => {
                        const dirKey = `dir:${hostGroup.host}:${dirGroup.dirPath}`;
                        const dirOpen = !closedGroups[dirKey];
                        return (
                          <div
                            key={dirKey}
                            data-open={dirOpen ? "true" : "false"}
                            className="cfx-acc-group ml-2 border-l border-line pl-2"
                          >
                            <div
                              className="cfx-acc-head flex items-center gap-0.5"
                              title={dirGroup.dirPath}
                            >
                              <button
                                type="button"
                                onClick={() => toggleGroup(dirKey)}
                                className="flex min-w-0 flex-1 items-center justify-between gap-1 rounded-[5px] px-1.5 py-1 text-left text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink transition-colors"
                              >
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <ChevronDown className="cfx-acc-chevron h-3 w-3 shrink-0 text-ink-faint" />
                                  <span className="truncate font-mono">{dirGroup.dirName}</span>
                                </span>
                                <span className="font-mono text-2xs text-ink-faint tabular-nums">
                                  {dirGroup.threads.length}
                                </span>
                              </button>
                              {!hostGroup.isRemote && (
                                <button
                                  type="button"
                                  title={`在 ${dirGroup.dirName} 新建工作区`}
                                  onClick={() => onOpenNewWorkspace(dirGroup.dirPath)}
                                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-tile-hover hover:text-ink transition-colors"
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              )}
                            </div>

                            <div className="cfx-acc-body">
                              <div className="cfx-acc-inner">
                                <div className="space-y-0.5 pt-0.5">
                                  {dirGroup.threads.length === 0 && (
                                    <div className="px-2 py-1 text-2xs text-ink-faint">
                                      暂无工作区
                                    </div>
                                  )}

                                  {dirGroup.threads.map((thread) => {
                                    const active = thread.id === activeThreadId;
                                    const callInfo = callPartnerByThread.get(thread.id);
                                    const hasPendingCall = pendingCallThreadIds.has(thread.id);
                                    const pendingTotal =
                                      (thread.pending_approvals ?? 0) + (hasPendingCall ? 1 : 0);
                                    const prNum = extractPrNumber(thread.pr_url);
                                    const previewPort = extractPreviewPort(thread.preview_url);
                                    const isLocked =
                                      thread.lock?.locked === true ||
                                      thread.state === "running" ||
                                      thread.state === "waiting_approval";
                                    const dotCls =
                                      pendingTotal > 0 || thread.state === "waiting_approval"
                                        ? "bg-warning animate-pulse"
                                        : callInfo
                                          ? "bg-info animate-pulse"
                                          : thread.state === "stopped"
                                            ? "bg-neutral"
                                            : thread.state === "error"
                                              ? "bg-danger"
                                              : "bg-success";

                                    return (
                                      <button
                                        key={thread.id}
                                        type="button"
                                        data-testid={`sidebar-thread-${thread.id}`}
                                        onClick={() => onSelectThread(thread.id)}
                                        className={`flex w-full flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left transition-colors ${
                                          active
                                            ? "border-line-strong bg-tile-active text-ink"
                                            : "border-transparent bg-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                                        }`}
                                      >
                                        <div className="flex items-center justify-between gap-1.5">
                                          <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
                                            <span className="relative inline-flex shrink-0">
                                              <RuntimeBadge
                                                runtime={thread.runtime}
                                                sourceVariant={thread.source_variant}
                                                size="sm"
                                              />
                                              <span
                                                className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-1 ring-rail ${dotCls}`}
                                              />
                                            </span>
                                            <span
                                              className={`truncate ${
                                                active ? "font-semibold text-ink" : ""
                                              }`}
                                            >
                                              {thread.name}
                                            </span>
                                          </span>

                                          {pendingTotal > 0 ? (
                                            <span
                                              data-testid={`sidebar-approval-badge-${thread.id}`}
                                              className="shrink-0 rounded bg-warning-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-warning"
                                            >
                                              待批 {pendingTotal}
                                            </span>
                                          ) : isLocked ? (
                                            <span
                                              data-testid={`sidebar-lock-badge-${thread.id}`}
                                              title="会话运行中，输入区已锁定"
                                              className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-warning"
                                            >
                                              <Lock className="h-2.5 w-2.5 animate-pulse" />
                                              运行
                                            </span>
                                          ) : hostGroup.isRemote ? (
                                            <span className="shrink-0 rounded bg-info-soft px-1.5 py-0.5 font-mono text-2xs text-info">
                                              远程
                                            </span>
                                          ) : thread.kind === "external" ? (
                                            <span
                                              data-testid={`external-badge-${thread.id}`}
                                              className="shrink-0 rounded bg-elev px-1.5 py-0.5 font-mono text-2xs text-ink-faint"
                                            >
                                              Hook
                                            </span>
                                          ) : null}
                                        </div>

                                        <div className="flex items-center gap-1.5 pl-6 font-mono text-2xs text-ink-faint">
                                          <span className="shrink-0">
                                            {runtimeDisplayLabel(thread.runtime, thread.source_variant)}
                                          </span>
                                          {(thread.worktree_branch || thread.base_branch) && (
                                            <>
                                              <span>·</span>
                                              <span className="truncate">
                                                {thread.worktree_branch || thread.base_branch}
                                              </span>
                                            </>
                                          )}
                                          {prNum && (
                                            <>
                                              <span>·</span>
                                              <span className="text-warning">PR {prNum}</span>
                                            </>
                                          )}
                                          {previewPort && (
                                            <>
                                              <span>·</span>
                                              <span>{previewPort}</span>
                                            </>
                                          )}
                                        </div>

                                        {callInfo && (
                                          <div className="flex items-center justify-between gap-1 pl-3 text-2xs text-info">
                                            <span className="truncate">⇄ {callInfo.partnerName}</span>
                                            <span className="shrink-0 font-mono">
                                              hop {callInfo.hop}/5
                                            </span>
                                          </div>
                                        )}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* 24h+ history archive: search & import on demand */}
        <ArchiveSearchPanel onSelectThread={onSelectThread} />
      </div>
    </aside>
  );
});
