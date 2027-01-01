export type TransportPathKind = "direct" | "p2p" | "relay";

export type RelayConnectionState =
  | "disabled"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export interface DeviceIdentityPublic {
  node_id: string;
  x25519_public_key: string;
  ed25519_public_key: string;
  fingerprint: string;
  created_at: string;
}

export interface PairedDeviceRecord {
  device_id: string;
  label: string;
  x25519_public_key: string;
  ed25519_public_key: string;
  fingerprint: string;
  paired_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export interface PairingTokenResponse {
  token_id: string;
  label: string;
  pairing_url: string;
  expires_at: string;
  node_id: string;
  fingerprint: string;
}

export interface RelayConfigSummary {
  enabled: boolean;
  relay_url: string | null;
  has_ticket_secret: boolean;
}

export interface P2pIceCandidate {
  ip: string;
  port: number;
  type: "host" | "srflx";
  priority: number;
}

export type P2pSignalMessage =
  | {
      action: "candidate_offer";
      offer_id: string;
      candidates: P2pIceCandidate[];
      punch_token: string;
      p2p_key: string;
    }
  | {
      action: "candidate_answer";
      offer_id: string;
      accepted: boolean;
      candidates: P2pIceCandidate[];
      punch_token?: string;
      reason?: string;
    };

export interface TransportPathCandidate {
  kind: TransportPathKind;
  endpoint: string;
  priority: number;
  source?: "lan" | "tailnet" | "manual" | "ice" | "relay";
}

export interface TransportPathTelemetry {
  peer_id: string;
  peer_label?: string | null;
  path_kind: TransportPathKind;
  rtt_ms: number | null;
  endpoint: string | null;
  switched_at: string;
  switch_reason: string;
  degraded_from?: TransportPathKind | null;
  candidates_tried?: number;
}

export interface TransportPathProbeTarget {
  peer_id: string;
  peer_label?: string;
  direct_endpoints?: string[];
  relay_available?: boolean;
}

export interface TransportPathProbeResponse {
  paths: TransportPathTelemetry[];
}

export interface ConnectPairedPeerRequest {
  pairing_url: string;
  label?: string;
  direct_endpoints?: string[];
  ticket_secret?: string | null;
  enable_p2p?: boolean;
}

export interface ConnectPairedPeerResponse {
  ok: boolean;
  peer_id: string;
  telemetry: TransportPathTelemetry;
  health: {
    status: number;
    body: unknown;
    path_kind: TransportPathKind;
    rtt_ms: number;
  };
}

export interface TransportStatusSnapshot {
  relay: {
    state: RelayConnectionState;
    enabled: boolean;
    relay_url: string | null;
    has_ticket_secret: boolean;
    connected_since: string | null;
    last_error: string | null;
    active_sessions: number;
  };
  identity: DeviceIdentityPublic;
  paired_devices: PairedDeviceRecord[];
  paths: TransportPathTelemetry[];
}

export interface ParsedPairingUrl {
  relay_url: string;
  node_id: string;
  x25519_public_key: string;
  ed25519_public_key: string;
  pairing_token: string;
}

// Encode public keys and one-time pairing token strictly inside the URL
// `#fragment` so HTTP proxies and relay servers never observe them in URLs.
export function buildPairingUrl(input: {
  relayUrl: string;
  nodeId: string;
  x25519PublicKey: string;
  ed25519PublicKey: string;
  pairingToken: string;
}): string {
  const base = input.relayUrl.trim().replace(/#.*$/, "").replace(/\?.*$/, "").replace(/\/+$/, "");
  const pairs: Array<[string, string]> = [
    ["node", input.nodeId],
    ["k", input.x25519PublicKey],
    ["s", input.ed25519PublicKey],
    ["t", input.pairingToken],
  ];
  const fragment = pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  return `${base}/pair#${fragment}`;
}

export function parsePairingUrl(rawUrl: string): ParsedPairingUrl | null {
  const trimmed = rawUrl.trim();
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx < 0) return null;
  const beforeHash = trimmed.slice(0, hashIdx);
  const hash = trimmed.slice(hashIdx + 1);
  if (!hash) return null;

  const baseMatch = /^((?:https?|wss?):\/\/[^/?#]+)([^?#]*)/i.exec(beforeHash);
  if (!baseMatch) return null;
  const origin = baseMatch[1] ?? "";
  const pathname = (baseMatch[2] ?? "").replace(/\/pair\/?$/, "");
  const relay_url = `${origin}${pathname}`.replace(/\/+$/, "");

  const params = new Map<string, string>();
  for (const part of hash.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx < 0) continue;
    try {
      const key = decodeURIComponent(part.slice(0, eqIdx));
      const val = decodeURIComponent(part.slice(eqIdx + 1).replace(/\+/g, " "));
      params.set(key, val);
    } catch {
      return null;
    }
  }

  const node_id = params.get("node")?.trim() ?? "";
  const x25519_public_key = params.get("k")?.trim() ?? "";
  const ed25519_public_key = params.get("s")?.trim() ?? "";
  const pairing_token = params.get("t")?.trim() ?? "";
  if (!relay_url || !node_id || !x25519_public_key || !ed25519_public_key || !pairing_token) {
    return null;
  }
  return {
    relay_url,
    node_id,
    x25519_public_key,
    ed25519_public_key,
    pairing_token,
  };
}

export type E2eeWireFrame =
  | {
      kind: "handshake_init";
      ephemeral_pub: string;
      client_x25519_pub: string;
      client_ed25519_pub: string;
      client_label: string;
      pairing_token?: string;
      nonce: string;
      ciphertext: string;
      tag: string;
    }
  | {
      kind: "handshake_ack";
      ephemeral_pub: string;
      server_ed25519_sig: string;
      nonce: string;
      ciphertext: string;
      tag: string;
    }
  | {
      kind: "data";
      seq: number;
      nonce: string;
      ciphertext: string;
      tag: string;
    };

export type RelayWireMessage =
  | {
      type: "register_node";
      node_id: string;
      ticket?: string;
    }
  | {
      type: "registered";
      node_id: string;
    }
  | {
      type: "connect_peer";
      session_id: string;
      target_node_id: string;
      ticket?: string;
    }
  | {
      type: "peer_status";
      session_id?: string;
      node_id: string;
      online: boolean;
      reason?: string;
    }
  | {
      type: "relay_frame";
      session_id: string;
      frame: E2eeWireFrame;
    }
  | {
      type: "error";
      code: string;
      message: string;
      session_id?: string;
    }
  | {
      type: "ping";
      ts: number;
    }
  | {
      type: "pong";
      ts: number;
    };
