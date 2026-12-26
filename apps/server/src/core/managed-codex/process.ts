import { spawn, type ChildProcess } from "node:child_process";

import { logger } from "../../log.js";
import { resolveLaunchPlan } from "../cli-launch.js";
import type { ManagedConnection } from "../managed/adapter.js";
import { ManagedRpcConnection, RpcClosedError, type RpcHandlers, type RpcOptions, type RpcTransport } from "./rpc.js";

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
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderrTail: () => string;
  kill: () => void;
}

// Spawn the app-server and connect its stdio to a fresh RPC connection.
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
      try {
        child.stdin?.end();
      } catch { /* ignore */ }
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
