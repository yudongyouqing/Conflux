import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Readable } from "node:stream";
import type {
  OpenSystemTerminalResponse,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceTerminalRunResult,
} from "@conflux/shared";
import { comspecExecutable, killWindowsProcessTree } from "./cli-launch.js";
import { isRelativeEscape } from "./path-confine.js";

const MAX_FILE_READ_BYTES = 256 * 1024;
const MAX_TERM_OUTPUT_CHARS = 64_000;
/** Per-stream stdout/stderr capture cap: enough headroom over the 64k-char
 *  payload slice that nothing legitimate gets clipped early, while a runaway
 *  producer can never grow the buffer without bound. */
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Grace period between SIGTERM and SIGKILL when tree-killing a timed-out
 *  command on POSIX (Windows taskkill /F needs no escalation). */
const TREE_KILL_GRACE_MS = 2_000;
const MIN_TERM_TIMEOUT_MS = 100;
const MAX_TERM_TIMEOUT_MS = 600_000;

/** Clamp a caller-supplied timeout into a safe execution window: junk
 *  values fall back to the default, the floor prevents instant kills, and
 *  the ceiling keeps a runaway request from pinning a slot forever. */
export function clampTimeoutMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 30_000;
  return Math.min(Math.max(Math.floor(raw), MIN_TERM_TIMEOUT_MS), MAX_TERM_TIMEOUT_MS);
}

/** Collect pipe output up to `cap` bytes. Once the cap is exceeded the
 *  overflow flag latches and further chunks are dropped, so the caller can
 *  kill the producer instead of buffering its entire output. */
function createBoundedOutputCollector(cap: number) {
  const chunks: Buffer[] = [];
  let total = 0;
  let overflowed = false;
  return {
    push(chunk: Buffer): void {
      if (overflowed) return;
      const room = cap - total;
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        total = cap;
        overflowed = true;
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    },
    text(): string {
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      return buf.toString("utf8").slice(0, MAX_TERM_OUTPUT_CHARS);
    },
    get overflowed(): boolean {
      return overflowed;
    },
  };
}
const SKIP_TREE_DIRS = new Set([
  ".git",
  "node_modules",
  ".conflux-worktrees",
  ".worktrees",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "coverage",
  "__pycache__",
  ".venv",
  "target",
]);

function resolveInsideWorkspace(workdir: string, subPath = ""): string {
  const absRoot = resolve(workdir);
  const cleaned = subPath.trim().replace(/^[/\\]+/, "");
  const target = cleaned ? resolve(absRoot, cleaned) : absRoot;
  const rel = relative(absRoot, target);
  if (isRelativeEscape(rel)) {
    throw Object.assign(new Error("path escapes workspace directory"), { statusCode: 400 });
  }
  // Realpath confinement: prevent symlinks inside the workspace from escaping
  // to arbitrary host files (e.g. /etc/passwd or ~/.muiltchat/plugin-secrets.key).
  if (existsSync(absRoot)) {
    let realRoot: string;
    try {
      realRoot = realpathSync(absRoot);
    } catch {
      realRoot = absRoot;
    }
    let probe = target;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (existsSync(probe)) {
      let realProbe: string;
      try {
        realProbe = realpathSync(probe);
      } catch {
        throw Object.assign(new Error("path escapes workspace directory"), { statusCode: 400 });
      }
      if (isRelativeEscape(relative(realRoot, realProbe))) {
        throw Object.assign(new Error("path escapes workspace directory"), { statusCode: 400 });
      }
    }
  }
  return target;
}

/**
 * Execute a shell command inside a workspace's exact `workdir` for the
 * embedded terminal panel. Output capture and the execution timeout are both
 * bounded, and either limit kills the command's WHOLE process tree: on
 * Windows via `taskkill /T /F` through the wrapper PID, on POSIX via a signal
 * to the child's process group (spawned detached for that purpose) with a
 * SIGKILL escalation — never a bare `child.kill()` that would orphan every
 * grandchild the shell spawned.
 */
