import type { FastifyInstance } from "fastify";
import type {
  ResearchOutputInput,
  UiResearchAuditRequest,
  UiResearchAuditResponse,
} from "@conflux/shared";
import { detectUiResearchIntent, synthesizeResearchOutputs } from "@conflux/shared";
import { buildUiRepoFacts, buildUiResearchContext } from "../../core/ui-research-context.js";
import { getThread } from "../../core/threads/store.js";
import { type ServerContext } from "../context.js";

const MAX_AUDIT_OUTPUTS = 12;
const MAX_AUDIT_TEXT_CHARS = 64_000;

function emptyAuditResponse(workdir: string): UiResearchAuditResponse {
  return {
    ui_task: false,
    workdir,
    context: null,
    audit: {
      merged_items: [],
      duplicates_collapsed: 0,
      per_output: [],
      demoted: [],
      overlap_pairs: [],
      max_overlap: 0,
    },
  };
}

/**
 * UI 研究产出锚定审计：给定会话（取其工作目录）与多份研究产出，返回
 * 仓库上下文预览、逐份脱锚判定、两两重合度与去重合并视图。
 * 供 Web 端并行研究卡片消费，与派发时的自动注入共用同一构建器。
 */
export function registerUiResearchRoutes(app: FastifyInstance, ctx: ServerContext): void {
  const { db, sendHttpError } = ctx;

  app.post<{ Body: UiResearchAuditRequest }>("/ui-research/audit", async (req, reply) => {
    const body = (req.body ?? {}) as Partial<UiResearchAuditRequest>;
    const threadId = typeof body.thread_id === "string" ? body.thread_id.trim() : "";
    if (!threadId) return sendHttpError(reply, 400, "thread_id is required");
    const thread = getThread(db, threadId);
    if (!thread) return sendHttpError(reply, 404, `thread not found: ${threadId}`);

    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!detectUiResearchIntent(prompt)) {
      return reply.send(emptyAuditResponse(thread.workdir));
    }

    const rawOutputs = Array.isArray(body.outputs) ? body.outputs : [];
    const outputs: ResearchOutputInput[] = rawOutputs
      .filter(
        (o): o is ResearchOutputInput =>
          Boolean(o) &&
          typeof (o as ResearchOutputInput).id === "string" &&
          typeof (o as ResearchOutputInput).text === "string",
      )
      .slice(0, MAX_AUDIT_OUTPUTS)
      .map((o) => ({
        id: o.id,
        label: typeof o.label === "string" && o.label.trim() ? o.label : o.id,
        text: o.text.slice(0, MAX_AUDIT_TEXT_CHARS),
      }));

    const bundle = buildUiResearchContext(thread.workdir, prompt);
    const facts = bundle?.facts ?? buildUiRepoFacts(thread.workdir);
    const res: UiResearchAuditResponse = {
      ui_task: true,
      workdir: thread.workdir,
      context: bundle?.meta ?? null,
      audit: synthesizeResearchOutputs(outputs, facts),
    };
    return reply.send(res);
  });
}
