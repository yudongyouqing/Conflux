import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { TailscaleDetector, TailscaleExec } from "./detector.js";
import { candidateBinaryPaths } from "./detector.js";
import { getSharedTailscaleDetector } from "./detector.js";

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
}

/**
 * Read the current `tailscale serve` state for one local port. Any output we
 * cannot parse simply reports "not served" instead of failing the caller.
 */
export async function getTailscaleServeStatus(
  port: number,
  opts: TailscaleServeOptions = {},
): Promise<{ enabled: boolean; https_url: string | null }> {
  const exec = opts.exec ?? defaultServeExec;
  try {
    const { stdout } = await exec(resolveTailscaleBinary(opts.candidates), ["serve", "status", "--json"], {
      timeout: PROBE_TIMEOUT_MS,
    });
    const parsed = JSON.parse(stdout) as unknown;
    const text = JSON.stringify(parsed ?? {});
    const served = text.includes(String(port));
    const match = text.match(/https:\/\/[a-z0-9.-]+\.ts\.net/i);
    return { enabled: served, https_url: served && match ? match[0] : null };
  } catch {
    return { enabled: false, https_url: null };
  }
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
