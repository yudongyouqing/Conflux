import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as http from "node:http";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TailscalePeerInfo, TailscaleStatusSnapshot } from "@conflux/shared";
import { logger } from "../../log.js";

const execFileAsync = promisify(execFile);
const httpRequest = http.request;

const PROBE_TIMEOUT_MS = 2000;
const CACHE_TTL_MS = 5000;
/** macOS `.app/Contents/MacOS/Tailscale` CLI probes can bounce the Dock icon; avoid polling it aggressively. */
const MACOS_APP_CACHE_TTL_MS = 60_000;
const LOCALAPI_SOCKET = "/var/run/tailscale/tailscaled.sock";

/**
 * Detect whether the OS currently has an active Tailscale tunnel interface
 * (CGNAT 100.64.0.0/10 IPv4 or Tailscale ULA fd7a:115c:a1e0::/48 IPv6)
 * without spawning any subprocesses or waking macOS GUI app bundles.
 */
export function hasActiveTailscaleInterface(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): boolean {
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      const addr = entry.address.toLowerCase();
      if (addr.startsWith("fd7a:115c:a1e0:")) return true;
      const match = /^100\.(\d+)\.\d+\.\d+$/.exec(addr);
      if (match) {
        const secondOctet = Number(match[1]);
        if (secondOctet >= 64 && secondOctet <= 127) return true;
      }
    }
  }
  return false;
}

function isMacAppBundleCandidate(bin: string): boolean {
  return bin.includes(".app/Contents/MacOS/");
}

export type TailscaleExec = (
  bin: string,
  args: string[],
  opts: { timeout: number },
) => Promise<{ stdout: string }>;

export interface TailscaleDetectorOptions {
  /** Extra/overriding binary candidates (first existing wins). */
  candidateBinaries?: string[];
  /** Injectable executor for tests; defaults to shell-free execFile. */
  exec?: TailscaleExec;
  /** Injectable LocalAPI status fetch for tests. */
  localApiStatus?: (() => Promise<Record<string, unknown> | null>) | null;
  /** Injectable active-interface probe for tests. */
  hasActiveInterface?: () => boolean;
  /** Platform override for tests (defaults to process.platform). */
  platform?: string;
  cacheTtlMs?: number;
}

/** Platform-aware binary candidates, most specific first. */
export function candidateBinaryPaths(platform: string = process.platform): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
      "tailscale",
    ];
  }
  if (platform === "win32") {
    return [
      join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe"),
      "tailscale.exe",
    ];
  }
  return ["/usr/bin/tailscale", "tailscale"];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function firstIpv4(ips: unknown): string | null {
  if (!Array.isArray(ips)) return null;
  const v4 = ips.find((ip) => typeof ip === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(ip));
  return typeof v4 === "string" ? v4 : (typeof ips[0] === "string" ? (ips[0] as string) : null);
}

/**
 * Normalize the LocalAPI / `tailscale status --json` payload into the shared
 * snapshot. Missing fields degrade to null instead of guessing: a plain CGNAT
 * NIC is never reported as Tailscale.
 */
export function parseStatusJson(raw: string): TailscaleStatusSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptySnapshot(null);
  }
  if (!isRecord(parsed)) return emptySnapshot(null);
  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : null;
  const self = isRecord(parsed.Self) ? parsed.Self : null;
  const peers: TailscalePeerInfo[] = [];
  const rawPeers = parsed.Peer;
  if (isRecord(rawPeers)) {
    for (const info of Object.values(rawPeers)) {
      if (!isRecord(info)) continue;
      const id = typeof info.ID === "string" ? info.ID : String(info.ID ?? "");
      const hostname = typeof info.HostName === "string" ? info.HostName : id;
      const dnsName = typeof info.DNSName === "string" ? info.DNSName.replace(/\.$/, "") : null;
      const ip = firstIpv4(info.TailscaleIPs);
      if (!id || !ip) continue;
      peers.push({
        id,
        hostname,
        dns_name: dnsName,
        tailscale_ip: ip,
        online: info.Online === true,
        os: typeof info.OS === "string" ? info.OS : null,
        conflux_detected: false,
        conflux_url: null,
      });
    }
  }
  return {
    installed: true,
    running: backendState === "Running",
    backend_state: backendState,
    binary_path: null,
    self_ip: self ? firstIpv4(self.TailscaleIPs) : null,
    magic_dns: typeof self?.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : null,
    https_url: null,
    peers,
  };
}

function emptySnapshot(binaryPath: string | null): TailscaleStatusSnapshot {
  return {
    installed: false,
    running: false,
    backend_state: null,
    binary_path: binaryPath,
    self_ip: null,
    magic_dns: null,
    https_url: null,
    peers: [],
  };
}

