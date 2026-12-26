import type { FastifyReply, FastifyRequest } from "fastify";
import { isLoopbackAddress } from "../core/federation/types.js";
import { logger } from "../log.js";

// Canonical guard for machine-local admin routes: destructive settings
export function rejectNonLoopback(
  req: Pick<FastifyRequest, "socket" | "method" | "url">,
  reply: FastifyReply,
  message: string,
): FastifyReply | null {
  const ip = req.socket.remoteAddress ?? "";
  if (isLoopbackAddress(ip)) return null;
  logger.warn({ ip, method: req.method, url: req.url }, "non-loopback admin request rejected");
  return reply.code(403).send({ code: "FORBIDDEN", message });
}
