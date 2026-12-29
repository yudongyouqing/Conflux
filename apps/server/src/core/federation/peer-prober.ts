import type { FederationNodeInfo, TailscalePeerInfo } from "@conflux/shared";
import { logger } from "../../log.js";
import type { TailscaleDetector } from "../tailscale/detector.js";

const DEFAULT_PROBE_INTERVAL_MS = 15_000;
const MAX_CONCURRENCY = 6;
const LOSS_THRESHOLD = 2;

// DERP-relayed peers routinely need several seconds for the first HTTP round
// trip, so both the background prober and /federation/nodes/test share this
// generous budget instead of failing fast like a LAN probe would.
const DEFAULT_PEER_PROBE_TIMEOUT_MS = 8_000;
const MAX_PEER_PROBE_TIMEOUT_MS = 60_000;

export function peerProbeTimeoutMs(): number {
  const raw = Number(process.env.CONFLUX_FEDERATION_PROBE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0
    ? Math.min(raw, MAX_PEER_PROBE_TIMEOUT_MS)
    : DEFAULT_PEER_PROBE_TIMEOUT_MS;
}

export type PeerProbeErrorKind =
  | "timeout"
  | "refused"
  | "auth"
  | "bad_gateway"
  | "http"
  | "redirect"
  | "network";

// Rank failures so a multi-candidate verdict reports the most actionable one:
// an HTTP-level answer (auth > bad_gateway > status) beats connection-level
// evidence (timeout > refused > redirect > network).
const ERROR_KIND_RANK: Record<PeerProbeErrorKind, number> = {
  auth: 0,
  bad_gateway: 1,
  http: 2,
  timeout: 3,
  refused: 4,
  redirect: 5,
  network: 6,
};

export function classifyPeerHttpStatus(status: number): PeerProbeErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 502 || status === 503 || status === 504) return "bad_gateway";
  return "http";
}

function errorChain(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; cur instanceof Error && depth < 4; depth += 1) {
    parts.push(cur.name, cur.message);
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string") parts.push(code);
    cur = (cur as { cause?: unknown }).cause;
  }
  return parts.join(" ");
}

// Classify a thrown fetch error by its most useful signal — undici nests the
// real cause (ECONNREFUSED, TLS failures…) one level below "fetch failed".
export function classifyPeerProbeError(err: unknown): PeerProbeErrorKind {
  const chain = errorChain(err);
  if (/(?:^|\s)(?:TimeoutError|AbortError)(?:\s|$)/.test(chain)) return "timeout";
  if (/timeout|aborted/i.test(chain)) return "timeout";
  if (/redirect/i.test(chain)) return "redirect";
  if (/ECONNREFUSED|connection refused/i.test(chain)) return "refused";
  return "network";
}

export function rankPeerProbeErrorKind(kind: PeerProbeErrorKind): number {
  return ERROR_KIND_RANK[kind];
}

// Candidate URLs for one Tailscale peer probe: direct tailnet IP:port first,
// then the Tailscale Serve HTTPS URL (port-agnostic 443) when DNSName exists.
export function tailnetProbeCandidates(input: {
  baseUrl?: string;
  tailscaleIp?: string;
  dnsName?: string;
  port: number;
}): string[] {
  const urls: string[] = [];
  if (input.baseUrl) urls.push(input.baseUrl.trim().replace(/\/+$/, ""));
  if (input.tailscaleIp?.trim()) urls.push(`http://${input.tailscaleIp.trim()}:${input.port}`);
  if (input.dnsName?.trim()) urls.push(`https://${input.dnsName.trim().replace(/\.+$/, "")}`);
  return [...new Set(urls.filter(Boolean))];
}

// Annotate a Tailscale peer with the Conflux URL the prober actually reached,
// keyed by tailnet IP or MagicDNS name (both normalized hostname forms).
export function decorateTailnetPeer(
  peer: TailscalePeerInfo,
  confluxUrlByHost: ReadonlyMap<string, string>,
): TailscalePeerInfo {
  const ip = peer.tailscale_ip?.trim().toLowerCase() ?? "";
  const dns = peer.dns_name?.trim().replace(/\.+$/, "").toLowerCase() ?? "";
  const url = confluxUrlByHost.get(ip) ?? (dns ? confluxUrlByHost.get(dns) : undefined);
  return url ? { ...peer, conflux_detected: true, conflux_url: url } : peer;
}

export interface DiscoveredFederationNode {
  base_url: string;
  info: FederationNodeInfo;
}

