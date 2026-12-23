import { timingSafeEqual } from "node:crypto";

/**
 * Network admission shared by `/api/federation/*` and `/mcp` (F8-01): only
 * loopback, RFC1918 LAN and Tailscale CGNAT callers get past the boundary, and
 * an optional shared secret (multi-user tailnets) is compared constant-time.
 *
 * The structural request/reply types keep the helpers unit-testable without a
 * live Fastify instance while still accepting the real objects.
 */

export interface AdmissionRequest {
  socket: { remoteAddress?: string | null };
  headers: Record<string, string | string[] | undefined>;
}

export interface AdmissionReply {
  code(status: number): { send(body: unknown): AdmissionReply };
}

/** Strip the IPv4-mapped IPv6 prefix so `::ffff:127.0.0.1` judges as loopback. */
function normalizeIp(ip: string): string {
  return ip.replace(/^::ffff:/, "");
}

export function callerIp(req: AdmissionRequest): string {
  return normalizeIp(req.socket.remoteAddress ?? "");
}

export function isLoopbackCaller(ip: string): boolean {
  const normalized = normalizeIp(ip);
  return normalized === "127.0.0.1" || normalized === "::1";
}

export function isTrustedPrivateOrTailnet(ip: string): boolean {
  const parts = normalizeIp(ip).split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  return false;
}

export function secretsMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Extract the caller-provided shared secret: the canonical
 * `x-conflux-federation-secret` header, or the standard MCP
 * `Authorization: Bearer <secret>` form for clients that cannot set
 * custom headers.
 */
export function extractProvidedSecret(headers: AdmissionRequest["headers"]): string | undefined {
  const header = headers["x-conflux-federation-secret"];
  const xSecret = Array.isArray(header) ? header[0] : header;
  if (typeof xSecret === "string" && xSecret.length > 0) return xSecret;
  const auth = headers["authorization"];
  const raw = Array.isArray(auth) ? auth[0] : auth;
  if (typeof raw === "string" && raw.startsWith("Bearer ")) {
    const bearer = raw.slice(7).trim();
    if (bearer.length > 0) return bearer;
  }
  return undefined;
}

/**
 * Federation admission: trusted network segment + (when configured) the shared
 * secret, applied to every caller including loopback.
 */
export function federationAdmission(
  req: AdmissionRequest,
  reply: AdmissionReply,
  secret: string,
): AdmissionReply | null {
  const ip = callerIp(req);
  if (!isLoopbackCaller(ip) && !isTrustedPrivateOrTailnet(ip)) {
    return reply.code(403).send({
      code: "FORBIDDEN",
      message: "联邦接口仅允许来自本机 / 局域网 / Tailscale 网段的请求",
    });
  }
  if (secret) {
    const provided = extractProvidedSecret(req.headers);
    if (provided === undefined || !secretsMatch(provided, secret)) {
      return reply.code(403).send({ code: "FORBIDDEN", message: "联邦密钥校验失败" });
    }
  }
  return null;
}

/**
 * `/mcp` admission: loopback callers keep zero-token ergonomics (local
 * Claude/Codex MCP clients must never need a secret); non-loopback callers
 * pass the same network + secret boundary as federation.
 */
export function mcpHttpAdmission(
  req: AdmissionRequest,
  reply: AdmissionReply,
  secret: string,
): AdmissionReply | null {
  const ip = callerIp(req);
  if (isLoopbackCaller(ip)) return null;
  if (!isTrustedPrivateOrTailnet(ip)) {
    return reply.code(403).send({
      code: "FORBIDDEN",
      message: "MCP 端点仅允许来自本机 / 局域网 / Tailscale 网段的请求",
    });
  }
  if (secret) {
    const provided = extractProvidedSecret(req.headers);
    if (provided === undefined || !secretsMatch(provided, secret)) {
      return reply.code(401).send({ code: "UNAUTHORIZED", message: "MCP 会话需要有效的联邦密钥" });
    }
  }
  return null;
}
