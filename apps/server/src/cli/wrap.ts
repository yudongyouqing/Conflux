// `conflux wrap <runtime> [args...]` — Happy-Coder-style zero-hook terminal
// wrapper: it runs the native `claude` / `codex` CLI interactively in the
// user's terminal while holding a Conflux daemon `terminal` control lease and
// yields gracefully when the daemon requests control back.

import { spawn, type ChildProcess } from "node:child_process";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import {
  buildCliSpawnPlan,
  killWindowsProcessTree,
  type CliSpawnPlan,
} from "../core/cli-launch.js";
import { cleanSpawnEnv } from "../core/runtime-env.js";
import { startSseStream } from "./sse-client.js";

export type WrapRuntime = "claude" | "codex";

export function parseWrapRuntime(raw: string): WrapRuntime | null {
  const trimmed = raw.trim().toLowerCase();
  return trimmed === "claude" || trimmed === "codex" ? trimmed : null;
}

function defaultExecutableFor(runtime: WrapRuntime): string {
  if (runtime === "claude") return process.env.CLAUDE_PATH?.trim() || "claude";
  return process.env.CODEX_PATH?.trim() || "codex";
}

// Errors that must abort the wrapper before the CLI runs (bad --thread id,
// lease conflict). Everything else — daemon offline, transient 5xx — degrades
// to a plain native CLI run so the developer is never blocked.
class FatalWrapError extends Error {}

export type WrapSpawnImpl = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: "inherit";
    windowsVerbatimArguments?: boolean;
  },
) => ChildProcess;

export type WrapEventSource = (
  url: string,
  handlers: { onEvent: (envelope: unknown) => void; signal: AbortSignal },
) => { stop(): void; done: Promise<void> };

export interface WrapSessionOptions {
  runtime: WrapRuntime;
  cliArgs: string[];
  server: string;
  threadId?: string;
  executable?: string;
  cwd?: string;
  fetchImpl?: typeof fetch;
  spawnImpl?: WrapSpawnImpl;
  eventSource?: WrapEventSource;
  stderr?: NodeJS.WritableStream;
  signal?: AbortSignal;
  holderId?: string;
  sessionId?: string;
  leaseRefreshMs?: number;
  graceMs?: number;
}

export interface WrapResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  handedOff: boolean;
  aborted: boolean;
  leaseHeld: boolean;
  threadId: string | null;
}

export const DEFAULT_WRAP_LEASE_REFRESH_MS = 120_000;
export const DEFAULT_WRAP_GRACE_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

function onceChildSettled(child: ChildProcess): Promise<void> {
  return new Promise((resolveSettled) => {
    child.once("exit", () => resolveSettled());
    child.once("error", () => resolveSettled());
    if (child.exitCode !== null || child.signalCode !== null) resolveSettled();
  });
}

interface ChildOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

interface ChildWatch {
  settled: Promise<void>;
  outcome: Promise<ChildOutcome>;
}

// Attach every listener immediately after spawn: a spawn "error" (ENOENT and
// friends) can fire before any later listener exists, and missing it would
// hang the session forever. A child that errored without exiting reports
// exit code 1.
function watchChild(child: ChildProcess): ChildWatch {
  const settled = onceChildSettled(child);
  const outcome = new Promise<ChildOutcome>((resolveOutcome) => {
    const finish = () => {
      if (child.exitCode === null && child.signalCode === null) {
        resolveOutcome({ exitCode: 1, signal: null });
      } else {
        resolveOutcome({ exitCode: child.exitCode, signal: child.signalCode });
      }
    };
    child.once("exit", finish);
    child.once("error", finish);
    if (child.exitCode !== null || child.signalCode !== null) finish();
  });
  return { settled, outcome };
}

