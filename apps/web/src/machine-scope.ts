import type { AgentThread, Project } from "@conflux/shared";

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

// Three explicit sources allowed inside curated Zone 2 project folders:
export function isCuratedWorkspaceThread(thread: AgentThread): boolean {
  return (
    thread.kind === "managed" ||
    Boolean(thread.imported_at) ||
    (thread.kind === "external" && thread.origin !== "observed" && thread.origin !== "delegated")
  );
}

// Passive remote sessions that were merely observed on a federated machine and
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
  return thread.live === true;
}

export function threadTier(thread: AgentThread): number {
  if (isThreadLocked(thread)) return 0;
  if (isThreadOnline(thread)) return 1;
  if (thread.kind === "managed") return 2;
  return 3;
}

// Most-recently-seen first; ties fall through to the caller's next rule.
export function compareThreadRecency(a: AgentThread, b: AgentThread): number {
  return (
    (Date.parse(b.last_seen_at ?? b.updated_at ?? "") || 0) -
    (Date.parse(a.last_seen_at ?? a.updated_at ?? "") || 0)
  );
}

// Canonical directory key for curated-project matching. Windows drive / UNC
export function normalizeDirKey(dirPath: string): string {
  const normalized = dirPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return /^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized;
}

// Collapse `.conflux-worktrees/<slug>` back under its parent repository.
export function workdirScope(thread: AgentThread): string {
  const wtIdx = thread.workdir.indexOf(".conflux-worktrees");
  if (wtIdx > 0) {
    return thread.workdir.slice(0, wtIdx).replace(/[\\/]+$/, "");
  }
  return thread.workdir;
}

// Whether a thread earns a sidebar row (Zone 1 active/attention or Zone 2 curated).
export function isMeaningfulSidebarThread(
  thread: AgentThread,
  opts: {
    activeThreadId?: string | null;
    attentionThreadIds?: ReadonlySet<string>;
  },
): boolean {
  const active = thread.id === opts.activeThreadId;
  const demandsAttention =
    (thread.pending_approvals ?? 0) > 0 || opts.attentionThreadIds?.has(thread.id) === true;
  return (
    thread.kind === "managed" ||
    Boolean(thread.imported_at) ||
    active ||
    isThreadOnline(thread) ||
    isThreadLocked(thread) ||
    thread.transcript_available === true ||
    demandsAttention
  );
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
  attentionThreadIds?: ReadonlySet<string>;
}

// Whether a thread is visible on its machine (identical rules for local & federated hosts).
export function isVisibleInMachineWorkspace(
  thread: AgentThread,
  opts: MachineThreadVisibilityOptions,
): boolean {
  if (thread.origin === "delegated" && thread.id !== opts.activeThreadId) return false;
  const demandsAttention =
    (thread.pending_approvals ?? 0) > 0 || opts.attentionThreadIds?.has(thread.id) === true;
  if (!opts.curatedProjectsOnly) return true;
  const machine = machineIdForThread(thread, opts.localHostname);
  if (machine.startsWith("host:")) {
    return true;
  }
  const hostProjects = machine === "local" ? (opts.localProjects ?? []) : opts.remoteProjects;
  if (machine !== "local" && hostProjects === undefined) {
    return isCuratedWorkspaceThread(thread) || demandsAttention || thread.id === opts.activeThreadId;
  }
  if (!matchesCuratedProject(thread, hostProjects ?? [])) return false;
  if (isCuratedWorkspaceThread(thread)) return true;
  return demandsAttention || thread.id === opts.activeThreadId;
}

export interface PickThreadForMachineOptions {
  machineId: string;
  threads: AgentThread[];
  localHostname: string;
  preferredThreadId?: string | null;
  localProjects?: Project[];
  remoteProjects?: Project[];
  curatedProjectsOnly?: boolean;
}

// Choose which session should be open on `machineId`: the remembered thread if
export function pickThreadForMachine(opts: PickThreadForMachineOptions): string | null {
  const candidates = opts.threads.filter((t) => {
    if (machineIdForThread(t, opts.localHostname) !== opts.machineId) return false;
    if (t.origin === "delegated") return false;
    if (!isCuratedWorkspaceThread(t) && (t.pending_approvals ?? 0) === 0) return false;
    if (!isVisibleInMachineWorkspace(t, {
      localHostname: opts.localHostname,
      localProjects: opts.localProjects,
      remoteProjects: opts.remoteProjects,
      curatedProjectsOnly: opts.curatedProjectsOnly,
    })) {
      return false;
    }
    return (
      t.kind === "managed" ||
      Boolean(t.imported_at) ||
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
