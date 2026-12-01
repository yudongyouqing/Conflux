import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { AgentThread, FederationNodeInfo, FederationSettings } from "@conflux/shared";
import type { DB } from "../db.js";
import { getSetting, setSetting } from "../runtime-env.js";
import { APP_VERSION } from "../../version.js";

const NODE_ID_KEY = "federation_node_id";
const SETTINGS_KEY = "federation_settings";

export const DEFAULT_FEDERATION_SETTINGS: FederationSettings = {
  manual_peers: [],
  federation_secret: "",
  auto_discovery: true,
};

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

export function getFederationSettings(db: DB): FederationSettings {
  const raw = getSetting(db, SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_FEDERATION_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<FederationSettings>;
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
  patch: Partial<FederationSettings>,
): FederationSettings {
  const cur = getFederationSettings(db);
  const next: FederationSettings = {
    manual_peers: Array.isArray(patch.manual_peers)
      ? patch.manual_peers
          .filter((p) => typeof p === "string" && p.trim().length > 0)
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
    locked_threads: threads.filter((t) => t.lock?.locked === true || t.state === "running").length,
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
