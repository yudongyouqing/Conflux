import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type {
  TailscaleServeActionResult,
  TailscaleServePortMismatch,
} from "@conflux/shared";
import { logger } from "../../log.js";
import { buildTailscaleServeError } from "../errors/index.js";
import type { TailscaleDetector, TailscaleExec } from "./detector.js";
import {
  candidateBinaryPaths,
  getSharedTailscaleDetector,
  hasActiveTailscaleInterface,
} from "./detector.js";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 2000;

const defaultServeExec: TailscaleExec = (bin, args, opts) =>
  execFileAsync(bin, args, {
    timeout: opts.timeout,
    windowsHide: true,
    shell: false,
    maxBuffer: 256 * 1024,
  }).then((r) => ({ stdout: r.stdout }));

// Resolve the Tailscale CLI for `serve` commands the same way the detector
export function resolveTailscaleBinary(candidates?: string[]): string {
  if (candidates?.length) return candidates[0];
  for (const bin of candidateBinaryPaths()) {
    if (bin !== "tailscale" && bin !== "tailscale.exe" && existsSync(bin)) return bin;
  }
  return process.platform === "win32" ? "tailscale.exe" : "tailscale";
}

export type TailscaleServeResult = TailscaleServeActionResult;

export interface TailscaleServeOptions {
  exec?: TailscaleExec;
  candidates?: string[];
  force?: boolean;
}

export interface TailscaleServeStatusInspection {
  enabled: boolean;
  https_url: string | null;
  mismatch: TailscaleServePortMismatch | null;
}

const SERVE_STATUS_TTL_MS = 30_000;
const serveStatusCache = new Map<number, { at: number; value: TailscaleServeStatusInspection }>();
const serveStatusInFlight = new Map<number, Promise<TailscaleServeStatusInspection>>();

export function clearTailscaleServeCache(port?: number): void {
  if (port === undefined) {
    serveStatusCache.clear();
    serveStatusInFlight.clear();
  } else {
    serveStatusCache.delete(port);
    serveStatusInFlight.delete(port);
  }
}

const SERVE_HOST_KEY_RE =
  /^(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+)(?::(\d+))?\/?$/i;

function parseServeHostKey(key: string): { host: string; servePort: number | null } | null {
  const match = SERVE_HOST_KEY_RE.exec(key.trim());
  if (!match) return null;
  const servePort = match[2] ? Number(match[2]) : null;
  return {
    host: match[1].toLowerCase(),
    servePort: servePort !== null && Number.isFinite(servePort) ? servePort : null,
  };
}

function parseLoopbackTargetPort(target: unknown): number | null {
  if (typeof target !== "string" || !target.trim()) return null;
  const raw = target.trim();
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return null;
    }
    const trailing = url.host.match(/^(.*):(\d+)$/);
    if (trailing && !trailing[1].endsWith(":")) return Number(trailing[2]);
    return url.protocol === "https:" ? 443 : 80;
  } catch {
    return null;
  }
}

// Exact-port match for a serve backend target. Accepts the URL shapes
function serveTargetMatchesPort(target: unknown, port: number): boolean {
  if (typeof target !== "string" || !target.trim()) return false;
  const raw = target.trim();
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") {
      const trailing = url.host.match(/^(.*):(\d+)$/);
      const targetPort =
        trailing && !trailing[1].endsWith(":")
          ? Number(trailing[2])
          : url.protocol === "https:"
            ? 443
            : 80;
      return targetPort === port;
    }
  } catch { /* ignore */ }
  const trailing = raw.match(/^(.*):(\d+)$/);
  if (trailing && !trailing[1].endsWith(":") && !trailing[1].includes("//")) {
    return Number(trailing[2]) === port;
  }
  return false;
}

interface ServeScanState {
  enabled: boolean;
  httpsUrl: string | null;
  mismatch: TailscaleServePortMismatch | null;
}

