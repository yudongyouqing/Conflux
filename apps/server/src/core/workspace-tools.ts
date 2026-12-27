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
  RuntimeId,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceTerminalRunResult,
} from "@conflux/shared";
import { comspecExecutable, killWindowsProcessTree } from "./cli-launch.js";
import { isRelativeEscape } from "./path-confine.js";

const MAX_FILE_READ_BYTES = 256 * 1024;
const MAX_TERM_OUTPUT_CHARS = 64_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TREE_KILL_GRACE_MS = 2_000;
const MIN_TERM_TIMEOUT_MS = 100;
const MAX_TERM_TIMEOUT_MS = 600_000;

// Clamp a caller-supplied timeout into a safe execution window: junk
export function clampTimeoutMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 30_000;
  return Math.min(Math.max(Math.floor(raw), MIN_TERM_TIMEOUT_MS), MAX_TERM_TIMEOUT_MS);
}

// Collect pipe output up to `cap` bytes. Once the cap is exceeded the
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

// Execute a shell command inside a workspace's exact `workdir` for the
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
      watchdogTimer = setTimeout(() => {
        if (settled) return;
        releaseHeldPipes();
        watchdogFired = true;
        finish(null);
      }, TREE_KILL_GRACE_MS * 2);
      if (process.platform === "win32") {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          killReason = reason;
          killAction = "signaled";
          killWindowsProcessTree(child.pid);
          child.kill();
          return;
        }
      } else if (child.pid) {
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
            } catch { /* ignore */ }
          }
          escalationTimer = setTimeout(() => {
            try {
              process.kill(-pid, "SIGKILL");
            } catch { /* ignore */ }
            try {
              child.kill("SIGKILL");
            } catch { /* ignore */ }
          }, TREE_KILL_GRACE_MS);
          return;
        }
      }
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

// Test hook to intercept OS terminal launches without spawning real GUI windows.
export function setSystemTerminalLauncherForTest(launcher: SystemTerminalLauncher | null): void {
  customSystemTerminalLauncher = launcher;
}

// ---------------------------------------------------------------------------
// Native terminal session resume (unified single-session handoff)
// ---------------------------------------------------------------------------

// Strict allowlist for provider session ids that get embedded into native
// terminal command lines: no whitespace, quotes, shell metacharacters, or
// control bytes can ever appear in a validated id.
const PROVIDER_SESSION_ID_RE = /^[A-Za-z0-9._:@/-]{1,160}$/;

function isSafeProviderSessionId(id: string): boolean {
  return PROVIDER_SESSION_ID_RE.test(id);
}

export interface TerminalCommandSpec {
  file: string;
  args: string[];
}

export interface ResumeSessionCommand extends TerminalCommandSpec {
  display: string;
}

// Exact native resume argv per runtime. Unsafe ids are rejected with a 400
// error instead of being escaped into a shell context we do not control.
export function buildResumeSessionCommand(
  runtime: RuntimeId,
  providerSessionId: string,
): ResumeSessionCommand {
  const sessionId = providerSessionId.trim();
  if (!isSafeProviderSessionId(sessionId)) {
    throw Object.assign(new Error("无效的会话 ID，已拒绝在终端中恢复"), { statusCode: 400 });
  }
  if (runtime === "codex") {
    return { display: `codex resume ${sessionId}`, file: "codex", args: ["resume", sessionId] };
  }
  if (runtime === "antigravity" || runtime === "acp") {
    return { display: `agy --resume ${sessionId}`, file: "agy", args: ["--resume", sessionId] };
  }
  return { display: `claude --resume ${sessionId}`, file: "claude", args: ["--resume", sessionId] };
}

// Every token that can be embedded into a terminal command line must match
// this allowlist; anything else (spaces, quotes, metacharacters) is rejected
// outright. This is the hard security boundary for command construction.
const TERMINAL_COMMAND_TOKEN_RE = /^[A-Za-z0-9._:@/=+-]{1,256}$/;

