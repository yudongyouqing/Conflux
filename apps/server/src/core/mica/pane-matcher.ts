import { execFile } from "node:child_process";
import type { AgentThread, MicaPaneInfo } from "@conflux/shared";
import { publishLiveEvent } from "../event-bus.js";
import type { DB } from "../db.js";
import { getThread, listMicaBoundThreads, updateThread } from "../threads/store.js";
import { resolveMicaExecutable } from "../runtime-env.js";
import { createDefaultMicaRunner, createMicaClient, type MicaRunner } from "./client.js";

/**
 * Hook-free discovery of which Mica pane an externally observed session lives
 * in (a Claude/Codex/AGY process started directly inside a Mica terminal).
 *
 * Matching is deliberately conservative — a wrong binding sends keystrokes to
 * the wrong terminal, so ambiguity never resolves to a guess:
 * 1. PID ancestry: if any ancestor of the session pid is a pane's shell pid,
 *    that pane owns the session (exact match).
 * 2. Unique cwd: if exactly one pane that no other thread claims shares the
 *    session's working directory, bind it. Multiple same-directory panes stay
 *    unbound for the user to resolve manually.
 * An existing binding is never overwritten, and remote federated sessions are
 * never bound to the local Mica instance.
 */

export interface ObservedSession {
  threadId: string;
  pid?: number | null;
  cwd?: string | null;
  /** Remote federated sessions must never touch the local Mica instance. */
  remote?: boolean;
}

export interface PaneCandidate {
  pane_id: number;
  pid: number | null;
  cwd: string | null;
}

export interface PaneMatcherDeps {
  listPanes(): Promise<PaneCandidate[]>;
  /** Full parent chain of a pid (ancestors only, self excluded). */
  ancestorPids(pid: number): Promise<number[]>;
}

/**
 * Remote federated threads live in memory under `remote::<node>::<id>` rather
 * than the local SQLite table, so route handlers check the ID prefix before
 * looking up local rows.
 */
export function isRemoteThreadId(threadId: string): boolean {
  return threadId.startsWith("remote::");
}

/**
 * Threads federated from a remote node carry federation markers once the
 * federation layer attaches them; read them defensively so this module keeps
 * compiling before that layer lands.
 */
export function isRemoteThread(
  thread: AgentThread,
): boolean {
  const extra = thread as AgentThread & { remote_node_id?: string | null; origin?: string | null };
  return extra.remote_node_id != null || extra.origin === "remote" || isRemoteThreadId(thread.id);
}

/** Case-insensitive on Windows; separators, duplicates and tails unified. */
export function normalizeCwd(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  if (process.platform === "win32") {
    return trimmed.replace(/[\\/]+/g, "\\").toLowerCase();
  }
  return trimmed.replace(/\/{2,}/g, "/");
}

/**
 * Resolve and persist the pane binding for an observed session.
 * Returns the bound pane id, or null when no safe match exists. Threads that
 * already carry a valid binding keep it untouched.
 */
export async function matchPaneForObservedThread(
  db: DB,
  observed: ObservedSession,
  deps: PaneMatcherDeps,
): Promise<number | null> {
  const thread = getThread(db, observed.threadId);
  if (!thread) return null;
  // Never overwrite an existing binding from a passive discovery scan.
  if (thread.mica_pane_id != null) return thread.mica_pane_id;
  if (observed.remote || isRemoteThread(thread)) return null;

  const panes = await deps.listPanes();
  if (panes.length === 0) return null;

  // 1. PID ancestry: the session process descends from a pane's shell.
  if (typeof observed.pid === "number" && Number.isSafeInteger(observed.pid) && observed.pid > 0) {
    let ancestors: number[];
    try {
      ancestors = await deps.ancestorPids(observed.pid);
    } catch {
      ancestors = [];
    }
    const family = new Set<number>([observed.pid, ...ancestors]);
    const byPid = panes.filter((p) => p.pid != null && family.has(p.pid));
    // One process has exactly one ancestry; more than one hit means the pane
    // list is lying, which is a "do not guess" situation.
    if (byPid.length === 1) return bindPane(db, thread, byPid[0].pane_id, "pid_ancestry");
    if (byPid.length > 1) return null;
  }

  // 2. Unique unclaimed cwd: multiple same-directory panes stay unbound.
  const cwd = observed.cwd ?? thread.workdir;
  if (cwd) {
    const wanted = normalizeCwd(cwd);
    const claimed = new Set(
      listMicaBoundThreads(db)
        .filter((t) => t.id !== thread.id && t.mica_pane_id != null)
        .map((t) => t.mica_pane_id),
    );
    const byCwd = panes.filter(
      (p) => p.cwd != null && normalizeCwd(p.cwd) === wanted && !claimed.has(p.pane_id),
    );
    if (byCwd.length === 1) return bindPane(db, thread, byCwd[0].pane_id, "unique_cwd");
  }
  return null;
}

