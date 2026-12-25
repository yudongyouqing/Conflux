import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { logger } from "../../log.js";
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

/**
 * Resolve the Tailscale CLI for `serve` commands the same way the detector
 * does: prefer concrete installed paths (macOS App Store binary first) over
 * the bare `tailscale` name, which fails with ENOENT on the App Store variant.
 */
export function resolveTailscaleBinary(candidates?: string[]): string {
  if (candidates?.length) return candidates[0];
  for (const bin of candidateBinaryPaths()) {
    if (bin !== "tailscale" && bin !== "tailscale.exe" && existsSync(bin)) return bin;
  }
  return process.platform === "win32" ? "tailscale.exe" : "tailscale";
}

export interface TailscaleServeResult {
  ok: boolean;
  enabled: boolean;
  https_url: string | null;
  message: string;
}

export interface TailscaleServeOptions {
  exec?: TailscaleExec;
  /** Binary override / candidate list (tests inject non-standard paths). */
  candidates?: string[];
  /** Bypass the short-lived serve status cache. */
  force?: boolean;
}

const SERVE_STATUS_TTL_MS = 30_000;
const serveStatusCache = new Map<number, { at: number; value: { enabled: boolean; https_url: string | null } }>();
const serveStatusInFlight = new Map<number, Promise<{ enabled: boolean; https_url: string | null }>>();

export function clearTailscaleServeCache(port?: number): void {
  if (port === undefined) {
    serveStatusCache.clear();
    serveStatusInFlight.clear();
  } else {
    serveStatusCache.delete(port);
    serveStatusInFlight.delete(port);
  }
}

/** Host-like map key: `machine.tail1234.ts.net`, `machine.tail1234.ts.net:443`, optionally scheme-prefixed. */
const SERVE_HOST_KEY_RE = /^(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+)(?::\d+)?\/?$/i;

function hostFromServeKey(key: string): string | null {
  const match = SERVE_HOST_KEY_RE.exec(key.trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Exact-port match for a serve backend target. Accepts the URL shapes
 * (`http://127.0.0.1:9527`) and bare `host:port` forward shapes
 * (`127.0.0.1:9527`, `localhost:9527`, `[::1]:9527`) that `tailscale serve`
 * emits; `19527` must never satisfy port `9527`.
 */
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
    // Scheme-less "localhost:9527" parses as scheme "localhost": fall through
    // to the bare host:port check below.
  } catch {
    // Not a URL at all: bare host:port forward target.
  }
  const trailing = raw.match(/^(.*):(\d+)$/);
  // Host parts ending in ":" (unbracketed IPv6) or containing "//" (foreign
  // scheme) are not host:port forwards.
  if (trailing && !trailing[1].endsWith(":") && !trailing[1].includes("//")) {
    return Number(trailing[2]) === port;
  }
  return false;
}

interface ServeScanState {
  enabled: boolean;
  httpsUrl: string | null;
}

/**
 * Structural walk of the `serve status --json` tree. Tailscale versions vary
 * in nesting (top-level keyed by DNS name or serve port, `Web` handler maps
 * keyed by `host:port`, `TCP` forwards keyed by port), so match any
 * `Proxy` / `TCPForward` / `target` leaf whose backend port equals the
 * requested one, and remember the nearest host-like key as the public URL.
 */
function scanServeNode(node: unknown, port: number, hostCtx: string | null, out: ServeScanState): void {
  if (Array.isArray(node)) {
    for (const item of node) scanServeNode(item, port, hostCtx, out);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if ((key === "Proxy" || key === "TCPForward" || key === "target") && serveTargetMatchesPort(value, port)) {
      out.enabled = true;
      if (!out.httpsUrl && hostCtx) out.httpsUrl = `https://${hostCtx}`;
      continue;
    }
    scanServeNode(value, port, typeof value === "object" && value !== null ? (hostFromServeKey(key) ?? hostCtx) : hostCtx, out);
  }
}

/** Boundary-safe text fallback for non-JSON `serve status` output (legacy CLIs). */
function scanServeText(text: string, port: number): ServeScanState {
  const out: ServeScanState = { enabled: false, httpsUrl: null };
  // Port followed by end/quote/slash/whitespace only: `:19527` must never
  // satisfy port `9527`, while `:9527/` (trailing path slash) must.
  const portRe = new RegExp(`(?::|\\/)${port}(?=$|["'\`/\\s])`);
  const hostRe = /https:\/\/([a-z0-9.-]+\.ts\.net)/i;
  let firstHost: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const hostMatch = hostRe.exec(line);
    const host = hostMatch ? hostMatch[1].toLowerCase() : null;
    if (!firstHost && host) firstHost = host;
    if (!portRe.test(line)) continue;
    out.enabled = true;
    if (!out.httpsUrl && (host ?? firstHost)) out.httpsUrl = `https://${host ?? firstHost}`;
  }
  return out;
}

/**
 * Pure parser for `tailscale serve status --json` output against one local
 * backend port: structurally exact port matching (never a digit substring)
 * plus the public HTTPS URL of the site proxying THAT port, when known.
 */
export function parseTailscaleServeStatus(
  stdout: string,
  port: number,
): { enabled: boolean; https_url: string | null } {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const out: ServeScanState = { enabled: false, httpsUrl: null };
    scanServeNode(parsed, port, null, out);
    return { enabled: out.enabled, https_url: out.httpsUrl };
  } catch {
    const out = scanServeText(stdout, port);
    return { enabled: out.enabled, https_url: out.httpsUrl };
  }
}

/**
 * Read the current `tailscale serve` state for one local port. Any output we
 * cannot parse simply reports "not served" instead of failing the caller.
 */
export async function getTailscaleServeStatus(
  port: number,
  opts: TailscaleServeOptions = {},
): Promise<{ enabled: boolean; https_url: string | null }> {
  const useCache = !opts.exec && !opts.candidates;
  if (useCache && process.platform === "darwin" && !hasActiveTailscaleInterface()) {
    return { enabled: false, https_url: null };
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
      const value = parseTailscaleServeStatus(stdout, port);
      if (useCache) serveStatusCache.set(port, { at: Date.now(), value });
      return value;
    } catch (err) {
      // Exec-level failures (ENOENT after an upgrade, timeouts) are
      // indistinguishable from "not served" for the caller, so leave a
      // debug breadcrumb an operator can correlate.
      logger.debug({ err, port }, "tailscale serve status exec failed");
      const value = { enabled: false, https_url: null };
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

/**
 * Explicitly enable `tailscale serve --bg <port>` (user-invoked only — never
 * triggered at startup) and report the resulting MagicDNS HTTPS URL.
 */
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
    return {
      ok: false,
      enabled: false,
      https_url: null,
      message: `开启失败：${err instanceof Error ? err.message : String(err)}`,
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
    return {
      ok: false,
      enabled: false,
      https_url: null,
      message: `关闭失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