function assertSafeTerminalCommand(spec: TerminalCommandSpec): void {
  for (const token of [spec.file, ...spec.args]) {
    if (!TERMINAL_COMMAND_TOKEN_RE.test(token)) {
      throw Object.assign(new Error("终端命令包含非法字符，已拒绝执行"), { statusCode: 400 });
    }
  }
}

export interface SystemTerminalLaunchPlan {
  cmd: string;
  args: string[];
  label: string;
  env?: NodeJS.ProcessEnv;
  windowsHide?: boolean;
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function appleScriptLiteral(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// wt.exe runs the command in a fresh tab; the hidden PowerShell intermediate
// via Start-Process covers hosts without Windows Terminal.
export function buildWindowsTerminalCommandPlans(
  absCwd: string,
  spec: TerminalCommandSpec,
  wtCandidates: string[] = ["wt.exe"],
): SystemTerminalLaunchPlan[] {
  const commandLine = [spec.file, ...spec.args].join(" ");
  const plans: SystemTerminalLaunchPlan[] = wtCandidates.map((wtBin) => ({
    cmd: wtBin,
    args: ["-d", absCwd, "cmd", "/k", spec.file, ...spec.args],
    label: "Windows Terminal",
  }));
  plans.push({
    cmd: "powershell.exe",
    args: [
      "-NoProfile",
      "-WindowStyle",
      "Hidden",
      "-Command",
      `Start-Process -FilePath powershell.exe -WorkingDirectory $env:CONFLUX_TERM_CWD -ArgumentList '-NoExit','-Command','${commandLine}'`,
    ],
    label: "PowerShell",
    env: { ...process.env, CONFLUX_TERM_CWD: absCwd },
    windowsHide: true,
  });
  return plans;
}

// AppleScript `do script` opens a new Terminal.app window running the command.
export function buildMacTerminalCommandPlans(
  absCwd: string,
  spec: TerminalCommandSpec,
): SystemTerminalLaunchPlan[] {
  const commandLine = `cd ${shSingleQuote(absCwd)} && ${[spec.file, ...spec.args].join(" ")}`;
  return [
    {
      cmd: "osascript",
      args: [
        "-e",
        'tell application "Terminal" to activate',
        "-e",
        `tell application "Terminal" to do script ${appleScriptLiteral(commandLine)}`,
      ],
      label: "Terminal",
    },
  ];
}

// Linux terminal emulators take the command after an execute flag; the child
// also inherits `cwd` from the spawn, so `--working-directory` is a hint.
export function buildLinuxTerminalCommandPlans(
  absCwd: string,
  spec: TerminalCommandSpec,
  envTerminal = "",
): SystemTerminalLaunchPlan[] {
  const candidates: SystemTerminalLaunchPlan[] = [
    { cmd: "x-terminal-emulator", args: ["-e", spec.file, ...spec.args], label: "x-terminal-emulator" },
    {
      cmd: "gnome-terminal",
      args: ["--working-directory", absCwd, "--", spec.file, ...spec.args],
      label: "GNOME Terminal",
    },
    { cmd: "konsole", args: ["--workdir", absCwd, "-e", spec.file, ...spec.args], label: "Konsole" },
    {
      cmd: "xfce4-terminal",
      args: ["--working-directory", absCwd, "-x", spec.file, ...spec.args],
      label: "XFCE Terminal",
    },
    { cmd: "alacritty", args: ["--command", spec.file, ...spec.args], label: "Alacritty" },
    { cmd: "kitty", args: ["--directory", absCwd, spec.file, ...spec.args], label: "Kitty" },
    { cmd: "wezterm", args: ["start", "--cwd", absCwd, spec.file, ...spec.args], label: "WezTerm" },
    { cmd: "xterm", args: ["-e", spec.file, ...spec.args], label: "xterm" },
  ];
  const trimmed = envTerminal.trim();
  if (trimmed) {
    candidates.unshift({
      cmd: trimmed,
      args: ["-e", spec.file, ...spec.args],
      label: basename(trimmed),
    });
  }
  return candidates;
}

// Pure, platform-parameterized plan builder so unit tests run deterministically
// on every OS without spawning real GUI windows.
export function buildSystemTerminalCommandPlans(
  platform: string,
  absCwd: string,
  spec: TerminalCommandSpec,
  opts: { wtCandidates?: string[]; envTerminal?: string } = {},
): SystemTerminalLaunchPlan[] {
  assertSafeTerminalCommand(spec);
  if (platform === "win32") {
    return buildWindowsTerminalCommandPlans(absCwd, spec, opts.wtCandidates ?? ["wt.exe"]);
  }
  if (platform === "darwin") {
    return buildMacTerminalCommandPlans(absCwd, spec);
  }
  return buildLinuxTerminalCommandPlans(absCwd, spec, opts.envTerminal ?? "");
}

type SystemTerminalCommandLauncher = (
  absCwd: string,
  spec: TerminalCommandSpec,
) => Promise<OpenSystemTerminalResponse | null>;
let customSystemTerminalCommandLauncher: SystemTerminalCommandLauncher | null = null;

// Test hook to intercept command-bearing terminal launches without GUIs.
export function setSystemTerminalCommandLauncherForTest(
  launcher: SystemTerminalCommandLauncher | null,
): void {
  customSystemTerminalCommandLauncher = launcher;
}

// Open the host OS terminal and run the exact command inside `workdir`.
// Returns null when every candidate failed (headless host) so the caller can
// fall back to opening a bare terminal plus a copyable command.
export async function openSystemTerminalWithCommand(
  workdir: string,
  spec: TerminalCommandSpec,
): Promise<OpenSystemTerminalResponse | null> {
  const absCwd = resolve(workdir);
  if (!existsSync(absCwd) || !statSync(absCwd).isDirectory()) {
    throw Object.assign(new Error(`工作目录不存在：${absCwd}`), { statusCode: 400 });
  }
  if (customSystemTerminalCommandLauncher) {
    return customSystemTerminalCommandLauncher(absCwd, spec);
  }
  assertSafeTerminalCommand(spec);
  const wtCandidates: string[] = [];
  if (process.env.LOCALAPPDATA) {
    const appPath = join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe");
    if (existsSync(appPath)) wtCandidates.push(appPath);
  }
  wtCandidates.push("wt.exe");
  const plans = buildSystemTerminalCommandPlans(process.platform, absCwd, spec, {
    wtCandidates: process.platform === "win32" ? wtCandidates : undefined,
    envTerminal: process.env.TERMINAL ?? "",
  });
  for (const plan of plans) {
    if (
      await spawnDetachedTerminal(plan.cmd, plan.args, absCwd, {
        env: plan.env,
        windowsHide: plan.windowsHide,
      })
    ) {
      return {
        ok: true,
        terminal: plan.label,
        cwd: absCwd,
        message: `已在系统终端 (${plan.label}) 中恢复会话`,
      };
    }
  }
  return null;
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

// Open the host OS's default system terminal directly in the thread's `workdir`.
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

// List immediate children inside a workspace directory for the File Explorer.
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

// Read a single file inside the workspace with size cap and binary
export function readWorkspaceFile(workdir: string, relPath: string): WorkspaceFileContent {
  const absRoot = resolve(workdir);
  const target = resolveInsideWorkspace(absRoot, relPath);
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw Object.assign(new Error(`文件不存在：${relPath}`), { statusCode: 404 });
  }
  const st = statSync(target);
  let fd: number | undefined;
  try {
    fd = openSync(realpathSync(target), "r");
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

// Probe common local dev server ports in parallel so the Live Preview pane auto-discovers active apps.
export async function detectLocalPreviewUrls(
  ports: number[] = DEFAULT_PREVIEW_PORTS,
): Promise<Array<{ port: number; url: string }>> {
  const checks = await Promise.all(
    ports.map(async (port) => ((await probeTcpPort(port)) ? { port, url: `http://localhost:${port}` } : null)),
  );
  return checks.filter((item): item is { port: number; url: string } => item !== null);
}
