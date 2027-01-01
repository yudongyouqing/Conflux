import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  isDaemonRuntimeInfo,
  type DaemonAutostartStatus,
  type DaemonRuntimeInfo,
  type DaemonStatusResponse,
} from "@conflux/shared";
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, type Scope } from "../config.js";
import { AppError } from "./errors/index.js";

export const RUNTIME_INFO_FILENAME = "runtime.json";
export const DAEMON_LOCK_FILENAME = "daemon.lock";
export const DAEMON_LOG_FILENAME = "daemon.log";

export function runtimeInfoPath(dataDir: string): string {
  return join(resolve(dataDir), RUNTIME_INFO_FILENAME);
}

export function daemonLockPath(dataDir: string): string {
  return join(resolve(dataDir), DAEMON_LOCK_FILENAME);
}

export function daemonLogPath(dataDir: string): string {
  return join(resolve(dataDir), DAEMON_LOG_FILENAME);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists but belongs to another user / higher privilege.
    if (code === "EPERM") return true;
    return false;
  }
}

export function writeRuntimeInfoAtomic(dataDir: string, info: DaemonRuntimeInfo): string {
  const dir = resolve(dataDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const target = runtimeInfoPath(dir);
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const body = `${JSON.stringify(info, null, 2)}\n`;
  writeFileSync(tmp, body, "utf8");
  try {
    renameSync(tmp, target);
  } catch (err) {
    // Windows fallback when destination is briefly locked or needs replacement.
    try {
      if (existsSync(target)) unlinkSync(target);
      renameSync(tmp, target);
    } catch {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch { /* ignore */ }
      throw err;
    }
  }
  return target;
}

export function readRuntimeInfo(dataDir: string): DaemonRuntimeInfo | null {
  const target = runtimeInfoPath(dataDir);
  if (!existsSync(target)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
    return isDaemonRuntimeInfo(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function removeRuntimeInfoIfOwned(dataDir: string, ownerPid = process.pid): boolean {
  const current = readRuntimeInfo(dataDir);
  if (!current || current.pid !== ownerPid) return false;
  try {
    unlinkSync(runtimeInfoPath(dataDir));
    return true;
  } catch {
    return false;
  }
}

interface DaemonLockRecord {
  pid: number;
  acquired_at: string;
}

function readLockRecord(lockPath: string): DaemonLockRecord | null {
  if (!existsSync(lockPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    if (typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0) {
      return {
        pid: raw.pid,
        acquired_at: typeof raw.acquired_at === "string" ? raw.acquired_at : "",
      };
    }
    return null;
  } catch {
    return null;
  }
}

export interface AcquireDaemonLockResult {
  acquired: boolean;
  ownerPid: number;
  reclaimedStale: boolean;
}

export function acquireDaemonLock(
  dataDir: string,
  ownerPid = process.pid,
  opts: { isAlive?: (pid: number) => boolean } = {},
): AcquireDaemonLockResult {
  const dir = resolve(dataDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const lockPath = daemonLockPath(dir);
  const checkAlive = opts.isAlive ?? isProcessAlive;
  const payload = `${JSON.stringify({ pid: ownerPid, acquired_at: new Date().toISOString() })}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, payload, { encoding: "utf8", flag: "wx" });
      return { acquired: true, ownerPid, reclaimedStale: attempt > 0 };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      const existing = readLockRecord(lockPath);
      if (existing && existing.pid === ownerPid) {
        return { acquired: true, ownerPid, reclaimedStale: false };
      }
      if (existing && checkAlive(existing.pid)) {
        return { acquired: false, ownerPid: existing.pid, reclaimedStale: false };
      }
      // Lock is corrupt or owned by a dead process: reclaim atomically.
      try {
        unlinkSync(lockPath);
      } catch { /* ignore race */ }
    }
  }
  const fallbackOwner = readLockRecord(lockPath)?.pid ?? ownerPid;
  return { acquired: false, ownerPid: fallbackOwner, reclaimedStale: false };
}

export function releaseDaemonLock(dataDir: string, ownerPid = process.pid): boolean {
  const lockPath = daemonLockPath(dataDir);
  const existing = readLockRecord(lockPath);
  if (!existing || existing.pid !== ownerPid) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export interface DaemonHealthProbe {
  healthy: boolean;
  version?: string;
  pid?: number;
  port?: number;
}

export async function probeDaemonHealth(
  baseUrl: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<DaemonHealthProbe> {
  const timeoutMs = opts.timeoutMs ?? 1500;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  try {
    const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return { healthy: false };
    const body = (await res.json()) as Record<string, unknown>;
    if (body?.ok === true && body?.service === "conflux") {
      return {
        healthy: true,
        version: typeof body.version === "string" ? body.version : undefined,
        pid: typeof body.pid === "number" ? body.pid : undefined,
        port: typeof body.port === "number" ? body.port : undefined,
      };
    }
    return { healthy: false };
  } catch {
    return { healthy: false };
  }
}

export interface InspectDaemonResult {
  running: boolean;
  stale_cleaned: boolean;
  runtime: DaemonRuntimeInfo | null;
}

export async function inspectRunningDaemon(
  dataDir: string,
  opts: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    isAlive?: (pid: number) => boolean;
  } = {},
): Promise<InspectDaemonResult> {
  const checkAlive = opts.isAlive ?? isProcessAlive;
  const runtime = readRuntimeInfo(dataDir);
  let staleCleaned = false;

  if (!runtime) {
    // Also clean corrupt runtime.json or stale daemon.lock if present.
    const rtPath = runtimeInfoPath(dataDir);
    if (existsSync(rtPath)) {
      try {
        unlinkSync(rtPath);
        staleCleaned = true;
      } catch { /* ignore */ }
    }
    const lockPath = daemonLockPath(dataDir);
    const lock = readLockRecord(lockPath);
    if (existsSync(lockPath) && (!lock || !checkAlive(lock.pid))) {
      try {
        unlinkSync(lockPath);
        staleCleaned = true;
      } catch { /* ignore */ }
    }
    return { running: false, stale_cleaned: staleCleaned, runtime: null };
  }

  const alive = checkAlive(runtime.pid);
  if (!alive) {
    try {
      unlinkSync(runtimeInfoPath(dataDir));
      staleCleaned = true;
    } catch { /* ignore */ }
    const lock = readLockRecord(daemonLockPath(dataDir));
    if (lock && !checkAlive(lock.pid)) {
      try {
        unlinkSync(daemonLockPath(dataDir));
      } catch { /* ignore */ }
    }
    return { running: false, stale_cleaned: staleCleaned, runtime: null };
  }

  const health = await probeDaemonHealth(runtime.base_url, {
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
  });
  if (!health.healthy) {
    return { running: false, stale_cleaned: false, runtime };
  }
  if (health.pid !== null && health.pid !== runtime.pid) {
    // Another Conflux PID now owns this port; treat the recorded runtime as stale.
    return { running: false, stale_cleaned: false, runtime };
  }
  return { running: true, stale_cleaned: false, runtime };
}

export async function getDaemonStatus(
  dataDir: string,
  opts: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    isAlive?: (pid: number) => boolean;
    platform?: NodeJS.Platform;
    homeDir?: string;
  } = {},
): Promise<DaemonStatusResponse> {
  const inspected = await inspectRunningDaemon(dataDir, opts);
  const startedMs = inspected.runtime ? Date.parse(inspected.runtime.started_at) : Number.NaN;
  const uptimeMs =
    inspected.running && Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : null;
  return {
    running: inspected.running,
    stale_cleaned: inspected.stale_cleaned,
    runtime_path: runtimeInfoPath(dataDir),
    lock_path: daemonLockPath(dataDir),
    runtime: inspected.running ? inspected.runtime : null,
    uptime_ms: uptimeMs,
    autostart: getDaemonAutostartStatus({
      platform: opts.platform,
      homeDir: opts.homeDir,
    }),
  };
}

export function resolveDefaultCliEntry(
  currentFile = __filename,
  currentDir = __dirname,
): { bin: string; prefixArgs: string[]; entryPath: string } {
  // Single-file bundled desktop builds inline daemon.ts directly into
  // `.../dist/index.js` (or `.cjs`/`.mjs`). In that layout `currentFile` IS the
  // CLI entrypoint rather than `dist/core/daemon.js`.
  const fileBase = basename(currentFile).toLowerCase();
  if (fileBase === "index.js" || fileBase === "index.cjs" || fileBase === "index.mjs") {
    return { bin: process.execPath, prefixArgs: [], entryPath: resolve(currentFile) };
  }
  const isTsSource = currentFile.endsWith(".ts");
  const entryPath = resolve(currentDir, "..", isTsSource ? "index.ts" : "index.js");
  return {
    bin: process.execPath,
    prefixArgs: isTsSource ? ["--import", "tsx"] : [],
    entryPath,
  };
}

function defaultCliEntry(): { bin: string; prefixArgs: string[]; entryPath: string } {
  return resolveDefaultCliEntry(__filename, __dirname);
}

export interface StartDaemonOptions {
  dataDir: string;
  scope?: Scope;
  host?: string;
  port?: number;
  waitTimeoutMs?: number;
  nodeBin?: string;
  entryPath?: string;
  prefixArgs?: string[];
}

export interface StartDaemonResult {
  ok: true;
  already_running: boolean;
  runtime: DaemonRuntimeInfo;
}

export async function startDaemonBackground(opts: StartDaemonOptions): Promise<StartDaemonResult> {
  const dir = resolve(opts.dataDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const existing = await inspectRunningDaemon(dir);
  if (existing.running && existing.runtime) {
    return { ok: true, already_running: true, runtime: existing.runtime };
  }

  const host = opts.host ?? DEFAULT_HTTP_HOST;
  const port = opts.port ?? DEFAULT_HTTP_PORT;
  const resolvedEntry = defaultCliEntry();
  const bin = opts.nodeBin ?? resolvedEntry.bin;
  const prefixArgs = opts.prefixArgs ?? resolvedEntry.prefixArgs;
  const entryPath = opts.entryPath ?? resolvedEntry.entryPath;

  const args = [
    ...prefixArgs,
    entryPath,
    "--data-dir",
    dir,
    ...(opts.scope ? ["--scope", opts.scope] : []),
    "serve",
    "--host",
    host,
    "--port",
    String(port),
  ];

  const logPath = daemonLogPath(dir);
  const logFd = openSync(logPath, "a");
  let exitedCode: number | null = null;
  let exitedSignal: NodeJS.Signals | null = null;
  let childExited = false;
  try {
    const child = spawn(bin, args, {
      cwd: resolve(dirname(entryPath), ".."),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        CONFLUX_HOME: dir,
        CONFLUX_DAEMON: "1",
      },
    });
    child.once("exit", (code, signal) => {
      childExited = true;
      exitedCode = code;
      exitedSignal = signal;
    });
    child.unref();
  } finally {
    try {
      closeSync(logFd);
    } catch { /* ignore */ }
  }

  const deadline = Date.now() + (opts.waitTimeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    const inspected = await inspectRunningDaemon(dir, { timeoutMs: 800 });
    if (inspected.running && inspected.runtime) {
      return { ok: true, already_running: false, runtime: inspected.runtime };
    }
    if (childExited) {
      // If two callers raced `startDaemonBackground`, the loser exits on
      // daemon.lock CONFLICT while the winner finishes binding; re-check once.
      const raced = await inspectRunningDaemon(dir, { timeoutMs: 800 });
      if (raced.running && raced.runtime) {
        return { ok: true, already_running: true, runtime: raced.runtime };
      }
      break;
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  let logTail = "";
  try {
    if (existsSync(logPath)) {
      logTail = readFileSync(logPath, "utf8").split(/\r?\n/).slice(-12).join("\n").trim();
    }
  } catch { /* ignore */ }

  const tailSummary = logTail
    ? logTail
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .slice(-2)
        .join(" | ")
    : "";

  throw new AppError(
    {
      code: "SERVICE_UNAVAILABLE",
      title: "Conflux 后台服务启动失败",
      message: childExited
        ? `后台守护进程提前退出（code=${exitedCode ?? "null"}, signal=${exitedSignal ?? "null"}）${tailSummary ? `：${tailSummary}` : ""}`
        : `等待后台守护进程通过 /healthz 就绪超时${tailSummary ? `：${tailSummary}` : ""}`,
      detail: logTail || `日志文件：${logPath}`,
      severity: "modal",
      retryable: true,
    },
    503,
  );
}

export interface StopDaemonResult {
  ok: true;
  stopped: boolean;
  already_stopped: boolean;
  stale_cleaned: boolean;
  pid: number | null;
}

export async function stopDaemon(
  dataDir: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch; isAlive?: (pid: number) => boolean } = {},
): Promise<StopDaemonResult> {
  const dir = resolve(dataDir);
  const checkAlive = opts.isAlive ?? isProcessAlive;
  const inspected = await inspectRunningDaemon(dir, {
    fetchImpl: opts.fetchImpl,
    isAlive: checkAlive,
  });

  if (!inspected.runtime) {
    return {
      ok: true,
      stopped: false,
      already_stopped: true,
      stale_cleaned: inspected.stale_cleaned,
      pid: null,
    };
  }

  const pid = inspected.runtime.pid;
  // Never signal or SIGKILL an unverified PID (which could be an unrelated OS
  // process after PID reuse). Only clean up stale runtime/lock metadata.
  if (!inspected.running) {
    removeRuntimeInfoIfOwned(dir, pid);
    releaseDaemonLock(dir, pid);
    return {
      ok: true,
      stopped: false,
      already_stopped: true,
      stale_cleaned: true,
      pid,
    };
  }

  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  // Prefer graceful loopback shutdown first so Windows flushes SQLite WAL and
  // removes runtime.json cleanly without hard TerminateProcess.
  let httpAccepted = false;
  try {
    const res = await fetchFn(`${inspected.runtime.base_url.replace(/\/+$/, "")}/system/daemon/shutdown`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pid }),
      signal: AbortSignal.timeout(2000),
    });
    httpAccepted = res.ok;
  } catch { /* fall through to signal */ }

  if (!httpAccepted && process.platform !== "win32") {
    try {
      process.kill(pid, "SIGTERM");
    } catch { /* already gone */ }
  }

  const timeoutMs = opts.timeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!checkAlive(pid)) {
      removeRuntimeInfoIfOwned(dir, pid);
      releaseDaemonLock(dir, pid);
      return { ok: true, stopped: true, already_stopped: false, stale_cleaned: false, pid };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // Last-resort forced termination if graceful shutdown hung.
  try {
    process.kill(pid, "SIGKILL");
  } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 150));
  removeRuntimeInfoIfOwned(dir, pid);
  releaseDaemonLock(dir, pid);
  return { ok: true, stopped: true, already_stopped: false, stale_cleaned: false, pid };
}

export async function restartDaemon(opts: StartDaemonOptions): Promise<StartDaemonResult> {
  await stopDaemon(opts.dataDir);
  return startDaemonBackground(opts);
}

// --- Cross-platform OS Autostart (pure generators + user-scope install) ---

export interface AutostartSpecOptions {
  nodeBin: string;
  entryPath: string;
  dataDir: string;
  host?: string;
  port?: number;
  prefixArgs?: string[];
}

function assertSafeAutostartField(label: string, value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new AppError(
      {
        code: "BAD_REQUEST",
        title: "自启配置包含非法控制字符",
        message: `${label} 不能包含换行符或空字符。`,
        severity: "inline",
      },
      400,
    );
  }
  return value;
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getLinuxSystemdWantsLinkPath(unitPath: string): string {
  return join(dirname(unitPath), "default.target.wants", basename(unitPath));
}

export function getAutostartTargetPath(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (platform === "darwin") {
    return join(home, "Library", "LaunchAgents", "dev.conflux.daemon.plist");
  }
  if (platform === "linux") {
    const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
    return join(configHome, "systemd", "user", "conflux-daemon.service");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(
      appData,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
      "ConfluxDaemon.vbs",
    );
  }
  return null;
}

export function buildMacLaunchAgentPlist(opts: AutostartSpecOptions): string {
  const host = assertSafeAutostartField("host", opts.host ?? DEFAULT_HTTP_HOST);
  const port = opts.port ?? DEFAULT_HTTP_PORT;
  const dataDir = assertSafeAutostartField("dataDir", resolve(opts.dataDir));
  const nodeBin = assertSafeAutostartField("nodeBin", opts.nodeBin);
  const entryPath = assertSafeAutostartField("entryPath", opts.entryPath);
  const workDir = resolve(dirname(entryPath), "..");
  const args = [
    nodeBin,
    ...(opts.prefixArgs ?? []).map((a) => assertSafeAutostartField("prefixArg", a)),
    entryPath,
    "--data-dir",
    dataDir,
    "serve",
    "--host",
    host,
    "--port",
    String(port),
  ];
  const logPath = daemonLogPath(dataDir);
  const pathEnv = process.env.PATH?.trim() || "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>dev.conflux.daemon</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(workDir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>CONFLUX_HOME</key>",
    `    <string>${xmlEscape(dataDir)}</string>`,
    "    <key>CONFLUX_DAEMON</key>",
    "    <string>1</string>",
    "    <key>PATH</key>",
    `    <string>${xmlEscape(pathEnv)}</string>`,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function buildLinuxSystemdUnit(opts: AutostartSpecOptions): string {
  const host = assertSafeAutostartField("host", opts.host ?? DEFAULT_HTTP_HOST);
  const port = opts.port ?? DEFAULT_HTTP_PORT;
  const dataDir = assertSafeAutostartField("dataDir", resolve(opts.dataDir));
  const nodeBin = assertSafeAutostartField("nodeBin", opts.nodeBin);
  const entryPath = assertSafeAutostartField("entryPath", opts.entryPath);
  const quote = (s: string) =>
    `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
  const cmd = [
    nodeBin,
    ...(opts.prefixArgs ?? []).map((a) => assertSafeAutostartField("prefixArg", a)),
    entryPath,
    "--data-dir",
    dataDir,
    "serve",
    "--host",
    host,
    "--port",
    String(port),
  ]
    .map(quote)
    .join(" ");
  return [
    "[Unit]",
    "Description=Conflux Local Background Daemon",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=${cmd}`,
    `Environment=CONFLUX_HOME=${quote(dataDir)}`,
    "Environment=CONFLUX_DAEMON=1",
    "Restart=on-failure",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function buildWindowsStartupVbs(opts: AutostartSpecOptions): string {
  const host = assertSafeAutostartField("host", opts.host ?? DEFAULT_HTTP_HOST);
  const port = opts.port ?? DEFAULT_HTTP_PORT;
  const dataDir = assertSafeAutostartField("dataDir", resolve(opts.dataDir));
  const nodeBin = assertSafeAutostartField("nodeBin", opts.nodeBin);
  const entryPath = assertSafeAutostartField("entryPath", opts.entryPath);
  const vbsEscape = (s: string) => s.replace(/"/g, '""');
  // CommandLineToArgvW treats trailing backslashes before a closing quote as
  // escaping the quote itself; double trailing backslashes so quoted args stay safe.
  const cmdQuoteVbs = (part: string) => {
    const safePart = part.replace(/\\+$/, (m) => m + m);
    return `"""${vbsEscape(safePart)}"""`;
  };
  const workDir = resolve(dirname(entryPath), "..");
  const cmd = [
    nodeBin,
    ...(opts.prefixArgs ?? []).map((a) => assertSafeAutostartField("prefixArg", a)),
    entryPath,
    "--data-dir",
    dataDir,
    "serve",
    "--host",
    host,
    "--port",
    String(port),
  ]
    .map(cmdQuoteVbs)
    .join(' & " " & ');
  return [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.CurrentDirectory = "${vbsEscape(workDir)}"`,
    'Set WshEnv = WshShell.Environment("Process")',
    `WshEnv("CONFLUX_HOME") = "${vbsEscape(dataDir)}"`,
    'WshEnv("CONFLUX_DAEMON") = "1"',
    `WshShell.Run ${cmd}, 0, False`,
    "",
  ].join("\r\n");
}

export function getDaemonAutostartStatus(opts: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): DaemonAutostartStatus {
  const platform = opts.platform ?? process.platform;
  const target = getAutostartTargetPath(platform, opts.homeDir ?? homedir(), opts.env ?? process.env);
  return {
    supported: target !== null,
    enabled: Boolean(target && existsSync(target)),
    platform,
    target_path: target,
  };
}

export function installDaemonAutostart(opts: {
  dataDir: string;
  host?: string;
  port?: number;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  nodeBin?: string;
  entryPath?: string;
  prefixArgs?: string[];
}): DaemonAutostartStatus {
  const platform = opts.platform ?? process.platform;
  const target = getAutostartTargetPath(platform, opts.homeDir ?? homedir(), opts.env ?? process.env);
  if (!target) {
    return { supported: false, enabled: false, platform, target_path: null };
  }
  const resolved = defaultCliEntry();
  const spec: AutostartSpecOptions = {
    nodeBin: opts.nodeBin ?? resolved.bin,
    prefixArgs: opts.prefixArgs ?? resolved.prefixArgs,
    entryPath: opts.entryPath ?? resolved.entryPath,
    dataDir: opts.dataDir,
    host: opts.host,
    port: opts.port,
  };
  const content =
    platform === "darwin"
      ? buildMacLaunchAgentPlist(spec)
      : platform === "linux"
        ? buildLinuxSystemdUnit(spec)
        : buildWindowsStartupVbs(spec);
  mkdirSync(dirname(target), { recursive: true });
  if (platform === "win32") {
    // Windows Script Host reads `.vbs` as legacy ANSI unless encoded as
    // UTF-16LE with BOM, which would corrupt non-ASCII (e.g. CJK) paths.
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from(content, "utf16le");
    writeFileSync(target, Buffer.concat([bom, body]));
  } else {
    writeFileSync(target, content, "utf8");
  }
  if (platform === "linux") {
    const wantsLink = getLinuxSystemdWantsLinkPath(target);
    try {
      mkdirSync(dirname(wantsLink), { recursive: true });
      try {
        lstatSync(wantsLink);
        unlinkSync(wantsLink);
      } catch { /* not present */ }
      symlinkSync(target, wantsLink);
    } catch { /* non-symlinkable fs */ }
    if (process.platform === "linux" && !opts.homeDir) {
      try {
        spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore", timeout: 2000 });
      } catch { /* systemd user session unavailable */ }
    }
  }
  return { supported: true, enabled: true, platform, target_path: target };
}

export function uninstallDaemonAutostart(opts: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): DaemonAutostartStatus {
  const platform = opts.platform ?? process.platform;
  const target = getAutostartTargetPath(platform, opts.homeDir ?? homedir(), opts.env ?? process.env);
  if (!target) {
    return { supported: false, enabled: false, platform, target_path: null };
  }
  if (platform === "darwin" && process.platform === "darwin" && !opts.homeDir) {
    try {
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (uid !== null) {
        spawnSync("launchctl", ["bootout", `gui/${uid}`, target], { stdio: "ignore", timeout: 2000 });
      }
    } catch { /* launchd not loaded */ }
  }
  if (platform === "linux") {
    const wantsLink = getLinuxSystemdWantsLinkPath(target);
    try {
      lstatSync(wantsLink);
      unlinkSync(wantsLink);
    } catch { /* not present */ }
  }
  if (existsSync(target)) {
    unlinkSync(target);
  }
  if (platform === "linux" && process.platform === "linux" && !opts.homeDir) {
    try {
      spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore", timeout: 2000 });
    } catch { /* ignore */ }
  }
  return { supported: true, enabled: false, platform, target_path: target };
}
