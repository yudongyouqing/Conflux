import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TailscaleDetector, TailscaleExec } from "./detector.js";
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

export interface TailscaleServeResult {
  ok: boolean;
  enabled: boolean;
  https_url: string | null;
  message: string;
}

export interface TailscaleServeOptions {
  exec?: TailscaleExec;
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
    const { stdout } = await exec("tailscale", ["serve", "status", "--json"], {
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
    await exec("tailscale", ["serve", "--bg", String(port)], { timeout: PROBE_TIMEOUT_MS });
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
    await exec("tailscale", ["serve", "--https=443", "off"], { timeout: PROBE_TIMEOUT_MS });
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
