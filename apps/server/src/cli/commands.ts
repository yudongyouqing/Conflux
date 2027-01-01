import { Command } from "commander";
import { hostname } from "node:os";
import { readFileSync } from "node:fs";
import { APP_VERSION } from "../version.js";
import { resolveConfig, resolveHttpHost, resolveHttpPort, type Scope } from "../config.js";
import { closeDb, openDb } from "../core/db.js";
import {
  getDaemonAutostartStatus,
  getDaemonStatus,
  installDaemonAutostart,
  restartDaemon,
  startDaemonBackground,
  stopDaemon,
  uninstallDaemonAutostart,
} from "../core/daemon.js";
import { startHttpServer } from "../http/server.js";
import { startMcpServer } from "../mcp/server.js";
import { startRelayServer } from "../core/transport/relay-server.js";
import { createProject, listProjects } from "../core/projects.js";
import { isValidRuntime, listThreads } from "../core/threads/store.js";
import { parseMicaPaneId } from "../core/mica/pane-id.js";
import { probeLocalClis } from "../core/cli-probe.js";
import { approveHumanGate, getWorkflowRun, listWorkflows, startWorkflowRun } from "../core/workflows.js";
import { handoffContext } from "../core/handoff.js";
import { runAttachSession } from "./attach.js";
import { parseWrapRuntime, runWrapSession } from "./wrap.js";
import {
  detectLocalNetworkInfo,
  executeOriginalDirectoryWake,
  installCliHook,
  type HookTargetCli,
} from "../core/hooks.js";
import { WEB_CONSOLE_ID } from "@conflux/shared";

interface GlobalOpts {
  dataDir?: string;
  scope?: Scope;
}

function withDb<T>(opts: GlobalOpts, fn: (db: ReturnType<typeof openDb>) => Promise<T> | T): Promise<T> {
  const config = resolveConfig(opts.scope ?? "global", opts.dataDir);
  const db = openDb(config);
  return Promise.resolve(fn(db)).finally(() => {
    closeDb(db);
  });
}