export interface PeerProberOptions {
  manualPeers: () => string[];
  detector?: TailscaleDetector | null;
  autoDiscovery?: () => boolean;
  intervalMs?: number;
  authHeaders?: () => Record<string, string>;
  onNodeFound: (node: DiscoveredFederationNode) => void;
  onNodeLost: (nodeId: string) => void;
  fetchImpl?: typeof fetch;
  selfNodeId: () => string;
  ownPort: () => number;
}

interface ProbeState {
  baseUrl: string;
  failures: number;
  info: FederationNodeInfo | null;
}

export class PeerProber {
  private readonly opts: PeerProberOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly states = new Map<string, ProbeState>();
  private timer: NodeJS.Timeout | null = null;
  private probing = false;
  private stopped = false;

  constructor(opts: PeerProberOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.probeAll();
    this.timer = setInterval(() => {
      void this.probeAll();
    }, this.opts.intervalMs ?? DEFAULT_PROBE_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  refreshNow(): void {
    void this.probeAll();
  }

  private async candidateUrls(): Promise<string[]> {
    const urls = new Set<string>();
    for (const peer of this.opts.manualPeers()) {
      const trimmed = peer.trim().replace(/\/+$/, "");
      if (trimmed) urls.add(trimmed);
    }
    if (this.opts.detector && this.opts.autoDiscovery?.() !== false) {
      try {
        const snapshot = await this.opts.detector.status();
        if (snapshot.running) {
          for (const peer of snapshot.peers) {
            if (!peer.online) continue;
            for (const url of tailnetProbeCandidates({
              tailscaleIp: peer.tailscale_ip,
              dnsName: peer.dns_name ?? undefined,
              port: this.opts.ownPort(),
            })) {
              urls.add(url);
            }
          }
        }
      } catch { /* ignore */ }
    }
    return [...urls];
  }

  private async probeUrl(baseUrl: string): Promise<FederationNodeInfo | null> {
    try {
      const res = await this.fetchImpl(`${baseUrl}/api/federation/info`, {
        signal: AbortSignal.timeout(peerProbeTimeoutMs()),
        headers: { Accept: "application/json", ...this.opts.authHeaders?.() },
      });
      if (!res.ok) return null;
      const info = (await res.json()) as FederationNodeInfo;
      if (typeof info?.node_id !== "string" || !info.node_id) return null;
      if (info.node_id === this.opts.selfNodeId()) return null;
      return info;
    } catch {
      return null;
    }
  }

  private async probeAll(): Promise<void> {
    if (this.probing || this.stopped) return;
    this.probing = true;
    try {
      const urls = await this.candidateUrls();
      const queue = [...urls];
      const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, queue.length || 1) }, () =>
        this.drainQueue(queue),
      );
      await Promise.all(workers);
    } catch (err) {
      logger.warn({ err }, "federation probe round failed");
    } finally {
      this.probing = false;
    }
  }

  private async drainQueue(queue: string[]): Promise<void> {
    for (;;) {
      const url = queue.shift();
      if (!url) return;
      const info = await this.probeUrl(url);
      const state = this.states.get(url) ?? { baseUrl: url, failures: 0, info: null };
      if (info) {
        const wasUp = state.info !== null;
        state.info = info;
        state.failures = 0;
        this.states.set(url, state);
        if (!wasUp) {
          this.opts.onNodeFound({ base_url: url, info });
        }
      } else {
        state.failures += 1;
        if (state.info && state.failures >= LOSS_THRESHOLD) {
          const lostId = state.info.node_id;
          state.info = null;
          this.states.set(url, state);
          this.opts.onNodeLost(lostId);
        } else {
          this.states.set(url, state);
        }
      }
    }
  }

  // Direct mutation hook for aggregators tracking per-node connections.
  knownNodes(): DiscoveredFederationNode[] {
    const out: DiscoveredFederationNode[] = [];
    for (const state of this.states.values()) {
      if (state.info) out.push({ base_url: state.baseUrl, info: state.info });
    }
    return out;
  }

  // Hostname -> reachable base URL for every candidate currently answering
  // probes. Feeds /system/network so Tailscale peers honestly report
  // conflux_detected / conflux_url instead of guessing.
  knownUrlByHost(): Map<string, string> {
    const out = new Map<string, string>();
    for (const state of this.states.values()) {
      if (!state.info) continue;
      try {
        const host = new URL(state.baseUrl).hostname.toLowerCase();
        if (!out.has(host)) out.set(host, state.baseUrl);
      } catch { /* ignore */ }
    }
    return out;
  }
}
