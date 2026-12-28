import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface LaunchPlan {
  command: string;
  args: string[];
}

// Resolve how to spawn the configured executable.
export function resolveLaunchPlan(
  executable: string,
  args: string[] = [],
  platform: NodeJS.Platform = process.platform,
): LaunchPlan {
  const trimmed = executable.trim();
  if (!trimmed) throw new Error("executable is empty");
  const lower = trimmed.toLowerCase();

  if (platform === "win32") {
    if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
      return cmdShimPlan(trimmed, args);
    }
    if (lower.endsWith(".js") || lower.endsWith(".cjs") || lower.endsWith(".mjs")) {
      return { command: process.execPath, args: [trimmed, ...args] };
    }
    if (lower.endsWith(".exe")) {
      return { command: trimmed, args };
    }
    const resolved = resolveOnPathWindows(trimmed);
    if (!resolved) {
      throw new Error(`executable not found on PATH: ${trimmed} — set the codex path in settings`);
    }
    if (resolved.toLowerCase().endsWith(".cmd") || resolved.toLowerCase().endsWith(".bat")) {
      return cmdShimPlan(resolved, args);
    }
    return { command: resolved, args };
  }

  if (lower.endsWith(".js") || lower.endsWith(".cjs") || lower.endsWith(".mjs")) {
    return { command: process.execPath, args: [trimmed, ...args] };
  }
  return { command: trimmed, args };
}

function cmdShimPlan(shimPath: string, args: string[]): LaunchPlan {
  const target = targetBehindCmdShim(shimPath);
  if (target) {
    if (target.toLowerCase().endsWith(".exe")) {
      return { command: target, args };
    }
    return { command: process.execPath, args: [target, ...args] };
  }
  throw new Error(
    `cannot resolve npm cmd shim to an executable or node script: ${shimPath} — configure the CLI executable directly`,
  );
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// PATHEXT-aware PATH lookup for a bare command name on Windows. cmd.exe
function resolveOnPathWindows(command: string): string | null {
  const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const candidates = exts.map((ext) => `${command}${ext}`);
  if (/[\\/]/.test(command)) {
    for (const candidate of candidates) {
      const full = resolve(candidate);
      if (isRegularFile(full)) return full;
    }
    return null;
  }
  const pathDirs = (process.env.PATH ?? "").split(";");
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const candidate of candidates) {
      const full = resolve(dir, candidate);
      if (isRegularFile(full)) return full;
    }
  }
  return null;
}

// Extract the node script or native .exe an npm cmd shim forwards to. Shims
function targetBehindCmdShim(shimPath: string): string | null {
  let content: string;
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const dir = dirname(shimPath);
  const candidates: string[] = [];
  for (const match of content.matchAll(/(?:%~dp0|%dp0%)\\?([^"'\r\n]+?\.(?:js|mjs|cjs|exe))/gi)) {
    const candidate = resolve(dir, match[1].replace(/\\/g, "/"));
    if (existsSync(candidate)) candidates.push(candidate);
  }
  for (const match of content.matchAll(/"([A-Za-z]:[^"'\r\n]+?\.(?:js|mjs|cjs|exe))"/gi)) {
    if (existsSync(match[1])) candidates.push(resolve(match[1]));
  }
  const scriptTarget = candidates.find((c) => /\.(?:js|mjs|cjs)$/i.test(c));
  if (scriptTarget) return scriptTarget;
  const nonNodeExe = candidates.find((c) => !/[\\/]node\.exe$/i.test(c));
  return nonNodeExe ?? null;
}

// The system shell cmd.exe location (ComSpec points at it on every Windows install).
export function comspecExecutable(): string {
  return process.env.ComSpec ?? "cmd.exe";
}

// Double quotes would terminate the quoting and % still expands environment
function isUnsafeForCmdQuoting(segment: string): boolean {
  if (segment.includes('"') || segment.includes("%")) return true;
  for (let i = 0; i < segment.length; i += 1) {
    if (segment.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

// Build the verbatim `cmd.exe /d /s /c` command line for a batch shim that
export function buildComspecCommandLine(executable: string, args: string[]): string | null {
  const segments = [executable.trim(), ...args];
  if (segments.some((segment) => !segment || isUnsafeForCmdQuoting(segment))) return null;
  return `"${segments.map((segment) => `"${segment}"`).join(" ")}"`;
}

export interface CliSpawnPlan extends LaunchPlan {
  killTree: boolean;
  verbatimArgs: boolean;
}

// Spawn plan for launching/probing a CLI with `shell: false` everywhere.
export function buildCliSpawnPlan(
  executable: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): CliSpawnPlan | null {
  const trimmed = executable.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  if (platform === "win32") {
    if (lower.endsWith(".exe") || lower.endsWith(".com")) {
      return { command: trimmed, args, killTree: false, verbatimArgs: false };
    }
    if (lower.endsWith(".ps1")) {
      return null;
    }
    if (/\.(?:cmd|bat|js|mjs|cjs)$/.test(lower)) {
      try {
        return { ...resolveLaunchPlan(trimmed, args, platform), killTree: false, verbatimArgs: false };
      } catch { /* ignore */ }
    }
    const line = buildComspecCommandLine(trimmed, args);
    if (!line) return null;
    return {
      command: comspecExecutable(),
      args: ["/d", "/s", "/c", line],
      killTree: true,
      verbatimArgs: true,
    };
  }

  return { ...resolveLaunchPlan(trimmed, args, platform), killTree: false, verbatimArgs: false };
}

// Resolve a configured Claude executable into a path `@anthropic-ai/claude-agent-sdk`
// can spawn directly with `shell: false` (unwrapping Windows bare commands and `.cmd` shims).
export function resolveClaudeSdkExecutable(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = executable.trim();
  if (!trimmed || platform !== "win32") return trimmed;
  try {
    const plan = resolveLaunchPlan(trimmed, [], platform);
    if (plan.args.length === 1 && /\.(?:js|mjs|cjs)$/i.test(plan.args[0])) {
      return plan.args[0];
    }
    return plan.command;
  } catch {
    return trimmed;
  }
}

// Best-effort Windows process-tree kill (`taskkill /T /F`): terminating the
export function killWindowsProcessTree(pid: number): void {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const taskkill = join(systemRoot, "System32", "taskkill.exe");
  try {
    spawnSync(taskkill, ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    });
  } catch { /* ignore */ }
}
