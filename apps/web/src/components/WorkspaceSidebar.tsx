import { memo, useEffect, useMemo, useState } from "react";
import type { AgentThread, ArchivedSessionSummary, Message, Project, RuntimeId } from "@conflux/shared";
import { Archive, Download, Lock, MoreVertical, Plus, Search, X } from "lucide-react";
import { api } from "../api";
import { useFederationNodes } from "../hooks";
import { ConfluxLogo, RuntimeBadge, runtimeBaseLabel, sourceVariantTag } from "./brand-icons";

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
  curatedProjectsOnly?: boolean;
  onOpenHome?: () => void;
  onOpenAddProject?: () => void;
  onRemoveProject?: (projectId: number) => void;
  onOpenImportSessions?: (dirPath?: string | null) => void;
}

const PROJECT_BADGE_TONES = [
  "bg-rose-500/85 text-white",
  "bg-blue-500/85 text-white",
  "bg-amber-600/85 text-white",
  "bg-emerald-600/85 text-white",
  "bg-indigo-500/85 text-white",
  "bg-teal-600/85 text-white",
  "bg-orange-600/85 text-white",
  "bg-purple-500/85 text-white",
] as const;

function ProjectDirBadge({ name }: { name: string }) {
  const normalized = name.trim().toLowerCase();
  if (normalized === "conflux" || normalized === "muiltchat") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] border border-line-strong bg-elev text-ink"
      >
        <ConfluxLogo size={12} />
      </span>
    );
  }
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  const tone = PROJECT_BADGE_TONES[hash % PROJECT_BADGE_TONES.length];
  const initial = (name.trim().charAt(0) || "P").toUpperCase();
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-[11px] font-semibold leading-none ${tone}`}
    >
      {initial}
    </span>
  );
}

function normalizePathKey(dirPath: string): string {
  return dirPath.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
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

/** Default recent sessions shown per directory before "Show more". */
const DEFAULT_VISIBLE_PER_DIR = 3;

function isServerOnline(thread: AgentThread): boolean {
  return thread.live === true || (thread.live !== false && Boolean(thread.remote_node_id));
}

function isThreadLocked(thread: AgentThread): boolean {
  return (
    thread.lock?.locked === true ||
    thread.state === "running" ||
    thread.state === "waiting_approval"
  );
}

/**
 * Identify non-project noise directories (home dir, tool dotfiles like .codex /
 * .claude / .gemini, OS temp dirs) so real repositories stay clean at the top.
 * Explicit Git repositories are never classified as noise.
 */
export function isNoiseWorkspaceDir(dirPath: string, project?: Project | null): boolean {
  if (project?.is_git_repo) return false;
  const normalized = dirPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  // Bare home directories: C:/Users/<user>, /Users/<user>, /home/<user>, /root
  if (/^[a-z]:\/users\/[^/]+$/i.test(normalized)) return true;
  if (/^\/(?:users|home)\/[^/]+$/i.test(normalized)) return true;
  if (lower === "/root") return true;
  // Tool config / dot directories at leaf
  const leaf = lower.split("/").pop() ?? "";
  if (
    leaf === ".codex" ||
    leaf === ".claude" ||
    leaf === ".gemini" ||
    leaf === ".cursor" ||
    leaf === ".config" ||
    leaf === ".muiltchat" ||
    leaf === ".conflux"
  ) {
    return true;
  }
  // OS temp / app installation directories (e.g. WindowsApps\OpenAI.Codex_*\app,
  // Program Files, macOS /Applications/*.app, AppData\Local\Programs)
  if (
    lower === "/tmp" ||
    lower === "/var/tmp" ||
    lower.includes("/appdata/local/temp") ||
    lower.includes("/appdata/local/programs/") ||
    lower.includes("/appdata/roaming/") ||
    lower.includes("/program files/windowsapps/") ||
    lower.includes("/program files/") ||
    lower.includes("/program files (x86)/") ||
    lower.startsWith("/applications/") ||
    lower.includes(".app/contents/") ||
    lower.includes("/.gemini/antigravity")
  ) {
    return true;
  }
  return false;
}

function parentDisambiguatedDirName(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1] || cleaned || "workspace";
}

/** Running / locked threads pin to the top, followed by live online, then recency. */
function threadTier(thread: AgentThread): number {
  if (isThreadLocked(thread)) return 0;
  if (isServerOnline(thread)) return 1;
  if (thread.kind === "managed") return 2;
  return 3;
}

function sortThreadRows(threads: AgentThread[]): AgentThread[] {
  return [...threads].sort(
    (a, b) =>
      threadTier(a) - threadTier(b) ||
      (Date.parse(b.last_seen_at ?? b.updated_at ?? "") || 0) -
        (Date.parse(a.last_seen_at ?? a.updated_at ?? "") || 0),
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
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink transition-colors"
      >
        <Archive className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
        <span className="flex-1 font-medium">历史归档（24h 前）</span>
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
  curatedProjectsOnly = false,
  onOpenHome,
  onOpenAddProject,
  onRemoveProject,
  onOpenImportSessions,
}: WorkspaceSidebarProps) {
  const [filter, setFilter] = useState<SidebarFilter>("all");
  const [closedGroups, setClosedGroups] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [showOtherDirs, setShowOtherDirs] = useState<Record<string, boolean>>({});
  const [openMenuDirKey, setOpenMenuDirKey] = useState<string | null>(null);
  // Node scoping: all machines, this machine only, or one federation node.
  const [nodeFilter, setNodeFilter] = useState<string>("all");
  const federationQuery = useFederationNodes();
  const federationNodes = federationQuery.data?.nodes ?? [];

  useEffect(() => {
    if (!openMenuDirKey) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as Element | null;
      if (target?.closest?.("[data-dir-menu-root]")) return;
      setOpenMenuDirKey(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenuDirKey(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuDirKey]);

  const projectsById = useMemo(() => {
    const m = new Map<number, Project>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  const projectsByPath = useMemo(() => {
    const m = new Map<string, Project>();
    for (const p of projects) {
      m.set(p.root_path, p);
      m.set(normalizePathKey(p.root_path), p);
    }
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

  // Apply node scoping first, then filter mode. Keep:
  // - all managed workspaces (backed by thread_events),
  // - all online / locked / active-call / pending-approval / selected sessions,
  // - offline external sessions ONLY when they have a readable transcript on disk
  //   (filters out disconnected empty MCP/hook ghost shells with zero content).
  const scopedThreads = useMemo(() => {
    const meaningful = threads.filter(
      (t) =>
        t.kind === "managed" ||
        t.id === activeThreadId ||
        isServerOnline(t) ||
        isThreadLocked(t) ||
        t.transcript_available === true ||
        (t.pending_approvals ?? 0) > 0 ||
        callPartnerByThread.has(t.id) ||
        pendingCallThreadIds.has(t.id),
    );
    if (nodeFilter === "all") return meaningful;
    if (nodeFilter === "local") {
      return meaningful.filter((t) => !t.id.startsWith("remote::") && !t.remote_node_id);
    }
    return meaningful.filter((t) => t.remote_node_id === nodeFilter);
  }, [threads, activeThreadId, nodeFilter, callPartnerByThread, pendingCallThreadIds]);

  const visibleThreads = useMemo(() => {
    if (filter === "locked") {
      return scopedThreads.filter((t) => isThreadLocked(t));
    }
    if (filter === "calling") {
      return scopedThreads.filter((t) => callPartnerByThread.has(t.id));
    }
    if (filter === "approval") {
      return scopedThreads.filter(
        (t) => (t.pending_approvals ?? 0) > 0 || pendingCallThreadIds.has(t.id),
      );
    }
    return scopedThreads;
  }, [scopedThreads, filter, callPartnerByThread, pendingCallThreadIds]);

  // Zone 1: Flat Live / Attention Inbox (zero tree nesting). Surfaces sessions
  // that need attention or are currently open/live right at the top.
  const liveInboxThreads = useMemo(() => {
    if (filter !== "all") return [];
    const items = scopedThreads.filter(
      (t) =>
        (t.pending_approvals ?? 0) > 0 ||
        pendingCallThreadIds.has(t.id) ||
        callPartnerByThread.has(t.id) ||
        isThreadLocked(t) ||
        isServerOnline(t),
    );
    return items.sort((a, b) => {
      const aUrgent =
        (a.pending_approvals ?? 0) > 0 || pendingCallThreadIds.has(a.id)
          ? 0
          : callPartnerByThread.has(a.id)
            ? 1
            : isThreadLocked(a)
              ? 2
              : 3;
      const bUrgent =
        (b.pending_approvals ?? 0) > 0 || pendingCallThreadIds.has(b.id)
          ? 0
          : callPartnerByThread.has(b.id)
            ? 1
            : isThreadLocked(b)
              ? 2
              : 3;
      if (aUrgent !== bUrgent) return aUrgent - bUrgent;
      return (
        (Date.parse(b.last_seen_at ?? b.updated_at ?? "") || 0) -
        (Date.parse(a.last_seen_at ?? a.updated_at ?? "") || 0)
      );
    });
  }, [scopedThreads, filter, callPartnerByThread, pendingCallThreadIds]);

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
        dirs: Map<
          string,
          {
            dirPath: string;
            dirName: string;
            projectId: number | null;
            isNoise: boolean;
            isGitRepo: boolean;
            threads: AgentThread[];
          }
        >;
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
    if (filter === "all" && (nodeFilter === "all" || nodeFilter === "local")) {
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
            projectId: proj.id,
            isNoise: curatedProjectsOnly ? false : isNoiseWorkspaceDir(proj.root_path, proj),
            isGitRepo: Boolean(proj.is_git_repo),
            threads: [],
          });
        }
      }
    }

    for (const thread of visibleThreads) {
      const hostEntry = entryFor(thread);
      const rawDirPath = baseWorkdirKey(thread, projectsById);
      const matchedProj =
        (thread.project_id ? projectsById.get(thread.project_id) : null) ??
        projectsByPath.get(rawDirPath) ??
        projectsByPath.get(normalizePathKey(rawDirPath)) ??
        null;
      // In curated mode, local Zone 2 only lists explicitly selected project directories.
      // Live/active threads from unpinned directories still surface in Zone 1 untouched.
      if (curatedProjectsOnly && !hostEntry.isRemote && !matchedProj) {
        continue;
      }
      const dirPath = matchedProj?.root_path ?? rawDirPath;
      let dirEntry = hostEntry.dirs.get(dirPath);
      if (!dirEntry) {
        dirEntry = {
          dirPath,
          dirName: matchedProj?.name || dirDisplayName(dirPath),
          projectId: matchedProj?.id ?? null,
          isNoise:
            curatedProjectsOnly && matchedProj
              ? false
              : !hostEntry.isRemote && isNoiseWorkspaceDir(dirPath, matchedProj),
          isGitRepo: Boolean(matchedProj?.is_git_repo),
          threads: [],
        };
        hostEntry.dirs.set(dirPath, dirEntry);
      }
      dirEntry.threads.push(thread);
    }

    const ordered = Array.from(hosts.values()).sort(
      (a, b) => Number(a.isRemote) - Number(b.isRemote),
    );
    const dirLatestTs = (d: { threads: AgentThread[] }) =>
      d.threads.length === 0
        ? 0
        : Math.max(...d.threads.map((t) => Date.parse(t.last_seen_at ?? t.updated_at ?? "") || 0));
    const dirHasActive = (d: { threads: AgentThread[] }) =>
      d.threads.some((t) => isThreadLocked(t) || isServerOnline(t) || t.id === activeThreadId);

    for (const host of ordered) {
      // Drop empty non-Git auto-registered directories; keep curated user projects
      // and real Git repositories even when empty so users can launch or import.
      const sortedDirs = Array.from(host.dirs.values())
        .filter(
          (dir) =>
            dir.threads.length > 0 ||
            dir.isGitRepo ||
            (curatedProjectsOnly && dir.projectId !== null),
        )
        .map((dir) => ({
          ...dir,
          threads: sortThreadRows(dir.threads),
        }));
      // Disambiguate folders sharing the same leaf name (e.g. two nested `app` dirs).
      const nameFreq = new Map<string, number>();
      for (const dir of sortedDirs) {
        nameFreq.set(dir.dirName, (nameFreq.get(dir.dirName) ?? 0) + 1);
      }
      for (const dir of sortedDirs) {
        if ((nameFreq.get(dir.dirName) ?? 0) > 1) {
          dir.dirName = parentDisambiguatedDirName(dir.dirPath);
        }
      }
      sortedDirs.sort((a, b) => {
        const aActive = dirHasActive(a) ? 0 : 1;
        const bActive = dirHasActive(b) ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        const aNonEmpty = a.threads.length > 0 ? 0 : 1;
        const bNonEmpty = b.threads.length > 0 ? 0 : 1;
        if (aNonEmpty !== bNonEmpty) return aNonEmpty - bNonEmpty;
        return dirLatestTs(b) - dirLatestTs(a);
      });
      host.dirs = new Map(sortedDirs.map((d) => [d.dirPath, d]));
    }
    return ordered;
  }, [
    visibleThreads,
    projects,
    projectsById,
    projectsByPath,
    localHostname,
    filter,
    nodeFilter,
    federationNodes,
    activeThreadId,
    curatedProjectsOnly,
  ]);

  const singleLocalHost = hostTree.length === 1 && !hostTree[0].isRemote;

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

        {/* Dual-Zone Sidebar Body: Flat Live Inbox + Denoised Project Tree */}
        <div className="flex-1 space-y-2 overflow-y-auto px-1.5 py-2">
          {/* ZONE 1: Flat Live / Attention Inbox (zero tree nesting) */}
          {liveInboxThreads.length > 0 && (
            <section
              data-testid="sidebar-live-inbox"
              aria-label="活跃与待处理会话"
              className="space-y-1 border-b border-line pb-2"
            >
              <div className="flex items-center justify-between px-1.5 py-0.5 text-2xs font-semibold text-ink-faint">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-1.5 w-1.5 rounded-full bg-success" />
                  <span>活跃与待处理</span>
                </span>
                <span className="font-mono tabular-nums">{liveInboxThreads.length}</span>
              </div>
              <div className="space-y-0.5">
                {liveInboxThreads.map((thread) => {
                  const active = thread.id === activeThreadId;
                  const callInfo = callPartnerByThread.get(thread.id);
                  const hasPendingCall = pendingCallThreadIds.has(thread.id);
                  const pendingTotal = (thread.pending_approvals ?? 0) + (hasPendingCall ? 1 : 0);
                  const isLocked = isThreadLocked(thread);
                  const isWaitingChoice =
                    isLocked && thread.lock?.reason === "waiting_user_input";
                  const variantTag = sourceVariantTag(thread.source_variant);
                  const isRemote = Boolean(thread.remote_node_id || thread.id.startsWith("remote::"));
                  const dirLabel =
                    (thread.project_id ? projectsById.get(thread.project_id)?.name : null) ||
                    dirDisplayName(baseWorkdirKey(thread, projectsById));
                  const dotCls =
                    pendingTotal > 0 || thread.state === "waiting_approval" || isWaitingChoice
                      ? "bg-warning animate-pulse"
                      : callInfo
                        ? "bg-info animate-pulse"
                        : thread.state === "error"
                          ? "bg-danger"
                          : "bg-success";
                  return (
                    <button
                      key={`inbox-${thread.id}`}
                      type="button"
                      data-testid={`inbox-thread-${thread.id}`}
                      onClick={() => onSelectThread(thread.id)}
                      className={`flex w-full flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left transition-colors ${
                        active
                          ? "border-line-strong bg-tile-active text-ink"
                          : "border-transparent bg-elev/60 text-ink hover:bg-tile-hover"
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
                              className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-1 ring-paper ${dotCls}`}
                            />
                          </span>
                          <span className={`truncate ${active ? "font-semibold" : ""}`}>
                            {thread.name}
                          </span>
                        </span>
                        {pendingTotal > 0 ? (
                          <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-warning">
                            待批 {pendingTotal}
                          </span>
                        ) : isLocked ? (
                          <span
                            data-testid={`inbox-lock-badge-${thread.id}`}
                            className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-warning"
                          >
                            <Lock className="h-2.5 w-2.5 animate-pulse" />
                            {isWaitingChoice ? "等待选择" : "运行"}
                          </span>
                        ) : callInfo ? (
                          <span className="shrink-0 rounded bg-info-soft px-1.5 py-0.5 font-mono text-2xs text-info">
                            互调
                          </span>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-1.5 pl-6 font-mono text-2xs text-ink-faint">
                        <span className="truncate">{dirLabel}</span>
                        <span>·</span>
                        <span className="shrink-0">
                          {runtimeBaseLabel(thread.runtime)}
                        </span>
                        {variantTag && (
                          <span
                            data-testid={`source-variant-badge-${thread.id}`}
                            className={`shrink-0 rounded px-1 py-0.2 font-mono text-2xs ${
                              variantTag === "App" || variantTag === "IDE"
                                ? "bg-info-soft text-info"
                                : "bg-tile text-ink-faint"
                            }`}
                          >
                            {variantTag}
                          </span>
                        )}
                        {isRemote && thread.host && (
                          <>
                            <span>·</span>
                            <span className="shrink-0 text-info">{thread.host}</span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* ZONE 2: Project Workspaces Tree */}
          {curatedProjectsOnly && projects.length === 0 && filter === "all" && (nodeFilter === "all" || nodeFilter === "local") ? (
            <section className="space-y-1.5" aria-label="项目工作区">
              <div className="flex items-center justify-between px-1.5 py-0.5 text-2xs font-semibold text-ink-faint">
                <span>项目工作区</span>
                {onOpenAddProject && (
                  <button
                    type="button"
                    data-testid="sidebar-add-project-btn"
                    onClick={onOpenAddProject}
                    className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
                  >
                    <Plus className="h-3 w-3" />
                    <span>添加项目</span>
                  </button>
                )}
              </div>
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-line-strong bg-surface/50 px-3 py-4 text-center">
                <span className="text-xs font-medium text-ink-muted">未选择项目目录</span>
                {onOpenHome && (
                  <button
                    type="button"
                    data-testid="sidebar-empty-pick-projects-btn"
                    onClick={onOpenHome}
                    className="inline-flex h-6 items-center rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                  >
                    选择目录
                  </button>
                )}
              </div>
            </section>
          ) : hostTree.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-ink-faint">
              暂无匹配的工作区，点击右上角「+ 新建」开始。
            </div>
          ) : null}

          {hostTree.map((hostGroup) => {
            const hostKey = hostGroup.key;
            const hostOpen = !closedGroups[hostKey];
            const allDirs = Array.from(hostGroup.dirs.values());
            const primaryDirs = allDirs.filter((d) => !d.isNoise);
            const noiseDirs = allDirs.filter((d) => d.isNoise);
            const hostCount = allDirs.reduce((sum, d) => sum + d.threads.length, 0);
            const otherOpen =
              filter !== "all" || Boolean(showOtherDirs[hostKey]) || primaryDirs.length === 0;

            const renderDirGroup = (dirGroup: (typeof allDirs)[number]) => {
              const dirKey = `dir:${hostGroup.host}:${dirGroup.dirPath}`;
              const hasThreads = dirGroup.threads.length > 0;
              const dirOpen = hasThreads && !closedGroups[dirKey];
              const isExpanded = Boolean(expandedDirs[dirKey]);
              // Always keep all live/locked/selected threads visible; cap offline
              // history at DEFAULT_VISIBLE_PER_DIR until the user clicks "Show more".
              const pinnedCount = dirGroup.threads.filter(
                (t) => isThreadLocked(t) || isServerOnline(t) || t.id === activeThreadId,
              ).length;
              const cap = Math.max(DEFAULT_VISIBLE_PER_DIR, pinnedCount);
              const visibleRows =
                filter !== "all" || isExpanded
                  ? dirGroup.threads
                  : dirGroup.threads.slice(0, cap);
              const hiddenCount = dirGroup.threads.length - visibleRows.length;

              const canImport = Boolean(!hostGroup.isRemote && onOpenImportSessions);
              const canRemove = Boolean(
                !hostGroup.isRemote && curatedProjectsOnly && dirGroup.projectId !== null && onRemoveProject,
              );
              const hasOverflowMenu = canImport || canRemove;
              const menuOpen = openMenuDirKey === dirKey;

              return (
                <div
                  key={dirKey}
                  data-testid={`sidebar-dir-${dirGroup.dirName}`}
                  data-open={dirOpen ? "true" : "false"}
                  className={`cfx-acc-group ${
                    singleLocalHost ? "" : "ml-2 border-l border-line pl-2"
                  }`}
                >
                  <div
                    data-dir-menu-root={menuOpen ? "true" : undefined}
                    className="cfx-acc-head group/dir relative flex items-center rounded-md transition-colors hover:bg-tile-hover"
                    title={dirGroup.dirPath}
                  >
                    <button
                      type="button"
                      aria-expanded={hasThreads ? dirOpen : undefined}
                      onClick={() => (hasThreads ? toggleGroup(dirKey) : onOpenNewWorkspace(dirGroup.dirPath))}
                      className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] font-medium text-ink transition-colors ${
                        !hostGroup.isRemote
                          ? menuOpen
                            ? "pr-14"
                            : "group-hover/dir:pr-14 group-focus-within/dir:pr-14"
                          : ""
                      }`}
                    >
                      <ProjectDirBadge name={dirGroup.dirName} />
                      <span className="truncate">{dirGroup.dirName}</span>
                      {hasThreads && (
                        <span
                          className={`ml-auto font-mono text-2xs text-ink-faint tabular-nums transition-opacity duration-150 ${
                            !hostGroup.isRemote
                              ? menuOpen
                                ? "opacity-0"
                                : "group-hover/dir:opacity-0 group-focus-within/dir:opacity-0"
                              : ""
                          }`}
                        >
                          {dirGroup.threads.length}
                        </span>
                      )}
                    </button>
                    {!hostGroup.isRemote && (
                      <div
                        className={`absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 transition-opacity duration-150 ${
                          menuOpen
                            ? "pointer-events-auto opacity-100"
                            : "pointer-events-none opacity-0 group-hover/dir:pointer-events-auto group-hover/dir:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
                        }`}
                      >
                        <button
                          type="button"
                          data-testid={`sidebar-dir-new-${dirGroup.dirName}`}
                          title={`在 ${dirGroup.dirName} 新建会话`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMenuDirKey(null);
                            onOpenNewWorkspace(dirGroup.dirPath);
                          }}
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-tile-active hover:text-ink transition-colors"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                        {hasOverflowMenu && (
                          <button
                            type="button"
                            data-testid={`sidebar-dir-menu-${dirGroup.dirName}`}
                            title="更多操作"
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenMenuDirKey((prev) => (prev === dirKey ? null : dirKey));
                            }}
                            className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors ${
                              menuOpen
                                ? "bg-tile-active text-ink"
                                : "text-ink-muted hover:bg-tile-active hover:text-ink"
                            }`}
                          >
                            <MoreVertical className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    )}
                    {menuOpen && hasOverflowMenu && (
                      <div
                        role="menu"
                        data-testid={`sidebar-dir-popover-${dirGroup.dirName}`}
                        className="cfx-popover-menu absolute right-1 top-full z-30 mt-1 min-w-[136px] rounded-md border border-line-strong bg-elev p-1 shadow-overlay"
                      >
                        {canImport && (
                          <button
                            type="button"
                            role="menuitem"
                            data-testid={`sidebar-dir-import-${dirGroup.dirName}`}
                            onClick={() => {
                              setOpenMenuDirKey(null);
                              onOpenImportSessions!(dirGroup.dirPath);
                            }}
                            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-ink hover:bg-tile-hover transition-colors"
                          >
                            <Download className="h-3.5 w-3.5 text-ink-faint" />
                            <span>导入会话</span>
                          </button>
                        )}
                        {canRemove && (
                          <button
                            type="button"
                            role="menuitem"
                            data-testid={`sidebar-dir-remove-${dirGroup.dirName}`}
                            onClick={() => {
                              setOpenMenuDirKey(null);
                              onRemoveProject!(dirGroup.projectId!);
                            }}
                            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-danger hover:bg-danger-soft transition-colors"
                          >
                            <X className="h-3.5 w-3.5" />
                            <span>移出项目</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {hasThreads && (
                    <div className="cfx-acc-body">
                      <div className="cfx-acc-inner">
                        <div className="space-y-0.5 pt-0.5">
                          {visibleRows.map((thread) => {
                            const active = thread.id === activeThreadId;
                            const callInfo = callPartnerByThread.get(thread.id);
                            const hasPendingCall = pendingCallThreadIds.has(thread.id);
                            const pendingTotal =
                              (thread.pending_approvals ?? 0) + (hasPendingCall ? 1 : 0);
                            const prNum = extractPrNumber(thread.pr_url);
                            const previewPort = extractPreviewPort(thread.preview_url);
                            const isLocked = isThreadLocked(thread);
                            const isOnline = isServerOnline(thread);
                            const dotCls =
                              pendingTotal > 0 || thread.state === "waiting_approval"
                                ? "bg-warning animate-pulse"
                                : callInfo
                                  ? "bg-info animate-pulse"
                                  : thread.state === "error"
                                    ? "bg-danger"
                                    : isOnline
                                      ? "bg-success"
                                      : "bg-neutral/50";

                            return (
                              <button
                                key={thread.id}
                                type="button"
                                data-testid={`sidebar-thread-${thread.id}`}
                                onClick={() => onSelectThread(thread.id)}
                                className={`flex w-full flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left transition-colors ${
                                  active
                                    ? "border-line-strong bg-tile-active text-ink"
                                    : isOnline || isLocked || thread.kind === "managed"
                                      ? "border-transparent bg-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                                      : "border-transparent bg-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
                                }`}
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
                                    <span className="relative inline-flex shrink-0">
                                      <RuntimeBadge
                                        runtime={thread.runtime}
                                        sourceVariant={thread.source_variant}
                                        size="sm"
                                        className={!isOnline && !isLocked && !active ? "opacity-75" : ""}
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
                                      title={
                                        thread.lock?.reason === "waiting_user_input"
                                          ? "会话正在等待用户选择/输入，输入区已锁定"
                                          : "会话运行中，输入区已锁定"
                                      }
                                      className="inline-flex shrink-0 items-center gap-0.5 rounded bg-warning-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-warning"
                                    >
                                      <Lock className="h-2.5 w-2.5 animate-pulse" />
                                      {thread.lock?.reason === "waiting_user_input"
                                        ? "等待选择"
                                        : "运行"}
                                    </span>
                                  ) : hostGroup.isRemote ? (
                                    <span className="shrink-0 rounded bg-info-soft px-1.5 py-0.5 font-mono text-2xs text-info">
                                      远程
                                    </span>
                                  ) : thread.kind === "external" && isOnline ? (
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
                                    {runtimeBaseLabel(thread.runtime)}
                                  </span>
                                  {(() => {
                                    const tag = sourceVariantTag(thread.source_variant);
                                    if (!tag) return null;
                                    return (
                                      <span
                                        data-testid={`sidebar-source-variant-${thread.id}`}
                                        className={`shrink-0 rounded px-1 py-0.2 font-mono text-2xs ${
                                          tag === "App" || tag === "IDE"
                                            ? "bg-info-soft text-info"
                                            : "bg-tile text-ink-faint"
                                        }`}
                                      >
                                        {tag}
                                      </span>
                                    );
                                  })()}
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
                                  <div className="flex items-center justify-between gap-1 pl-6 text-2xs text-info">
                                    <span className="truncate">⇄ {callInfo.partnerName}</span>
                                    <span className="shrink-0 font-mono">
                                      hop {callInfo.hop}/5
                                    </span>
                                  </div>
                                )}
                              </button>
                            );
                          })}

                          {filter === "all" && (hiddenCount > 0 || (isExpanded && dirGroup.threads.length > cap)) && (
                            <button
                              type="button"
                              data-testid={`dir-expand-more-${dirGroup.dirName}`}
                              onClick={() =>
                                setExpandedDirs((prev) => ({ ...prev, [dirKey]: !prev[dirKey] }))
                              }
                              className="w-full rounded px-2 py-1 text-left font-mono text-2xs text-ink-faint hover:bg-tile-hover hover:text-ink transition-colors"
                            >
                              {isExpanded ? "收起历史会话" : `展开其余 ${hiddenCount} 条历史`}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            };

            return (
              <div
                key={hostKey}
                data-testid={`sidebar-host-${hostGroup.host}`}
                data-open={hostOpen ? "true" : "false"}
                data-menu-open={openMenuDirKey?.startsWith(`dir:${hostGroup.host}:`) ? "true" : undefined}
                className="cfx-acc-group"
              >
                <div className="cfx-acc-head flex items-center gap-1">
                  <button
                    type="button"
                    aria-expanded={hostOpen}
                    onClick={() => toggleGroup(hostKey)}
                    className={`flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-[5px] px-2 py-1 text-left transition-colors hover:bg-tile-hover ${
                      singleLocalHost ? "text-2xs text-ink-faint" : "text-xs"
                    }`}
                  >
                    <span
                      className={`inline-flex min-w-0 items-center gap-1.5 font-semibold ${
                        hostGroup.isRemote
                          ? "text-info"
                          : singleLocalHost
                            ? "text-ink-faint"
                            : "text-ink"
                      }`}
                    >
                      {!singleLocalHost && (
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            hostGroup.isRemote ? "bg-info" : "bg-success"
                          }`}
                        />
                      )}
                      <span className="truncate">
                        {singleLocalHost
                          ? `项目工作区 · ${hostGroup.host}`
                          : `${hostGroup.host} · ${hostGroup.isRemote ? "远程" : "本机"}`}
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
                  {!hostGroup.isRemote && onOpenAddProject && (
                    <button
                      type="button"
                      data-testid="sidebar-add-project-btn"
                      title="添加项目目录"
                      onClick={onOpenAddProject}
                      className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded px-1.5 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink transition-colors"
                    >
                      <Plus className="h-3 w-3" />
                      <span>添加项目</span>
                    </button>
                  )}
                </div>

                <div className="cfx-acc-body">
                  <div className="cfx-acc-inner">
                    <div className="space-y-1 pt-0.5">
                      {primaryDirs.map(renderDirGroup)}

                      {noiseDirs.length > 0 && (
                        <div className="pt-1">
                          {primaryDirs.length > 0 && (
                            <button
                              type="button"
                              data-testid="sidebar-other-dirs-toggle"
                              aria-expanded={otherOpen}
                              onClick={() =>
                                setShowOtherDirs((prev) => ({
                                  ...prev,
                                  [hostKey]: !prev[hostKey],
                                }))
                              }
                              className="flex w-full items-center justify-between gap-1 rounded-[5px] px-2 py-1 text-left text-2xs text-ink-faint hover:bg-tile-hover hover:text-ink transition-colors"
                            >
                              <span>其他目录</span>
                              <span className="font-mono tabular-nums">{noiseDirs.length}</span>
                            </button>
                          )}
                          {otherOpen && (
                            <div className="space-y-1 pt-0.5">
                              {noiseDirs.map(renderDirGroup)}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Session import footer: modal launcher when provided, legacy inline panel fallback */}
        {onOpenImportSessions ? (
          <div className="shrink-0 border-t border-line p-2">
            <button
              type="button"
              data-testid="sidebar-import-sessions-btn"
              onClick={() => onOpenImportSessions(null)}
              className="flex h-7 w-full items-center justify-between gap-1.5 rounded-md border border-line bg-elev px-2.5 text-2xs font-medium text-ink-muted hover:border-line-strong hover:bg-tile-hover hover:text-ink transition-colors"
            >
              <span className="inline-flex items-center gap-1.5">
                <Download className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                <span>导入会话</span>
              </span>
            </button>
          </div>
        ) : (
          <ArchiveSearchPanel onSelectThread={onSelectThread} />
        )}
      </div>
    </aside>
  );
});
