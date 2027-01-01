import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  parsePairingUrl,
  type PairedDeviceRecord,
  type PairingTokenResponse,
  type TransportPathProbeTarget,
  type TransportPathTelemetry,
  type TransportStatusSnapshot,
} from "@conflux/shared";
import { AppError } from "../errors/index.js";
import {
  LocalFilePeerIdentityProvider,
  SharedSecretRelayTicketIssuer,
  type PeerIdentityProvider,
} from "./auth-boundary.js";
import { writeFileAtomicSecure } from "./crypto-e2ee.js";
import { DaemonP2pResponder, type DaemonP2pResponderOptions } from "./p2p-udp.js";
import { probeDirectCandidates, UnifiedPeerTransport } from "./path-selector.js";
import {
  DaemonRelayAgent,
  RelayE2eeClient,
  type MultiplexedRpcRequest,
} from "./relay-client.js";

interface PersistedRelayConfig {
  enabled: boolean;
  relay_url: string | null;
  ticket_secret: string | null;
}

const TRANSPORT_CONFIG_FILE = "transport-config.json";

export interface TransportManagerOptions {
  dataDir: string;
  identityProvider?: PeerIdentityProvider;
  onRpcRequest: (req: MultiplexedRpcRequest) => Promise<{ status: number; body: unknown }>;
  onSignal?: (sessionId: string, signal: Record<string, unknown>) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  p2pOptions?: Partial<Omit<DaemonP2pResponderOptions, "onRpcRequest">>;
}

export class TransportManager {
  readonly identityProvider: PeerIdentityProvider;
  readonly p2pResponder: DaemonP2pResponder;
  private readonly configPath: string;
  private config: PersistedRelayConfig;
  private agent: DaemonRelayAgent | null = null;
  private readonly paths = new Map<string, TransportPathTelemetry>();
  private readonly connectedPeers = new Map<
    string,
    { relayClient: RelayE2eeClient; transport: UnifiedPeerTransport }
  >();

  constructor(private readonly opts: TransportManagerOptions) {
    const dir = resolve(opts.dataDir);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.identityProvider = opts.identityProvider ?? new LocalFilePeerIdentityProvider(dir);
    this.p2pResponder = new DaemonP2pResponder({
      ...(opts.p2pOptions ?? {}),
      onRpcRequest: opts.onRpcRequest,
    });
    this.configPath = join(dir, TRANSPORT_CONFIG_FILE);
    this.config = this.loadConfig();
  }

  private loadConfig(): PersistedRelayConfig {
    if (existsSync(this.configPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as Partial<PersistedRelayConfig>;
        return {
          enabled: Boolean(raw.enabled),
          relay_url: typeof raw.relay_url === "string" && raw.relay_url.trim() ? raw.relay_url.trim() : null,
          ticket_secret:
            typeof raw.ticket_secret === "string" && raw.ticket_secret.trim()
              ? raw.ticket_secret.trim()
              : null,
        };
      } catch { /* fall through */ }
    }
    return { enabled: false, relay_url: null, ticket_secret: null };
  }

  private saveConfig(): void {
    writeFileAtomicSecure(this.configPath, `${JSON.stringify(this.config, null, 2)}\n`);
  }

  resetAfterStorageWipe(): void {
    this.agent?.stop();
    this.agent = null;
    this.p2pResponder.clearOffers();
    for (const peer of this.connectedPeers.values()) {
      peer.transport.close();
      peer.relayClient.close();
    }
    this.connectedPeers.clear();
    this.paths.clear();
    this.config = { enabled: false, relay_url: null, ticket_secret: null };
    this.identityProvider.resetAll?.();
  }

  startIfConfigured(): void {
    if (this.config.enabled && this.config.relay_url) {
      this.restartAgent();
    }
  }

  private restartAgent(): void {
    this.agent?.stop();
    this.agent = null;
    if (!this.config.enabled || !this.config.relay_url) return;
    const issuer = new SharedSecretRelayTicketIssuer(this.config.ticket_secret);
    this.agent = new DaemonRelayAgent({
      relayUrl: this.config.relay_url,
      identityProvider: this.identityProvider,
      ticketIssuer: issuer,
      onRpcRequest: this.opts.onRpcRequest,
      onSignal: async (sessionId, signal) => {
        if (this.opts.onSignal) {
          const custom = await this.opts.onSignal(sessionId, signal);
          if (custom) return custom;
        }
        return this.p2pResponder.handleSignal(sessionId, signal);
      },
      onSessionClosed: (sessionId) => {
        this.p2pResponder.revokeSession(sessionId);
      },
    });
    this.agent.start();
  }