function defaultLocalApiStatus(): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    if (process.platform === "win32" || !existsSync(LOCALAPI_SOCKET)) {
      resolve(null);
      return;
    }
    const req = httpRequest(
      {
        socketPath: LOCALAPI_SOCKET,
        path: "/localapi/v0/status",
        headers: { Host: "local-tailscaled.sock" },
        method: "GET",
        timeout: PROBE_TIMEOUT_MS,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            resolve(isRecord(parsed) ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

const defaultExec: TailscaleExec = (bin, args, opts) =>
  execFileAsync(bin, args, {
    timeout: opts.timeout,
    windowsHide: true,
    shell: false,
    maxBuffer: 1024 * 1024,
  }).then((r) => ({ stdout: r.stdout }));

export interface TailscaleDetector {
  status(refresh?: boolean): Promise<TailscaleStatusSnapshot>;
}

export function createTailscaleDetector(opts: TailscaleDetectorOptions = {}): TailscaleDetector {
  const exec = opts.exec ?? defaultExec;
  const localApi =
    opts.localApiStatus === null ? null : (opts.localApiStatus ?? defaultLocalApiStatus);
  const platform = opts.platform ?? process.platform;
  const hasActiveIface = opts.hasActiveInterface ?? hasActiveTailscaleInterface;
  const baseTtl = opts.cacheTtlMs ?? CACHE_TTL_MS;
  let cached: { at: number; ifaceActive: boolean; snapshot: TailscaleStatusSnapshot } | null = null;

  async function run(bin: string): Promise<TailscaleStatusSnapshot | null> {
    try {
      const { stdout } = await exec(bin, ["status", "--json"], { timeout: PROBE_TIMEOUT_MS });
      const snapshot = parseStatusJson(stdout);
      snapshot.binary_path = bin;
      return snapshot;
    } catch {
      return null;
    }
  }

  return {
    async status(refresh = false): Promise<TailscaleStatusSnapshot> {
      const explicit = Boolean(opts.candidateBinaries);
      const ifaceActive = platform === "darwin" ? hasActiveIface() : true;
      const effectiveTtl =
        platform === "darwin" && !opts.cacheTtlMs && cached?.snapshot.binary_path && isMacAppBundleCandidate(cached.snapshot.binary_path)
          ? MACOS_APP_CACHE_TTL_MS
          : baseTtl;
      if (
        !refresh &&
        cached &&
        cached.ifaceActive === ifaceActive &&
        Date.now() - cached.at < effectiveTtl
      ) {
        return cached.snapshot;
      }
      let snapshot: TailscaleStatusSnapshot | null = null;

      if (localApi) {
        try {
          const viaSocket = await localApi();
          if (viaSocket) {
            snapshot = parseStatusJson(JSON.stringify(viaSocket));
            snapshot.binary_path = `unix:${LOCALAPI_SOCKET}`;
          }
        } catch {
          // LocalAPI unavailable: fall through to the CLI.
        }
      }

      if (!snapshot) {
        // Explicitly injected candidates are trusted as-is (tests); the default
        // platform list is filtered down to paths that actually exist.
        const candidates = opts.candidateBinaries ?? candidateBinaryPaths(platform);
        // On macOS, spawning `/Applications/Tailscale.app/Contents/MacOS/Tailscale`
        // (or the `/usr/local/bin/tailscale` wrapper pointing to it) wakes LaunchServices
        // and bounces the Tailscale Dock icon. When no Tailscale tunnel interface is up,
        // report `Stopped` directly without spawning the `.app` executable.
        if (platform === "darwin" && !ifaceActive && (!explicit || opts.hasActiveInterface)) {
          const appBin = candidates.find((bin) => isMacAppBundleCandidate(bin) && (explicit || existsSync(bin)));
          if (appBin) {
            snapshot = {
              installed: true,
              running: false,
              backend_state: "Stopped",
              binary_path: appBin,
              self_ip: null,
              magic_dns: null,
              https_url: null,
              peers: [],
            };
          }
        }
        if (!snapshot) {
          for (const bin of candidates) {
            if (!explicit && bin !== "tailscale" && bin !== "tailscale.exe" && !existsSync(bin)) {
              continue;
            }
            snapshot = await run(bin);
            if (snapshot) break;
          }
        }
      }

      const final = snapshot ?? emptySnapshot(null);
      if (!final.installed) {
        logger.debug({ final }, "tailscale not detected");
      }
      cached = { at: Date.now(), ifaceActive, snapshot: final };
      return final;
    },
  };
}

/** Singleton shared by HTTP routes so polling never forks processes per request. */
let sharedDetector: TailscaleDetector | null = null;

export function getSharedTailscaleDetector(): TailscaleDetector {
  if (!sharedDetector) sharedDetector = createTailscaleDetector();
  return sharedDetector;
}
