import type { FastifyInstance } from "fastify";
import { getThread } from "../../core/threads/store.js";
import type {
  SessionLeaseRegistry,
  SessionLeaseOwner,
} from "../../core/session-lease.js";
import { rejectNonLoopback } from "../loopback-guard.js";
import type { ServerContext } from "../context.js";

const LOOPBACK_MESSAGE = "会话控制租约仅允许本机操作";

const MAX_HOLDER_ID_LEN = 128;
const MAX_PROVIDER_SESSION_ID_LEN = 512;
const MAX_REASON_LEN = 256;

function readOwner(raw: unknown): SessionLeaseOwner {
  if (raw === undefined || raw === null) return "terminal";
  if (raw === "daemon" || raw === "terminal") return raw;
  throw Object.assign(new Error("owner must be terminal | daemon"), { statusCode: 400 });
}

function readPid(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null) return raw === null ? null : undefined;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw Object.assign(new Error("pid must be a non-negative integer"), { statusCode: 400 });
  }
  return raw;
}

function readTrimmedString(raw: unknown, maxLen: number, field: string): string {
  if (typeof raw !== "string") {
    throw Object.assign(new Error(`${field} must be a string`), { statusCode: 400 });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw Object.assign(new Error(`${field} must be 1..${maxLen} chars`), { statusCode: 400 });
  }
  return trimmed;
}

// Dedicated loopback-only control-lease routes, kept in their own file so the
export function registerSessionLeaseRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  registry: SessionLeaseRegistry,
): void {
  const requireThread = (id: string): boolean => Boolean(getThread(ctx.db, id));

  app.get<{ Params: { id: string } }>("/threads/:id/lease", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, LOOPBACK_MESSAGE);
    if (denied) return denied;
    if (!requireThread(req.params.id)) return ctx.sendHttpError(reply, 404, "thread not found");
    return reply.send({ thread_id: req.params.id, lease: registry.get(req.params.id) });
  });

  app.post<{
    Params: { id: string };
    Body: {
      owner?: unknown;
      holder_id?: unknown;
      pid?: unknown;
      provider_session_id?: unknown;
      force?: unknown;
    };
  }>("/threads/:id/lease/acquire", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, LOOPBACK_MESSAGE);
    if (denied) return denied;
    if (!requireThread(req.params.id)) return ctx.sendHttpError(reply, 404, "thread not found");

    let owner: SessionLeaseOwner;
    let holderId: string;
    let pid: number | null | undefined;
    let providerSessionId: string | null;
    try {
      owner = readOwner(req.body?.owner);
      holderId = readTrimmedString(req.body?.holder_id, MAX_HOLDER_ID_LEN, "holder_id");
      pid = readPid(req.body?.pid);
      providerSessionId =
        req.body?.provider_session_id === undefined ||
        req.body?.provider_session_id === null ||
        (typeof req.body?.provider_session_id === "string" &&
          req.body.provider_session_id.trim() === "")
          ? null
          : readTrimmedString(req.body?.provider_session_id, MAX_PROVIDER_SESSION_ID_LEN, "provider_session_id");
    } catch (err) {
      return ctx.sendError(reply, err);
    }
    if (req.body?.force !== undefined && typeof req.body.force !== "boolean") {
      return ctx.sendHttpError(reply, 400, "force must be a boolean");
    }

    const res = registry.acquire({
      thread_id: req.params.id,
      owner,
      holder_id: holderId,
      pid,
      provider_session_id: providerSessionId,
      force: req.body?.force === true,
    });
    if (!res.ok) {
      return reply.code(409).send({
        code: "LEASE_CONFLICT",
        message: `thread ${req.params.id} is controlled by ${res.conflict.holder_id}`,
        lease: res.conflict,
      });
    }
    return reply.send({ lease: res.lease });
  });

  app.post<{
    Params: { id: string };
    Body: { holder_id?: unknown };
  }>("/threads/:id/lease/release", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, LOOPBACK_MESSAGE);
    if (denied) return denied;
    let holderId: string | undefined;
    try {
      holderId =
        req.body?.holder_id === undefined || req.body?.holder_id === null
          ? undefined
          : readTrimmedString(req.body.holder_id, MAX_HOLDER_ID_LEN, "holder_id");
    } catch (err) {
      return ctx.sendError(reply, err);
    }
    // Registry-only on purpose: a wrapper releasing after its thread was
    const released = registry.release(req.params.id, holderId);
    return reply.send({ ok: true, released });
  });

  app.post<{
    Params: { id: string };
    Body: { reason?: unknown };
  }>("/threads/:id/lease/revoke", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, LOOPBACK_MESSAGE);
    if (denied) return denied;
    let reason: string | undefined;
    try {
      reason =
        req.body?.reason === undefined || req.body?.reason === null
          ? undefined
          : readTrimmedString(req.body.reason, MAX_REASON_LEN, "reason");
    } catch (err) {
      return ctx.sendError(reply, err);
    }
    const lease = registry.requestRevoke(req.params.id, reason);
    return reply.send({ ok: true, lease });
  });
}