export function execWorkspaceCommand(
  workdir: string,
  command: string,
  opts: { timeoutMs?: number } = {},
): Promise<WorkspaceTerminalRunResult> {
  const cmd = command.trim();
  if (!cmd) {
    throw Object.assign(new Error("command is required"), { statusCode: 400 });
  }
  const absCwd = resolve(workdir);
  if (!existsSync(absCwd) || !statSync(absCwd).isDirectory()) {
    throw Object.assign(new Error(`工作目录不存在：${absCwd}`), { statusCode: 400 });
  }
  const timeoutMs = clampTimeoutMs(opts.timeoutMs);

  const startedAt = Date.now();
  const env: NodeJS.ProcessEnv = { ...process.env };
  let file: string;
  let shellArgs: string[];
  let verbatimArgs = false;
  if (process.platform === "win32") {
    const extraDirs = ["C:\\Program Files\\Git\\cmd", "C:\\Program Files\\GitHub CLI"].filter((d) =>
      existsSync(d),
    );
    const currentPath = env.Path ?? env.PATH ?? "";
    const missing = extraDirs.filter((d) => !currentPath.toLowerCase().includes(d.toLowerCase()));
    if (missing.length > 0) {
      const merged = `${missing.join(";")};${currentPath}`;
      env.Path = merged;
      env.PATH = merged;
    }
    // Reproduces exec()'s exact `cmd.exe /d /s /c "line"` invocation, so shell
    // semantics (chcp UTF-8 + quoting rules) stay byte-for-byte identical.
    file = comspecExecutable();
    shellArgs = ["/d", "/s", "/c", `"chcp 65001 >nul && ${cmd}"`];
    verbatimArgs = true;
  } else {
    file = "/bin/sh";
    shellArgs = ["-c", cmd];
  }

  return new Promise((resolvePromise) => {
    const stdoutSink = createBoundedOutputCollector(MAX_OUTPUT_BYTES);
    const stderrSink = createBoundedOutputCollector(MAX_OUTPUT_BYTES);
    let killReason: "timeout" | "output" | null = null;
    let killAction: "signaled" | "detached" | null = null;
    let watchdogFired = false;
    let killInitiated = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let escalationTimer: NodeJS.Timeout | null = null;
    let watchdogTimer: NodeJS.Timeout | null = null;

    const child = spawn(file, shellArgs, {
      cwd: absCwd,
      env,
      // POSIX: own process group so limits can signal the whole tree. Windows
      // needs no detachment — taskkill /T walks the wrapper's children.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: verbatimArgs,
    });

    const finish = (spawnError: Error | null) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (escalationTimer) clearTimeout(escalationTimer);
      if (watchdogTimer) clearTimeout(watchdogTimer);
      const outStr = stdoutSink.text();
      const errStr = stderrSink.text();
      let stderr = errStr;
      if (spawnError) {
        stderr = errStr || spawnError.message;
      } else if (killReason) {
        // Lead with the explanation so it stays visible even when the command
        // flooded stderr up to the 64k-char payload cap.
        const base =
          killReason === "timeout"
            ? `命令超过 ${timeoutMs} ms 未结束`
            : `输出超过 ${MAX_OUTPUT_BYTES} 字节上限，已截断`;
        const tail = watchdogFired
          ? "，未能确认进程已终止，其可能仍在运行"
          : killAction === "detached"
            ? "，已断开输出（后台进程可能仍在运行）"
            : "，已终止全部子进程";
        stderr = `${base}${tail}${errStr ? `\n${errStr}` : ""}`;
      }
      resolvePromise({
        ok: !spawnError && !killReason && child.exitCode === 0,
        command: cmd,
        cwd: absCwd,
        stdout: outStr,
        stderr,
        exit_code: spawnError ? null : child.exitCode,
        duration_ms: Date.now() - startedAt,
        ...(killReason === "timeout" ? { timed_out: true } : {}),
      });
    };

    /** Close our read ends of still-open pipes: settles `close` without any
     *  signalable process left, and delivers EPIPE to the next write. */
    const releaseHeldPipes = (): boolean => {
      const heldPipes: Readable[] = [];
      if (child.stdout && !child.stdout.destroyed) heldPipes.push(child.stdout);
      if (child.stderr && !child.stderr.destroyed) heldPipes.push(child.stderr);
      if (heldPipes.length === 0) return false;
      for (const stream of heldPipes) stream.destroy();
      return true;
    };

    const stopProcessTree = (reason: "timeout" | "output") => {
      if (settled || killInitiated) return;
      killInitiated = true;
      // Last-resort settle: if every kill attempt fails (permission denied,
      // taskkill failure, an escaped daemon holding the pipes), `close` may
      // never arrive — the caller must never hang past the grace period.
      watchdogTimer = setTimeout(() => {
        if (settled) return;
        releaseHeldPipes();
        watchdogFired = true;
        finish(null);
      }, TREE_KILL_GRACE_MS * 2);
      if (process.platform === "win32") {
        // taskkill /T can only walk the tree while the wrapper PID is still
        // alive — signalling a slot the exited child no longer owns risks
        // hitting an unrelated, recycled PID.
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          killReason = reason;
          killAction = "signaled";
          killWindowsProcessTree(child.pid);
          child.kill();
          return;
        }
      } else if (child.pid) {
        // Group-liveness probe: ESRCH means nothing is left to signal; EPERM
        // means the group exists but is not signalable by us — still try, the
        // watchdog settles honestly if nothing works. Residual risk: if the
        // whole original group already died and the pgid was recycled into an
        // unrelated group before this probe, the group kill could hit that
        // group — accepted, the window is within one scheduler tick.
        let groupGone = false;
        try {
          process.kill(-child.pid, 0);
        } catch (err) {
          groupGone = (err as NodeJS.ErrnoException).code !== "EPERM";
        }
        if (!groupGone) {
          killReason = reason;
          killAction = "signaled";
          const pid = child.pid;
          try {
            process.kill(-pid, "SIGTERM");
          } catch {
            try {
              child.kill("SIGTERM");
            } catch {
              // unsignalable — the watchdog will settle honestly
            }
          }
          escalationTimer = setTimeout(() => {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              // already gone or unsignalable
            }
            try {
              child.kill("SIGKILL");
            } catch {
              // already gone or unsignalable
            }
          }, TREE_KILL_GRACE_MS);
          return;
        }
      }
      // Nothing left to signal (wrapper exited, and on POSIX its whole group
      // is gone) yet the run is still pending: grandchildren that escaped the
      // group are holding the pipes. Closing our read ends settles `close`
      // and delivers EPIPE to the next pipe writer. Streams already closed
      // mean the command genuinely finished inside the budget — no
      // killReason, no false timeout report.
      if (releaseHeldPipes()) {
        killReason = reason;
        killAction = "detached";
      }
    };

    timeoutTimer = setTimeout(() => stopProcessTree("timeout"), timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutSink.push(chunk);
      if (stdoutSink.overflowed) stopProcessTree("output");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrSink.push(chunk);
      if (stderrSink.overflowed) stopProcessTree("output");
    });
    child.once("error", (err: Error) => finish(err));
    child.once("close", () => finish(null));
  });
}

