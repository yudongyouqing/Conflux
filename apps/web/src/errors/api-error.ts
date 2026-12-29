import {
  formatAppErrorAttempts,
  isAppErrorPayload,
  type AppErrorAttempt,
  type AppErrorCode,
  type AppErrorPayload,
  type AppErrorSeverity,
  type TailscalePeerInfo,
} from "@conflux/shared";

export interface NormalizedAppError extends AppErrorPayload {
  id: string;
  severity: AppErrorSeverity;
  retryLabel?: string;
  onRetry?: () => void | Promise<void>;
}

export type ReportErrorOptions = Partial<Omit<NormalizedAppError, "id">>;

export class ApiRequestError extends Error {
  readonly status: number;
  readonly payload: unknown;
  readonly appError: AppErrorPayload | null;

  constructor(message: string, opts: { status: number; payload?: unknown; appError?: AppErrorPayload | null }) {
    super(message);
    this.name = "ApiRequestError";
    this.status = opts.status;
    this.payload = opts.payload;
    this.appError = opts.appError ?? null;
  }
}

export interface TailscaleConnectProbeOutcome {
  ok: boolean;
  status?: number | null;
  error?: string;
  error_kind?: string | null;
  attempts?: AppErrorAttempt[];
  app_error?: AppErrorPayload | null;
}

const SHORT_ERROR_MAX_CHARS = 80;
const ERROR_SUMMARY_MAX_CHARS = 64;

let errorSeq = 0;

function nextErrorId(): string {
  errorSeq += 1;
  return `err-${Date.now()}-${errorSeq}`;
}

export function splitRawErrorMessage(raw: string): { summary: string; detail: string | null } {
  const text = raw.trim();
  if (!text) return { summary: "操作失败", detail: null };
  const firstLine = (text.split(/\r?\n/).find((line) => line.trim()) ?? "").trim();
  const needsDetail =
    text.length > SHORT_ERROR_MAX_CHARS ||
    /[\r\n]/.test(text) ||
    /command failed/i.test(text);
  if (!needsDetail) return { summary: text, detail: null };

  let summary = firstLine;
  const cmdMatch = /^(.*?)\s*Command failed:/i.exec(summary);
  if (cmdMatch) {
    const label = cmdMatch[1].replace(/[：:\s]+$/, "").trim();
    summary = label ? `${label}：命令执行失败` : "命令执行失败";
  }
  if (summary.length > ERROR_SUMMARY_MAX_CHARS) {
    summary = `${summary.slice(0, ERROR_SUMMARY_MAX_CHARS - 1)}…`;
  }
  return { summary, detail: text };
}

function codeFromHttpStatus(status?: number | null): AppErrorCode {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401 || status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 429) return "TOO_MANY_REQUESTS";
  if (status === 502 || status === 503 || status === 504) return "SERVICE_UNAVAILABLE";
  if (status != null && status >= 500) return "INTERNAL_ERROR";
  return "UNKNOWN_ERROR";
}

function extractEmbeddedAppError(payload: unknown): AppErrorPayload | null {
  if (!payload || typeof payload !== "object") return null;
  if (isAppErrorPayload(payload)) return payload;
  const nested = (payload as { app_error?: unknown }).app_error;
  if (isAppErrorPayload(nested)) return nested;
  return null;
}

export function normalizeAppError(
  input: unknown,
  overrides: ReportErrorOptions = {},
): NormalizedAppError {
  const id = nextErrorId();

  if (isAppErrorPayload(input)) {
    const severity = overrides.severity ?? input.severity ?? "modal";
    return {
      ...input,
      ...overrides,
      id,
      severity,
    };
  }

  if (input instanceof ApiRequestError) {
    const embedded = input.appError ?? extractEmbeddedAppError(input.payload);
    if (embedded) {
      const severity = overrides.severity ?? embedded.severity ?? "modal";
      return {
        ...embedded,
        status: embedded.status ?? input.status,
        ...overrides,
        id,
        severity,
      };
    }
    const { summary, detail } = splitRawErrorMessage(input.message);
    const code = codeFromHttpStatus(input.status);
    return {
      id,
      code,
      title: summary,
      message: detail ? summary : input.message,
      detail,
      status: input.status,
      retryable: input.status >= 500 || input.status === 429,
      severity: overrides.severity ?? "modal",
      ...overrides,
    };
  }

  if (input instanceof Error) {
    const raw = input.message || input.name || "操作失败";
    if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(raw)) {
      return {
        id,
        code: "NETWORK_UNREACHABLE",
        title: "无法连接到本地 Conflux 服务",
        message: "网络请求未能抵达服务端，请确认 Conflux 服务仍在运行后重试。",
        detail: raw,
        retryable: true,
        severity: overrides.severity ?? "modal",
        ...overrides,
      };
    }
    const { summary, detail } = splitRawErrorMessage(raw);
    const rawStatus = (input as Error & { status?: unknown }).status;
    const status = typeof rawStatus === "number" ? rawStatus : null;
    return {
      id,
      code: codeFromHttpStatus(status),
      title: summary,
      message: detail ? summary : raw,
      detail,
      status,
      retryable: status != null ? status >= 500 : false,
      severity: overrides.severity ?? "modal",
      ...overrides,
    };
  }

  const rawText = typeof input === "string" ? input : String(input ?? "操作失败");
  const { summary, detail } = splitRawErrorMessage(rawText);
  return {
    id,
    code: "UNKNOWN_ERROR",
    title: summary,
    message: detail ? summary : rawText,
    detail,
    severity: overrides.severity ?? "modal",
    ...overrides,
  };
}

