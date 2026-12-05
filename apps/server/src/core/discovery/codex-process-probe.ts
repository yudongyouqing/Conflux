import { execFile } from "node:child_process";
import { readlinkSync } from "node:fs";
import { normalizeCwd } from "../mica/pane-matcher.js";

const DEFAULT_PROBE_TTL_MS = 10_000;
const UUID_RE = /\b([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\b/;
const NON_INTERACTIVE_RE =
  /\b(?:app-server|mcp-server|pid-update-loop|managed-daemon|codex-windows-sandbox-service|codex-code-mode-host|codex-chrome-native-host|extension-host)\b/i;

export interface CodexProcessInfo {
  pid: number;
  ppid: number;
  startedAtMs: number;
  cmdline: string;
  /** Explicit session UUID found in command-line arguments (e.g. `codex resume <uuid>`). */
  sessionId: string | null;
  /** Explicit working directory (`-C` / `--cd` flag or Linux `/proc/<pid>/cwd`). */
  cwd: string | null;
}

export interface CodexProcessProbe {
  /** Non-blocking read of the latest cached interactive Codex process snapshot. */
  getSnapshot(): CodexProcessInfo[];
  /** Trigger an async background refresh when the cached snapshot is stale. */
  refreshIfStale(): void;
  /** Stop background refresh activity on shutdown. */
  stop?(): void;
}

interface RawProcessRow {
  pid: number;
  ppid: number;
  name: string;
  cmdline: string;
  startedAtMs: number;
}

/** Extract `-C <dir>`, `--cd <dir>`, or `--cd=<dir>` from a command line. */
export function parseCodexCwdFlag(cmdline: string): string | null {
  const m =
    cmdline.match(/(?:^|\s)(?:-C|--cd)(?:\s+|=)"([^"]+)"/) ??
    cmdline.match(/(?:^|\s)(?:-C|--cd)(?:\s+|=)'([^']+)'/) ??
    cmdline.match(/(?:^|\s)(?:-C|--cd)(?:\s+|=)(\S+)/);
  const value = m?.[1]?.trim();
  return value ? value : null;
}

export function parseCodexSessionId(cmdline: string): string | null {
  const m = cmdline.match(UUID_RE);
  return m ? m[1] : null;
}

export function isInteractiveCodexProcess(name: string, cmdline: string): boolean {
  const lowerName = name.toLowerCase();
  const lowerCmd = cmdline.toLowerCase();
  if (NON_INTERACTIVE_RE.test(lowerName) || NON_INTERACTIVE_RE.test(lowerCmd)) {
    return false;
  }
  const isNativeCodex = lowerName === "codex" || lowerName === "codex.exe";
  const isNodeCodexWrapper =
    (lowerName === "node" || lowerName === "node.exe") &&
    /(?:[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js|[\\/]codex\.js)\b/i.test(cmdline);
  return isNativeCodex || isNodeCodexWrapper;
}

/**
 * Filter raw OS process rows to interactive Codex sessions and deduplicate
 * `node .../codex.js` wrapper processes when their native `codex` child is present.
 */
export function filterInteractiveCodexProcesses(rows: RawProcessRow[]): CodexProcessInfo[] {
  const interactive = rows.filter((r) => isInteractiveCodexProcess(r.name, r.cmdline));
  const nativeParents = new Set<number>();
  for (const r of interactive) {
    const lower = r.name.toLowerCase();
    if (lower === "codex" || lower === "codex.exe") {
      nativeParents.add(r.ppid);
    }
  }
  const out: CodexProcessInfo[] = [];
  for (const r of interactive) {
    const lower = r.name.toLowerCase();
    if ((lower === "node" || lower === "node.exe") && nativeParents.has(r.pid)) {
      continue;
    }
    let cwd = parseCodexCwdFlag(r.cmdline);
    if (!cwd && process.platform === "linux") {
      try {
        cwd = readlinkSync(`/proc/${r.pid}/cwd`);
      } catch {
        // permission denied or process exited
      }
    }
    out.push({
      pid: r.pid,
      ppid: r.ppid,
      startedAtMs: r.startedAtMs,
      cmdline: r.cmdline,
      sessionId: parseCodexSessionId(r.cmdline),
      cwd,
    });
  }
  return out;
}

/**
 * Conservatively map live interactive Codex processes to discovered rollouts (1:1).
 *
 * Priority:
 * 1. Exact session UUID on command line (`codex resume <uuid>`).
 * 2. Matching normalized `cwd` + rollout touched after process start.
 * 3. Bare interactive process (no UUID/cwd) -> newest unclaimed rollout touched
 *    after process start (a bare process never vouches for older historical files).
 */
export function matchCodexProcessesToRollouts(
  candidates: Array<{ sessionId: string; cwd: string; mtimeMs: number }>,
  processes: CodexProcessInfo[],
): Map<string, number> {
  const matched = new Map<string, number>();
  if (candidates.length === 0 || processes.length === 0) return matched;

  const claimedSessions = new Set<string>();
  const claimedPids = new Set<number>();
  const byId = new Map(candidates.map((c) => [c.sessionId.toLowerCase(), c]));
  const sortedNewest = [...candidates].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const CLOCK_SLACK_MS = 5_000;

  // 1. Exact session UUID match in CLI arguments.
  for (const proc of processes) {
    if (!proc.sessionId) continue;
    const hit = byId.get(proc.sessionId.toLowerCase());
    if (!hit || claimedSessions.has(hit.sessionId)) continue;
    matched.set(hit.sessionId, proc.pid);
    claimedSessions.add(hit.sessionId);
    claimedPids.add(proc.pid);
  }

  // 2. Explicit cwd + rollout updated after the process started.
  for (const proc of processes) {
    if (claimedPids.has(proc.pid) || !proc.cwd) continue;
    const procCwd = normalizeCwd(proc.cwd);
    const hit = sortedNewest.find(
      (c) =>
        !claimedSessions.has(c.sessionId) &&
        normalizeCwd(c.cwd) === procCwd &&
        c.mtimeMs >= proc.startedAtMs - CLOCK_SLACK_MS,
    );
    if (!hit) continue;
    matched.set(hit.sessionId, proc.pid);
    claimedSessions.add(hit.sessionId);
    claimedPids.add(proc.pid);
  }

  // 3. Bare interactive process (no UUID or cwd available): bind 1:1 only to
  //    a rollout actively modified after this process launched.
  const bareProcs = processes
    .filter((p) => !claimedPids.has(p.pid) && !p.sessionId && !p.cwd)
    .sort((a, b) => b.startedAtMs - a.startedAtMs);
  for (const proc of bareProcs) {
    const hit = sortedNewest.find(
      (c) => !claimedSessions.has(c.sessionId) && c.mtimeMs >= proc.startedAtMs - CLOCK_SLACK_MS,
    );
    if (!hit) continue;
    matched.set(hit.sessionId, proc.pid);
    claimedSessions.add(hit.sessionId);
    claimedPids.add(proc.pid);
  }

  return matched;
}

function fetchWindowsCodexProcesses(): Promise<CodexProcessInfo[]> {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-Command",
        "Get-CimInstance -ClassName Win32_Process -Filter \"Name='codex.exe' OR Name='node.exe'\" | ForEach-Object { [PSCustomObject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; cmd = [string]$_.CommandLine; startedAtMs = if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 } } } | ConvertTo-Json -Compress",
      ],
      { timeout: 6_000, windowsHide: true, shell: false, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) return resolve([]);
        try {
          const parsed = JSON.parse(stdout);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          const rows: RawProcessRow[] = [];
          for (const item of list) {
            if (!item || typeof item !== "object") continue;
            const r = item as Record<string, unknown>;
            const pid = Number(r.pid);
            const ppid = Number(r.ppid);
            if (!Number.isSafeInteger(pid) || pid <= 0) continue;
            rows.push({
              pid,
              ppid: Number.isSafeInteger(ppid) ? ppid : 0,
              name: typeof r.name === "string" ? r.name : "",
              cmdline: typeof r.cmd === "string" ? r.cmd : "",
              startedAtMs: typeof r.startedAtMs === "number" && Number.isFinite(r.startedAtMs) ? r.startedAtMs : 0,
            });
          }
          resolve(filterInteractiveCodexProcesses(rows));
        } catch {
          resolve([]);
        }
      },
    );
  });
}

