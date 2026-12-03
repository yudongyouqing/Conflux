import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { AgentThread, FederationNodeInfo, FederationSettings } from "@conflux/shared";
import type { DB } from "../db.js";
import { getSetting, setSetting } from "../runtime-env.js";
import { APP_VERSION } from "../../version.js";

const NODE_ID_KEY = "federation_node_id";
const SETTINGS_KEY = "federation_settings";

/** Persisted form (keeps the secret); the wire form never echoes it. */
export interface StoredFederationSettings {
  manual_peers: string[];
  federation_secret: string;
  auto_discovery: boolean;
}

export const DEFAULT_FEDERATION_SETTINGS: StoredFederationSettings = {
  manual_peers: [],
  federation_secret: "",
  auto_discovery: true,
};

/** Strip the secret for API responses; callers only learn whether one exists. */
export function toWireFederationSettings(stored: StoredFederationSettings): FederationSettings {
  return {
    manual_peers: stored.manual_peers,
    auto_discovery: stored.auto_discovery,
    has_secret: stored.federation_secret.length > 0,
  };
}

export interface RemoteNodeConnection {
  node_id: string;
  base_url: string;
  info: FederationNodeInfo;
}

/** Stable per-install node identity persisted in app_settings. */
export function getOrCreateFederationNodeId(db: DB): string {
  const existing = getSetting(db, NODE_ID_KEY);
  if (existing?.trim()) return existing.trim();
  const id = randomUUID();
  setSetting(db, NODE_ID_KEY, id);
  return id;
}

export function getFederationSettings(db: DB): StoredFederationSettings {
  const raw = getSetting(db, SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_FEDERATION_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredFederationSettings>;
    return {
      manual_peers: Array.isArray(parsed.manual_peers)
        ? parsed.manual_peers.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : [],
      federation_secret:
        typeof parsed.federation_secret === "string" ? parsed.federation_secret : "",
      auto_discovery: parsed.auto_discovery !== false,
    };
  } catch {
    return { ...DEFAULT_FEDERATION_SETTINGS };
  }
}

export function saveFederationSettings(
  db: DB,
  patch: Partial<StoredFederationSettings>,
): StoredFederationSettings {
  const cur = getFederationSettings(db);
  const next: StoredFederationSettings = {
    manual_peers: Array.isArray(patch.manual_peers)
      ? patch.manual_peers
          .filter((p) => typeof p === "string" && isValidPeerUrl(p))
          .map((p) => p.trim())
      : cur.manual_peers,
    federation_secret:
      typeof patch.federation_secret === "string" ? patch.federation_secret : cur.federation_secret,
    auto_discovery: typeof patch.auto_discovery === "boolean" ? patch.auto_discovery : cur.auto_discovery,
  };
  setSetting(db, SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function buildLocalNodeInfo(
  db: DB,
  port: number,
  threads: AgentThread[],
): FederationNodeInfo {
  return {
    node_id: getOrCreateFederationNodeId(db),
    hostname: hostname() || "localhost",
    platform: process.platform,
    version: APP_VERSION,
    port,
    active_threads: threads.length,
    // Only actual execution locks count; a persisted `running` state alone is
    // not proof that anything holds the session right now.
    locked_threads: threads.filter((t) => t.lock?.locked === true).length,
  };
}

/** Composite remote thread id: remote::<node_id>::<thread_id>. */
export function remoteThreadId(nodeId: string, threadId: string): string {
  return `remote::${nodeId}::${threadId}`;
}

export function parseRemoteThreadId(
  id: string,
): { node_id: string; thread_id: string } | null {
  const match = /^remote::([^:]+)::(.+)$/.exec(id);
  return match ? { node_id: match[1], thread_id: match[2] } : null;
}

/** Loopback check for machine-local admin routes (settings / serve toggles). */
export function isLoopbackAddress(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

/** Peer entries must be plain http(s) URLs — anything else is rejected. */
export function isValidPeerUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  if (parts[0] === 10 || parts[0] === 127) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  // Tailscale CGNAT range.
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  return false;
}

/**
 * SSRF guard for probe targets: only loopback, RFC1918 LAN, Tailscale CGNAT
 * addresses and MagicDNS hostnames may be fetched — never arbitrary public
 * URLs supplied by a request body.
 */
export function assertPrivatePeerUrl(raw: string): boolean {
  if (!isValidPeerUrl(raw)) return false;
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "::1" || host === "[::1]") return true;
    if (host.endsWith(".ts.net") || host.endsWith(".ts.net.")) return true;
    return isPrivateIpv4(host);
  } catch {
    return false;
  }
}
