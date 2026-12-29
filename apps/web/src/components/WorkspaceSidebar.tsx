import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type {
  AgentThread,
  AppErrorPayload,
  CliProbeEntry,
  Message,
  Project,
  RemoteNodeWorkspaceResponse,
  RuntimeId,
  TailscalePeerInfo,
} from "@conflux/shared";
import { Check, ChevronDown, Download, Monitor, MoreVertical, Plus, Search, Settings2, Wifi, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import {
  buildTailscaleConnectError,
  normalizeAppError,
  openErrorModal,
  type TailscaleConnectProbeOutcome,
} from "../errors";
import {
  compareThreadRecency,
  isCuratedWorkspaceThread,
  isLocalHostLabelFor,
  isMeaningfulSidebarThread,
  isThreadLocked,
  isThreadOnline,
  isVisibleInMachineWorkspace,
  machineIdForThread,
  normalizeDirKey,
  threadTier,
  workdirScope,
} from "../machine-scope";
import { useFederationNodes, useNetworkInfo } from "../hooks";
import { AnchoredPopover } from "./AnchoredPopover";
import {
  ConfluxLogo,
  RuntimeGlyph,
  runtimeBaseLabel,
} from "./brand-icons";
import { SessionRow, sessionPr } from "./SessionRow";

interface WorkspaceSidebarProps {
  collapsed: boolean;
  projects: Project[];
  threads: AgentThread[];
  activeCalls: Message[];
  activeThreadId: string | null;
  localHostname: string;
  isLoading?: boolean;
  loadFailed?: boolean;
  onRetryLoad?: () => void;
  onSelectThread: (threadId: string) => void;
  onOpenNewWorkspace: (prefillDir?: string) => void;
  curatedProjectsOnly?: boolean;
  onOpenAddProject?: () => void;
  onRemoveProject?: (projectId: number) => Promise<void> | void;
  onOpenImportSessions?: (dirPath?: string | null) => void;
  onDismissThread?: (threadId: string) => Promise<void> | void;
  onRenameThread?: (threadId: string, name: string) => Promise<void> | void;
  onAdoptThread?: (threadId: string, projectId: number) => Promise<void> | void;
  onPrefetchThread?: (thread: AgentThread) => void;
  onQuickCreateSession?: (workdir: string, runtime: RuntimeId) => Promise<void> | void;
  cliProbes?: CliProbeEntry[];
  activeMachine?: string;
  onSelectMachine?: (machineId: string) => void;
  remoteProjects?: Project[];
  remoteCliProbes?: CliProbeEntry[];
  onOpenNetworkSettings?: () => void;
}

export const SIDEBAR_MACHINE_FILTER_KEY = "conflux.sidebar_machine_filter.v1";

export function loadSavedMachineFilter(): string {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_MACHINE_FILTER_KEY)?.trim();
    if (!raw || raw === "all") return "local";
    return raw;
  } catch {
    return "local";
  }
}

export function saveMachineFilter(value: string): void {
  try {
    window.localStorage.setItem(SIDEBAR_MACHINE_FILTER_KEY, value);
  } catch { /* ignore */ }
}

