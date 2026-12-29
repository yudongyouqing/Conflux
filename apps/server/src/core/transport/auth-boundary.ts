import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildPairingUrl,
  type DeviceIdentityPublic,
  type PairedDeviceRecord,
  type PairingTokenResponse,
} from "@conflux/shared";
import { AppError } from "../errors/index.js";
import {
  computeKeyFingerprint,
  loadOrCreateDeviceIdentity,
  toPublicIdentity,
  writeFileAtomicSecure,
  type LocalDeviceIdentity,
} from "./crypto-e2ee.js";

// --- Pluggable Auth & Directory Interfaces (zero-rewrite extension boundary) ---

export interface PeerVerificationInput {
  x25519PublicKey: string;
  ed25519PublicKey: string;
  label: string;
  pairingToken?: string;
}

export interface PeerVerificationResult {
  allowed: boolean;
  device: PairedDeviceRecord;
  newlyPaired: boolean;
}

export interface PeerIdentityProvider {
  getLocalIdentity(): LocalDeviceIdentity;
  getPublicIdentity(): DeviceIdentityPublic;
  createPairingToken(opts: { relayUrl: string; label?: string; ttlSec?: number }): PairingTokenResponse;
  verifyAndAuthorizePeer(input: PeerVerificationInput): PeerVerificationResult;
  listPairedDevices(): PairedDeviceRecord[];
  revokeDevice(deviceId: string): PairedDeviceRecord | null;
  resetAll?(): void;
}

export interface RelayTicketPayload {
  node_id: string;
  role: "daemon" | "client";
  exp: number;
}

export interface RelayTicketIssuer {
  readonly required: boolean;
  issueTicket(input: { nodeId: string; role: "daemon" | "client"; ttlSec?: number }): string | undefined;
  verifyTicket(ticket: string | undefined, expectedRole: "daemon" | "client"): RelayTicketPayload | null;
}

// --- Phase 1 Default Implementations (stateless local keys + HMAC tickets) ---

interface PendingPairingToken {
  token_id: string;
  token: string;
  label: string;
  expires_at_ms: number;
  used_at: string | null;
}

const PAIRED_DEVICES_FILE = "paired-devices.json";
const DEFAULT_PAIRING_TTL_SEC = 300;

export class LocalFilePeerIdentityProvider implements PeerIdentityProvider {
  private identity: LocalDeviceIdentity;
  private readonly devicesPath: string;
  private readonly pendingTokens = new Map<string, PendingPairingToken>();

  constructor(private readonly dataDir: string) {
    const dir = resolve(dataDir);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.identity = loadOrCreateDeviceIdentity(dir);
    this.devicesPath = join(dir, PAIRED_DEVICES_FILE);
  }

  resetAll(): void {
    this.pendingTokens.clear();
    this.identity = loadOrCreateDeviceIdentity(resolve(this.dataDir));
  }

  getLocalIdentity(): LocalDeviceIdentity {
    return this.identity;
  }

  getPublicIdentity(): DeviceIdentityPublic {
    return toPublicIdentity(this.identity);
  }

