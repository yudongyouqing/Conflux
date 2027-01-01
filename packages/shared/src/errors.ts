export type AppErrorSeverity = "modal" | "toast" | "inline";

export type AppErrorCode =
  | "DATA_LOCKED"
  | "DATA_CORRUPT"
  | "PORT_IN_USE"
  | "NOT_FOUND"
  | "CONFLICT"
  | "FORBIDDEN"
  | "BAD_REQUEST"
  | "TOO_MANY_REQUESTS"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR"
  | "WORKTREE_DIRTY"
  | "NETWORK_UNREACHABLE"
  | "REQUEST_TIMEOUT"
  | "VALIDATION_ERROR"
  | "FEDERATION_PEER_OFFLINE"
  | "FEDERATION_NOT_EXPOSED"
  | "FEDERATION_UPSTREAM_BAD_GATEWAY"
  | "FEDERATION_AUTH_FAILED"
  | "FEDERATION_HTTP_ERROR"
  | "FEDERATION_CONNECT_FAILED"
  | "TAILSCALE_SERVE_ADMIN_REQUIRED"
  | "TAILSCALE_SERVE_PORT_MISMATCH"
  | "TAILSCALE_SERVE_ACTION_FAILED"
  | "RELAY_UNREACHABLE"
  | "RELAY_TICKET_INVALID"
  | "E2EE_HANDSHAKE_FAILED"
  | "E2EE_PUBLIC_KEY_MISMATCH"
  | "DEVICE_PAIRING_EXPIRED"
  | "DEVICE_REVOKED"
  | "PEER_OFFLINE"
  | "UNKNOWN_ERROR";

export interface AppErrorAttempt {
  url: string;
  status: number | null;
  kind: string | null;
  rtt_ms: number;
  error: string;
}

export interface AppErrorPayload {
  code: AppErrorCode;
  title: string;
  message: string;
  hint?: string | null;
  detail?: string | null;
  command?: string | null;
  severity?: AppErrorSeverity;
  retryable?: boolean;
  status?: number | null;
  attempts?: AppErrorAttempt[];
  meta?: Record<string, unknown>;
}

export interface TailscaleServePortMismatch {
  expected_port: number;
  configured_target: string;
  configured_port: number | null;
  https_url: string | null;
  suggested_command: string;
}

export function isAppErrorPayload(value: unknown): value is AppErrorPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === "string" &&
    candidate.code.length > 0 &&
    typeof candidate.title === "string" &&
    candidate.title.length > 0 &&
    typeof candidate.message === "string"
  );
}

export function formatAppErrorAttempts(attempts: readonly AppErrorAttempt[]): string {
  if (!attempts.length) return "";
  return attempts
    .map((attempt) => {
      const statusPart =
        attempt.status != null ? `HTTP ${attempt.status}` : (attempt.kind ?? "error");
      const detail = attempt.error ? ` — ${attempt.error}` : "";
      return `${attempt.url} [${statusPart}, ${attempt.rtt_ms}ms]${detail}`;
    })
    .join("\n");
}

export function formatAppErrorCopyText(
  err: Pick<
    AppErrorPayload,
    "code" | "title" | "message" | "hint" | "command" | "detail" | "attempts"
  >,
): string {
  const sections: string[] = [];
  sections.push(`[${err.code}] ${err.title}`);
  if (err.message && err.message !== err.title) {
    sections.push(err.message);
  }
  if (err.hint) {
    sections.push(`建议：${err.hint}`);
  }
  if (err.command) {
    sections.push(`命令：${err.command}`);
  }
  const attemptsText = err.attempts?.length ? formatAppErrorAttempts(err.attempts) : "";
  const detailText = err.detail?.trim() ?? "";
  if (attemptsText && !detailText.includes(attemptsText)) {
    sections.push(`探测明细：\n${attemptsText}`);
  }
  if (detailText) {
    sections.push(`原始诊断：\n${detailText}`);
  }
  return sections.join("\n\n");
}
