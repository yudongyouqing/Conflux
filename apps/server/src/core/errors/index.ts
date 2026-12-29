import {
  formatAppErrorAttempts,
  type AppErrorAttempt,
  type AppErrorCode,
  type AppErrorPayload,
  type AppErrorSeverity,
} from "@conflux/shared";
import { publicError, type PublicErrorCode, type PublicErrorContext } from "../db.js";
import type { PeerProbeErrorKind } from "../federation/peer-prober.js";

export class AppError extends Error {
  readonly statusCode: number;
  readonly payload: AppErrorPayload;

  constructor(payload: AppErrorPayload, statusCode = 500, cause?: unknown) {
    super(payload.message || payload.title, cause !== undefined ? { cause } : undefined);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.payload = {
      ...payload,
      status: payload.status ?? statusCode,
    };
  }
}

function statusFromCode(err: unknown, code: PublicErrorCode | AppErrorCode): number {
  switch (code) {
    case "DATA_LOCKED":
    case "SERVICE_UNAVAILABLE":
      return 503;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
    case "WORKTREE_DIRTY":
      return 409;
    case "FORBIDDEN":
    case "TAILSCALE_SERVE_ADMIN_REQUIRED":
    case "FEDERATION_AUTH_FAILED":
      return 403;
    case "BAD_REQUEST":
    case "VALIDATION_ERROR":
      return 400;
    case "TOO_MANY_REQUESTS":
      return 429;
    case "FEDERATION_UPSTREAM_BAD_GATEWAY":
      return 502;
    default: {
      const raw = (err as { statusCode?: unknown })?.statusCode;
      return typeof raw === "number" && raw >= 400 && raw < 600 ? raw : 500;
    }
  }
}

function defaultTitleForCode(code: PublicErrorCode | AppErrorCode, message: string): string {
  switch (code) {
    case "DATA_LOCKED":
      return "本地数据库被占用";
    case "DATA_CORRUPT":
      return "本地数据库文件异常";
    case "PORT_IN_USE":
      return "服务端口已被占用";
    case "NOT_FOUND":
      return "目标资源不存在";
    case "CONFLICT":
      return "操作存在状态冲突";
    case "FORBIDDEN":
      return "没有操作权限";
    case "BAD_REQUEST":
      return "请求参数无效";
    case "TOO_MANY_REQUESTS":
      return "请求过于频繁";
    case "SERVICE_UNAVAILABLE":
      return "服务暂不可用";
    case "INTERNAL_ERROR":
      return "服务端内部错误";
    default:
      return message || "操作失败";
  }
}

function defaultSeverityForCode(code: PublicErrorCode | AppErrorCode, status: number): AppErrorSeverity {
  if (code === "BAD_REQUEST" || code === "VALIDATION_ERROR") return "inline";
  if (status >= 500 || code === "FORBIDDEN" || code === "DATA_LOCKED" || code === "DATA_CORRUPT") {
    return "modal";
  }
  return "modal";
}

function extractRawDetail(err: unknown, mappedMessage: string): string | null {
  if (!(err instanceof Error)) return null;
  const rich = err as Error & { stderr?: unknown; stdout?: unknown };
  const parts: string[] = [];
  if (rich.message && rich.message.trim() && rich.message.trim() !== mappedMessage.trim()) {
    parts.push(rich.message.trim());
  }
  if (typeof rich.stderr === "string" && rich.stderr.trim()) {
    parts.push(rich.stderr.trim());
  }
  if (typeof rich.stdout === "string" && rich.stdout.trim()) {
    parts.push(rich.stdout.trim());
  }
  if (!parts.length) return null;
  return parts.join("\n").slice(0, 4000);
}

export function toAppErrorPayload(
  err: unknown,
  ctx: PublicErrorContext = {},
  statusOverride?: number,
): {
  status: number;
  code: PublicErrorCode | AppErrorCode;
  message: string;
  payload: AppErrorPayload;
} {
  if (err instanceof AppError) {
    const status = statusOverride ?? err.statusCode;
    return {
      status,
      code: err.payload.code,
      message: err.payload.message,
      payload: { ...err.payload, status },
    };
  }
  const mapped = publicError(err, ctx);
  const status = statusOverride ?? statusFromCode(err, mapped.code);
  const detail = extractRawDetail(err, mapped.message);
  const title = defaultTitleForCode(mapped.code, mapped.message);
  const payload: AppErrorPayload = {
    code: mapped.code,
    title,
    message: mapped.message,
    ...(detail ? { detail } : {}),
    severity: defaultSeverityForCode(mapped.code, status),
    retryable: status >= 500 || mapped.code === "DATA_LOCKED" || mapped.code === "TOO_MANY_REQUESTS",
    status,
  };
  return { status, code: mapped.code, message: mapped.message, payload };
}

