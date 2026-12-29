import type { FastifyReply } from "fastify";
import {
  BUSY_TIMEOUT_MS,
  retryOnBusy,
  type DB,
} from "../core/db.js";
import { toAppErrorPayload } from "../core/errors/index.js";
import { logger } from "../log.js";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import type { ThreadManager } from "../core/threads/executor.js";
import type { ToolRegistry } from "../core/tools.js";

export { WEB_CONSOLE_ID };

export interface ServerContext {
  db: DB;
  dataDir: string;
  port: number;
  threadManager: ThreadManager | null;
  toolRegistry: ToolRegistry | null;
  requireSession(req: { headers: Record<string, string | string[] | undefined> }): string;
  sendError(reply: FastifyReply, err: unknown, statusOverride?: number): FastifyReply;
  sendHttpError(reply: FastifyReply, status: number, message: string): FastifyReply;
  write<T>(op: () => T): Promise<T>;
}

export function httpError(code: number, message: string): { statusCode: number; message: string } {
  return { statusCode: code, message };
}

export function resourceId(raw: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw httpError(400, `invalid resource id: ${raw}`);
  }
  return n;
}

export function createServerContext(
  db: DB,
  opts: {
    dataDir: string;
    port: number;
    threadManager?: ThreadManager | null;
    toolRegistry?: ToolRegistry | null;
  },
): ServerContext {
  const { dataDir } = opts;

  function requireSession(req: { headers: Record<string, string | string[] | undefined> }): string {
    const header = req.headers["x-session-id"];
    const sid = Array.isArray(header) ? header[0] : header;
    return sid && typeof sid === "string" && sid.trim() ? sid.trim() : WEB_CONSOLE_ID;
  }

  function sendError(reply: FastifyReply, err: unknown, statusOverride?: number): FastifyReply {
    const mapped = toAppErrorPayload(err, { dataDir, port: ctx.port }, statusOverride);
    logger.error({ err, code: mapped.code, status: mapped.status }, "http request failed");
    return reply.code(mapped.status).send({
      code: mapped.code,
      message: mapped.message,
      error: mapped.message,
      app_error: mapped.payload,
    });
  }

  function sendHttpError(reply: FastifyReply, status: number, message: string): FastifyReply {
    return sendError(reply, httpError(status, message), status);
  }

  function write<T>(op: () => T | Promise<T>): Promise<T> {
    return retryOnBusy(db, op, { budgetMs: BUSY_TIMEOUT_MS });
  }

  const ctx: ServerContext = {
    db,
    dataDir,
    port: opts.port,
    threadManager: opts.threadManager ?? null,
    toolRegistry: opts.toolRegistry ?? null,
    requireSession,
    sendError,
    sendHttpError,
    write,
  };
  return ctx;
}
