import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Launch planning for external CLI binaries: turn a configured executable
 * (real exe, node script, or npm cmd shim) into a spawnable command line
 * without ever handing a shell a user-controlled string. Shared by the
 * managed Codex executor and the CLI availability/model probes — Windows
 * npm installs expose CLIs as `foo.cmd` shims that `spawn(..., { shell: false })`
 * cannot launch directly (EINVAL since the CVE-2024-27980 hardening).
 */

export interface LaunchPlan {
  command: string;
  args: string[];
}

/**
 * Resolve how to spawn the configured executable.
 *
 * Windows npm installs expose CLIs as `foo.cmd` shims that only work through
 * cmd.exe. With shell:false a cmd shim cannot be spawned directly, so it is
 * parsed back into `node <script.js>`; .js entries get node; real executables
 * (and anything already runnable, e.g. an absolute .exe or a POSIX binary)
 * pass through untouched.
 */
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
    // Bare command: Node's spawn does NOT search PATHEXT, so a bare "codex"
    // would try to execute a nonexistent extensionless file. Resolve it the
    // way cmd would, then classify the hit (cmd shim vs real exe).
    const resolved = resolveOnPathWindows(trimmed);
    if (!resolved) {
      throw new Error(`executable not found on PATH: ${trimmed} — set the codex path in settings`);
    }
    if (resolved.toLowerCase().endsWith(".cmd") || resolved.toLowerCase().endsWith(".bat")) {
      return cmdShimPlan(resolved, args);
    }
    return { command: resolved, args };
  }

  // POSIX: JS entries go through node too — checked-out files carry no
  // execute bit (CI's EACCES), and a shebang would still race umasks.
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

/** PATHEXT-aware PATH lookup for a bare command name on Windows. cmd.exe
 *  never executes extensionless files (an adjacent sh script with the same
 *  name is for Git Bash, not for us), so only PATHEXT extensions count. */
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

/**
 * Extract the node script or native .exe an npm cmd shim forwards to. Shims
 * reference the package target as `%~dp0\...\foo.js` / `%dp0%\...\foo.exe`
 * (relative to the shim directory) or via quoted absolute paths; the first
 * existing file wins.
 */
function targetBehindCmdShim(shimPath: string): string | null {
  let content: string;
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const dir = dirname(shimPath);
  const candidates: string[] = [];
  for (const match of content.matchAll(/(?:%~dp0|%dp0%)\\([^"'\r\n]+?\.(?:js|mjs|cjs|exe))/gi)) {
    const candidate = resolve(dir, match[1].replace(/\\/g, "/"));
    if (existsSync(candidate)) candidates.push(candidate);
  }
  for (const match of content.matchAll(/"([A-Za-z]:[^"'\r\n]+?\.(?:js|mjs|cjs|exe))"/gi)) {
    if (existsSync(match[1])) candidates.push(resolve(match[1]));
  }
  // npm shims on Windows (e.g. nvm-windows) check `IF EXIST "%dp0%\node.exe"`
  // before invoking the actual CLI script. Prefer JS entrypoints and ignore
  // the Node runtime binary itself so we never spawn `node.exe <cli-args>`.
  const scriptTarget = candidates.find((c) => /\.(?:js|mjs|cjs)$/i.test(c));
  if (scriptTarget) return scriptTarget;
  const nonNodeExe = candidates.find((c) => !/[\\/]node\.exe$/i.test(c));
  return nonNodeExe ?? null;
}

/** The system shell cmd.exe location (ComSpec points at it on every Windows install). */
export function comspecExecutable(): string {
  return process.env.ComSpec ?? "cmd.exe";
}

/**
 * Double quotes would terminate the quoting and % still expands environment
 * variables inside quotes, so such paths can never be passed to cmd.exe
 * safely — they must be rejected instead of risked. Control characters
 * (including newlines) break the single-line `/c` invocation entirely.
 */
function isUnsafeForCmdQuoting(segment: string): boolean {
  if (segment.includes('"') || segment.includes("%")) return true;
  for (let i = 0; i < segment.length; i += 1) {
    if (segment.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

/**
 * Build the verbatim `cmd.exe /d /s /c` command line for a batch shim that
 * could not be resolved back to a node script or exe. Every segment is
 * quoted, the whole line gets the extra outer pair of quotes that `/s`
 * strips, and any segment containing characters cmd.exe would reinterpret
 * (`"`, `%`, control characters) rejects the whole invocation (null) — the
 * executable can come from user settings or PATH, so metacharacter
 * injection is never acceptable. `/d` disables AutoRun so no registry
 * script can enable delayed expansion behind our back.
 */
export function buildComspecCommandLine(executable: string, args: string[]): string | null {
  const segments = [executable.trim(), ...args];
  if (segments.some((segment) => !segment || isUnsafeForCmdQuoting(segment))) return null;
  return `"${segments.map((segment) => `"${segment}"`).join(" ")}"`;
}

export interface CliSpawnPlan extends LaunchPlan {
  /**
   * cmd.exe merely wraps the real target: terminating the direct child
   * leaves the CLI it launched orphaned, so callers must tree-kill on
   * timeout/finish instead of only calling `child.kill()`.
   */
  killTree: boolean;
  /** Args are pre-quoted for cmd.exe — spawn must not re-quote them. */
  verbatimArgs: boolean;
}

/**
 * Spawn plan for launching/probing a CLI with `shell: false` everywhere.
 * Windows batch shims (.cmd/.bat) and POSIX .js entries cannot be spawned
 * bare, so they are resolved to `node <script>` when possible; unparseable
 * Windows batch files fall back to a strictly quoted cmd.exe wrapper.
 * Returns null when the executable cannot be launched safely at all:
 * `.ps1` needs a PowerShell host (unsupported here) and paths carrying
 * cmd.exe metacharacters cannot be quoted without injection risk.
 */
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
      } catch {
        // Unparseable shim — fall through to the quoted cmd.exe wrapper.
      }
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

  // POSIX: JS entries route through node (checked-out files carry no exec
  // bit); real executables spawn directly.
  return { ...resolveLaunchPlan(trimmed, args, platform), killTree: false, verbatimArgs: false };
}

/**
 * Best-effort Windows process-tree kill (`taskkill /T /F`): terminating the
 * cmd.exe wrapper alone would orphan the CLI it launched, leaking a process
 * per probe round. Runs synchronously — it must finish walking (and killing)
 * the tree before the caller terminates the wrapper itself, or the PID is
 * already gone and `/T` can reach nothing. Failures are swallowed; the
 * direct-child kill callers perform right after remains as the fallback.
 */
export function killWindowsProcessTree(pid: number): void {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const taskkill = join(systemRoot, "System32", "taskkill.exe");
  try {
    spawnSync(taskkill, ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    // ignore — killing the direct child still applies
  }
}