  private readDevices(): PairedDeviceRecord[] {
    if (!existsSync(this.devicesPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.devicesPath, "utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as PairedDeviceRecord[]) : [];
    } catch {
      return [];
    }
  }

  private writeDevices(devices: PairedDeviceRecord[]): void {
    writeFileAtomicSecure(this.devicesPath, `${JSON.stringify(devices, null, 2)}\n`);
  }

  createPairingToken(opts: { relayUrl: string; label?: string; ttlSec?: number }): PairingTokenResponse {
    const ttl = Math.max(30, Math.min(3600, Math.floor(opts.ttlSec ?? DEFAULT_PAIRING_TTL_SEC)));
    const token = randomBytes(24).toString("base64url");
    const tokenId = randomUUID();
    const expiresAtMs = Date.now() + ttl * 1000;
    const label = opts.label?.trim() || "远程设备";
    this.pendingTokens.set(token, {
      token_id: tokenId,
      token,
      label,
      expires_at_ms: expiresAtMs,
      used_at: null,
    });
    const pub = this.getPublicIdentity();
    return {
      token_id: tokenId,
      label,
      pairing_url: buildPairingUrl({
        relayUrl: opts.relayUrl,
        nodeId: pub.node_id,
        x25519PublicKey: pub.x25519_public_key,
        ed25519PublicKey: pub.ed25519_public_key,
        pairingToken: token,
      }),
      expires_at: new Date(expiresAtMs).toISOString(),
      node_id: pub.node_id,
      fingerprint: pub.fingerprint,
    };
  }

  verifyAndAuthorizePeer(input: PeerVerificationInput): PeerVerificationResult {
    const fingerprint = computeKeyFingerprint(input.x25519PublicKey, input.ed25519PublicKey);
    const devices = this.readDevices();
    const existing = devices.find(
      (d) =>
        d.x25519_public_key === input.x25519PublicKey &&
        d.ed25519_public_key === input.ed25519PublicKey,
    );

    if (existing) {
      if (existing.revoked_at) {
        const token = input.pairingToken?.trim() ?? "";
        const pending = token ? this.pendingTokens.get(token) : undefined;
        if (!pending || pending.used_at || Date.now() > pending.expires_at_ms) {
          throw new AppError(
            {
              code: "DEVICE_REVOKED",
              title: "该设备授权已被吊销",
              message: "目标主机已吊销本设备的配对凭证，请在目标主机重新生成配对链接后再连接。",
              severity: "modal",
              retryable: false,
            },
            403,
          );
        }
        pending.used_at = new Date().toISOString();
        this.pendingTokens.delete(token);
        const now = new Date().toISOString();
        existing.revoked_at = null;
        existing.label = input.label.trim() || pending.label;
        existing.paired_at = now;
        existing.last_seen_at = now;
        this.writeDevices(devices);
        return { allowed: true, device: existing, newlyPaired: true };
      }
      existing.last_seen_at = new Date().toISOString();
      this.writeDevices(devices);
      return { allowed: true, device: existing, newlyPaired: false };
    }

    const token = input.pairingToken?.trim() ?? "";
    const pending = token ? this.pendingTokens.get(token) : undefined;
    if (!pending || pending.used_at || Date.now() > pending.expires_at_ms) {
      throw new AppError(
        {
          code: "DEVICE_PAIRING_EXPIRED",
          title: "配对凭证无效或已过期",
          message: "一次性配对链接已使用、过期或无效，请在目标主机重新生成配对链接。",
          severity: "modal",
          retryable: false,
        },
        403,
      );
    }

    pending.used_at = new Date().toISOString();
    this.pendingTokens.delete(token);
    const now = new Date().toISOString();
    const record: PairedDeviceRecord = {
      device_id: randomUUID(),
      label: input.label.trim() || pending.label,
      x25519_public_key: input.x25519PublicKey,
      ed25519_public_key: input.ed25519PublicKey,
      fingerprint,
      paired_at: now,
      last_seen_at: now,
      revoked_at: null,
    };
    devices.push(record);
    this.writeDevices(devices);
    return { allowed: true, device: record, newlyPaired: true };
  }

  listPairedDevices(): PairedDeviceRecord[] {
    return this.readDevices();
  }

  revokeDevice(deviceId: string): PairedDeviceRecord | null {
    const devices = this.readDevices();
    const target = devices.find((d) => d.device_id === deviceId);
    if (!target) return null;
    if (!target.revoked_at) {
      target.revoked_at = new Date().toISOString();
      this.writeDevices(devices);
    }
    return target;
  }
}

export class SharedSecretRelayTicketIssuer implements RelayTicketIssuer {
  private readonly secret: string | null;

  constructor(secret?: string | null) {
    const trimmed = secret?.trim() ?? "";
    this.secret = trimmed.length > 0 ? trimmed : null;
  }

  get required(): boolean {
    return this.secret !== null;
  }

  issueTicket(input: { nodeId: string; role: "daemon" | "client"; ttlSec?: number }): string | undefined {
    if (!this.secret) return undefined;
    const payload: RelayTicketPayload = {
      node_id: input.nodeId,
      role: input.role,
      exp: Math.floor(Date.now() / 1000) + Math.max(30, input.ttlSec ?? 3600),
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = createHmac("sha256", this.secret).update(encoded).digest("base64url");
    return `${encoded}.${sig}`;
  }

  verifyTicket(ticket: string | undefined, expectedRole: "daemon" | "client"): RelayTicketPayload | null {
    if (!this.secret) {
      return { node_id: "", role: expectedRole, exp: Number.MAX_SAFE_INTEGER };
    }
    if (!ticket) return null;
    const parts = ticket.split(".");
    if (parts.length !== 2) return null;
    const [encoded, providedSig] = parts;
    const expectedSig = createHmac("sha256", this.secret).update(encoded).digest();
    const actualSig = Buffer.from(providedSig, "base64url");
    if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
      return null;
    }
    try {
      const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as RelayTicketPayload;
      if (payload.role !== expectedRole) return null;
      if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }
}
