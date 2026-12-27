import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import type { DB } from "../core/db.js";
import { getFederationSettings, isLoopbackAddress } from "../core/federation/types.js";
import { logger } from "../log.js";

function secretsMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// The explicitly presented `x-session-id`, or null when the header is absent —
export function explicitSessionId(req: FastifyRequest): string | null {
  const header = req.headers["x-session-id"];
  const sid = Array.isArray(header) ? header[0] : header;
  return typeof sid === "string" && sid.trim() ? sid.trim() : null;
}

// An explicitly identified agent session must never escalate `from_thread` to
export function isConsoleImpersonation(
  headerSession: string | null,
  claimedFrom: unknown,
): boolean {
  if (!headerSession || headerSession === WEB_CONSOLE_ID) return false;
  return typeof claimedFrom === "string" && claimedFrom.trim() === WEB_CONSOLE_ID;
}

// Admission for human-console-only mutations (mesh call approve/hangup,
export function consoleMutationAdmission(db: DB, req: FastifyRequest): string | null {
  if (isLoopbackAddress(req.socket.remoteAddress ?? "")) return null;
  const secret = getFederationSettings(db).federation_secret;
  if (secret) {
    const header = req.headers["x-conflux-federation-secret"];
    const provided = Array.isArray(header) ? header[0] : header;
    if (typeof provided === "string" && secretsMatch(provided, secret)) return null;
  }
  logger.warn(
    { ip: req.socket.remoteAddress, method: req.method, url: req.url },
    "remote console mutation refused",
  );
  return "该控制台操作仅允许本机执行；跨机调用需携带有效的联邦密钥（x-conflux-federation-secret）";
}