  updateRelayConfig(patch: {
    enabled?: boolean;
    relay_url?: string | null;
    ticket_secret?: string | null;
  }): TransportStatusSnapshot {
    if (patch.relay_url !== undefined) {
      const cleaned = patch.relay_url?.trim() ?? "";
      if (cleaned && !/^(https?|wss?):\/\/.+/i.test(cleaned)) {
        throw new AppError(
          {
            code: "BAD_REQUEST",
            title: "中继地址格式无效",
            message: "中继地址需以 https://、http://、wss:// 或 ws:// 开头。",
            severity: "inline",
          },
          400,
        );
      }
      this.config.relay_url = cleaned || null;
    }
    if (patch.ticket_secret !== undefined) {
      const cleaned = patch.ticket_secret?.trim() ?? "";
      this.config.ticket_secret = cleaned || null;
    }
    if (patch.enabled !== undefined) {
      if (patch.enabled && !this.config.relay_url) {
        throw new AppError(
          {
            code: "BAD_REQUEST",
            title: "请先配置中继服务地址",
            message: "启用出站 E2EE 中继前，请填写自托管或可用的中继 URL。",
            severity: "inline",
          },
          400,
        );
      }
      this.config.enabled = patch.enabled;
    }
    this.saveConfig();
    this.restartAgent();
    return this.getStatus();
  }

  createPairingToken(opts: { relayUrl?: string | null; label?: string; ttlSec?: number } = {}): PairingTokenResponse {
    const relayUrl = opts.relayUrl?.trim() || this.config.relay_url || "";
    if (!relayUrl) {
      throw new AppError(
        {
          code: "BAD_REQUEST",
          title: "尚未配置中继服务地址",
          message: "生成一次性配对链接前，请先配置中继 URL。",
          severity: "modal",
        },
        400,
      );
    }
    return this.identityProvider.createPairingToken({
      relayUrl,
      label: opts.label,
      ttlSec: opts.ttlSec,
    });
  }

  revokeDevice(deviceId: string): { device: PairedDeviceRecord | null; closed_sessions: number } {
    const device = this.identityProvider.revokeDevice(deviceId);
    const closed_sessions = device ? (this.agent?.revokeDeviceSessions(device.device_id) ?? 0) : 0;
    return { device, closed_sessions };
  }

  recordPathTelemetry(telemetry: TransportPathTelemetry): void {
    this.paths.set(telemetry.peer_id, telemetry);
  }

  // Real client-side E2E closure: parses a `#fragment` pairing URL, completes
  // the X25519+Ed25519 E2EE handshake over the relay, negotiates direct/P2P/relay
  // path selection via UnifiedPeerTransport, and tracks live telemetry.
  async connectPairedPeer(input: {
    pairingUrl: string;
    label?: string;
    directEndpoints?: string[];
    ticketSecret?: string | null;
    enableP2pUpgrade?: boolean;
    includeLoopbackP2pCandidates?: boolean;
  }): Promise<{
    peer_id: string;
    telemetry: TransportPathTelemetry;
    health: { status: number; body: unknown; path_kind: TransportPathTelemetry["path_kind"]; rtt_ms: number };
  }> {
    const parsed = parsePairingUrl(input.pairingUrl);
    if (!parsed) {
      throw new AppError(
        {
          code: "BAD_REQUEST",
          title: "配对链接格式无效",
          message: "请粘贴完整的 Conflux 一次性配对链接（包含 #fragment 公钥与配对凭证）。",
          severity: "inline",
        },
        400,
      );
    }

    const prev = this.connectedPeers.get(parsed.node_id);
    if (prev) {
      prev.transport.close();
      prev.relayClient.close();
      this.connectedPeers.delete(parsed.node_id);
    }

    const secret = input.ticketSecret !== undefined ? input.ticketSecret : this.config.ticket_secret;
    const issuer = new SharedSecretRelayTicketIssuer(secret);
    const ticket = issuer.issueTicket({ nodeId: parsed.node_id, role: "client" });

    const relayClient = new RelayE2eeClient({
      relayUrl: parsed.relay_url,
      targetNodeId: parsed.node_id,
      serverX25519Pub: parsed.x25519_public_key,
      serverEd25519Pub: parsed.ed25519_public_key,
      clientIdentity: this.identityProvider.getLocalIdentity(),
      clientLabel: input.label?.trim() || "Conflux Peer",
      pairingToken: parsed.pairing_token,
      ...(ticket ? { ticket } : {}),
    });

    await relayClient.connect();
    const transport = new UnifiedPeerTransport({
      peerId: parsed.node_id,
      peerLabel: input.label?.trim() || parsed.node_id,
      directEndpoints: input.directEndpoints ?? [],
      relayClient,
      relayEndpoint: parsed.relay_url,
      enableP2pUpgrade: input.enableP2pUpgrade ?? true,
      includeLoopbackP2pCandidates:
        input.includeLoopbackP2pCandidates ?? this.opts.p2pOptions?.includeLoopbackCandidates,
      onTelemetry: (t) => this.recordPathTelemetry(t),
    });

    try {
      const telemetry = await transport.selectBestPath("pairing_connect");
      const health = await transport.request("GET", "/healthz");
      this.connectedPeers.set(parsed.node_id, { relayClient, transport });
      return { peer_id: parsed.node_id, telemetry, health };
    } catch (err) {
      transport.close();
      relayClient.close();
      throw err;
    }
  }