// Structural walk of the `serve status --json` tree. Tailscale versions vary
function scanServeNode(
  node: unknown,
  port: number,
  hostCtx: string | null,
  servePortCtx: number | null,
  out: ServeScanState,
): void {
  if (Array.isArray(node)) {
    for (const item of node) scanServeNode(item, port, hostCtx, servePortCtx, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if ((key === "Proxy" || key === "TCPForward" || key === "target") && serveTargetMatchesPort(value, port)) {
      out.enabled = true;
      if (!out.httpsUrl && hostCtx) out.httpsUrl = `https://${hostCtx}`;
      continue;
    }
    if (
      key === "Proxy" &&
      !out.mismatch &&
      (servePortCtx === 443 || (servePortCtx === null && hostCtx !== null)) &&
      typeof value === "string"
    ) {
      const configuredPort = parseLoopbackTargetPort(value);
      if (configuredPort !== null && configuredPort !== port) {
        out.mismatch = {
          expected_port: port,
          configured_target: value.trim(),
          configured_port: configuredPort,
          https_url: hostCtx ? `https://${hostCtx}` : null,
          suggested_command: `tailscale serve --bg ${port}`,
        };
      }
    }
    if (typeof value === "object" && value !== null) {
      const parsedKey = parseServeHostKey(key);
      scanServeNode(
        value,
        port,
        parsedKey ? parsedKey.host : hostCtx,
        parsedKey ? parsedKey.servePort : servePortCtx,
        out,
      );
    }
  }
}

// Boundary-safe text fallback for non-JSON `serve status` output (legacy CLIs).
function scanServeText(text: string, port: number): ServeScanState {
  const out: ServeScanState = { enabled: false, httpsUrl: null, mismatch: null };
  const portRe = new RegExp(`(?::|\\/)${port}(?=$|["'\`/\\s])`);
  const hostRe = /https:\/\/([a-z0-9.-]+\.ts\.net)(?::(\d+))?/i;
  const proxyRe = /proxy\s+(https?:\/\/[^\s]+)/i;
  let firstHost: string | null = null;
  let currentHost: string | null = null;
  let currentServePort: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const hostMatch = hostRe.exec(line);
    if (hostMatch) {
      currentHost = hostMatch[1].toLowerCase();
      currentServePort = hostMatch[2] ? Number(hostMatch[2]) : 443;
      if (!firstHost) firstHost = currentHost;
    } else if (/^http:\/\//i.test(line.trim())) {
      currentHost = null;
      currentServePort = 80;
    }
    if (portRe.test(line)) {
      out.enabled = true;
      if (!out.httpsUrl && (currentHost ?? firstHost)) {
        out.httpsUrl = `https://${currentHost ?? firstHost}`;
      }
      continue;
    }
    if (!out.mismatch && currentServePort === 443) {
      const proxyMatch = proxyRe.exec(line);
      if (proxyMatch) {
        const configuredPort = parseLoopbackTargetPort(proxyMatch[1]);
        if (configuredPort !== null && configuredPort !== port) {
          out.mismatch = {
            expected_port: port,
            configured_target: proxyMatch[1].trim(),
            configured_port: configuredPort,
            https_url: currentHost ? `https://${currentHost}` : null,
            suggested_command: `tailscale serve --bg ${port}`,
          };
        }
      }
    }
  }
  return out;
}

// Full inspection of `tailscale serve status --json` (or legacy text),
// surfacing both whether `port` is served and whether HTTPS :443 points to a
// stale/different local loopback port (the common root cause of HTTP 502).
export function inspectTailscaleServeStatus(
  stdout: string,
  port: number,
): TailscaleServeStatusInspection {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const out: ServeScanState = { enabled: false, httpsUrl: null, mismatch: null };
    scanServeNode(parsed, port, null, null, out);
    return {
      enabled: out.enabled,
      https_url: out.httpsUrl,
      mismatch: out.enabled ? null : out.mismatch,
    };
  } catch {
    const out = scanServeText(stdout, port);
    return {
      enabled: out.enabled,
      https_url: out.httpsUrl,
      mismatch: out.enabled ? null : out.mismatch,
    };
  }
}

// Pure parser for `tailscale serve status --json` output against one local
export function parseTailscaleServeStatus(
  stdout: string,
  port: number,
): { enabled: boolean; https_url: string | null } {
  const inspected = inspectTailscaleServeStatus(stdout, port);
  return { enabled: inspected.enabled, https_url: inspected.https_url };
}

