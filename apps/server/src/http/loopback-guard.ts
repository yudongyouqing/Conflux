import type { FastifyReply, FastifyRequest } from "fastify";
import { isLoopbackAddress } from "../core/federation/types.js";
import { logger } from "../log.js";

/**
 * Canonical guard for machine-local admin routes: destructive settings
 * mutations, appearance media writes and the local federation console must
 * only be driven by the UI on this machine. LAN / Tailnet peers get a 403
 * before any handler logic runs. Returns the rejected reply to early-return,
 * or null when the caller is loopback and the handler may proceed.
 *
 * The 403 is already sent when a reply is returned, so call sites MUST
 * `if (denied) return denied;` — skipping the return would let destructive
 * handler logic run after the client was told FORBIDDEN.
 *
 * Caveat: internal `app.inject()` dispatches (federation thread proxy) present
 * as loopback callers. Never register a guarded admin route under a subpath
 * the remote-proxy allowlist (core/federation/proxy-policy.ts) can reach.
 */
export function rejectNonLoopback(
  req: Pick<FastifyRequest, "socket" | "method" | "url">,
  reply: FastifyReply,
  message: string,
): FastifyReply | null {
  const ip = req.socket.remoteAddress ?? "";
  if (isLoopbackAddress(ip)) return null;
  // Security boundary rejections must leave an audit trail: only the socket
  // address decides, never forwarding headers.
  logger.warn({ ip, method: req.method, url: req.url }, "non-loopback admin request rejected");
  return reply.code(403).send({ code: "FORBIDDEN", message });
}