export interface FederationProbeErrorInput {
  hostname?: string | null;
  online?: boolean;
  port?: number;
  best: {
    baseUrl: string;
    status: number | null;
    kind: PeerProbeErrorKind | null;
    message: string;
    rttMs: number;
  };
  attempts: AppErrorAttempt[];
}

export function buildFederationProbeError(input: FederationProbeErrorInput): AppErrorPayload {
  const label = input.hostname?.trim() || input.best.baseUrl || "目标节点";
  const detail = formatAppErrorAttempts(input.attempts) || input.best.message || null;
  const targetPort =
    typeof input.port === "number" && Number.isFinite(input.port) && input.port > 0
      ? Math.floor(input.port)
      : 9527;

  if (input.online === false) {
    return {
      code: "FEDERATION_PEER_OFFLINE",
      title: `${label} 当前离线`,
      message: `${label} 不在线，待对方设备接入 Tailscale 后再试。`,
      detail,
      severity: "modal",
      retryable: true,
      status: null,
      attempts: input.attempts,
    };
  }

  const kind = input.best.kind ?? "network";
  const status = input.best.status;

  if (kind === "auth" || status === 401 || status === 403) {
    return {
      code: "FEDERATION_AUTH_FAILED",
      title: `${label} 可达，但联邦密钥校验未通过`,
      message: `${label} 可达，但联邦密钥校验未通过。请在双方 设置 → 多机联邦 配置相同的密钥后重试`,
      detail,
      severity: "modal",
      retryable: true,
      status,
      attempts: input.attempts,
    };
  }

  if (kind === "bad_gateway" || status === 502 || status === 503 || status === 504) {
    const codeLabel = status ?? 502;
    return {
      code: "FEDERATION_UPSTREAM_BAD_GATEWAY",
      title: `${label} 的 Tailscale 代理在线，但本地 Conflux 未响应（HTTP ${codeLabel}）`,
      message: `对方已开启 Tailscale Serve，但代理指向的本地端口上没有运行中的 Conflux。请在 ${label} 确认 Conflux 已启动，并用 tailscale serve status 核对代理端口与当前 Conflux 端口一致后重试。`,
      hint: `若 ${label} 上 Conflux 启动在非默认端口（如 19527），需执行 tailscale serve --bg <实际端口> 重新指向。`,
      command: "tailscale serve status",
      detail,
      severity: "modal",
      retryable: true,
      status: codeLabel,
      attempts: input.attempts,
    };
  }

  if (kind === "timeout" || kind === "refused") {
    return {
      code: "FEDERATION_NOT_EXPOSED",
      title: `${label} 在线，但 Conflux 未暴露到 Tailscale`,
      message: `${label} 在线，但 Conflux 未暴露到 Tailscale。请在对方设备的 Conflux 设置 → Tailscale 组网开启 HTTPS（tailscale serve），再点「重新检测」`,
      command: `tailscale serve --bg ${targetPort}`,
      detail,
      severity: "modal",
      retryable: true,
      status: null,
      attempts: input.attempts,
    };
  }

  if (kind === "http" && status != null) {
    return {
      code: "FEDERATION_HTTP_ERROR",
      title: `无法连接 ${label}（节点返回 HTTP ${status}）`,
      message: `无法连接 ${label}（${input.best.message || `节点返回 HTTP ${status}`}）`,
      detail,
      severity: "modal",
      retryable: true,
      status,
      attempts: input.attempts,
    };
  }

  return {
    code: "FEDERATION_CONNECT_FAILED",
    title: `无法连接 ${label}`,
    message: `无法连接 ${label}（${input.best.message || "网络探测失败"}）`,
    detail,
    severity: "modal",
    retryable: true,
    status,
    attempts: input.attempts,
  };
}

export function buildTailscaleServeError(input: {
  action: "enable" | "disable";
  port: number;
  requiresAdmin: boolean;
  message: string;
  suggestedCommand?: string | null;
  rawError?: string | null;
}): AppErrorPayload {
  if (input.requiresAdmin) {
    return {
      code: "TAILSCALE_SERVE_ADMIN_REQUIRED",
      title:
        input.action === "enable"
          ? "需要管理员权限才能开启 Tailscale HTTPS"
          : "需要管理员权限才能关闭 Tailscale HTTPS",
      message: input.message,
      command:
        input.suggestedCommand ??
        (input.action === "enable"
          ? `tailscale serve --bg ${input.port}`
          : "tailscale serve --https=443 off"),
      detail: input.rawError ?? null,
      severity: "modal",
      retryable: true,
      status: 401,
    };
  }
  return {
    code: "TAILSCALE_SERVE_ACTION_FAILED",
    title:
      input.action === "enable" ? "开启 Tailscale HTTPS 失败" : "关闭 Tailscale HTTPS 失败",
    message: input.message,
    detail: input.rawError ?? null,
    severity: "modal",
    retryable: true,
    status: 500,
  };
}