  async probePeerPaths(
    targets: readonly TransportPathProbeTarget[],
    opts: { federationSecret?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
  ): Promise<TransportPathTelemetry[]> {
    const results: TransportPathTelemetry[] = [];
    const probedConnected = new Set<string>();

    // First renegotiate any live paired UnifiedPeerTransport peers (direct -> p2p -> relay).
    for (const [peerId, entry] of this.connectedPeers.entries()) {
      const matchingTarget = targets.find((t) => t.peer_id === peerId);
      if (targets.length === 0 || matchingTarget) {
        if (matchingTarget?.direct_endpoints?.length) {
          entry.transport.setDirectEndpoints(matchingTarget.direct_endpoints);
        }
        try {
          const telemetry = await entry.transport.renegotiate("manual_probe");
          results.push(telemetry);
          probedConnected.add(peerId);
        } catch {
          /* keep existing telemetry if peer temporarily offline */
        }
      }
    }

    for (const target of targets) {
      if (probedConnected.has(target.peer_id)) continue;
      const endpoints = target.direct_endpoints ?? [];
      const probed = await probeDirectCandidates(endpoints, {
        federationSecret: opts.federationSecret,
        fetchImpl: opts.fetchImpl,
        timeoutMs: opts.timeoutMs,
      });
      const prev = this.paths.get(target.peer_id);
      if (probed.best) {
        const entry: TransportPathTelemetry = {
          peer_id: target.peer_id,
          peer_label: target.peer_label ?? prev?.peer_label ?? null,
          path_kind: "direct",
          rtt_ms: probed.best.rttMs,
          endpoint: probed.best.endpoint,
          switched_at: new Date().toISOString(),
          switch_reason:
            prev && prev.path_kind !== "direct" ? "probe_upgraded_direct" : "direct_lan_reachable",
          degraded_from: null,
          candidates_tried: probed.tried,
        };
        this.recordPathTelemetry(entry);
        results.push(entry);
        continue;
      }

      const relayAvailable = target.relay_available ?? Boolean(this.config.enabled && this.config.relay_url);
      if (relayAvailable) {
        const entry: TransportPathTelemetry = {
          peer_id: target.peer_id,
          peer_label: target.peer_label ?? prev?.peer_label ?? null,
          path_kind: "relay",
          rtt_ms: prev?.path_kind === "relay" ? prev.rtt_ms : null,
          endpoint: this.config.relay_url,
          switched_at: new Date().toISOString(),
          switch_reason:
            endpoints.length > 0 ? "direct_unreachable_fallback_relay" : "relay_fallback_active",
          degraded_from: prev?.path_kind === "direct" ? "direct" : null,
          candidates_tried: probed.tried + 1,
        };
        this.recordPathTelemetry(entry);
        results.push(entry);
      }
    }
    return results;
  }

  getAgent(): DaemonRelayAgent | null {
    return this.agent;
  }

  getStatus(): TransportStatusSnapshot {
    const agentState = this.agent?.getState() ?? {
      state: this.config.enabled ? "connecting" : "disabled",
      connected_since: null,
      last_error: null,
      active_sessions: 0,
    };
    return {
      relay: {
        state: agentState.state,
        enabled: this.config.enabled,
        relay_url: this.config.relay_url,
        has_ticket_secret: Boolean(this.config.ticket_secret),
        connected_since: agentState.connected_since,
        last_error: agentState.last_error,
        active_sessions: agentState.active_sessions,
      },
      identity: this.identityProvider.getPublicIdentity(),
      paired_devices: this.identityProvider.listPairedDevices(),
      paths: [...this.paths.values()],
    };
  }

  dispose(): void {
    this.agent?.stop();
    this.agent = null;
    for (const peer of this.connectedPeers.values()) {
      peer.transport.close();
      peer.relayClient.close();
    }
    this.connectedPeers.clear();
    this.p2pResponder.dispose();
  }
}
