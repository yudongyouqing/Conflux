import { spawn, type ChildProcess } from "node:child_process";

import { logger } from "../../log.js";
import { resolveLaunchPlan } from "../cli-launch.js";
import type { ManagedConnection } from "../managed/adapter.js";
import { ManagedRpcConnection, RpcClosedError, type RpcHandlers, type RpcOptions, type RpcTransport } from "./rpc.js";

/**
 * Process adapter for the managed Codex executor: run the app-server with
 * stdio pipes and wire its stdout into a ManagedRpcConnection. Nothing here
 * knows about threads/turns — lifecycle and protocol only.
 */

// Launch planning (npm cmd shims → node, PATHEXT-aware PATH lookup, comspec
// wrapping) lives in the shared cli-launch module; re-exported here so
// existing importers of the codex process adapter keep working.
export { resolveLaunchPlan } from "../cli-launch.js";
export type { LaunchPlan } from "../cli-launch.js";

export interface SpawnAppServerOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  handlers?: RpcHandlers;
  rpcOptions?: RpcOptions;
  createConnection?: (
    transport: RpcTransport,
    handlers: RpcHandlers,
    options?: RpcOptions,
  ) => ManagedConnection;
}

export interface AppServerProcess {
  child: ChildProcess;
  conn: ManagedConnection;
  /** Resolves when the child exits; rejects nothing — check code/signal. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Stderr tail (bounded) for diagnostics. */
  stderrTail: () => string;
  /** Terminate the child and fail all pending RPC. */
  kill: () => void;
}

/**
 * Spawn the app-server and connect its stdio to a fresh RPC connection.
 * Environment and cwd are inherited EXPLICITLY (no implicit process.env
 * spread here) — callers pass a built env so CONFLUX_HOME and credentials
 * never leak in by accident.
 */
export function spawnAppServer(opts: SpawnAppServerOptions): AppServerProcess {
  const plan = resolveLaunchPlan(opts.executable, opts.args ?? []);
  const child = spawn(plan.command, plan.args, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: opts.cwd,
    env: opts.env,
    windowsHide: true,
  });

  const stderrChunks: string[] = [];
  let stderrLen = 0;
  const STDERR_CAP = 16 * 1024;
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    // Keep the newest bytes within the cap; diagnostics only, never logged
    // verbatim (app-server stderr may contain environment details).
    stderrChunks.push(chunk);
    stderrLen += chunk.length;
    while (stderrLen > STDERR_CAP && stderrChunks.length > 1) {
      stderrLen -= stderrChunks.shift()!.length;
    }
    if (stderrChunks.length === 1 && stderrLen > STDERR_CAP) {
      stderrChunks[0] = stderrChunks[0].slice(-STDERR_CAP);
      stderrLen = stderrChunks[0].length;
    }
  });

  let exitedResolve: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
    exitedResolve = res;
  });

  const transport: RpcTransport = {
    write: (frame) => {
      if (!child.stdin?.writable) {
        throw new RpcClosedError("app-server stdin is not writable");
      }
      child.stdin.write(frame);
    },
    close: () => {
      // Fail-safe teardown of the pipes; the child gets a chance to exit
      // on its own, then the close handler finalizes.
      try {
        child.stdin?.end();
      } catch {
        // already gone
      }
    },
  };
  const conn: ManagedConnection = opts.createConnection
    ? opts.createConnection(transport, opts.handlers ?? {}, opts.rpcOptions)
    : new ManagedRpcConnection(transport, opts.handlers, opts.rpcOptions);

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => conn.handleChunk(chunk));
  child.stdout?.on("end", () => conn.handleEnd());
  child.stdout?.on("error", () => conn.handleEnd());
  child.stdin?.on("error", () => {
    /* EPIPE when the child died first — close handler takes over */
  });

  let finalized = false;
  const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
    if (finalized) return;
    finalized = true;
    conn.close(
      Object.assign(new Error(`app-server exited (code ${code ?? "null"}, signal ${signal ?? "null"})`), {
        name: "RpcClosedError",
      }),
    );
    exitedResolve!({ code, signal });
    logger.info(
      { pid: child.pid, code, signal },
      "managed codex app-server process exited",
    );
  };
  // Use "close" (not "exit") so any buffered stdout frames flush through
  // conn.handleChunk / conn.handleEnd before conn.close tears down RPC.
  child.once("close", finalize);
  child.once("error", (err) => {
    logger.warn({ err: err.message }, "managed codex app-server spawn error");
    finalize(null, null);
  });

  return {
    child,
    conn,
    exited,
    stderrTail: () => stderrChunks.join(""),
    kill: () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      conn.close(Object.assign(new Error("killed by manager"), { name: "RpcClosedError" }));
      if (process.platform === "win32") {
        child.once("error", () => {});
        child.kill();
      } else {
        child.kill("SIGTERM");
      }
    },
  };
}
