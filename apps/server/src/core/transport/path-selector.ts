import type {
  P2pIceCandidate,
  TransportPathKind,
  TransportPathTelemetry,
} from "@conflux/shared";
import { AppError } from "../errors/index.js";
import { assertPrivatePeerUrl } from "../federation/types.js";
import { P2pUdpChannel } from "./p2p-udp.js";
import type { RelayE2eeClient } from "./relay-client.js";

export interface DirectProbeResult {
  endpoint: string;
  rttMs: number;
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isSafeDirectEndpoint(url: string): boolean {
  return assertPrivatePeerUrl(url);
}

export async function probeDirectCandidates(
  endpoints: readonly string[],
  opts: {
    timeoutMs?: number;
    federationSecret?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ best: DirectProbeResult | null; tried: number }> {
  // SSRF guard: only probe private LAN / loopback / Tailnet endpoints so a
  // caller cannot exfiltrate federation secrets or scan public/metadata hosts.
  const cleaned = [
    ...new Set(
      endpoints
        .map((u) => u.trim().replace(/\/+$/, ""))
        .filter((u) => u.length > 0 && isSafeDirectEndpoint(u)),
    ),
  ];
  if (cleaned.length === 0) return { best: null, tried: 0 };

  const timeoutMs = Math.max(150, opts.timeoutMs ?? 800);
  const fetchFn = opts.fetchImpl ?? fetch;

  const probes = cleaned.map(async (endpoint): Promise<DirectProbeResult | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    const started = performance.now();
    try {
      const headers: Record<string, string> = {};
      if (opts.federationSecret && isSafeDirectEndpoint(endpoint)) {
        headers["x-conflux-federation-secret"] = opts.federationSecret;
      }
      const res = await fetchFn(`${endpoint}/healthz`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const text = await res.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return null;
      }
      if (parsed?.ok !== true) return null;
      if (typeof parsed.service === "string" && parsed.service !== "conflux") return null;
      const rttMs = Math.max(1, Math.round(performance.now() - started));
      return { endpoint, rttMs };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  });

  const settled = await Promise.all(probes);
  const reachable = settled.filter((r): r is DirectProbeResult => r !== null);
  reachable.sort((a, b) => a.rttMs - b.rttMs);
  return { best: reachable[0] ?? null, tried: cleaned.length };
}

export interface UnifiedPeerTransportOptions {
  peerId: string;
  peerLabel?: string;
  directEndpoints?: string[];
  federationSecret?: string;
  relayClient?: RelayE2eeClient;
  relayEndpoint?: string | null;
  enableP2pUpgrade?: boolean;
  directProbeTimeoutMs?: number;
  directRequestTimeoutMs?: number;
  p2pPunchTimeoutMs?: number;
  p2pRequestTimeoutMs?: number;
  includeLoopbackP2pCandidates?: boolean;
  localP2pCandidatesOverride?: P2pIceCandidate[];
  stunServers?: Array<{ host: string; port: number }>;
  fetchImpl?: typeof fetch;
  onTelemetry?: (telemetry: TransportPathTelemetry) => void;
}

// Multi-path transport scheduler implementing strict preference ordering:
//   1. direct (LAN / private mesh IP)
//   2. p2p (UDP NAT hole-punching negotiated over the encrypted relay signal channel)
//   3. relay (stateless zero-knowledge E2EE relay fallback)
// Automatically fails over idempotent in-flight RPCs on link drop without
// breaking sessions, avoids duplicating timed-out non-idempotent mutations, and
// renegotiates upgrades on network changes or jitter recovery.
export class UnifiedPeerTransport {
  private activeKind: TransportPathKind = "relay";
  private activeDirectEndpoint: string | null = null;
  private readonly p2p = new P2pUdpChannel();
  private directEndpoints: string[];
  private telemetry: TransportPathTelemetry;

  constructor(private readonly opts: UnifiedPeerTransportOptions) {
    this.directEndpoints = [...(opts.directEndpoints ?? [])];
    this.telemetry = {
      peer_id: opts.peerId,
      peer_label: opts.peerLabel ?? null,
      path_kind: "relay",
      rtt_ms: null,
      endpoint: opts.relayEndpoint ?? null,
      switched_at: new Date().toISOString(),
      switch_reason: "initialized",
      degraded_from: null,
      candidates_tried: 0,
    };
  }

  getTelemetry(): TransportPathTelemetry {
    return { ...this.telemetry };
  }

  setDirectEndpoints(endpoints: string[]): void {
    this.directEndpoints = [...endpoints];
  }

  private emitTelemetry(patch: {
    path_kind: TransportPathKind;
    rtt_ms: number | null;
    endpoint: string | null;
    switch_reason: string;
    degraded_from?: TransportPathKind | null;
    candidates_tried?: number;
  }): TransportPathTelemetry {
    this.activeKind = patch.path_kind;
    this.telemetry = {
      peer_id: this.opts.peerId,
      peer_label: this.opts.peerLabel ?? null,
      path_kind: patch.path_kind,
      rtt_ms: patch.rtt_ms,
      endpoint: patch.endpoint,
      switched_at: new Date().toISOString(),
      switch_reason: patch.switch_reason,
      degraded_from: patch.degraded_from ?? null,
      candidates_tried: patch.candidates_tried ?? this.telemetry.candidates_tried ?? 0,
    };
    this.opts.onTelemetry?.(this.getTelemetry());
    return this.getTelemetry();
  }

  async selectBestPath(reason = "initial_selection"): Promise<TransportPathTelemetry> {
    let totalTried = 0;

    // 1. Direct LAN / private Mesh fast-path
    if (this.directEndpoints.length > 0) {
      const direct = await probeDirectCandidates(this.directEndpoints, {
        timeoutMs: this.opts.directProbeTimeoutMs,
        federationSecret: this.opts.federationSecret,
        fetchImpl: this.opts.fetchImpl,
      });
      totalTried += direct.tried;
      if (direct.best) {
        this.p2p.close();
        this.activeDirectEndpoint = direct.best.endpoint;
        return this.emitTelemetry({
          path_kind: "direct",
          rtt_ms: direct.best.rttMs,
          endpoint: direct.best.endpoint,
          switch_reason: reason === "initial_selection" ? "direct_lan_selected" : `${reason}_direct`,
          degraded_from: null,
          candidates_tried: totalTried,
        });
      }
      this.activeDirectEndpoint = null;
    }

    // 2. NAT hole-punching P2P upgrade negotiated via encrypted relay signaling
    if (this.opts.relayClient && this.opts.enableP2pUpgrade !== false) {
      const punchRes = await this.p2p.negotiateAndPunch({
        sendSignal: (sig, timeoutMs) => this.opts.relayClient!.sendSignal(sig, timeoutMs),
        punchTimeoutMs: this.opts.p2pPunchTimeoutMs,
        includeLoopbackCandidates: this.opts.includeLoopbackP2pCandidates,
        localCandidatesOverride: this.opts.localP2pCandidatesOverride,
        stunServers: this.opts.stunServers,
      });
      totalTried += punchRes.candidatesTried;
      if (punchRes.connected) {
        return this.emitTelemetry({
          path_kind: "p2p",
          rtt_ms: punchRes.rttMs,
          endpoint: punchRes.endpoint,
          switch_reason: reason === "initial_selection" ? punchRes.reason : `${reason}_${punchRes.reason}`,
          degraded_from: null,
          candidates_tried: totalTried,
        });
      }
      // P2P punch failed or timed out (e.g., symmetric NAT): smoothly fall back to relay
      if (this.opts.relayClient.isPeerOnline) {
        const relayRtt = await this.measureRelayRtt();
        return this.emitTelemetry({
          path_kind: "relay",
          rtt_ms: relayRtt,
          endpoint: this.opts.relayEndpoint ?? "relay",
          switch_reason: `${punchRes.reason}_fallback_relay`,
          degraded_from: "p2p",
          candidates_tried: totalTried + 1,
        });
      }
    }

    // 3. Stateless E2EE relay fallback
    if (this.opts.relayClient?.isPeerOnline) {
      const relayRtt = await this.measureRelayRtt();
      return this.emitTelemetry({
        path_kind: "relay",
        rtt_ms: relayRtt,
        endpoint: this.opts.relayEndpoint ?? "relay",
        switch_reason:
          this.directEndpoints.length > 0 ? "direct_unreachable_fallback_relay" : "relay_selected",
        degraded_from: this.directEndpoints.length > 0 ? "direct" : null,
        candidates_tried: totalTried + 1,
      });
    }

    throw new AppError(
      {
        code: "PEER_OFFLINE",
        title: "所有候选路径均不可达",
        message: "直连地址、P2P 穿透与 E2EE 中继均不可用，请检查网络或对端服务状态。",
        severity: "modal",
        retryable: true,
      },
      503,
    );
  }

  async renegotiate(reason = "network_change"): Promise<TransportPathTelemetry> {
    return this.selectBestPath(reason);
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T; path_kind: TransportPathKind; rtt_ms: number }> {
    const normalizedMethod = method.toUpperCase();
    const isIdempotent = IDEMPOTENT_METHODS.has(normalizedMethod);

    // Attempt 1: direct fast-path
    if (this.activeKind === "direct" && this.activeDirectEndpoint) {
      try {
        const directRes = await this.sendDirectRequest<T>(
          this.activeDirectEndpoint,
          normalizedMethod,
          path,
          body,
        );
        this.telemetry = { ...this.telemetry, rtt_ms: directRes.rttMs };
        return {
          status: directRes.status,
          body: directRes.body,
          path_kind: "direct",
          rtt_ms: directRes.rttMs,
        };
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === "AbortError";
        this.activeDirectEndpoint = null;
        if (this.p2p.isOpen) {
          this.emitTelemetry({
            path_kind: "p2p",
            rtt_ms: this.telemetry.rtt_ms,
            endpoint: this.p2p.endpoint,
            switch_reason: "direct_link_lost_fallback_p2p",
            degraded_from: "direct",
          });
        } else if (this.opts.relayClient?.isPeerOnline) {
          this.emitTelemetry({
            path_kind: "relay",
            rtt_ms: null,
            endpoint: this.opts.relayEndpoint ?? "relay",
            switch_reason: "direct_link_lost_fallback_relay",
            degraded_from: "direct",
          });
        } else {
          throw new AppError(
            {
              code: "PEER_OFFLINE",
              title: "直连断开且无可用备用路径",
              message: "直连通道已中断，且未配置可用的 E2EE 中继回退通道。",
              severity: "modal",
              retryable: true,
            },
            503,
          );
        }
        // Never silently replay a timed-out non-idempotent mutation (it may have
        // already executed on the peer); path has already degraded for future calls.
        if (!isIdempotent && isTimeout) {
          throw new AppError(
            {
              code: "REQUEST_TIMEOUT",
              title: "直连写操作超时（已切换备用路径）",
              message: "为避免重复执行变更操作，本次写请求未自动重放；后续请求将走备用路径，请确认状态后重试。",
              severity: "modal",
              retryable: true,
            },
            504,
          );
        }
      }
    }

    // Attempt 2: P2P UDP channel
    if (this.activeKind === "p2p" && this.p2p.isOpen) {
      try {
        const p2pRes = await this.p2p.request<T>(
          normalizedMethod,
          path,
          body,
          this.opts.p2pRequestTimeoutMs ?? 3000,
        );
        if (
          p2pRes.status === 413 &&
          p2pRes.body &&
          typeof p2pRes.body === "object" &&
          (p2pRes.body as { code?: string }).code === "PAYLOAD_TOO_LARGE_UDP" &&
          this.opts.relayClient?.isPeerOnline
        ) {
          const started = performance.now();
          const relayRes = await this.opts.relayClient.request<T>(normalizedMethod, path, body);
          return {
            status: relayRes.status,
            body: relayRes.body,
            path_kind: "relay",
            rtt_ms: Math.max(1, Math.round(performance.now() - started)),
          };
        }
        this.telemetry = { ...this.telemetry, rtt_ms: p2pRes.rttMs };
        return {
          status: p2pRes.status,
          body: p2pRes.body,
          path_kind: "p2p",
          rtt_ms: p2pRes.rttMs,
        };
      } catch (err) {
        const isTooLarge = err instanceof Error && err.message === "PAYLOAD_TOO_LARGE_UDP";
        if (isTooLarge && this.opts.relayClient?.isPeerOnline) {
          const started = performance.now();
          const relayRes = await this.opts.relayClient.request<T>(normalizedMethod, path, body);
          return {
            status: relayRes.status,
            body: relayRes.body,
            path_kind: "relay",
            rtt_ms: Math.max(1, Math.round(performance.now() - started)),
          };
        }
        const isTimeout = err instanceof AppError && err.payload.code === "REQUEST_TIMEOUT";
        this.p2p.close();
        if (this.opts.relayClient?.isPeerOnline) {
          this.emitTelemetry({
            path_kind: "relay",
            rtt_ms: null,
            endpoint: this.opts.relayEndpoint ?? "relay",
            switch_reason: "p2p_timeout_fallback_relay",
            degraded_from: "p2p",
          });
        } else {
          throw new AppError(
            {
              code: "PEER_OFFLINE",
              title: "P2P 通道中断且无可用中继",
              message: "P2P 直连超时，且 E2EE 中继未在线。",
              severity: "modal",
              retryable: true,
            },
            503,
          );
        }
        if (!isIdempotent && isTimeout) {
          throw new AppError(
            {
              code: "REQUEST_TIMEOUT",
              title: "P2P 写操作超时（已切换中继路径）",
              message: "为避免重复执行变更操作，本次写请求未自动重放；后续请求将走 E2EE 中继。",
              severity: "modal",
              retryable: true,
            },
            504,
          );
        }
      }
    }

    // Attempt 3: E2EE Relay guaranteed fallback
    if (!this.opts.relayClient?.isPeerOnline) {
      throw new AppError(
        {
          code: "PEER_OFFLINE",
          title: "目标节点离线",
          message: "E2EE 中继会话未连接，无法送达请求。",
          severity: "modal",
          retryable: true,
        },
        503,
      );
    }

    const started = performance.now();
    const relayRes = await this.opts.relayClient.request<T>(normalizedMethod, path, body);
    const rttMs = Math.max(1, Math.round(performance.now() - started));
    this.telemetry = { ...this.telemetry, path_kind: "relay", rtt_ms: rttMs };
    return {
      status: relayRes.status,
      body: relayRes.body,
      path_kind: "relay",
      rtt_ms: rttMs,
    };
  }

  private async sendDirectRequest<T>(
    endpoint: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: T; rttMs: number }> {
    const fetchFn = this.opts.fetchImpl ?? fetch;
    const timeoutMs = Math.max(200, this.opts.directRequestTimeoutMs ?? 5000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    const started = performance.now();
    try {
      const headers: Record<string, string> = {};
      if (this.opts.federationSecret && isSafeDirectEndpoint(endpoint)) {
        headers["x-conflux-federation-secret"] = this.opts.federationSecret;
      }
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetchFn(`${endpoint}${path.startsWith("/") ? path : `/${path}`}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      // Read body exactly once (never call res.text() after res.json()).
      const rawText = await res.text();
      let parsed: unknown = rawText;
      if (rawText.length > 0) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          /* plain text response */
        }
      }
      return {
        status: res.status,
        body: parsed as T,
        rttMs: Math.max(1, Math.round(performance.now() - started)),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async measureRelayRtt(): Promise<number | null> {
    if (!this.opts.relayClient?.isPeerOnline) return null;
    const started = performance.now();
    try {
      await this.opts.relayClient.request("GET", "/healthz", undefined, 3000);
      return Math.max(1, Math.round(performance.now() - started));
    } catch {
      return null;
    }
  }

  close(): void {
    this.p2p.close();
  }
}