export function buildTailscaleConnectError(
  peer: TailscalePeerInfo,
  probe: TailscaleConnectProbeOutcome,
  localPort = 9527,
): AppErrorPayload {
  if (!peer.online) {
    return {
      code: "FEDERATION_PEER_OFFLINE",
      title: `${peer.hostname} 不在线`,
      message: `${peer.hostname} 不在线，设备接入 Tailscale 后再试`,
      severity: "modal",
      retryable: true,
      status: null,
    };
  }

  if (probe.app_error && isAppErrorPayload(probe.app_error)) {
    const title = probe.app_error.title.includes(peer.hostname)
      ? probe.app_error.title
      : probe.app_error.title.replace(/^目标节点/, peer.hostname);
    const message = probe.app_error.message.includes(peer.hostname)
      ? probe.app_error.message
      : probe.app_error.message.replace(/^目标节点/, peer.hostname);
    return {
      ...probe.app_error,
      title,
      message,
      severity: probe.app_error.severity ?? "modal",
      retryable: probe.app_error.retryable ?? true,
    };
  }

  const attempts = probe.attempts ?? [];
  const attemptsDetail = formatAppErrorAttempts(attempts) || probe.error || null;
  const kind = probe.error_kind ?? "";
  const status = probe.status ?? null;

  if (kind === "auth" || status === 401 || status === 403) {
    return {
      code: "FEDERATION_AUTH_FAILED",
      title: `${peer.hostname} 可达，但联邦密钥校验未通过`,
      message: `${peer.hostname} 可达，但联邦密钥校验未通过。请在双方 设置 → 多机联邦 配置相同的密钥后重试`,
      detail: attemptsDetail,
      attempts,
      severity: "modal",
      retryable: true,
      status,
    };
  }

  if (kind === "bad_gateway" || status === 502 || status === 503 || status === 504) {
    const codeLabel = status ?? 502;
    return {
      code: "FEDERATION_UPSTREAM_BAD_GATEWAY",
      title: `${peer.hostname} 的 Tailscale 代理在线，但本地 Conflux 未响应（HTTP ${codeLabel}）`,
      message: `对方已开启 Tailscale Serve，但代理指向的本地端口上没有运行中的 Conflux。请在 ${peer.hostname} 确认 Conflux 已启动，并用 tailscale serve status 核对代理端口与当前 Conflux 端口一致后重试。`,
      hint: `若 ${peer.hostname} 上 Conflux 运行在非默认端口（如 19527），需执行 tailscale serve --bg <实际端口> 重新指向。`,
      command: "tailscale serve status",
      detail: attemptsDetail,
      attempts,
      severity: "modal",
      retryable: true,
      status: codeLabel,
    };
  }

  if (kind === "timeout" || kind === "refused") {
    return {
      code: "FEDERATION_NOT_EXPOSED",
      title: `${peer.hostname} 在线，但 Conflux 未暴露到 Tailscale`,
      message: `${peer.hostname} 在线，但 Conflux 未暴露到 Tailscale。请在对方设备的 Conflux 设置 → Tailscale 组网开启 HTTPS（tailscale serve），再点「重新检测」`,
      command: `tailscale serve --bg ${localPort}`,
      detail: attemptsDetail,
      attempts,
      severity: "modal",
      retryable: true,
      status: null,
    };
  }

  const fallbackSummary = probe.error || (status != null ? `HTTP ${status}` : "连接超时");
  return {
    code: status != null ? "FEDERATION_HTTP_ERROR" : "FEDERATION_CONNECT_FAILED",
    title: `无法连接 ${peer.hostname}（${fallbackSummary}）`,
    message: `无法连接 ${peer.hostname}（${fallbackSummary}）`,
    detail: attemptsDetail,
    attempts,
    severity: "modal",
    retryable: true,
    status,
  };
}