function formatPeerHost(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname || baseUrl.replace(/^https?:\/\//, "");
  } catch {
    return baseUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

function peerAlreadyLinked(
  peer: TailscalePeerInfo,
  nodes: Array<{ base_url: string; hostname: string }>,
  manualPeers: string[],
): boolean {
  const peerIp = peer.tailscale_ip?.trim().toLowerCase() ?? "";
  const peerDns = peer.dns_name?.trim().replace(/\.$/, "").toLowerCase() ?? "";
  const peerHost = peer.hostname.trim().toLowerCase();
  for (const node of nodes) {
    const host = formatPeerHost(node.base_url).toLowerCase();
    const nodeName = node.hostname.trim().toLowerCase();
    if (peerIp && host === peerIp) return true;
    if (peerDns && (host === peerDns || nodeName === peerDns)) return true;
    if (peerHost && (host === peerHost || nodeName === peerHost)) return true;
  }
  for (const raw of manualPeers) {
    const host = formatPeerHost(raw).toLowerCase();
    if (peerIp && host === peerIp) return true;
    if (peerDns && host === peerDns) return true;
    if (peerHost && host === peerHost) return true;
  }
  return false;
}

const TAILSCALE_SERVE_GUIDANCE =
  "对方设备未把 Conflux 暴露到 Tailscale。请在对方设备打开 Conflux：设置 → Tailscale 组网 → 开启 HTTPS（tailscale serve）";

export type { TailscaleConnectProbeOutcome };

// Fact-layered connect failure copy delegated to the unified error layer so
// server probes (502 Serve upstream down, not-exposed, auth, offline) and UI
// share one single source of truth.
export function describeTailscaleConnectFailure(
  peer: TailscalePeerInfo,
  probe: TailscaleConnectProbeOutcome,
): string {
  return buildTailscaleConnectError(peer, probe).message;
}

/** 项目徽章固定多色识别色板：8 个跨语义色相的稳定身份色（深色底 + 白字两端可读），
 *  与按状态流转的语义令牌无关，故逐条标注 token-exception。 */
const PROJECT_BADGE_TONES = [
  "bg-rose-600/90 text-white", // token-exception: fixed per-project identity palette
  "bg-blue-600/90 text-white", // token-exception: fixed per-project identity palette
  "bg-amber-700/90 text-white", // token-exception: fixed per-project identity palette
  "bg-emerald-700/90 text-white", // token-exception: fixed per-project identity palette
  "bg-indigo-600/90 text-white", // token-exception: fixed per-project identity palette
  "bg-teal-700/90 text-white", // token-exception: fixed per-project identity palette
  "bg-orange-700/90 text-white", // token-exception: fixed per-project identity palette
  "bg-purple-600/90 text-white", // token-exception: fixed per-project identity palette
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

const normalizePathKey = normalizeDirKey;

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
  return workdirScope(thread);
}

const QUICK_LAUNCH_RUNTIMES: Array<{ id: RuntimeId; slug: string; label: string }> = [
  { id: "claude", slug: "claude", label: "Claude Code" },
  { id: "codex", slug: "codex", label: "Codex" },
  { id: "antigravity", slug: "agy", label: "Antigravity" },
];

const isServerOnline = isThreadOnline;

const EMPTY_PROJECTS: Project[] = [];

// Identify non-project noise directories (home dir, tool dotfiles like .codex /
export function isNoiseWorkspaceDir(dirPath: string, project?: Project | null): boolean {
  if (project?.is_git_repo) return false;
  const normalized = dirPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  if (/^[a-z]:\/users\/[^/]+$/i.test(normalized)) return true;
  if (/^\/(?:users|home)\/[^/]+$/i.test(normalized)) return true;
  if (lower === "/root") return true;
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

// Running / locked threads pin to the top, followed by live online, then recency.
function sortThreadRows(threads: AgentThread[]): AgentThread[] {
  return [...threads].sort((a, b) => threadTier(a) - threadTier(b) || compareThreadRecency(a, b));
}

export const WorkspaceSidebar = memo(function WorkspaceSidebar({
  collapsed,
  projects,
  threads,
  activeCalls,
  activeThreadId,
  localHostname,
  isLoading = false,
  loadFailed = false,
  onRetryLoad,
  onSelectThread,
  onOpenNewWorkspace,
  curatedProjectsOnly = false,
  onOpenAddProject,
  onRemoveProject,
  onOpenImportSessions,
  onDismissThread,
  onRenameThread,
  onAdoptThread,
  onPrefetchThread,
  onQuickCreateSession,
  cliProbes = [],
  activeMachine,
  onSelectMachine,
  remoteProjects,
  remoteCliProbes,
  onOpenNetworkSettings,
}: WorkspaceSidebarProps) {
  const remoteProjectsList = remoteProjects ?? EMPTY_PROJECTS;
  const remoteProjectsLoaded = remoteProjects !== undefined;
  const qc = useQueryClient();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const [searchClosed, setSearchClosed] = useState<Record<string, boolean>>({});
  const [normalClosed, setNormalClosed] = useState<Record<string, boolean>>({});
  const closedGroups = needle ? searchClosed : normalClosed;
  const setClosedGroups = needle ? setSearchClosed : setNormalClosed;
  const [showOtherDirs, setShowOtherDirs] = useState<Record<string, boolean>>({});
  const [openMenuDirKey, setOpenMenuDirKey] = useState<string | null>(null);
  const [openQuickLaunchDirKey, setOpenQuickLaunchDirKey] = useState<string | null>(null);
  const [quickLaunchBusyKey, setQuickLaunchBusyKey] = useState<string | null>(null);
  const [internalNodeFilter, setInternalNodeFilter] = useState<string>(() => loadSavedMachineFilter());
  const nodeFilter = activeMachine ?? internalNodeFilter;
  const setNodeFilterValue = useCallback(
    (next: string) => {
      if (onSelectMachine) {
        onSelectMachine(next);
        return;
      }
      setInternalNodeFilter(next);
      saveMachineFilter(next);
    },
    [onSelectMachine],
  );
  const [machineMenuOpen, setMachineMenuOpen] = useState(false);
  const [draggingThreadId, setDraggingThreadId] = useState<string | null>(null);
  const [dragOverDirKey, setDragOverDirKey] = useState<string | null>(null);
  const [connectingPeerKey, setConnectingPeerKey] = useState<string | null>(null);
  const [machineConnectError, setMachineConnectError] = useState<string | null>(null);
  const [machineConnectErrorPayload, setMachineConnectErrorPayload] =
    useState<{ error: AppErrorPayload; peer: TailscalePeerInfo } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const runSidebarAction = (
    label: string,
    run: () => Promise<unknown> | void,
    onSettled?: () => void,
  ) => {
    setActionError(null);
    const fail = (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(`${label}失败：${msg || "请稍后重试"}`);
    };
    let result: Promise<unknown> | void;
    try {
      result = run();
    } catch (err) {
      fail(err);
      onSettled?.();
      return;
    }
    Promise.resolve(result)
      .catch(fail)
      .finally(() => onSettled?.());
  };
  const machineTriggerRef = useRef<HTMLButtonElement | null>(null);
  const federationQuery = useFederationNodes();
  const networkQuery = useNetworkInfo();
  const federationNodes = useMemo(
    () => federationQuery.data?.nodes ?? [],
    [federationQuery.data?.nodes],
  );
  const manualPeers = useMemo(
    () => federationQuery.data?.settings?.manual_peers ?? [],
    [federationQuery.data?.settings?.manual_peers],
  );
  const tailscale = networkQuery.data?.tailscale ?? null;
  const localPort = networkQuery.data?.port ?? 9527;

  const localLabel = localHostname || "localhost";
  const isLocalHostLabel = useCallback(
    (h: string | null | undefined) => isLocalHostLabelFor(h, localLabel),
    [localLabel],
  );

  const selectMachine = useCallback(
    (next: string) => {
      setNodeFilterValue(next);
      setMachineMenuOpen(false);
      setMachineConnectError(null);
    },
    [setNodeFilterValue],
  );

  const directRemoteHosts = useMemo(() => {
    const map = new Map<string, { key: string; host: string; count: number }>();
    for (const t of threads) {
      if (t.remote_node_id || t.id.startsWith("remote::") || isLocalHostLabel(t.host)) continue;
      const host = t.host.trim();
      const key = `host:${host.toLowerCase()}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, { key, host, count: 1 });
      }
    }
    return Array.from(map.values()).sort((a, b) => a.host.localeCompare(b.host));
  }, [threads, isLocalHostLabel]);

  useEffect(() => {
    if (!federationQuery.isSuccess) return;
    if (nodeFilter === "local") return;
    if (nodeFilter.startsWith("host:")) {
      if (!directRemoteHosts.some((h) => h.key === nodeFilter)) {
        setNodeFilterValue("local");
      }
      return;
    }
    const existsInNodes = federationNodes.some((n) => n.node_id === nodeFilter);
    const existsInThreads = threads.some((t) => t.remote_node_id === nodeFilter);
    if (!existsInNodes && !existsInThreads) {
      setNodeFilterValue("local");
    }
  }, [nodeFilter, federationQuery.isSuccess, federationNodes, directRemoteHosts, threads, setNodeFilterValue]);

  const unlinkedTailscalePeers = useMemo(() => {
    if (!tailscale?.running || !Array.isArray(tailscale.peers)) return [];
    return tailscale.peers
      .filter(
        (peer) =>
          Boolean(peer.tailscale_ip || peer.conflux_url) &&
          !peerAlreadyLinked(peer, federationNodes, manualPeers),
      )
      .sort(
        (a, b) =>
          Number(b.conflux_detected) - Number(a.conflux_detected) ||
          Number(b.online) - Number(a.online) ||
          a.hostname.localeCompare(b.hostname),
      );
  }, [tailscale, federationNodes, manualPeers]);

  const handleConnectTailscalePeer = async (peer: TailscalePeerInfo) => {
    const peerKey = peer.tailscale_ip || peer.id || peer.hostname;
    const retryPeer = () => handleConnectTailscalePeer(peer);
    if (!peer.online) {
      const appErr = buildTailscaleConnectError(peer, { ok: false }, localPort);
      setMachineConnectError(appErr.message);
      setMachineConnectErrorPayload({ error: appErr, peer });
      openErrorModal(appErr, { retryLabel: "重新检测", onRetry: retryPeer });
      return;
    }
    const explicitUrl = peer.conflux_url?.trim() || "";
    const peerIp = peer.tailscale_ip?.trim() || "";
    if (!explicitUrl && !peerIp) return;
    setConnectingPeerKey(peerKey);
    setMachineConnectError(null);
    setMachineConnectErrorPayload(null);
    try {
      const probe = await api.testFederationNode(
        explicitUrl
          ? { base_url: explicitUrl, hostname: peer.hostname }
          : {
              tailscale_ip: peerIp,
              hostname: peer.hostname,
              ...(peer.dns_name ? { dns_name: peer.dns_name } : {}),
              ...(localPort ? { port: localPort } : {}),
            },
      );
      if (!probe.ok) {
        const appErr = buildTailscaleConnectError(peer, probe, localPort);
        setMachineConnectError(appErr.message);
        setMachineConnectErrorPayload({ error: appErr, peer });
        openErrorModal(appErr, { retryLabel: "重新检测", onRetry: retryPeer });
        return;
      }
      const peerUrl = probe.base_url || explicitUrl || `http://${peerIp}:${localPort}`;
      const nextPeers = Array.from(new Set([...manualPeers, peerUrl]));
      await api.saveFederationSettings({ manual_peers: nextPeers });
      await api.refreshFederationDiscovery();
      if (probe.node_id) {
        await qc.cancelQueries({ queryKey: ["federation-nodes"] });
        qc.setQueryData<Awaited<ReturnType<typeof api.getFederationNodes>>>(
          ["federation-nodes"],
          (prev) => {
            const existingNodes = prev?.nodes ?? [];
            const optimisticNode = {
              node_id: probe.node_id!,
              base_url: peerUrl,
              hostname: probe.hostname || peer.hostname,
              connected: true,
              thread_count: probe.active_threads ?? 0,
            };
            const merged = existingNodes.some((n) => n.node_id === probe.node_id)
              ? existingNodes.map((n) => (n.node_id === probe.node_id ? optimisticNode : n))
              : [...existingNodes, optimisticNode];
            return {
              nodes: merged,
              settings: {
                manual_peers: nextPeers,
                has_secret: prev?.settings?.has_secret ?? false,
                auto_discovery: prev?.settings?.auto_discovery ?? true,
              },
            };
          },
        );
      }
      selectMachine(probe.node_id || "local");
      void qc.invalidateQueries({ queryKey: ["federation-nodes"] });
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
    } catch (err) {
      const normalized = normalizeAppError(err, {
        title: `无法连接 ${peer.hostname}`,
        severity: "modal",
        retryable: true,
        retryLabel: "重新检测",
        onRetry: retryPeer,
      });
      setMachineConnectError(`无法连接 ${peer.hostname}：${normalized.message}`);
      setMachineConnectErrorPayload({ error: normalized, peer });
      openErrorModal(normalized, { retryLabel: "重新检测", onRetry: retryPeer });
    } finally {
      setConnectingPeerKey(null);
    }
  };

  const effectiveCliProbes =
    nodeFilter !== "local" && remoteCliProbes !== undefined ? remoteCliProbes : cliProbes;

  const probeByRuntime = useMemo(() => {
    const map = new Map<RuntimeId, CliProbeEntry>();
    for (const p of effectiveCliProbes) map.set(p.runtime, p);
    return map;
  }, [effectiveCliProbes]);

  const quickLaunchRuntimes = useMemo(
    () =>
      probeByRuntime.get("acp")?.available
        ? [...QUICK_LAUNCH_RUNTIMES, { id: "acp" as RuntimeId, slug: "acp", label: "ACP Agent" }]
        : QUICK_LAUNCH_RUNTIMES,
    [probeByRuntime],
  );

  useEffect(() => {
    if (!openMenuDirKey && !openQuickLaunchDirKey) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as Element | null;
      if (target?.closest?.("[data-dir-menu-root]")) return;
      setOpenMenuDirKey(null);
      setOpenQuickLaunchDirKey(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenMenuDirKey(null);
        setOpenQuickLaunchDirKey(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuDirKey, openQuickLaunchDirKey]);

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

  const remoteProjectsById = useMemo(() => {
    const m = new Map<number, Project>();
    for (const p of remoteProjectsList) m.set(p.id, p);
    return m;
  }, [remoteProjectsList]);

  const remoteProjectsByPath = useMemo(() => {
    const m = new Map<string, Project>();
    for (const p of remoteProjectsList) {
      m.set(p.root_path, p);
      m.set(normalizePathKey(p.root_path), p);
    }
    return m;
  }, [remoteProjectsList]);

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

  const attentionThreadIds = useMemo(
    () => new Set<string>([...pendingCallThreadIds, ...callPartnerByThread.keys()]),
    [pendingCallThreadIds, callPartnerByThread],
  );

  const scopedThreads = useMemo(() => {
    const meaningful = threads.filter((t) =>
      isMeaningfulSidebarThread(t, { activeThreadId, attentionThreadIds }),
    );
    const matching = needle ? meaningful.filter(t => {
      const pr = sessionPr(t);
      return [t.name, t.workdir, t.project_name, t.worktree_branch, t.base_branch,
        runtimeBaseLabel(t.runtime), t.runtime, t.source_variant, t.tag, pr && "PR #" + pr]
        .some(value => value?.toLowerCase().includes(needle));
    }) : meaningful;
    if (nodeFilter === "local") {
      return matching.filter(
        (t) => !t.id.startsWith("remote::") && !t.remote_node_id && isLocalHostLabel(t.host),
      );
    }
    if (nodeFilter.startsWith("host:")) {
      return matching.filter(
        (t) =>
          !t.id.startsWith("remote::") &&
          !t.remote_node_id &&
          !isLocalHostLabel(t.host) &&
          `host:${t.host.trim().toLowerCase()}` === nodeFilter,
      );
    }
    return matching.filter((t) => t.remote_node_id === nodeFilter);
  }, [threads, activeThreadId, nodeFilter, needle, attentionThreadIds, isLocalHostLabel]);

  const liveInboxThreads = useMemo(() => {
    const items = scopedThreads.filter(
      (t) =>
        (t.origin === "delegated"
          ? (t.pending_approvals ?? 0) > 0 || pendingCallThreadIds.has(t.id)
          : true) &&
        ((t.pending_approvals ?? 0) > 0 ||
          pendingCallThreadIds.has(t.id) ||
          callPartnerByThread.has(t.id) ||
          isThreadLocked(t) ||
          isServerOnline(t)),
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
  }, [scopedThreads, callPartnerByThread, pendingCallThreadIds]);

  const hostTree = useMemo(() => {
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

    if (!needle && nodeFilter === "local") {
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

    if (!needle && nodeFilter !== "local" && !nodeFilter.startsWith("host:") && remoteProjectsList.length > 0) {
      const nodeMeta = federationNodes.find((n) => n.node_id === nodeFilter);
      const nodeKey = `node:${nodeFilter}`;
      let hostEntry = hosts.get(nodeKey);
      if (!hostEntry) {
        hostEntry = {
          key: nodeKey,
          nodeId: nodeFilter,
          host: nodeMeta?.hostname || "remote node",
          isRemote: true,
          dirs: new Map(),
        };
        hosts.set(nodeKey, hostEntry);
      }
      for (const proj of remoteProjectsList) {
        if (!hostEntry.dirs.has(proj.root_path)) {
          hostEntry.dirs.set(proj.root_path, {
            dirPath: proj.root_path,
            dirName: proj.name || dirDisplayName(proj.root_path),
            projectId: proj.id,
            isNoise: false,
            isGitRepo: true,
            threads: [],
          });
        }
      }
    }

    for (const thread of scopedThreads) {
      if (thread.origin === "delegated" && thread.id !== activeThreadId) {
        continue;
      }
      if (curatedProjectsOnly && !isCuratedWorkspaceThread(thread)) {
        continue;
      }
      const hostEntry = entryFor(thread);
      const isFederationHost = hostEntry.nodeId !== null;
      const hostProjectsById = isFederationHost ? remoteProjectsById : projectsById;
      const hostProjectsByPath = isFederationHost ? remoteProjectsByPath : projectsByPath;
      const rawDirPath = baseWorkdirKey(thread, hostProjectsById);
      const matchedProj =
        (thread.project_id != null ? hostProjectsById.get(thread.project_id) : null) ??
        hostProjectsByPath.get(rawDirPath) ??
        hostProjectsByPath.get(normalizePathKey(rawDirPath)) ??
        null;
      const hostHasCuratedRegistry =
        hostEntry.key === "local" || (isFederationHost && remoteProjectsLoaded);
      if (curatedProjectsOnly && hostHasCuratedRegistry && !matchedProj) {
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
      const sortedDirs = Array.from(host.dirs.values())
        .filter(
          (dir) =>
            dir.threads.length > 0 ||
            dir.isGitRepo ||
            ((curatedProjectsOnly || host.isRemote) && dir.projectId !== null),
        )
        .map((dir) => ({
          ...dir,
          threads: sortThreadRows(dir.threads),
        }));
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
    return ordered.filter((h) => h.dirs.size > 0);
  }, [
    scopedThreads,
    needle,
    projects,
    projectsById,
    projectsByPath,
    remoteProjectsById,
    remoteProjectsByPath,
    localLabel,
    isLocalHostLabel,
    nodeFilter,
    federationNodes,
    remoteProjectsList,
    remoteProjectsLoaded,
    activeThreadId,
    curatedProjectsOnly,
  ]);

  const visibleThreadCountByMachine = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of threads) {
      if (!isMeaningfulSidebarThread(t, { activeThreadId, attentionThreadIds })) {
        continue;
      }
      const machine = machineIdForThread(t, localLabel);
      if (machine.startsWith("host:")) continue;
      const machineProjects =
        machine === nodeFilter
          ? remoteProjects
          : qc.getQueryData<RemoteNodeWorkspaceResponse>(["remote-node-workspace", machine])
              ?.projects;
      if (
        !isVisibleInMachineWorkspace(t, {
          localHostname: localLabel,
          localProjects: projects,
          remoteProjects: machineProjects,
          curatedProjectsOnly,
          activeThreadId,
          attentionThreadIds,
        })
      ) {
        continue;
      }
      counts.set(machine, (counts.get(machine) ?? 0) + 1);
    }
    return counts;
  }, [
    threads,
    activeThreadId,
    attentionThreadIds,
    localLabel,
    projects,
    remoteProjects,
    curatedProjectsOnly,
    nodeFilter,
    qc,
  ]);
  const localThreadCount = visibleThreadCountByMachine.get("local") ?? 0;
  const onlineUnlinkedTailscaleCount = useMemo(
    () => unlinkedTailscalePeers.filter((p) => p.online).length,
    [unlinkedTailscalePeers],
  );
  const selectedFederationNode = useMemo(
    () => federationNodes.find((n) => n.node_id === nodeFilter) ?? null,
    [federationNodes, nodeFilter],
  );
  const selectedDirectHost = useMemo(
    () => directRemoteHosts.find((h) => h.key === nodeFilter) ?? null,
    [directRemoteHosts, nodeFilter],
  );
  const isViewingRemote = nodeFilter !== "local";
  const remoteCreateBlocked = Boolean(
    isViewingRemote && (!selectedFederationNode || !selectedFederationNode.connected),
  );

  const switcherLabel = useMemo(() => {
    if (selectedFederationNode) {
      return `${selectedFederationNode.hostname || formatPeerHost(selectedFederationNode.base_url)} · 远程`;
    }
    if (selectedDirectHost) return `${selectedDirectHost.host} · 远程`;
    return `${localLabel} · 本机`;
  }, [localLabel, selectedFederationNode, selectedDirectHost]);

  const switcherDotTone = useMemo(() => {
    if (selectedFederationNode) {
      return selectedFederationNode.connected ? "bg-success" : "bg-danger";
    }
    if (selectedDirectHost) return "bg-info";
    return "bg-success";
  }, [selectedFederationNode, selectedDirectHost]);

  function sessionRow(thread: AgentThread, inbox: boolean, project: string) {
    const isRemote = Boolean(thread.remote_node_id || thread.id.startsWith("remote::"));
    const remoteDisconnected = Boolean(selectedFederationNode && !selectedFederationNode.connected);
    const canDragToProject = inbox && Boolean(onAdoptThread) && (!isRemote || !remoteDisconnected);
    return (
      <SessionRow
        key={thread.id}
        thread={thread}
        project={project}
        inbox={inbox}
        active={thread.id === activeThreadId}
        detailed={false}
        online={isServerOnline(thread)}
        locked={isThreadLocked(thread)}
        pending={(thread.pending_approvals ?? 0) + Number(pendingCallThreadIds.has(thread.id))}
        call={callPartnerByThread.get(thread.id)}
        draggable={canDragToProject}
        onDragStart={
          canDragToProject
            ? (e: DragEvent<HTMLButtonElement>) => {
                setDraggingThreadId(thread.id);
                e.dataTransfer?.setData("application/x-conflux-thread-id", thread.id);
                e.dataTransfer?.setData("text/plain", thread.id);
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
              }
            : undefined
        }
        onDragEnd={
          canDragToProject
            ? () => {
                setDraggingThreadId(null);
                setDragOverDirKey(null);
              }
            : undefined
        }
        onSelect={onSelectThread}
        onDismiss={
          inbox || isRemote || !onDismissThread
            ? undefined
            : (id) => runSidebarAction("移除会话", () => onDismissThread(id))
        }
        onRename={
          isRemote || !onRenameThread
            ? undefined
            : (id, name) => runSidebarAction("重命名", () => onRenameThread(id, name))
        }
        onPrefetch={onPrefetchThread}
      />
    );
  }

  const toggleGroup = (key: string) => {
    setClosedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <aside
      data-testid="workspace-sidebar"
      className={`cfx-sidebar cfx-skin-sidebar border-r border-line/60 bg-paper ${collapsed ? "is-collapsed" : ""}`}
    >
      <div className="cfx-sidebar-inner flex flex-col">
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 px-3.5">
          <span className="text-[13px] font-semibold tracking-tight text-ink">工作区</span>
          <button
            type="button"
            data-testid="sidebar-new-workspace-btn"
            disabled={remoteCreateBlocked}
            title={
              remoteCreateBlocked
                ? selectedFederationNode
                  ? `${selectedFederationNode.hostname} 已断线，无法新建远程会话`
                  : "直连远程主机暂不支持新建会话"
                : selectedFederationNode
                  ? `在 ${selectedFederationNode.hostname} 上新建远程会话`
                  : "新建会话"
            }
            onClick={() => onOpenNewWorkspace()}
            className="cfx-tactile-primary inline-flex h-7 items-center gap-1 rounded-full bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-45 transition-colors"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建</span>
          </button>
        </div>

        <label className="mx-3 mb-2 flex h-8 shrink-0 items-center gap-2 rounded-xl border border-transparent bg-elev/80 px-2.5 text-ink-muted transition-colors focus-within:border-line-strong focus-within:bg-surface">
          <Search size={14} className="shrink-0 opacity-70" />
          <input type="search" aria-label="搜索会话或 PR" placeholder="搜索会话或 PR" value={query}
            onChange={event => { setQuery(event.target.value); setSearchClosed({}); }}
            className="min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none" />
        </label>

        {actionError && (
          <div
            role="alert"
            data-testid="sidebar-action-error"
            className="mx-3 mb-2 flex shrink-0 items-start gap-1.5 rounded-lg border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-2xs text-danger"
          >
            <span className="min-w-0 flex-1 break-all leading-relaxed">{actionError}</span>
            <button
              type="button"
              aria-label="关闭错误提示"
              title="关闭错误提示"
              onClick={() => setActionError(null)}
              className="mt-px inline-flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-danger/15"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        <div className="flex-1 space-y-2 overflow-y-auto overscroll-contain px-1.5 py-2">
          {liveInboxThreads.length > 0 && (
            <section
              data-testid="sidebar-live-inbox"
              aria-label="活跃与待处理会话"
              className="space-y-1 border-b border-line pb-2"
            >
              <div className="flex items-center px-1.5 py-0.5 text-2xs font-semibold text-ink-faint">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-1.5 w-1.5 rounded-full bg-success" />
                  <span>活跃与待处理</span>
                </span>
              </div>
              <div className="space-y-0.5">
                {liveInboxThreads.map(thread => {
                  const hostProjMap =
                    thread.remote_node_id ? remoteProjectsById : projectsById;
                  return sessionRow(
                    thread,
                    true,
                    dirDisplayName(baseWorkdirKey(thread, hostProjMap)),
                  );
                })}
              </div>
            </section>
          )}

          <div className="flex items-center justify-between gap-1.5 px-1">
            <button
              ref={machineTriggerRef}
              type="button"
              data-testid="sidebar-machine-switcher-btn"
              aria-haspopup="menu"
              aria-expanded={machineMenuOpen}
              onClick={() => {
                setMachineConnectError(null);
                setMachineMenuOpen((prev) => !prev);
              }}
              title="切换电脑或连接 Tailscale 节点"
              className={`inline-flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2 text-left text-2xs font-medium transition-colors ${
                machineMenuOpen
                  ? "border-line-strong bg-elev text-ink"
                  : isViewingRemote
                    ? "border-info/40 bg-info-soft/45 text-info hover:border-info/60"
                    : "border-line bg-surface text-ink hover:border-line-strong hover:bg-tile-hover"
              }`}
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${switcherDotTone}`} />
              <Monitor aria-hidden="true" className="h-3 w-3 shrink-0 opacity-75" />
              <span className="min-w-0 flex-1 truncate">{switcherLabel}</span>
              {!isViewingRemote && onlineUnlinkedTailscaleCount > 0 && (
                <span
                  data-testid="sidebar-tailscale-online-badge"
                  title={`${onlineUnlinkedTailscaleCount} 台 Tailscale 设备在线`}
                  className="shrink-0 font-mono text-2xs tabular-nums text-ink-muted"
                >
                  +{onlineUnlinkedTailscaleCount}
                </span>
              )}
              <ChevronDown
                aria-hidden="true"
                className={`h-3 w-3 shrink-0 opacity-70 transition-transform duration-150 ${
                  machineMenuOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            {!isViewingRemote && onOpenAddProject && (
              <button
                type="button"
                data-testid="sidebar-add-project-btn"
                aria-label="添加工作区"
                title="添加工作区"
                onClick={onOpenAddProject}
                className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink transition-colors"
              >
                <Plus className="h-3 w-3" />
                <span>工作区</span>
              </button>
            )}
          </div>

          <AnchoredPopover
            open={machineMenuOpen}
            onClose={() => setMachineMenuOpen(false)}
            anchorRef={machineTriggerRef}
            ariaLabel="切换工作区电脑"
            testId="sidebar-machine-switcher-popover"
            placement="bottom"
            align="left"
            width={264}
          >
            <div className="max-h-[360px] overflow-y-auto overscroll-contain p-1.5 text-xs">
              <div className="px-2 pb-1 pt-0.5 text-2xs font-semibold text-ink-faint">
                切换电脑
              </div>

              <button
                type="button"
                data-testid="machine-option-local"
                onClick={() => selectMachine("local")}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                  nodeFilter === "local"
                    ? "bg-elev font-medium text-ink"
                    : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <span className="h-2 w-2 shrink-0 rounded-full bg-success" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs">{localLabel}</span>
                    <span className="shrink-0 rounded bg-tile px-1 py-0.2 text-2xs text-ink-faint">
                      本机
                    </span>
                  </div>
                  <div className="truncate font-mono text-2xs text-ink-faint">
                    {tailscale?.self_ip ? `${tailscale.self_ip} · ` : ""}
                    {localThreadCount} 个会话
                  </div>
                </div>
                {nodeFilter === "local" && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
              </button>

              {federationNodes.map((node) => {
                const active = nodeFilter === node.node_id;
                const hostAddr = formatPeerHost(node.base_url);
                const label = node.hostname || hostAddr;
                const visibleCount = visibleThreadCountByMachine.get(node.node_id) ?? 0;
                return (
                  <button
                    key={node.node_id}
                    type="button"
                    data-testid={`machine-option-node-${node.node_id}`}
                    onClick={() => selectMachine(node.node_id)}
                    className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-elev font-medium text-ink"
                        : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        node.connected ? "bg-success" : "bg-danger"
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs">{label}</span>
                        {!node.connected && (
                          <span className="shrink-0 rounded bg-danger-soft px-1 py-0.2 text-2xs text-danger">
                            已断线
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-2xs text-ink-faint">
                        {hostAddr} · {visibleCount} 个会话
                      </div>
                    </div>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                  </button>
                );
              })}

              {directRemoteHosts.map((remote) => {
                const active = nodeFilter === remote.key;
                return (
                  <button
                    key={remote.key}
                    type="button"
                    data-testid={`machine-option-host-${remote.host}`}
                    onClick={() => selectMachine(remote.key)}
                    className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-elev font-medium text-ink"
                        : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full bg-info" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs">{remote.host}</div>
                      <div className="truncate text-2xs text-ink-faint">
                        远程直连 · {remote.count} 个会话
                      </div>
                    </div>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                  </button>
                );
              })}

              {unlinkedTailscalePeers.length > 0 && (
                <div className="mt-1.5 border-t border-line pt-1.5">
                  <div className="flex items-center gap-1.5 px-2 pb-1 text-2xs font-semibold text-ink-faint">
                    <Wifi className="h-3 w-3" />
                    <span>Tailscale 设备</span>
                  </div>
                  {machineConnectError && (
                    <div
                      data-testid="machine-connect-error"
                      className="mx-1 mb-1.5 space-y-1 rounded-md border border-danger/30 bg-danger-soft px-2 py-1.5 text-2xs text-danger"
                    >
                      <div className="break-words leading-relaxed">{machineConnectError}</div>
                      {machineConnectErrorPayload && (
                        <button
                          type="button"
                          data-testid="machine-connect-error-detail-btn"
                          onClick={() =>
                            openErrorModal(machineConnectErrorPayload.error, {
                              retryLabel: "重新检测",
                              onRetry: () =>
                                handleConnectTailscalePeer(machineConnectErrorPayload.peer),
                            })
                          }
                          className="text-2xs font-medium underline hover:opacity-80"
                        >
                          查看诊断与修复命令
                        </button>
                      )}
                    </div>
                  )}
                  <div className="space-y-0.5">
                    {unlinkedTailscalePeers.map((peer) => {
                      const peerKey = peer.tailscale_ip || peer.id || peer.hostname;
                      const busy = connectingPeerKey === peerKey;
                      return (
                        <div
                          key={peerKey}
                          data-testid={`machine-tailscale-peer-${peerKey}`}
                          className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-tile-hover"
                        >
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              peer.online ? "bg-success" : "bg-neutral"
                            }`}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs text-ink">{peer.hostname}</div>
                            <div className="truncate font-mono text-2xs text-ink-faint">
                              {peer.tailscale_ip}
                              {peer.conflux_detected
                                ? " · Conflux 就绪"
                                : peer.online
                                  ? " · 未暴露"
                                  : peer.os
                                    ? ` · ${peer.os}`
                                    : ""}
                            </div>
                          </div>
                          {peer.online ? (
                            peer.conflux_detected ? (
                              <button
                                type="button"
                                data-testid={`machine-tailscale-connect-${peerKey}`}
                                disabled={busy}
                                onClick={() => void handleConnectTailscalePeer(peer)}
                                className="h-6 shrink-0 rounded-md border border-line-strong bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-active disabled:opacity-40"
                              >
                                {busy ? "连接中…" : "连接"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                data-testid={`machine-tailscale-recheck-${peerKey}`}
                                disabled={busy}
                                title={`${TAILSCALE_SERVE_GUIDANCE}。命令行自部署可用 -H 0.0.0.0 启动暴露`}
                                onClick={() => void handleConnectTailscalePeer(peer)}
                                className="h-6 shrink-0 rounded-md border border-line px-2 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-40 transition-colors"
                              >
                                {busy ? "检测中…" : "重新检测"}
                              </button>
                            )
                          ) : (
                            <span className="shrink-0 px-1 text-2xs text-ink-faint">离线</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {onOpenNetworkSettings && (
                <div className="mt-1.5 border-t border-line pt-1">
                  <button
                    type="button"
                    data-testid="machine-switcher-manage-btn"
                    onClick={() => {
                      setMachineMenuOpen(false);
                      onOpenNetworkSettings();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink transition-colors"
                  >
                    <Settings2 className="h-3.5 w-3.5 shrink-0" />
                    <span>管理多机联邦与 Tailscale</span>
                  </button>
                </div>
              )}
            </div>
          </AnchoredPopover>

          {isLoading ? (
            <div
              data-testid="sidebar-loading-skeleton"
              role="status"
              aria-busy="true"
              aria-label="正在加载工作区"
              className="space-y-2 px-2 py-2"
            >
              <span className="block h-8 animate-pulse rounded-xl bg-tile" />
              <span className="block h-8 w-11/12 animate-pulse rounded-xl bg-tile" />
              <span className="block h-8 w-4/6 animate-pulse rounded-xl bg-tile" />
              <span className="mt-4 block h-8 w-5/6 animate-pulse rounded-xl bg-tile" />
              <span className="block h-8 w-3/6 animate-pulse rounded-xl bg-tile" />
            </div>
          ) : loadFailed ? (
            <div
              data-testid="sidebar-load-failed"
              className="flex flex-col items-center gap-2 px-3 py-5 text-center"
            >
              <span className="text-xs font-medium text-ink-muted">工作区加载失败</span>
              {onRetryLoad && (
                <button
                  type="button"
                  data-testid="sidebar-retry-btn"
                  onClick={onRetryLoad}
                  className="h-7 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                >
                  重试
                </button>
              )}
            </div>
          ) : needle && !hostTree.length && !liveInboxThreads.length ? (
            <div className="py-5 text-center text-xs text-ink-faint">没有匹配的会话</div>
          ) : isViewingRemote && hostTree.length === 0 ? (
            <div
              data-testid="sidebar-remote-empty"
              className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-line-strong bg-surface/50 px-3 py-5 text-center"
            >
              <span className="text-xs font-medium text-ink-muted">该电脑暂无活跃会话</span>
              {selectedFederationNode && !selectedFederationNode.connected && (
                <span className="rounded bg-danger-soft px-1.5 py-0.5 text-2xs font-medium text-danger">
                  已断线 · 只读锁定
                </span>
              )}
              {selectedFederationNode?.connected && onOpenImportSessions && (
                <button
                  type="button"
                  data-testid="sidebar-remote-import-btn"
                  onClick={() => onOpenImportSessions(null)}
                  className="mt-1 inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>导入会话</span>
                </button>
              )}
              <button
                type="button"
                data-testid="sidebar-switch-local-btn"
                onClick={() => selectMachine("local")}
                className="mt-1 h-7 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover"
              >
                切回本机
              </button>
            </div>
          ) : curatedProjectsOnly && projects.length === 0 && nodeFilter === "local" ? (
            <section className="space-y-1.5" aria-label="项目工作区">
              <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-line-strong bg-surface/50 px-3 py-4 text-center">
                <span className="text-xs font-medium text-ink-muted">暂无工作区</span>
                <span className="text-2xs text-ink-faint">点击「+ 工作区」添加目录</span>
              </div>
            </section>
          ) : hostTree.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-ink-faint">
              暂无匹配的工作区，点击右上角「+ 新建」开始。
            </div>
          ) : null}

          {hostTree.map((hostGroup) => {
            const hostKey = hostGroup.key;
            const allDirs = Array.from(hostGroup.dirs.values());
            const primaryDirs = allDirs.filter((d) => !d.isNoise);
            const noiseDirs = allDirs.filter((d) => d.isNoise);
            const otherOpen =
              Boolean(needle) || Boolean(showOtherDirs[hostKey]) || primaryDirs.length === 0;
            const hostDisconnected =
              hostGroup.isRemote &&
              federationNodes.some(
                (n) =>
                  !n.connected &&
                  (hostGroup.nodeId ? n.node_id === hostGroup.nodeId : n.hostname === hostGroup.host),
              );

            const renderDirGroup = (dirGroup: (typeof allDirs)[number]) => {
              const dirKey = `dir:${hostGroup.host}:${dirGroup.dirPath}`;
              const hasThreads = dirGroup.threads.length > 0;
              const dirOpen = hasThreads && !closedGroups[dirKey];

              const canImport = Boolean(
                onOpenImportSessions &&
                  (!hostGroup.isRemote ||
                    (selectedFederationNode?.connected &&
                      hostGroup.nodeId === selectedFederationNode.node_id)),
              );
              const canRemove = Boolean(
                !hostGroup.isRemote && curatedProjectsOnly && dirGroup.projectId !== null && onRemoveProject,
              );
              const canQuickCreate = Boolean(
                !hostGroup.isRemote ||
                  (selectedFederationNode?.connected && hostGroup.nodeId === selectedFederationNode.node_id),
              );
              const hasOverflowMenu = canImport || canRemove;
              const menuOpen = openMenuDirKey === dirKey;
              const quickLaunchOpen = openQuickLaunchDirKey === dirKey;
              const anyPopoverOpen = menuOpen || quickLaunchOpen;

              const canDropThread = Boolean(
                onAdoptThread && dirGroup.projectId !== null && !hostDisconnected,
              );
              const isDropTarget = dragOverDirKey === dirKey;
              const handleDirDragOver = (e: DragEvent<HTMLDivElement>) => {
                if (!canDropThread) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                if (dragOverDirKey !== dirKey) setDragOverDirKey(dirKey);
              };
              const handleDirDragLeave = (e: DragEvent<HTMLDivElement>) => {
                if (!canDropThread) return;
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (dragOverDirKey === dirKey) setDragOverDirKey(null);
              };
              const handleDirDrop = (e: DragEvent<HTMLDivElement>) => {
                if (!canDropThread || dirGroup.projectId === null || !onAdoptThread) return;
                e.preventDefault();
                const droppedId =
                  e.dataTransfer?.getData("application/x-conflux-thread-id") ||
                  e.dataTransfer?.getData("text/plain") ||
                  draggingThreadId;
                setDragOverDirKey(null);
                setDraggingThreadId(null);
                if (!droppedId) return;
                setClosedGroups((prev) => ({ ...prev, [dirKey]: false }));
                const targetProjectId = dirGroup.projectId;
                runSidebarAction("加入工作区", () => onAdoptThread(droppedId, targetProjectId));
              };

              return (
                <div
                  key={dirKey}
                  data-testid={`sidebar-dir-${dirGroup.dirName}`}
                  data-open={dirOpen ? "true" : "false"}
                  data-drop-active={isDropTarget ? "true" : undefined}
                  onDragOver={handleDirDragOver}
                  onDragLeave={handleDirDragLeave}
                  onDrop={handleDirDrop}
                  className={`cfx-acc-group rounded-xl transition-colors ${
                    isDropTarget ? "bg-accent/10 ring-1 ring-inset ring-accent" : ""
                  }`}
                >
                  <div
                    data-dir-menu-root={anyPopoverOpen ? "true" : undefined}
                    className="cfx-acc-head group/dir relative flex items-center rounded-md transition-colors hover:bg-tile-hover"
                    title={dirGroup.dirPath}
                  >
                    <button
                      type="button"
                      aria-expanded={hasThreads ? dirOpen : undefined}
                      onClick={() => {
                        if (hasThreads) {
                          toggleGroup(dirKey);
                        } else if (canQuickCreate && onQuickCreateSession) {
                          setOpenMenuDirKey(null);
                          setOpenQuickLaunchDirKey((prev) => (prev === dirKey ? null : dirKey));
                        } else if (canQuickCreate) {
                          onOpenNewWorkspace(dirGroup.dirPath);
                        }
                      }}
                      className={`flex min-w-0 flex-1 items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[13px] font-semibold text-ink transition-colors ${
                        canQuickCreate
                          ? anyPopoverOpen
                            ? "pr-14"
                            : "group-hover/dir:pr-14 group-focus-within/dir:pr-14"
                          : ""
                      }`}
                    >
                      <ProjectDirBadge name={dirGroup.dirName} />
                      <span className="truncate">{dirGroup.dirName}</span>
                    </button>
                    {canQuickCreate && (
                      <div
                        className={`absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 transition-opacity duration-150 ${
                          anyPopoverOpen
                            ? "pointer-events-auto opacity-100"
                            : "pointer-events-none opacity-0 group-hover/dir:pointer-events-auto group-hover/dir:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
                        }`}
                      >
                        <button
                          type="button"
                          data-testid={`sidebar-dir-new-${dirGroup.dirName}`}
                          aria-label={`在 ${dirGroup.dirName} 快速新建会话`}
                          title={`在 ${dirGroup.dirName} 快速新建会话`}
                          aria-haspopup={onQuickCreateSession ? "menu" : undefined}
                          aria-expanded={onQuickCreateSession ? quickLaunchOpen : undefined}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMenuDirKey(null);
                            if (onQuickCreateSession) {
                              setOpenQuickLaunchDirKey((prev) => (prev === dirKey ? null : dirKey));
                            } else {
                              onOpenNewWorkspace(dirGroup.dirPath);
                            }
                          }}
                          className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors ${
                            quickLaunchOpen
                              ? "bg-tile-active text-ink"
                              : "text-ink-muted hover:bg-tile-active hover:text-ink"
                          }`}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                        {hasOverflowMenu && (
                          <button
                            type="button"
                            data-testid={`sidebar-dir-menu-${dirGroup.dirName}`}
                            aria-label={`${dirGroup.dirName} 更多操作`}
                            title="更多操作"
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenQuickLaunchDirKey(null);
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
                    {quickLaunchOpen && onQuickCreateSession && (
                      <div
                        role="menu"
                        data-testid={`sidebar-dir-quick-launch-${dirGroup.dirName}`}
                        className="cfx-popover-menu cfx-glass absolute right-1 top-full z-30 mt-1 min-w-[176px] rounded-md border border-line-strong p-1"
                      >
                        <div className="px-2 py-1 text-2xs font-semibold text-ink-faint">
                          快速新建会话
                        </div>
                        {quickLaunchRuntimes.map((rt) => {
                          const probe = probeByRuntime.get(rt.id);
                          const unavailable = probe !== undefined && probe.available === false;
                          const itemBusyKey = `${dirKey}:${rt.id}`;
                          const isBusyItem = quickLaunchBusyKey === itemBusyKey;
                          return (
                            <button
                              key={rt.id}
                              type="button"
                              role="menuitem"
                              disabled={unavailable || quickLaunchBusyKey !== null}
                              data-testid={`quick-launch-${rt.slug}-${dirGroup.dirName}`}
                              onClick={() => {
                                setOpenQuickLaunchDirKey(null);
                                setQuickLaunchBusyKey(itemBusyKey);
                                runSidebarAction("新建会话", () => onQuickCreateSession(dirGroup.dirPath, rt.id), () =>
                                  setQuickLaunchBusyKey(null),
                                );
                              }}
                              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-ink hover:bg-tile-hover disabled:opacity-45 transition-colors"
                            >
                              <span className="inline-flex items-center gap-2">
                                <RuntimeGlyph runtime={rt.id} size={13} />
                                <span>{isBusyItem ? "启动中…" : rt.label}</span>
                              </span>
                              {unavailable && (
                                <span className="text-2xs text-ink-faint">未检测到</span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {menuOpen && hasOverflowMenu && (
                      <div
                        role="menu"
                        data-testid={`sidebar-dir-popover-${dirGroup.dirName}`}
                        className="cfx-popover-menu cfx-glass absolute right-1 top-full z-30 mt-1 min-w-[136px] rounded-md border border-line-strong p-1"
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
                              runSidebarAction("移出项目", () => onRemoveProject!(dirGroup.projectId!));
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
                          {dirGroup.threads.map(thread => sessionRow(thread, false, dirGroup.dirName))}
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
                data-menu-open={
                  openMenuDirKey?.startsWith(`dir:${hostGroup.host}:`) ||
                  openQuickLaunchDirKey?.startsWith(`dir:${hostGroup.host}:`)
                    ? "true"
                    : undefined
                }
                className="space-y-1"
              >
                {hostDisconnected && (
                  <div className="flex items-center justify-between gap-2 rounded-md bg-danger-soft px-2 py-1 text-2xs font-medium text-danger">
                    <span>已断线 · 只读锁定</span>
                    <button
                      type="button"
                      onClick={() => selectMachine("local")}
                      className="underline hover:opacity-80"
                    >
                      切回本机
                    </button>
                  </div>
                )}

                <div className="space-y-1">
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
                          className="flex w-full items-center gap-1 rounded-[5px] px-2 py-1 text-left text-2xs text-ink-faint hover:bg-tile-hover hover:text-ink transition-colors"
                        >
                          <span>其他目录</span>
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
            );
          })}
        </div>
      </div>
    </aside>
  );
});
