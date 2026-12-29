export type DesktopShellKind = "tauri" | "go" | "electron" | "web";

export interface DaemonRuntimeInfo {
  pid: number;
  version: string;
  host: string;
  port: number;
  base_url: string;
  mcp_http_url: string;
  data_dir: string;
  started_at: string;
}

export interface DaemonAutostartStatus {
  supported: boolean;
  enabled: boolean;
  platform: string;
  target_path: string | null;
}

export interface DaemonStatusResponse {
  running: boolean;
  stale_cleaned: boolean;
  runtime_path: string;
  lock_path: string;
  runtime: DaemonRuntimeInfo | null;
  uptime_ms: number | null;
  autostart: DaemonAutostartStatus;
}

export function isDaemonRuntimeInfo(value: unknown): value is DaemonRuntimeInfo {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.pid === "number" &&
    Number.isInteger(v.pid) &&
    v.pid > 0 &&
    typeof v.version === "string" &&
    v.version.length > 0 &&
    typeof v.host === "string" &&
    v.host.length > 0 &&
    typeof v.port === "number" &&
    Number.isInteger(v.port) &&
    v.port >= 1 &&
    v.port <= 65_535 &&
    typeof v.base_url === "string" &&
    v.base_url.startsWith("http") &&
    typeof v.mcp_http_url === "string" &&
    v.mcp_http_url.startsWith("http") &&
    typeof v.data_dir === "string" &&
    v.data_dir.length > 0 &&
    typeof v.started_at === "string" &&
    v.started_at.length > 0
  );
}