export function buildCli(_argv?: string[]): Command {
  const program = new Command();
  program
    .enablePositionalOptions()
    .name("conflux")
    .description("Conflux v2 — Project-first multi-agent workbench & orchestration control plane")
    .version(APP_VERSION)
    .option("--data-dir <path>", "Override Conflux data directory (holds conflux-v2.db)")
    .option("--scope <scope>", "Config scope: global | project", "global");

  program
    .command("serve")
    .description("Start the Conflux v2 HTTP + SSE server and Web UI")
    .option("-H, --host <host>", "Bind host")
    .option("-p, --port <port>", "Bind port")
    .action(async (cmdOpts: { host?: string; port?: string }) => {
      const g = program.opts<GlobalOpts>();
      const port = cmdOpts.port ? Number(cmdOpts.port) : undefined;
      const app = await startHttpServer({
        host: resolveHttpHost(cmdOpts.host),
        port: resolveHttpPort(port),
        scope: g.scope,
        overrideDataDir: g.dataDir,
        publishRuntime: true,
        onGracefulShutdown: () => {
          process.exit(0);
        },
        discoveryOptions: { enabled: true, enableMicaAutoMatch: true, enableProcessProbe: true },
        federationOptions: { enabled: true, useTailscaleDetector: true },
        extensionHostOptions: { autoSync: true },
      });
      const shutdown = async () => {
        await app.close();
        process.exit(0);
      };
      process.once("SIGINT", () => void shutdown());
      process.once("SIGTERM", () => void shutdown());
    });

  const daemonCmd = program
    .command("daemon")
    .description("Manage the standalone persistent Conflux background daemon");
  daemonCmd
    .command("start")
    .description("Start the background daemon (idempotent if already running)")
    .option("-H, --host <host>", "Bind host")
    .option("-p, --port <port>", "Bind port")
    .action(async (cmdOpts: { host?: string; port?: string }) => {
      const g = program.opts<GlobalOpts>();
      const cfg = resolveConfig(g.scope ?? "global", g.dataDir);
      const port = cmdOpts.port ? Number(cmdOpts.port) : undefined;
      const result = await startDaemonBackground({
        dataDir: cfg.dataDir,
        scope: g.scope ?? "global",
        host: resolveHttpHost(cmdOpts.host),
        port: resolveHttpPort(port),
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    });
  daemonCmd
    .command("stop")
    .description("Gracefully stop the running background daemon")
    .action(async () => {
      const g = program.opts<GlobalOpts>();
      const cfg = resolveConfig(g.scope ?? "global", g.dataDir);
      const result = await stopDaemon(cfg.dataDir);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    });
  daemonCmd
    .command("status")
    .description("Inspect running background daemon status and runtime.json")
    .action(async () => {
      const g = program.opts<GlobalOpts>();
      const cfg = resolveConfig(g.scope ?? "global", g.dataDir);
      const result = await getDaemonStatus(cfg.dataDir);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    });
  daemonCmd
    .command("restart")
    .description("Restart the background daemon cleanly")
    .option("-H, --host <host>", "Bind host")
    .option("-p, --port <port>", "Bind port")
    .action(async (cmdOpts: { host?: string; port?: string }) => {
      const g = program.opts<GlobalOpts>();
      const cfg = resolveConfig(g.scope ?? "global", g.dataDir);
      const port = cmdOpts.port ? Number(cmdOpts.port) : undefined;
      const result = await restartDaemon({
        dataDir: cfg.dataDir,
        scope: g.scope ?? "global",
        host: resolveHttpHost(cmdOpts.host),
        port: resolveHttpPort(port),
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    });
  const autostartCmd = daemonCmd
    .command("autostart")
    .description("Manage OS login autostart for the background daemon");
  autostartCmd
    .command("status")
    .description("Show OS autostart status")
    .action(() => {
      process.stdout.write(`${JSON.stringify(getDaemonAutostartStatus(), null, 2)}\n`);
    });
  autostartCmd
    .command("enable")
    .description("Install user-level OS login autostart")
    .option("-H, --host <host>", "Bind host")
    .option("-p, --port <port>", "Bind port")
    .action((cmdOpts: { host?: string; port?: string }) => {
      const g = program.opts<GlobalOpts>();
      const cfg = resolveConfig(g.scope ?? "global", g.dataDir);
      const port = cmdOpts.port ? Number(cmdOpts.port) : undefined;
      const status = installDaemonAutostart({
        dataDir: cfg.dataDir,
        host: resolveHttpHost(cmdOpts.host),
        port: resolveHttpPort(port),
      });
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    });
  autostartCmd
    .command("disable")
    .description("Remove user-level OS login autostart")
    .action(() => {
      const status = uninstallDaemonAutostart();
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    });

  const relayCmd = program
    .command("relay")
    .description("Run a stateless zero-knowledge E2EE relay server for cross-network access");
  relayCmd
    .command("serve")
    .description("Start the stateless E2EE relay WebSocket server")
    .option("-H, --host <host>", "Bind host", process.env.CONFLUX_RELAY_HOST || "0.0.0.0")
    .option("-p, --port <port>", "Bind port", process.env.CONFLUX_RELAY_PORT || "8787")
    .option("--secret <secret>", "Optional HMAC admission ticket secret", process.env.CONFLUX_RELAY_SECRET)
    .action(async (cmdOpts: { host: string; port: string; secret?: string }) => {
      const port = Number(cmdOpts.port);
      const relay = await startRelayServer({
        host: cmdOpts.host,
        port: Number.isFinite(port) ? port : 8787,
        ticketSecret: cmdOpts.secret?.trim() || null,
      });
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            service: "conflux-relay",
            host: relay.host,
            port: relay.port,
            ws_url: relay.wsUrl,
            http_url: relay.httpUrl,
            ticket_required: Boolean(cmdOpts.secret?.trim()),
          },
          null,
          2,
        )}\n`,
      );
      const shutdown = async () => {
        await relay.close();
        process.exit(0);
      };
      process.once("SIGINT", () => void shutdown());
      process.once("SIGTERM", () => void shutdown());
    });

  const pairCmd = program
    .command("pair")
    .description("Generate or consume single-use E2EE pairing links (#fragment carries keys/token)")
    .option("--relay <url>", "Override relay server URL")
    .option("--label <name>", "Friendly label for the pairing device")
    .option("--ttl <seconds>", "Token expiry in seconds", "300")
    .action(async (cmdOpts: { relay?: string; label?: string; ttl?: string }) => {
      const g = program.opts<GlobalOpts>();
      const cfg = resolveConfig(g.scope ?? "global", g.dataDir);
      const ttlSec = cmdOpts.ttl ? Number(cmdOpts.ttl) : 300;
      const status = await getDaemonStatus(cfg.dataDir);
      if (status.running && status.runtime?.base_url) {
        const res = await fetch(`${status.runtime.base_url}/system/transport/pairing`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(cmdOpts.relay ? { relay_url: cmdOpts.relay } : {}),
            ...(cmdOpts.label ? { label: cmdOpts.label } : {}),
            ttl_sec: Number.isFinite(ttlSec) ? ttlSec : 300,
          }),
          signal: AbortSignal.timeout(5000),
        });
        const raw = await res.text();
        let body: unknown = { ok: res.ok, status: res.status, message: raw };
        try {
          body = JSON.parse(raw);
        } catch { /* non-JSON body */ }
        process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
        if (!res.ok) process.exitCode = 1;
        return;
      }
      process.stderr.write(
        `${JSON.stringify(
          {
            ok: false,
            code: "PEER_OFFLINE",
            message: "后台守护进程未运行，无法签发在线配对凭证。请先执行 conflux daemon start。",
          },
          null,
          2,
        )}\n`,
      );
      process.exitCode = 1;
    });

  pairCmd
    .command("connect <pairingUrl>")
    .description("Connect to a remote host using its #fragment pairing link (direct -> P2P -> E2EE relay)")
    .option("--label <name>", "Friendly label for the remote host")
    .option("--direct <url>", "Optional LAN/private direct endpoint candidate (repeatable)", (v, prev: string[]) => [...prev, v], [] as string[])
    .option("--secret <secret>", "Optional relay admission ticket secret")
    .action(
      async (
        pairingUrl: string,
        cmdOpts: { label?: string; direct?: string[]; secret?: string },
      ) => {
        const g = program.opts<GlobalOpts>();
        const cfg = resolveConfig(g.scope ?? "global", g.dataDir);
        const status = await getDaemonStatus(cfg.dataDir);
        if (!status.running || !status.runtime?.base_url) {
          process.stderr.write(
            `${JSON.stringify(
              {
                ok: false,
                code: "PEER_OFFLINE",
                message: "本地后台守护进程未运行，请先执行 conflux daemon start。",
              },
              null,
              2,
            )}\n`,
          );
          process.exitCode = 1;
          return;
        }
        const res = await fetch(`${status.runtime.base_url}/system/transport/peers/connect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairing_url: pairingUrl,
            ...(cmdOpts.label ? { label: cmdOpts.label } : {}),
            ...(cmdOpts.direct?.length ? { direct_endpoints: cmdOpts.direct } : {}),
            ...(cmdOpts.secret ? { ticket_secret: cmdOpts.secret } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const raw = await res.text();
        let body: unknown = { ok: res.ok, status: res.status, message: raw };
        try {
          body = JSON.parse(raw);
        } catch { /* non-JSON body */ }
        process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
        if (!res.ok) process.exitCode = 1;
      },
    );

  program
    .command("mcp")
    .description("Start the Conflux v2 MCP server over stdio")
    .action(async () => {
      const g = program.opts<GlobalOpts>();
      await startMcpServer({ scope: g.scope, overrideDataDir: g.dataDir });
    });

  program
    .command("status")
    .description("Show probed local CLIs, projects, and active Agent Threads")
    .action(async () => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, (db) => {
        const out = {
          cli_probes: probeLocalClis(db, { force: true }),
          projects: listProjects(db),
          threads: listThreads(db),
        };
        process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      });
    });

  const projectCmd = program.command("project").description("Manage workspace projects");
  projectCmd
    .command("ls")
    .description("List registered projects")
    .action(async () => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, (db) => {
        process.stdout.write(`${JSON.stringify({ projects: listProjects(db) }, null, 2)}\n`);
      });
    });
  projectCmd
    .command("add <path>")
    .option("-n, --name <name>", "Display name")
    .description("Register a local project directory")
    .action(async (rootPath: string, cmdOpts: { name?: string }) => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, async (db) => {
        const project = await createProject(db, { root_path: rootPath, name: cmdOpts.name });
        process.stdout.write(`${JSON.stringify({ project }, null, 2)}\n`);
      });
    });

  const threadCmd = program.command("thread").description("Inspect Agent Threads");
  threadCmd
    .command("ls")
    .option("--project <id>", "Filter by project id")
    .description("List Agent Threads")
    .action(async (cmdOpts: { project?: string }) => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, (db) => {
        const threads = listThreads(db, {
          project_id: cmdOpts.project ? Number(cmdOpts.project) : undefined,
        });
        process.stdout.write(`${JSON.stringify({ threads }, null, 2)}\n`);
      });
    });

  const wfCmd = program.command("workflow").description("Manage multi-agent DAG workflows");
  wfCmd
    .command("ls")
    .description("List workflows")
    .action(async () => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, (db) => {
        process.stdout.write(`${JSON.stringify({ workflows: listWorkflows(db) }, null, 2)}\n`);
      });
    });
  wfCmd
    .command("run <workflowId>")
    .option("-i, --input <text>", "Run input text")
    .description("Start a workflow run")
    .action(async (wfId: string, cmdOpts: { input?: string }) => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, async (db) => {
        const run = await startWorkflowRun(db, Number(wfId), {
          input: cmdOpts.input,
          initiated_by: WEB_CONSOLE_ID,
        });
        process.stdout.write(`${JSON.stringify({ run }, null, 2)}\n`);
      });
    });
  wfCmd
    .command("status <runId>")
    .description("Inspect a workflow run")
    .action(async (runId: string) => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, (db) => {
        const run = getWorkflowRun(db, Number(runId));
        process.stdout.write(`${JSON.stringify({ run }, null, 2)}\n`);
      });
    });
  wfCmd
    .command("approve <stepId>")
    .option("--reject", "Reject instead of approve")
    .option("-c, --comment <text>", "Approval comment")
    .description("Approve or reject a workflow human_gate step")
    .action(async (stepId: string, cmdOpts: { reject?: boolean; comment?: string }) => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, async (db) => {
        const run = await approveHumanGate(db, Number(stepId), {
          approved: !cmdOpts.reject,
          comment: cmdOpts.comment,
        });
        process.stdout.write(`${JSON.stringify({ run }, null, 2)}\n`);
      });
    });

  program
    .command("handoff <fromThread> <toThread>")
    .option("-p, --prompt <text>", "Follow-up task prompt")
    .option("-n, --note <text>", "Handoff note")
    .description("Hand off thread context + pinned shared memory to another thread")
    .action(async (fromThread: string, toThread: string, cmdOpts: { prompt?: string; note?: string }) => {
      const g = program.opts<GlobalOpts>();
      await withDb(g, async (db) => {
        const res = await handoffContext(db, {
          from_thread: fromThread,
          to_thread: toThread,
          prompt: cmdOpts.prompt,
          note: cmdOpts.note,
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      });
    });

  const hookCmd = program.command("hook").description("Install or run original-directory CLI hooks");
  hookCmd
    .command("install <cli>")
    .option("--hub <url>", "Conflux Hub URL (auto-detects local LAN/Tailscale IP if omitted)")
    .description("Install Tier-1 native CLI hooks (claude | codex | agy)")
    .action((cliArg: string, cmdOpts: { hub?: string }) => {
      const normalized = cliArg.trim().toLowerCase();
      if (normalized !== "claude" && normalized !== "codex" && normalized !== "agy") {
        throw new Error(`Unsupported CLI '${cliArg}'. Expected: claude | codex | agy`);
      }
      const hubUrl = cmdOpts.hub?.trim() || detectLocalNetworkInfo(resolveHttpPort()).hub_url;
      const result = installCliHook(normalized as HookTargetCli, { hubUrl });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    });

  hookCmd
    .command("check")
    .option("--hub <url>", "Conflux Hub URL", `http://127.0.0.1:${resolveHttpPort()}`)
    .option("--runtime <runtime>", "CLI runtime: claude | codex | antigravity", "claude")
    .option("--session-id <id>", "Explicit session_id (falls back to stdin hook JSON)")
    .option("--cwd <dir>", "Explicit working directory (falls back to stdin hook JSON or cwd)")
    .option("--offline", "Mark this session offline (for SessionEnd hooks)")
    .description("Heartbeat 1:1 external session and check pending Conflux peer calls")
    .action(
      async (cmdOpts: {
        hub: string;
        runtime: string;
        sessionId?: string;
        cwd?: string;
        offline?: boolean;
      }) => {
        let stdinPayload: Record<string, unknown> = {};
        if (!process.stdin.isTTY) {
          try {
            const raw = readFileSync(0, "utf8").trim();
            if (raw) stdinPayload = JSON.parse(raw) as Record<string, unknown>;
          } catch { /* ignore */ }
        }
        const sessionId =
          cmdOpts.sessionId?.trim() ||
          (typeof stdinPayload.session_id === "string" ? stdinPayload.session_id.trim() : "") ||
          process.env.CONFLUX_SESSION_ID?.trim() ||
          "";
        const cwd =
          cmdOpts.cwd?.trim() ||
          (typeof stdinPayload.cwd === "string" ? stdinPayload.cwd.trim() : "") ||
          process.cwd();
        if (!sessionId) return;

        const hub = cmdOpts.hub.replace(/\/+$/, "");
        if (cmdOpts.offline) {
          await fetch(`${hub}/mesh/peers/offline`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ session_id: sessionId }),
          }).catch(() => {});
          return;
        }

        const runtime = isValidRuntime(cmdOpts.runtime) ? cmdOpts.runtime : "claude";
        const paneId = parseMicaPaneId(process.env.MICA_PANE_ID ?? process.env.mica_pane_id);
        try {
          const res = await fetch(`${hub}/mesh/peers/heartbeat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              session_id: sessionId,
              cwd,
              host: hostname() || "localhost",
              runtime,
              ...(paneId !== null ? { mica_pane_id: paneId } : {}),
            }),
          });
          if (!res.ok) return;
          const data = (await res.json()) as {
            inbox?: Array<{ id: number; from_name?: string; question: string; context?: string }>;
          };
          const inbox = data.inbox ?? [];
          if (inbox.length > 0) {
            const summary = inbox
              .map(
                (m) =>
                  `[Conflux 来电 #${m.id} 来自 ${m.from_name ?? "peer"}] ${m.question}${
                    m.context ? `\n附带上下文:\n${m.context}` : ""
                  }`,
              )
              .join("\n\n");
            process.stdout.write(
              `${JSON.stringify({
                decision: "block",
                reason: `你有 ${inbox.length} 条未回复的 Conflux 同伴来电，请在当前上下文中回答并调用 reply_peer 回复：\n\n${summary}`,
              })}\n`,
            );
          }
        } catch { /* ignore */ }
      },
    );

  program
    .command("wake <sessionId>")
    .requiredOption("--cwd <dir>", "Exact original working directory (never spawns orphan headless threads)")
    .option("--runtime <runtime>", "Target CLI runtime: claude | codex | antigravity", "claude")
    .requiredOption("-p, --prompt <text>", "Prompt to deliver into the resumed original session")
    .description("Tier-2 idle wakeup: cd into original directory and resume exact session_id")
    .action(
      (
        sessionId: string,
        cmdOpts: { cwd: string; runtime: string; prompt: string },
      ) => {
        const runtime = isValidRuntime(cmdOpts.runtime) ? cmdOpts.runtime : "claude";
        const result = executeOriginalDirectoryWake({
          runtime,
          sessionId,
          cwd: cmdOpts.cwd,
          prompt: cmdOpts.prompt,
        });
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        if (!result.ok) process.exitCode = 1;
      },
    );

  const attachCmd = program
    .command("attach <threadId>")
    .description("Attach a thin interactive client to a running daemon session")
    .option("--server <url>", "Conflux daemon base URL", `http://127.0.0.1:${resolveHttpPort()}`)
    .option("--no-history", "Skip replaying the recent event tail on connect");
  attachCmd.action(async (threadId: string, cmdOpts: { server: string; history: boolean }) => {
    const controller = new AbortController();
    let sigintCount = 0;
    const onSigint = () => {
      sigintCount += 1;
      if (sigintCount > 1) process.exit(130);
      controller.abort();
    };
    process.on("SIGINT", onSigint);
    try {
      await runAttachSession({
        threadId,
        server: cmdOpts.server,
        history: cmdOpts.history,
        signal: controller.signal,
      });
    } finally {
      process.off("SIGINT", onSigint);
    }
  });

  const wrapCmd = program
    .command("wrap <runtime> [cliArgs...]")
    .description("Run claude/codex interactively under a Conflux terminal control lease")
    .option("--thread <id>", "Attach the lease to an existing Conflux thread")
    .option("--server <url>", "Conflux daemon base URL", `http://127.0.0.1:${resolveHttpPort()}`)
    .option("--executable <path>", "Override the CLI executable path");
  wrapCmd
    .passThroughOptions()
    .action(async (runtime: string, cliArgs: string[], cmdOpts: { thread?: string; server: string; executable?: string }) => {
      const parsedRuntime = parseWrapRuntime(runtime);
      if (!parsedRuntime) {
        process.stderr.write(`unsupported runtime '${runtime}'. Expected: claude | codex\n`);
        process.exitCode = 2;
        return;
      }
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        const result = await runWrapSession({
          runtime: parsedRuntime,
          cliArgs,
          server: cmdOpts.server,
          threadId: cmdOpts.thread,
          executable: cmdOpts.executable,
          signal: controller.signal,
        });
        if (result.handedOff) {
          process.exitCode = 0;
        } else if (result.aborted) {
          process.exitCode = 130;
        } else {
          process.exitCode = result.exitCode ?? 1;
        }
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    });

  return program;
}
