import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { AgentThread, UiResearchAuditResponse } from "@conflux/shared";
import { detectUiResearchIntent } from "@conflux/shared";
import { api } from "../api";
import { SmoothDisclosure } from "./SmoothDisclosure";

export interface GroundingAuditOutput {
  id: string;
  label: string;
  text: string;
}

export interface ResearchGroundingAuditProps {
  thread?: AgentThread;
  /** 触发本轮研究的完整用户提示词。 */
  prompt: string;
  /** 已完成并带正文的多 Agent 产出。 */
  outputs: GroundingAuditOutput[];
  /** 确定性测试覆写：提供时跳过真实请求。 */
  auditOverride?: UiResearchAuditResponse | null;
}

const OVERLAP_NOTICE_THRESHOLD = 0.4;

/**
 * 多 Agent 研究产出的锚定核验小结：脱锚警告 + 重合度 + 去重合并视图。
 * 仅在界面精修研究、且确有产出时出现；单份干净产出不打扰。
 */
export function ResearchGroundingAudit({
  thread,
  prompt,
  outputs,
  auditOverride,
}: ResearchGroundingAuditProps) {
  const uiTask = useMemo(() => detectUiResearchIntent(prompt), [prompt]);
  const outputIds = useMemo(() => outputs.map((o) => o.id).join("|"), [outputs]);

  const auditQuery = useQuery({
    queryKey: ["ui-research-audit", thread?.id ?? "", outputIds],
    queryFn: () =>
      api.auditUiResearch({
        thread_id: thread!.id,
        prompt,
        outputs: outputs.map((o) => ({ id: o.id, label: o.label, text: o.text })),
      }),
    enabled:
      auditOverride === undefined &&
      uiTask &&
      outputs.length > 0 &&
      Boolean(thread?.id),
    staleTime: 120_000,
    retry: false,
  });

  const data = auditOverride !== undefined ? auditOverride : auditQuery.data;
  if (!uiTask || outputs.length === 0 || !data?.audit) return null;

  const synthesis = data.audit;
  const degradedCount = synthesis.demoted.length;
  const overlapPct = Math.round(synthesis.max_overlap * 100);
  const hasOverlap = outputs.length >= 2 && synthesis.max_overlap >= OVERLAP_NOTICE_THRESHOLD;
  // 单份且干净的产出无需打扰；多份时展示合并视图，脱锚时必展示警告。
  if (degradedCount === 0 && outputs.length < 2) return null;
  if (
    degradedCount === 0 &&
    !hasOverlap &&
    synthesis.merged_items.length === 0
  ) {
    return null;
  }

  const context = data.context;
  return (
    <div
      data-testid="research-grounding-audit"
      data-degraded={degradedCount > 0 ? "true" : "false"}
      className="cfx-research-node-in relative pt-1"
    >
      <span
        className="pointer-events-none absolute -left-[15px] top-0 h-3.5 w-3 rounded-bl-lg border-b border-l border-line-strong/70"
        aria-hidden="true"
      />
      <div className="flex items-center gap-1.5">
        {degradedCount > 0 ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
        ) : (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
        )}
        <span
          data-testid="research-grounding-summary"
          className={
            degradedCount > 0
              ? "text-xs font-medium text-warning"
              : "text-xs font-medium text-ink-muted"
          }
        >
          {degradedCount > 0
            ? `${degradedCount} 份产出未绑定仓库真实代码`
            : "产出已对照仓库代码核验"}
          {hasOverlap ? ` · 产出重复约 ${overlapPct}%` : ""}
        </span>
      </div>

      <SmoothDisclosure
        testId="research-grounding-details"
        summaryTestId="research-grounding-details-toggle"
        summaryClassName="py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
        summary={
          <span>
            去重合并 · {synthesis.merged_items.length} 条独立结论
            {synthesis.duplicates_collapsed > 0
              ? ` · 已折叠 ${synthesis.duplicates_collapsed} 条重复`
              : ""}
          </span>
        }
      >
        <div className="ml-[6.5px] space-y-1.5 border-l border-line pl-3 pb-1 text-2xs leading-relaxed">
          {synthesis.merged_items.length > 0 && (
            <ol data-testid="research-grounding-merged" className="space-y-1">
              {synthesis.merged_items.map((item, idx) => (
                <li key={idx} className="flex items-start gap-1.5">
                  <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-md bg-accent-soft font-mono text-2xs font-semibold tabular-nums text-ink">
                    {idx + 1}
                  </span>
                  <span className="min-w-0 flex-1 text-ink-muted">{item}</span>
                </li>
              ))}
            </ol>
          )}

          {synthesis.per_output.length > 0 && (
            <div data-testid="research-grounding-per-output" className="space-y-1">
              {synthesis.per_output.map((o) => (
                <div key={o.id} className="flex items-start gap-1.5">
                  {o.verdict.verdict === "degraded" ? (
                    <AlertTriangle
                      className="mt-0.5 h-3 w-3 shrink-0 text-warning"
                      aria-hidden="true"
                    />
                  ) : (
                    <CheckCircle2
                      className="mt-0.5 h-3 w-3 shrink-0 text-success"
                      aria-hidden="true"
                    />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="font-medium text-ink">{o.label}</span>
                    <span className="text-ink-faint">
                      {" "}
                      · {o.unique_items} 条独立结论
                      {o.verdict.reasons.length > 0 ? ` · ${o.verdict.reasons.join("；")}` : ""}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          )}

          {context?.injected && (
            <p data-testid="research-grounding-context" className="text-ink-faint">
              派发时已附带仓库上下文：样式变量 {context.token_count} 项 · 界面约束{" "}
              {context.rule_count} 段 · 组件 {context.component_count} 个。
            </p>
          )}
        </div>
      </SmoothDisclosure>
    </div>
  );
}
