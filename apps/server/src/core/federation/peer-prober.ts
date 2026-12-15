import type { FederationNodeInfo } from "@conflux/shared";
import { logger } from "../../log.js";
import type { TailscaleDetector } from "../tailscale/detector.js";

const DEFAULT_PROBE_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 1500;
const MAX_CONCURRENCY = 6;
/** A node must fail this many consecutive probes before being reported lost. */
const LOSS_THRESHOLD = 2;

export interface DiscoveredFederationNode {
  base_url: string;
  info: FederationNodeInfo;
}

export interface PeerProberOptions {
  /** Extra user-configured peer base URLs (http://host:port or https://...). */
  manualPeers: () => string[];
  /** Tailscale detector supplying same-tailnet online peers (optional). */
  detector?: TailscaleDetector | null;
  /** Whether Tailnet auto-discovery is enabled (dynamic per settings). */
  autoDiscovery?: () => boolean;
  intervalMs?: number;
  /** Auth headers (e.g. federation secret) attached to every probe request. */
  authHeaders?: () => Record<string, string>;
  onNodeFound: (node: DiscoveredFederationNode) => void;
  onNodeLost: (nodeId: string) => void;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  selfNodeId: () => string;
  ownPort: () => number;
}

interface ProbeState {
  baseUrl: string;
  failures: number;
  info: FederationNodeInfo | null;
}

/**
 * Low-overhead Same-Tailnet / manual-peer prober: periodically GETs
 * `/api/federation/info` with a tight timeout and bounded concurrency, then
 * reports node up/down transitions to the aggregator.
 */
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
    // Tailnet auto-discovery is re-read from settings each round so toggling
    // it takes effect without a restart.
    if (this.opts.detector && this.opts.autoDiscovery?.() !== false) {
      try {
        const snapshot = await this.opts.detector.status();
        if (snapshot.running) {
          for (const peer of snapshot.peers) {
            if (!peer.online) continue;
            // Both plain HTTP and a served HTTPS URL are worth one cheap probe.
            urls.add(`http://${peer.tailscale_ip}:${this.opts.ownPort()}`);
          }
        }
      } catch {
        // Tailscale state unavailable: manual peers still work.
      }
    }
    return [...urls];
  }

  private async probeUrl(baseUrl: string): Promise<FederationNodeInfo | null> {
    try {
      const res = await this.fetchImpl(`${baseUrl}/api/federation/info`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        headers: { Accept: "application/json", ...this.opts.authHeaders?.() },
      });
      if (!res.ok) return null;
      const info = (await res.json()) as FederationNodeInfo;
      if (typeof info?.node_id !== "string" || !info.node_id) return null;
      // Never connect back to ourselves (loopback probes, shared IPs).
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
          // The node was reported up before and has now gone silent.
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

  /** Direct mutation hook for aggregators tracking per-node connections. */
  knownNodes(): DiscoveredFederationNode[] {
    const out: DiscoveredFederationNode[] = [];
    for (const state of this.states.values()) {
      if (state.info) out.push({ base_url: state.baseUrl, info: state.info });
    }
    return out;
  }
}
