import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  PairedDeviceRecord,
  PairingTokenResponse,
  TransportPathTelemetry,
  TransportStatusSnapshot,
} from "@conflux/shared";
import { AppError } from "../errors/index.js";
import {
  LocalFilePeerIdentityProvider,
  SharedSecretRelayTicketIssuer,
  type PeerIdentityProvider,
} from "./auth-boundary.js";
import { writeFileAtomicSecure } from "./crypto-e2ee.js";
import { DaemonRelayAgent, type MultiplexedRpcRequest } from "./relay-client.js";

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
}

export class TransportManager {
  readonly identityProvider: PeerIdentityProvider;
  private readonly configPath: string;
  private config: PersistedRelayConfig;
  private agent: DaemonRelayAgent | null = null;
  private readonly paths = new Map<string, TransportPathTelemetry>();

  constructor(private readonly opts: TransportManagerOptions) {
    const dir = resolve(opts.dataDir);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.identityProvider = opts.identityProvider ?? new LocalFilePeerIdentityProvider(dir);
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
      onSignal: this.opts.onSignal,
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
  }
}