function bindPane(
  db: DB,
  thread: AgentThread,
  paneId: number,
  via: string,
): number {
  const updated = updateThread(db, thread.id, { mica_pane_id: paneId });
  if (updated) {
    publishLiveEvent({
      type: "thread.updated",
      project_id: updated.project_id,
      thread_id: updated.id,
      payload: { action: "mica_auto_bound", via, pane_id: paneId, thread: updated },
    });
  }
  return paneId;
}

/** Walk the full ancestor chain of a pid via `ps` (POSIX). */
async function posixAncestorPids(pid: number): Promise<number[]> {
  const chain: number[] = [];
  let current = pid;
  for (let depth = 0; depth < 16 && current > 1; depth++) {
    const ppid = await new Promise<number | null>((resolve) => {
      execFile(
        "ps",
        ["-o", "ppid=", "-p", String(current)],
        { timeout: 5_000, windowsHide: true, shell: false },
        (err, stdout) => resolve(err ? null : Number(stdout.trim())),
      );
    });
    if (ppid == null || !Number.isSafeInteger(ppid) || ppid <= 1) break;
    chain.push(ppid);
    current = ppid;
  }
  return chain;
}

/** One read-only CIM snapshot of pid -> ppid, then walk locally (Windows). */
async function windowsAncestorPids(pid: number): Promise<number[]> {
  const snapshot = await new Promise<Map<number, number> | null>((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-Command",
        "Get-CimInstance -ClassName Win32_Process | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId)\" }",
      ],
      { timeout: 8_000, windowsHide: true, shell: false, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);
        const map = new Map<number, number>();
        for (const line of stdout.split(/\r?\n/)) {
          const [child, parent] = line.trim().split(",");
          const c = Number(child);
          const p = Number(parent);
          if (Number.isSafeInteger(c) && Number.isSafeInteger(p) && c > 0 && p > 0) {
            map.set(c, p);
          }
        }
        resolve(map);
      },
    );
  });
  if (!snapshot) return [];
  const chain: number[] = [];
  let current = snapshot.get(pid);
  for (let depth = 0; depth < 16 && current != null && current > 1; depth++) {
    chain.push(current);
    current = snapshot.get(current);
  }
  return chain;
}

export function createProcessAncestorResolver(): (pid: number) => Promise<number[]> {
  return process.platform === "win32" ? windowsAncestorPids : posixAncestorPids;
}

/** Production deps: real Mica pane list plus the platform process resolver. */
export function createDefaultPaneMatcherDeps(db: DB, runner?: MicaRunner): PaneMatcherDeps {
  const resolve = () => runner ?? createDefaultMicaRunner(resolveMicaExecutable(db));
  return {
    async listPanes(): Promise<PaneCandidate[]> {
      const { running, panes } = await createMicaClient(resolve()).list();
      if (!running) return [];
      return panes.map((p: MicaPaneInfo) => ({ pane_id: p.pane_id, pid: p.pid, cwd: p.cwd }));
    },
    ancestorPids: createProcessAncestorResolver(),
  };
}