type SystemTerminalLauncher = (absCwd: string) => Promise<OpenSystemTerminalResponse>;
let customSystemTerminalLauncher: SystemTerminalLauncher | null = null;

/** Test hook to intercept OS terminal launches without spawning real GUI windows. */
export function setSystemTerminalLauncherForTest(launcher: SystemTerminalLauncher | null): void {
  customSystemTerminalLauncher = launcher;
}

function spawnDetachedTerminal(
  command: string,
  args: string[],
  cwd: string,
  opts: { env?: NodeJS.ProcessEnv; windowsHide?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolvePromise(ok);
    };
    try {
      const child = spawn(command, args, {
        cwd,
        env: opts.env ?? process.env,
        detached: true,
        stdio: "ignore",
        windowsHide: opts.windowsHide ?? false,
      });
      child.once("error", () => finish(false));
      child.once("spawn", () => {
        child.unref();
        finish(true);
      });
    } catch {
      finish(false);
    }
  });
}

function detectMacTerminalApp(): string {
  const termProgram = (process.env.TERM_PROGRAM ?? "").trim();
  const candidates: Array<{ match: string; app: string }> = [
    { match: "iTerm.app", app: "iTerm" },
    { match: "WarpTerminal", app: "Warp" },
    { match: "ghostty", app: "Ghostty" },
    { match: "WezTerm", app: "WezTerm" },
  ];
  for (const c of candidates) {
    if (
      termProgram === c.match &&
      (existsSync(`/Applications/${c.app}.app`) ||
        (process.env.HOME && existsSync(join(process.env.HOME, "Applications", `${c.app}.app`))))
    ) {
      return c.app;
    }
  }
  return "Terminal";
}