// Terminate the wrapped CLI: SIGTERM first (process-tree aware on Windows),
// then force-kill whatever is still alive after the grace window.
async function terminateChild(
  child: ChildProcess,
  plan: CliSpawnPlan,
  graceMs: number,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (plan.killTree && child.pid != null && process.platform === "win32") {
      killWindowsProcessTree(child.pid);
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // The child may have exited between the check and the signal.
  }
  const exited = await Promise.race([
    onceChildSettled(child).then(() => true),
    sleep(graceMs).then(() => false),
  ]);
  if (exited) return;
  try {
    if (child.pid != null && process.platform === "win32") {
      killWindowsProcessTree(child.pid);
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    // Nothing left to signal.
  }
}

interface LeaseConnection {
  threadId: string;
  holderId: string;
}

// Resolve which thread the lease attaches to. With `--thread` the id must
// already exist (fatal typo guard); without it the wrapper registers itself
// as an external session via the daemon's peer heartbeat API.
async function resolveLeaseThread(
  base: string,
  fetchImpl: typeof fetch,
  opts: { threadId?: string; cwd: string; runtime: WrapRuntime; sessionId: string },
): Promise<string> {
  const explicit = opts.threadId?.trim();
  if (explicit) {
    const res = await fetchImpl(`${base}/threads/${encodeURIComponent(explicit)}`);
    if (res.status === 404) {
      throw new FatalWrapError(`thread not found: ${explicit}`);
    }
    if (!res.ok) {
      throw new Error(`daemon returned HTTP ${res.status} for thread ${explicit}`);
    }
    return explicit;
  }
  const res = await fetchImpl(`${base}/mesh/peers/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      session_id: opts.sessionId,
      cwd: opts.cwd,
      host: hostname() || "localhost",
      runtime: opts.runtime,
    }),
  });
  if (!res.ok) {
    throw new Error(`thread registration failed (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { peer?: { id?: string } };
  const id = data.peer?.id;
  if (!id) throw new Error("thread registration returned no thread id");
  return id;
}

async function acquireLease(
  base: string,
  fetchImpl: typeof fetch,
  lease: LeaseConnection,
): Promise<void> {
  const res = await fetchImpl(`${base}/threads/${encodeURIComponent(lease.threadId)}/lease/acquire`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      owner: "terminal",
      holder_id: lease.holderId,
      pid: process.pid,
    }),
  });
  if (res.status === 409) {
    const body = (await res.json().catch(() => ({}))) as {
      lease?: { holder_id?: string };
      message?: string;
    };
    const holder = body.lease?.holder_id ?? "another session";
    throw new FatalWrapError(body.message ?? `thread ${lease.threadId} is controlled by ${holder}`);
  }
  if (!res.ok) {
    throw new Error(`lease acquire failed (HTTP ${res.status})`);
  }
}

