import type { FastifyInstance } from "fastify";
import type {
  ToolApprovalDecision,
  ToolApprovalDecideResponse,
  ToolInvokeRequest,
  ToolInvocationStatus,
  ToolPolicyUpdateRequest,
} from "@conflux/shared";
import { getToolRegistry, type ToolInvocationFilter, type ToolRegistry } from "../../core/tools.js";
import type { ServerContext } from "../context.js";

export interface ToolRoutesOptions {
  /** Owning server's registry (falls back to the process singleton). */
  toolRegistry?: ToolRegistry | null;
}

const INVOCATION_STATUSES: ToolInvocationStatus[] = [
  "pending_approval",
  "running",
  "succeeded",
  "failed",
  "denied",
  "timed_out",
];

function resolveRegistry(opts: ToolRoutesOptions): ToolRegistry {
  const registry = opts.toolRegistry ?? getToolRegistry();
  if (!registry) {
    throw Object.assign(new Error("ToolRegistry 不可用：工具系统未初始化"), { statusCode: 503 });
  }
  return registry;
}

export function registerToolRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: ToolRoutesOptions = {},
): void {
  const registry = resolveRegistry(opts);

  // GET /tools — full inventory (policy-merged) + pending approvals.
  app.get("/tools", async () => ({
    tools: registry.listTools(),
    pending_approvals: registry.listPendingApprovals(),
    listed_at: new Date().toISOString(),
  }));

  // PATCH /tools/:name/policy — enabled / expose_to_mcp / always_trusted overrides.
  app.patch<{ Params: { name: string }; Body: ToolPolicyUpdateRequest }>(
    "/tools/:name/policy",
    async (req, reply) => {
      const name = req.params.name ?? "";
      if (!name.trim()) return ctx.sendHttpError(reply, 400, "tool name is required");
      if (!registry.getDescriptor(name)) {
        return ctx.sendHttpError(reply, 404, `TOOL_NOT_FOUND: 未注册的工具：${name}`);
      }
      const tool = registry.updateToolPolicy(name, req.body ?? ({} as ToolPolicyUpdateRequest));
      return { tool };
    },
  );

  // POST /tools/:name/invoke — run a tool from UI/API; async_approval returns
  // the pending envelope instead of blocking on the 3-tier approval wait.
  app.post<{ Params: { name: string }; Body: ToolInvokeRequest }>(
    "/tools/:name/invoke",
    async (req, reply) => {
      const name = req.params.name ?? "";
      const body = req.body ?? ({} as ToolInvokeRequest);
      if (!name.trim()) return ctx.sendHttpError(reply, 400, "tool name is required");
      const input =
        body.input === undefined || body.input === null
          ? {}
          : typeof body.input === "object" && !Array.isArray(body.input)
            ? body.input
            : null;
      if (input === null) {
        return ctx.sendHttpError(reply, 400, "input 必须是 JSON 对象");
      }
      const threadId =
        typeof body.thread_id === "string" && body.thread_id.trim() ? body.thread_id.trim() : null;
      return registry.invoke(name, input, {
        callerKind: "ui",
        threadId,
        ...(body.async_approval === true ? { approvalMode: "detach" } : {}),
      });
    },
  );

  // GET /tools/invocations — recent audit rows (optional tool_name / status / limit).
  app.get<{ Querystring: { tool_name?: string; status?: string; limit?: string } }>(
    "/tools/invocations",
    async (req, reply) => {
      const rawStatus = req.query.status?.trim();
      let status: ToolInvocationStatus | undefined;
      if (rawStatus) {
        const parsed = rawStatus as ToolInvocationStatus;
        if (!INVOCATION_STATUSES.includes(parsed)) {
          return ctx.sendHttpError(reply, 400, `status 必须是 ${INVOCATION_STATUSES.join(" / ")}`);
        }
        status = parsed;
      }
      const rawLimit = req.query.limit === undefined ? undefined : Number(req.query.limit);
      const filter: ToolInvocationFilter = {
        ...(req.query.tool_name !== undefined ? { tool_name: req.query.tool_name } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(rawLimit !== undefined && Number.isFinite(rawLimit) ? { limit: rawLimit } : {}),
      };
      const { invocations, more } = registry.listInvocations(filter);
      return { invocations, more };
    },
  );

  // GET /tools/approvals — currently pending tool approvals.
  app.get("/tools/approvals", async () => ({ approvals: registry.listPendingApprovals() }));

  // POST /tools/approvals/:id/decide — resolve one pending approval.
  app.post<{ Params: { id: string }; Body: { decision?: ToolApprovalDecision } }>(
    "/tools/approvals/:id/decide",
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        return ctx.sendHttpError(reply, 400, `invalid approval id: ${req.params.id}`);
      }
      const decision = req.body?.decision;
      if (
        decision !== "allow_once" &&
        decision !== "allow_session" &&
        decision !== "allow_always" &&
        decision !== "deny"
      ) {
        return ctx.sendHttpError(
          reply,
          400,
          "decision 必须是 allow_once / allow_session / allow_always / deny",
        );
      }
      const resolved: ToolApprovalDecideResponse = await registry.resolveToolApproval(id, decision);
      return resolved;
    },
  );
}