// Read the current `tailscale serve` state for one local port. Any output we
export async function getTailscaleServeStatus(
  port: number,
  opts: TailscaleServeOptions = {},
): Promise<TailscaleServeStatusInspection> {
  const useCache = !opts.exec && !opts.candidates;
  if (useCache && process.platform === "darwin" && !hasActiveTailscaleInterface()) {
    return { enabled: false, https_url: null, mismatch: null };
  }
  if (useCache && !opts.force) {
    const cached = serveStatusCache.get(port);
    if (cached && Date.now() - cached.at < SERVE_STATUS_TTL_MS) {
      return cached.value;
    }
    const pending = serveStatusInFlight.get(port);
    if (pending) return pending;
  }
  const exec = opts.exec ?? defaultServeExec;
  const run = (async () => {
    try {
      const { stdout } = await exec(resolveTailscaleBinary(opts.candidates), ["serve", "status", "--json"], {
        timeout: PROBE_TIMEOUT_MS,
      });
      const value = inspectTailscaleServeStatus(stdout, port);
      if (useCache) serveStatusCache.set(port, { at: Date.now(), value });
      return value;
    } catch (err) {
      logger.debug({ err, port }, "tailscale serve status exec failed");
      const value: TailscaleServeStatusInspection = { enabled: false, https_url: null, mismatch: null };
      if (useCache) serveStatusCache.set(port, { at: Date.now(), value });
      return value;
    }
  })();
  if (useCache) {
    serveStatusInFlight.set(port, run);
    try {
      return await run;
    } finally {
      if (serveStatusInFlight.get(port) === run) serveStatusInFlight.delete(port);
    }
  }
  return run;
}

// Tailscale prints serve-config auth failures on stderr while promisified
// execFile also folds them into err.message. Inspect all surfaces so
// detection does not depend on where the CLI put the text.
function tailscaleErrorText(err: unknown): string {
  if (err instanceof Error) {
    const rich = err as Error & { stderr?: unknown; stdout?: unknown };
    return [
      rich.message,
      typeof rich.stderr === "string" ? rich.stderr : "",
      typeof rich.stdout === "string" ? rich.stdout : "",
    ].join("\n");
  }
  return String(err);
}

// Windows tailscaled rejects serve-config writes from non-elevated clients
// with `401 Unauthorized: must be a Windows local admin to serve a path or
// Unix socket`. The exact marker is authoritative; the 401-on-serve-config
// pair is a fallback for wording drift across CLI versions.
export function isTailscaleServeAdminError(err: unknown): boolean {
  const text = tailscaleErrorText(err);
  if (/must be a windows local admin/i.test(text)) return true;
  return /serve config/i.test(text) && /401\s+unauthorized/i.test(text);
}

function rawErrorSummary(err: unknown): string | null {
  const text = tailscaleErrorText(err).trim();
  return text ? text.slice(0, 500) : null;
}

// After a failed mutation the serve config is untouched; re-read it so the
// reported `enabled` stays truthful instead of guessing.
async function probeServeState(
  port: number,
  opts: TailscaleServeOptions,
): Promise<{ enabled: boolean; https_url: string | null } | null> {
  try {
    const exec = opts.exec ?? defaultServeExec;
    const { stdout } = await exec(resolveTailscaleBinary(opts.candidates), ["serve", "status", "--json"], {
      timeout: PROBE_TIMEOUT_MS,
    });
    return parseTailscaleServeStatus(stdout, port);
  } catch {
    return null;
  }
}

const ELEVATION_PROBE_TIMEOUT_MS = 1500;
const CAPABILITY_TTL_MS = 30_000;

export interface TailscaleServeCapability {
  platform: string;
  is_windows: boolean;
  elevated: boolean | null;
  can_manage_serve: boolean | null;
}

export interface TailscaleServeCapabilityProbe {
  capability(refresh?: boolean): Promise<TailscaleServeCapability>;
}

export interface TailscaleServeCapabilityOptions {
  exec?: TailscaleExec;
  platform?: string;
  cacheTtlMs?: number;
}

// Windows only accepts serve-config writes from elevated clients. `net
// session` is the canonical local elevation probe: exit 0 when elevated, a
// numeric non-zero exit when refused. Spawn failures and timeouts stay null
// (unknown) so a broken probe never fakes "needs admin" guidance, and an
// elevated process never gets blocked by a false hint.
export function createTailscaleServeCapabilityProbe(
  opts: TailscaleServeCapabilityOptions = {},
): TailscaleServeCapabilityProbe {
  const platform = opts.platform ?? process.platform;
  const ttl = opts.cacheTtlMs ?? CAPABILITY_TTL_MS;
  let cached: { at: number; value: TailscaleServeCapability } | null = null;
  return {
    async capability(refresh = false): Promise<TailscaleServeCapability> {
      if (platform !== "win32") {
        return { platform, is_windows: false, elevated: null, can_manage_serve: null };
      }
      if (!refresh && cached && Date.now() - cached.at < ttl) return cached.value;
      const exec = opts.exec ?? defaultServeExec;
      let elevated: boolean | null;
      try {
        await exec("net", ["session"], { timeout: ELEVATION_PROBE_TIMEOUT_MS });
        elevated = true;
      } catch (err) {
        const info = err as { code?: unknown; killed?: unknown } | null;
        elevated = typeof info?.code === "number" && !info?.killed ? false : null;
      }
      const value: TailscaleServeCapability = {
        platform,
        is_windows: true,
        elevated,
        can_manage_serve: elevated,
      };
      cached = { at: Date.now(), value };
      return value;
    },
  };
}