// Run the wrapped CLI to completion under a terminal control lease. The
// daemon being offline never blocks the developer: the wrapper degrades to a
// plain native CLI run with a one-line notice.
export async function runWrapSession(opts: WrapSessionOptions): Promise<WrapResult> {
  const base = opts.server.replace(/\/+$/, "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const spawnImpl = opts.spawnImpl ?? (spawn as WrapSpawnImpl);
  const stderr = opts.stderr ?? process.stderr;
  const cwd = opts.cwd ?? process.cwd();
  const graceMs = opts.graceMs ?? DEFAULT_WRAP_GRACE_MS;
  const executable = opts.executable?.trim() || defaultExecutableFor(opts.runtime);
  const plan = buildCliSpawnPlan(executable, opts.cliArgs);
  if (!plan) {
    throw new FatalWrapError(`cannot launch executable safely: ${executable}`);
  }

  const holderId = opts.holderId ?? `wrap-${process.pid}-${randomUUID().slice(0, 8)}`;
  const sessionId = opts.sessionId ?? `wrap-${randomUUID().slice(0, 12)}`;

  let leaseConnection: LeaseConnection | null = null;
  try {
    const threadId = await resolveLeaseThread(base, fetchImpl, {
      threadId: opts.threadId,
      cwd,
      runtime: opts.runtime,
      sessionId,
    });
    const connection = { threadId, holderId };
    await acquireLease(base, fetchImpl, connection);
    leaseConnection = connection;
  } catch (err) {
    if (err instanceof FatalWrapError) throw err;
    stderr.write(`[Conflux] daemon not reachable at ${base} — running without session lease\n`);
  }

  const sseController = new AbortController();
  const onOuterAbort = () => sseController.abort();
  if (opts.signal?.aborted) {
    sseController.abort();
  } else {
    opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  }

  const eventSource: WrapEventSource =
    opts.eventSource ??
    ((url, handlers) =>
      startSseStream({ url, signal: handlers.signal, fetchImpl, onEvent: handlers.onEvent }));

  let onEnvelope: ((envelope: unknown) => void) | null = null;
  const revoked = new Promise<string | null>((resolveRevoke) => {
    onEnvelope = (envelope: unknown) => {
      const env = envelope as {
        type?: string;
        thread_id?: string;
        payload?: { holder_id?: string; reason?: string | null };
      };
      if (
        env?.type === "session_lease_revoke" &&
        leaseConnection &&
        env.thread_id === leaseConnection.threadId &&
        env.payload?.holder_id === leaseConnection.holderId
      ) {
        resolveRevoke(env.payload?.reason ?? null);
      }
    };
  });

  let sse: { stop(): void; done: Promise<void> } | null = null;
  if (leaseConnection) {
    sse = eventSource(`${base}/live/events?thread_id=${encodeURIComponent(leaseConnection.threadId)}`, {
      signal: sseController.signal,
      onEvent: (envelope) => onEnvelope?.(envelope),
    });
  }

  // Keep the lease fresh so a long-lived wrapper never looks stale to the
  // daemon's TTL sweeper (re-acquire by the same holder is an idempotent
  // refresh). 0 disables the heartbeat.
  const refreshMs =
    opts.leaseRefreshMs === undefined ? DEFAULT_WRAP_LEASE_REFRESH_MS : opts.leaseRefreshMs;
  let refreshTimer: NodeJS.Timeout | null = null;
  if (leaseConnection && refreshMs > 0) {
    refreshTimer = setInterval(() => {
      void acquireLease(base, fetchImpl, leaseConnection).catch(() => {});
    }, refreshMs);
    refreshTimer.unref?.();
  }

  const child = spawnImpl(plan.command, plan.args, {
    cwd,
    env: cleanSpawnEnv(process.env),
    stdio: "inherit",
    ...(plan.verbatimArgs ? { windowsVerbatimArguments: true } : {}),
  });
  const watch = watchChild(child);

  let onAbortRace: (() => void) | null = null;
  const abortRace: Promise<{ kind: "abort" }> = new Promise((resolveAbort) => {
    if (opts.signal?.aborted) {
      resolveAbort({ kind: "abort" });
    } else if (opts.signal) {
      onAbortRace = () => resolveAbort({ kind: "abort" });
      opts.signal.addEventListener("abort", onAbortRace, { once: true });
    }
  });
  const winner = await Promise.race([
    watch.settled.then(() => ({ kind: "exit" as const })),
    revoked.then(() => ({ kind: "revoke" as const })),
    abortRace,
  ]);
  if (onAbortRace) {
    opts.signal?.removeEventListener("abort", onAbortRace);
  }

  let handedOff = false;
  if (winner.kind !== "exit") {
    handedOff = winner.kind === "revoke";
    if (handedOff) {
      stderr.write("[Conflux] Control handed off to Conflux UI\n");
    }
    await terminateChild(child, plan, graceMs);
  }
  const aborted = winner.kind === "abort";

  const outcome = await watch.outcome;

  if (refreshTimer) clearInterval(refreshTimer);
  sseController.abort();
  sse?.stop();
  if (leaseConnection) {
    await fetchImpl(
      `${base}/threads/${encodeURIComponent(leaseConnection.threadId)}/lease/release`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ holder_id: leaseConnection.holderId }),
      },
    ).catch(() => {});
  }
  await sse?.done.catch(() => {});
  opts.signal?.removeEventListener("abort", onOuterAbort);

  return {
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    handedOff,
    aborted,
    leaseHeld: leaseConnection !== null,
    threadId: leaseConnection?.threadId ?? null,
  };
}