/**
 * Open the host OS's default system terminal directly in the thread's `workdir`.
 * Uses argv arrays (no shell string interpolation) to avoid command injection.
 */
export async function openDefaultSystemTerminal(workdir: string): Promise<OpenSystemTerminalResponse> {
  const absCwd = resolve(workdir);
  if (!existsSync(absCwd) || !statSync(absCwd).isDirectory()) {
    throw Object.assign(new Error(`工作目录不存在：${absCwd}`), { statusCode: 400 });
  }

  if (customSystemTerminalLauncher) {
    return customSystemTerminalLauncher(absCwd);
  }

  if (process.platform === "darwin") {
    const app = detectMacTerminalApp();
    if (await spawnDetachedTerminal("open", ["-a", app, absCwd], absCwd)) {
      return {
        ok: true,
        terminal: app,
        cwd: absCwd,
        message: `已在系统终端 (${app}) 中打开`,
      };
    }
    if (app !== "Terminal" && (await spawnDetachedTerminal("open", ["-a", "Terminal", absCwd], absCwd))) {
      return {
        ok: true,
        terminal: "Terminal",
        cwd: absCwd,
        message: "已在系统终端 (Terminal) 中打开",
      };
    }
    throw Object.assign(new Error("无法启动 macOS 终端应用"), { statusCode: 500 });
  }

  if (process.platform === "win32") {
    const wtCandidates: string[] = [];
    if (process.env.LOCALAPPDATA) {
      const appPath = join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe");
      if (existsSync(appPath)) wtCandidates.push(appPath);
    }
    wtCandidates.push("wt.exe");

    for (const wtBin of wtCandidates) {
      if (await spawnDetachedTerminal(wtBin, ["-d", absCwd], absCwd)) {
        return {
          ok: true,
          terminal: "Windows Terminal",
          cwd: absCwd,
          message: "已在系统终端 (Windows Terminal) 中打开",
        };
      }
    }

    // Fallback when Windows Terminal isn't installed: spawn a visible PowerShell
    // window via Start-Process, passing the path via env to avoid any escaping issues.
    const psOk = await spawnDetachedTerminal(
      "powershell.exe",
      [
        "-NoProfile",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "Start-Process -FilePath powershell.exe -WorkingDirectory $env:CONFLUX_TERM_CWD -ArgumentList '-NoExit'",
      ],
      absCwd,
      {
        env: { ...process.env, CONFLUX_TERM_CWD: absCwd },
        windowsHide: true,
      },
    );
    if (psOk) {
      return {
        ok: true,
        terminal: "PowerShell",
        cwd: absCwd,
        message: "已在系统终端 (PowerShell) 中打开",
      };
    }
    throw Object.assign(new Error("无法启动 Windows 系统终端"), { statusCode: 500 });
  }

  // Linux / BSD: honour $TERMINAL first, then probe common desktop terminals.
  const linuxCandidates: Array<{ cmd: string; args: string[]; label: string }> = [];
  const envTerminal = (process.env.TERMINAL ?? "").trim();
  if (envTerminal) {
    linuxCandidates.push({ cmd: envTerminal, args: [], label: basename(envTerminal) });
  }
  linuxCandidates.push(
    { cmd: "x-terminal-emulator", args: [], label: "x-terminal-emulator" },
    { cmd: "gnome-terminal", args: ["--working-directory", absCwd], label: "GNOME Terminal" },
    { cmd: "konsole", args: ["--workdir", absCwd], label: "Konsole" },
    { cmd: "xfce4-terminal", args: ["--working-directory", absCwd], label: "XFCE Terminal" },
    { cmd: "alacritty", args: ["--working-directory", absCwd], label: "Alacritty" },
    { cmd: "kitty", args: ["--directory", absCwd], label: "Kitty" },
    { cmd: "wezterm", args: ["start", "--cwd", absCwd], label: "WezTerm" },
    { cmd: "xterm", args: [], label: "xterm" },
  );
  for (const candidate of linuxCandidates) {
    if (await spawnDetachedTerminal(candidate.cmd, candidate.args, absCwd)) {
      return {
        ok: true,
        terminal: candidate.label,
        cwd: absCwd,
        message: `已在系统终端 (${candidate.label}) 中打开`,
      };
    }
  }
  throw Object.assign(new Error("未找到可用的系统终端应用"), { statusCode: 500 });
}