let sharedCapabilityProbe: TailscaleServeCapabilityProbe | null = null;

export function getSharedTailscaleServeCapability(): TailscaleServeCapabilityProbe {
  if (!sharedCapabilityProbe) {
    sharedCapabilityProbe = createTailscaleServeCapabilityProbe();
  }
  return sharedCapabilityProbe;
}

// Explicitly enable `tailscale serve --bg <port>` (user-invoked only — never
export async function enableTailscaleServe(
  port: number,
  opts: TailscaleServeOptions = {},
): Promise<TailscaleServeResult> {
  const exec = opts.exec ?? defaultServeExec;
  try {
    await exec(resolveTailscaleBinary(opts.candidates), ["serve", "--bg", String(port)], {
      timeout: PROBE_TIMEOUT_MS,
    });
    clearTailscaleServeCache(port);
    const detector: TailscaleDetector = getSharedTailscaleDetector();
    const snapshot = await detector.status(true);
    const httpsUrl = snapshot.magic_dns ? `https://${snapshot.magic_dns}` : null;
    return {
      ok: true,
      enabled: true,
      https_url: httpsUrl,
      message: httpsUrl ? `已开启 HTTPS：${httpsUrl}` : "已开启 tailscale serve（MagicDNS 域名未知）",
    };
  } catch (err) {
    const raw = rawErrorSummary(err);
    if (isTailscaleServeAdminError(err)) {
      const message =
        "Windows 上修改 Tailscale Serve 需要本地管理员权限，本次未能开启。请以管理员身份打开 PowerShell 执行一次下面的命令；配置会持久保存，重启后仍生效，执行后点击“刷新状态”即可自动识别。";
      const suggestedCommand = `tailscale serve --bg ${port}`;
      return {
        ok: false,
        enabled: false,
        https_url: null,
        requires_admin: true,
        suggested_command: suggestedCommand,
        raw_error: raw,
        message,
        app_error: buildTailscaleServeError({
          action: "enable",
          port,
          requiresAdmin: true,
          message,
          suggestedCommand,
          rawError: raw,
        }),
      };
    }
    const message = `开启失败：${err instanceof Error ? err.message : String(err)}`;
    return {
      ok: false,
      enabled: false,
      https_url: null,
      raw_error: raw,
      message,
      app_error: buildTailscaleServeError({
        action: "enable",
        port,
        requiresAdmin: false,
        message,
        rawError: raw,
      }),
    };
  }
}

export async function disableTailscaleServe(
  _port: number,
  opts: TailscaleServeOptions = {},
): Promise<TailscaleServeResult> {
  const exec = opts.exec ?? defaultServeExec;
  try {
    await exec(resolveTailscaleBinary(opts.candidates), ["serve", "--https=443", "off"], {
      timeout: PROBE_TIMEOUT_MS,
    });
    clearTailscaleServeCache(_port);
    return { ok: true, enabled: false, https_url: null, message: "已关闭 tailscale serve" };
  } catch (err) {
    // The serve config was not modified, so keep reporting the real state.
    const unchanged = await probeServeState(_port, opts);
    const raw = rawErrorSummary(err);
    if (isTailscaleServeAdminError(err)) {
      const message =
        "Windows 上关闭 Tailscale Serve 同样需要本地管理员权限，本次未能关闭，状态保持不变。请以管理员身份打开 PowerShell 执行一次下面的命令，然后点击“刷新状态”确认。";
      const suggestedCommand = "tailscale serve --https=443 off";
      return {
        ok: false,
        enabled: unchanged?.enabled ?? true,
        https_url: unchanged?.enabled ? unchanged.https_url : null,
        requires_admin: true,
        suggested_command: suggestedCommand,
        raw_error: raw,
        message,
        app_error: buildTailscaleServeError({
          action: "disable",
          port: _port,
          requiresAdmin: true,
          message,
          suggestedCommand,
          rawError: raw,
        }),
      };
    }
    const message = `关闭失败：${err instanceof Error ? err.message : String(err)}`;
    return {
      ok: false,
      enabled: unchanged?.enabled ?? true,
      https_url: unchanged?.enabled ? unchanged.https_url : null,
      raw_error: raw,
      message,
      app_error: buildTailscaleServeError({
        action: "disable",
        port: _port,
        requiresAdmin: false,
        message,
        rawError: raw,
      }),
    };
  }
}