function fetchPosixCodexProcesses(): Promise<CodexProcessInfo[]> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-eo", "pid=,ppid=,etimes=,comm=,args="],
      { timeout: 5_000, windowsHide: true, shell: false, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) return resolve([]);
        const now = Date.now();
        const rows: RawProcessRow[] = [];
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || !/codex/i.test(trimmed)) continue;
          const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
          if (!m) continue;
          const pid = Number(m[1]);
          const ppid = Number(m[2]);
          const etimes = Number(m[3]);
          const comm = m[4].split("/").pop() ?? m[4];
          const args = m[5];
          if (!Number.isSafeInteger(pid) || pid <= 0) continue;
          rows.push({
            pid,
            ppid: Number.isSafeInteger(ppid) ? ppid : 0,
            name: comm,
            cmdline: args,
            startedAtMs: Number.isFinite(etimes) ? now - etimes * 1000 : now,
          });
        }
        resolve(filterInteractiveCodexProcesses(rows));
      },
    );
  });
}

/**
 * Non-blocking OS process probe for interactive Codex CLI instances.
 * Opt-in only (wired by `conflux serve`) so unit tests never inspect host processes.
 */
export function createCodexProcessProbe(opts: { ttlMs?: number } = {}): CodexProcessProbe {
  const ttlMs = opts.ttlMs ?? DEFAULT_PROBE_TTL_MS;
  let snapshot: CodexProcessInfo[] = [];
  let fetchedAt = 0;
  let inFlight = false;
  let stopped = false;

  const refreshIfStale = (): void => {
    if (stopped || inFlight) return;
    if (fetchedAt > 0 && Date.now() - fetchedAt < ttlMs) return;
    inFlight = true;
    const fetcher = process.platform === "win32" ? fetchWindowsCodexProcesses : fetchPosixCodexProcesses;
    void fetcher()
      .then((next) => {
        if (!stopped) {
          snapshot = next;
          fetchedAt = Date.now();
        }
      })
      .catch(() => {
        // Non-fatal: keep previous snapshot or empty list.
      })
      .finally(() => {
        inFlight = false;
      });
  };

  return {
    getSnapshot(): CodexProcessInfo[] {
      return snapshot;
    },
    refreshIfStale,
    stop(): void {
      stopped = true;
      snapshot = [];
    },
  };
}