/** List immediate children inside a workspace directory for the File Explorer. */
export function listWorkspaceDirectory(workdir: string, subPath = ""): WorkspaceFileEntry[] {
  const absRoot = resolve(workdir);
  const targetDir = resolveInsideWorkspace(absRoot, subPath);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    return [];
  }
  const entries = readdirSync(targetDir, { withFileTypes: true });
  const results: WorkspaceFileEntry[] = [];
  for (const ent of entries) {
    if (ent.isDirectory() && SKIP_TREE_DIRS.has(ent.name)) continue;
    const full = join(targetDir, ent.name);
    const rel = relative(absRoot, full).replace(/\\/g, "/");
    if (ent.isDirectory()) {
      results.push({ name: ent.name, path: rel, kind: "dir" });
    } else if (ent.isFile()) {
      let size: number | undefined;
      try {
        size = statSync(full).size;
      } catch {
        size = undefined;
      }
      results.push({ name: ent.name, path: rel, kind: "file", size });
    }
  }
  results.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return results;
}

/** Read a single file inside the workspace with size cap and binary
 *  detection. Only the first MAX_FILE_READ_BYTES bytes (plus a one-byte
 *  sentinel) ever touch memory, so opening a multi-GB log or SQLite file
 *  from the file tree cannot balloon the heap. */
export function readWorkspaceFile(workdir: string, relPath: string): WorkspaceFileContent {
  const absRoot = resolve(workdir);
  const target = resolveInsideWorkspace(absRoot, relPath);
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw Object.assign(new Error(`文件不存在：${relPath}`), { statusCode: 404 });
  }
  const st = statSync(target);
  let fd: number | undefined;
  try {
    // Open the path the confinement probe verified, not the original: a
    // final-component symlink swapped in after the probe cannot redirect this
    // read (the resolved path no longer passes through it). The residual race
    // — swapping an ancestor directory between realpath and open — is far
    // narrower than re-resolving the original path would be.
    fd = openSync(realpathSync(target), "r");
    // The sentinel byte past the cap proves there is more content than we
    // return, even if the file grew or shrank after statSync.
    const buf = Buffer.alloc(MAX_FILE_READ_BYTES + 1);
    let filled = 0;
    while (filled < buf.length) {
      const n = readSync(fd, buf, filled, buf.length - filled, null);
      if (n === 0) break;
      filled += n;
    }
    const truncated = filled > MAX_FILE_READ_BYTES;
    const slice = truncated ? buf.subarray(0, MAX_FILE_READ_BYTES) : buf.subarray(0, filled);
    const binary = slice.includes(0);
    return {
      path: relative(absRoot, target).replace(/\\/g, "/"),
      content: binary ? "" : slice.toString("utf8"),
      size: st.size,
      truncated,
      binary,
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function probeTcpPort(port: number, timeoutMs = 180): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let done = false;
    const finish = (open: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolvePromise(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

const DEFAULT_PREVIEW_PORTS = [5173, 3000, 4173, 5174, 3001, 8080, 8000];

/** Probe common local dev server ports in parallel so the Live Preview pane auto-discovers active apps. */
export async function detectLocalPreviewUrls(
  ports: number[] = DEFAULT_PREVIEW_PORTS,
): Promise<Array<{ port: number; url: string }>> {
  const checks = await Promise.all(
    ports.map(async (port) => ((await probeTcpPort(port)) ? { port, url: `http://localhost:${port}` } : null)),
  );
  return checks.filter((item): item is { port: number; url: string } => item !== null);
}
