import type { FastifyInstance } from "fastify";
import type { ConnectPairedPeerRequest, TransportPathProbeTarget } from "@conflux/shared";
import { getFederationAggregator } from "../../core/federation/registry.js";
import { getFederationSettings } from "../../core/federation/types.js";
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

  app.post<{ Body?: { targets?: TransportPathProbeTarget[] } }>(
    "/system/transport/paths/probe",
    async (req, reply) => {
      const denied = rejectNonLoopback(req, reply, "触发传输路径探测仅允许本机操作");
      if (denied) return denied;
      const fedSettings = getFederationSettings(ctx.db);
      let targets: TransportPathProbeTarget[] = Array.isArray(req.body?.targets)
        ? req.body!.targets
        : [];
      if (targets.length === 0) {
        const fedNodes = getFederationAggregator(ctx.db)?.listDiscoveredNodes() ?? [];
        const byId = new Map<string, TransportPathProbeTarget>();
        for (const node of fedNodes) {
          byId.set(node.node_id, {
            peer_id: node.node_id,
            peer_label: node.node_id,
            direct_endpoints: [node.base_url],
          });
        }
        for (const manual of fedSettings.manual_peers) {
          const clean = manual.trim();
          if (!clean) continue;
          const exists = [...byId.values()].some((t) => t.direct_endpoints?.includes(clean));
          if (!exists) {
            byId.set(clean, {
              peer_id: clean,
              peer_label: clean,
              direct_endpoints: [clean],
            });
          }
        }
        targets = [...byId.values()];
      }
      const probed = await transport.probePeerPaths(targets, {
        federationSecret: fedSettings.federation_secret || undefined,
      });
      return reply.send({ paths: probed.length > 0 ? probed : transport.getStatus().paths });
    },
  );

  app.post<{ Body: ConnectPairedPeerRequest }>(
    "/system/transport/peers/connect",
    async (req, reply) => {
      const denied = rejectNonLoopback(req, reply, "通过配对链接接入远程主机仅允许本机操作");
      if (denied) return denied;
      const result = await transport.connectPairedPeer({
        pairingUrl: req.body?.pairing_url ?? "",
        label: req.body?.label,
        directEndpoints: Array.isArray(req.body?.direct_endpoints)
          ? req.body.direct_endpoints
          : undefined,
        ticketSecret: req.body?.ticket_secret,
        enableP2pUpgrade: req.body?.enable_p2p,
      });
      return reply.code(201).send({ ok: true, ...result });
    },
  );
}
