import type { FastifyInstance } from "fastify";
import type { TransportManager } from "../../core/transport/manager.js";
import type { ServerContext } from "../context.js";
import { rejectNonLoopback } from "../loopback-guard.js";

export function registerTransportRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  transport: TransportManager,
): void {
  app.get("/system/transport/status", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "查看传输与配对状态仅允许本机操作");
    if (denied) return denied;
    return reply.send(transport.getStatus());
  });

  app.put<{
    Body: {
      enabled?: boolean;
      relay_url?: string | null;
      ticket_secret?: string | null;
    };
  }>("/system/transport/relay", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "修改中继配置仅允许本机操作");
    if (denied) return denied;
    const status = transport.updateRelayConfig({
      ...(req.body?.enabled !== undefined ? { enabled: req.body.enabled } : {}),
      ...(req.body?.relay_url !== undefined ? { relay_url: req.body.relay_url } : {}),
      ...(req.body?.ticket_secret !== undefined ? { ticket_secret: req.body.ticket_secret } : {}),
    });
    return reply.send(status);
  });

  app.post<{
    Body: {
      relay_url?: string | null;
      label?: string;
      ttl_sec?: number;
    };
  }>("/system/transport/pairing", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "生成设备配对链接仅允许本机操作");
    if (denied) return denied;
    const token = transport.createPairingToken({
      relayUrl: req.body?.relay_url,
      label: req.body?.label,
      ttlSec: req.body?.ttl_sec,
    });
    return reply.code(201).send(token);
  });

  app.post<{ Params: { deviceId: string } }>(
    "/system/transport/devices/:deviceId/revoke",
    async (req, reply) => {
      const denied = rejectNonLoopback(req, reply, "吊销已配对设备仅允许本机操作");
      if (denied) return denied;
      const result = transport.revokeDevice(req.params.deviceId);
      if (!result.device) {
        return ctx.sendHttpError(reply, 404, `未找到设备：${req.params.deviceId}`);
      }
      return reply.send({ ok: true, ...result });
    },
  );
}
