import type { AgentThread, Project } from "@conflux/shared";

/**
 * Machine-scope primitives shared by App.tsx and WorkspaceSidebar.tsx.
 *
 * A "machine id" is the sidebar's single-computer switcher key: `"local"` for
 * this computer, a federation `node_id` for aggregated remote machines, and
 * `host:<lowercased host>` for direct LAN/MCP hosts without a node id. Every
 * thread maps to exactly one machine so the active session can follow the
 * selected computer instead of leaking across machines.
 */

export function isLocalHostLabelFor(
  host: string | null | undefined,
  localHostname: string,
): boolean {
  const trimmed = host?.trim() ?? "";
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === localHostname.trim().toLowerCase()
  );
}

export function machineIdForRemoteThreadId(threadId: string): string | null {
  if (!threadId.startsWith("remote::")) return null;
  return threadId.split("::")[1] || null;
}

export function machineIdForThread(thread: AgentThread, localHostname: string): string {
  if (thread.remote_node_id) return thread.remote_node_id;
  const remoteMachine = machineIdForRemoteThreadId(thread.id);
  if (remoteMachine) return remoteMachine;
  if (isLocalHostLabelFor(thread.host, localHostname)) return "local";
  return `host:${thread.host.trim().toLowerCase()}`;
}

/**
 * Passive remote sessions that were merely observed on a federated machine and
 * never explicitly imported: they must never auto-flood the remote workspace
 * (neither the live inbox nor the directory tree) unless the user opened them
 * or they genuinely demand human attention.
 */
export function isRemoteUnimportedObserved(thread: AgentThread): boolean {
  return Boolean(
    (thread.remote_node_id || thread.id.startsWith("remote::")) &&
      thread.kind === "external" &&
      thread.origin === "observed" &&
      !thread.imported_at,
  );
}

export function isThreadLocked(thread: AgentThread): boolean {
  return (
    thread.lock?.locked === true ||
    thread.state === "running" ||
    thread.state === "waiting_approval"
  );
}

export function isThreadOnline(thread: AgentThread): boolean {
  return thread.live === true || (thread.live !== false && Boolean(thread.remote_node_id));
}

export function threadTier(thread: AgentThread): number {
  if (isThreadLocked(thread)) return 0;
  if (isThreadOnline(thread)) return 1;
  if (thread.kind === "managed") return 2;
  return 3;
}

/** Most-recently-seen first; ties fall through to the caller's next rule. */
export function compareThreadRecency(a: AgentThread, b: AgentThread): number {
  return (
    (Date.parse(b.last_seen_at ?? b.updated_at ?? "") || 0) -
    (Date.parse(a.last_seen_at ?? a.updated_at ?? "") || 0)
  );
}

/**
 * Canonical directory key for curated-project matching. Windows drive / UNC
 * paths fold case (the filesystem does too); POSIX paths stay case-sensitive
 * so `/home/Alice/app` and `/home/alice/app` on a remote Mac/Linux box never
 * collide.
 */
