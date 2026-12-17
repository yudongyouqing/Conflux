import { exec, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  OpenSystemTerminalResponse,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceTerminalRunResult,
} from "@conflux/shared";

const MAX_FILE_READ_BYTES = 256 * 1024;
const MAX_TERM_OUTPUT_CHARS = 64_000;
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

function isRelativeEscape(rel: string): boolean {
  return (
    rel === ".." ||
    rel.startsWith("..") ||
    isAbsolute(rel) ||
    rel.includes(`..${process.platform === "win32" ? "\\" : "/"}`)
  );
}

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
 * embedded terminal panel. Uses a bounded timeout and output cap.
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

  const startedAt = Date.now();
  const env: NodeJS.ProcessEnv = { ...process.env };
  let shellCmd = cmd;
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
    shellCmd = `chcp 65001 >nul && ${cmd}`;
  }

  return new Promise((resolvePromise) => {
    exec(
      shellCmd,
      {
        cwd: absCwd,
        env,
        timeout: opts.timeoutMs ?? 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
      },
      (err, stdout, stderr) => {
        const outStr = String(stdout ?? "").slice(0, MAX_TERM_OUTPUT_CHARS);
        const errStr = String(stderr ?? "").slice(0, MAX_TERM_OUTPUT_CHARS);
        const exitCode =
          err && typeof (err as { code?: unknown }).code === "number"
            ? Number((err as { code: number }).code)
            : err
              ? 1
              : 0;
        resolvePromise({
          ok: !err,
          command: cmd,
          cwd: absCwd,
          stdout: outStr,
          stderr: errStr || (err && !outStr ? err.message : ""),
          exit_code: exitCode,
          duration_ms: Date.now() - startedAt,
        });
      },
    );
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

/** Read a single file inside the workspace with size cap and binary detection. */
export function readWorkspaceFile(workdir: string, relPath: string): WorkspaceFileContent {
  const absRoot = resolve(workdir);
  const target = resolveInsideWorkspace(absRoot, relPath);
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw Object.assign(new Error(`文件不存在：${relPath}`), { statusCode: 404 });
  }
  const st = statSync(target);
  const raw = readFileSync(target);
  const truncated = raw.length > MAX_FILE_READ_BYTES;
  const slice = truncated ? raw.subarray(0, MAX_FILE_READ_BYTES) : raw;
  const binary = slice.includes(0);
  return {
    path: relative(absRoot, target).replace(/\\/g, "/"),
    content: binary ? "" : slice.toString("utf8"),
    size: st.size,
    truncated,
    binary,
  };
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