export function normalizeDirKey(dirPath: string): string {
  const normalized = dirPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Collapse `.conflux-worktrees/<slug>` back under its parent repository. */
export function workdirScope(thread: AgentThread): string {
  const wtIdx = thread.workdir.indexOf(".conflux-worktrees");
  if (wtIdx > 0) {
    return thread.workdir.slice(0, wtIdx).replace(/[\\/]+$/, "");
  }
  return thread.workdir;
}

/**
 * Whether a thread earns a sidebar row at all: managed workspaces, the open
 * session, online/locked sessions, readable history, or anything demanding
 * human attention (pending approvals, active/awaiting mesh calls). Passive
 * unimported remote observed sessions only qualify via attention or being
 * the currently open thread.
 */
export function isMeaningfulSidebarThread(
  thread: AgentThread,
  opts: {
    activeThreadId?: string | null;
    /** Threads with pending approvals or an active/awaiting mesh call. */
    attentionThreadIds?: ReadonlySet<string>;
  },
): boolean {
  const active = thread.id === opts.activeThreadId;
  const demandsAttention =
    (thread.pending_approvals ?? 0) > 0 || opts.attentionThreadIds?.has(thread.id) === true;
  const headline =
    thread.kind === "managed" ||
    active ||
    isThreadOnline(thread) ||
    isThreadLocked(thread) ||
    thread.transcript_available === true ||
    demandsAttention;
  if (!headline) return false;
  if (!isRemoteUnimportedObserved(thread)) return true;
  return active || demandsAttention;
}

function matchesCuratedProject(thread: AgentThread, projects: Project[]): boolean {
  if (projects.length === 0) return false;
  if (thread.project_id != null && projects.some((p) => p.id === thread.project_id)) {
    return true;
  }
  const key = normalizeDirKey(workdirScope(thread));
  return projects.some((p) => normalizeDirKey(p.root_path) === key);
}

export interface MachineThreadVisibilityOptions {
  localHostname: string;
  localProjects?: Project[];
  remoteProjects?: Project[];
  curatedProjectsOnly?: boolean;
  activeThreadId?: string | null;
  /** Threads with pending approvals or an active/awaiting mesh call. */
  attentionThreadIds?: ReadonlySet<string>;
}

/**
 * Whether a thread is actually visible in its own machine's curated workspace:
 * delegated sub-workers stay in the Live Mesh Graph, unimported passive remote
 * observed sessions stay in the on-demand archive import flow, and curated mode
 * keeps local / federated-remote threads grouped under registered projects.
 */
export function isVisibleInMachineWorkspace(
  thread: AgentThread,
  opts: MachineThreadVisibilityOptions,
): boolean {
  if (thread.origin === "delegated" && thread.id !== opts.activeThreadId) return false;
  const demandsAttention =
    (thread.pending_approvals ?? 0) > 0 || opts.attentionThreadIds?.has(thread.id) === true;
  if (
    isRemoteUnimportedObserved(thread) &&
    thread.id !== opts.activeThreadId &&
    !demandsAttention
  ) {
    return false;
  }
  if (!opts.curatedProjectsOnly) return true;
  const machine = machineIdForThread(thread, opts.localHostname);
  if (machine === "local") {
    if (!matchesCuratedProject(thread, opts.localProjects ?? [])) return false;
    // Local parity with the curated sidebar: passive offline observed CLI
    // history stays in the archive modal until imported, created or running.
    if (
      thread.kind === "external" &&
      thread.origin === "observed" &&
      !thread.imported_at &&
      !isThreadLocked(thread) &&
      !isThreadOnline(thread) &&
      thread.id !== opts.activeThreadId
    ) {
      return false;
    }
    return true;
  }
  if (machine.startsWith("host:")) {
    // Direct LAN/MCP hosts carry no project registry on this console.
    return true;
  }
  // Federated remote machines curate against the projects registered on that
  // node. Before its workspace metadata loads (empty list) keep sessions
  // visible so a cold machine switch never blanks out real threads.
  const remoteProjects = opts.remoteProjects ?? [];
  if (remoteProjects.length === 0) return true;
  return matchesCuratedProject(thread, remoteProjects);
}

export interface PickThreadForMachineOptions {
  machineId: string;
  threads: AgentThread[];
  localHostname: string;
  /** Last-opened thread remembered for that machine, when still visible. */
  preferredThreadId?: string | null;
  localProjects?: Project[];
  remoteProjects?: Project[];
  curatedProjectsOnly?: boolean;
}

/**
 * Choose which session should be open on `machineId`: the remembered thread if
 * it is still visible there, otherwise the top-ranked visible thread
 * (locked/running > online > managed > most recent), otherwise null so the
 * main pane shows that machine's clean empty workspace.
 */
export function pickThreadForMachine(opts: PickThreadForMachineOptions): string | null {
  const candidates = opts.threads.filter((t) => {
    if (machineIdForThread(t, opts.localHostname) !== opts.machineId) return false;
    if (t.origin === "delegated") return false;
    if (!isVisibleInMachineWorkspace(t, {
      localHostname: opts.localHostname,
      localProjects: opts.localProjects,
      remoteProjects: opts.remoteProjects,
      curatedProjectsOnly: opts.curatedProjectsOnly,
    })) {
      return false;
    }
    // Only pick threads the sidebar itself would list: managed workspaces,
    // online/locked sessions, attention candidates or readable history.
    return (
      t.kind === "managed" ||
      isThreadOnline(t) ||
      isThreadLocked(t) ||
      t.transcript_available === true ||
      (t.pending_approvals ?? 0) > 0
    );
  });
  const preferred = opts.preferredThreadId
    ? candidates.find((t) => t.id === opts.preferredThreadId)
    : undefined;
  if (preferred) return preferred.id;
  const ranked = [...candidates].sort(
    (a, b) => threadTier(a) - threadTier(b) || compareThreadRecency(a, b),
  );
  return ranked[0]?.id ?? null;
}
