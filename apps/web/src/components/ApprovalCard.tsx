import { useCallback, useEffect, useState } from "react";
import type { ApprovalDecision, ThreadApproval } from "@conflux/shared";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ExternalLink,
  Lock,
  MessageSquare,
  ShieldAlert,
  X,
} from "lucide-react";
import { RuntimeGlyph } from "./brand-icons";

interface NativeOption {
  optionId: string;
  name: string;
  kind?: string;
}

interface UserInputQuestion {
  id: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  isOther?: boolean;
  isSecret?: boolean;
  options?: Array<{ label: string; description?: string }>;
}

export interface ResolveApprovalParams {
  threadId: string;
  approvalId: number;
  decision: ApprovalDecision;
  option_id?: string;
  answers?: Record<string, string | string[]>;
}

interface ApprovalCardProps {
  approval: ThreadApproval;
  onResolve: (params: ResolveApprovalParams) => Promise<unknown> | void;
  onJumpToThread?: (threadId: string) => void;
  compact?: boolean;
  variant?: "banner" | "dock" | "row";
  enableShortcuts?: boolean;
}

function parseOptions(payload: Record<string, unknown>): NativeOption[] {
  const raw = payload.options;
  if (!Array.isArray(raw)) return [];
  const out: NativeOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const optionId =
      typeof rec.optionId === "string"
        ? rec.optionId
        : typeof rec.id === "string"
          ? rec.id
          : "";
    const name =
      typeof rec.name === "string"
        ? rec.name
        : typeof rec.label === "string"
          ? rec.label
          : optionId;
    if (optionId) {
      out.push({
        optionId,
        name,
        kind: typeof rec.kind === "string" ? rec.kind : undefined,
      });
    }
  }
  return out;
}

function parseQuestions(payload: Record<string, unknown>): UserInputQuestion[] {
  const raw = payload.questions;
  if (!Array.isArray(raw)) return [];
  const out: UserInputQuestion[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : `q_${i}`;
    const question =
      typeof rec.question === "string"
        ? rec.question
        : typeof rec.prompt === "string"
          ? rec.prompt
          : "";
    if (!question) continue;
    const opts = Array.isArray(rec.options)
      ? rec.options
          .map((o) => {
            if (typeof o === "string") return { label: o };
            if (!o || typeof o !== "object") return null;
            const oRec = o as Record<string, unknown>;
            const label =
              typeof oRec.label === "string"
                ? oRec.label
                : typeof oRec.value === "string"
                  ? oRec.value
                  : "";
            if (!label) return null;
            return {
              label,
              description: typeof oRec.description === "string" ? oRec.description : undefined,
            };
          })
          .filter((v): v is { label: string; description?: string } => v !== null)
      : undefined;
    out.push({
      id,
      header: typeof rec.header === "string" ? rec.header : undefined,
      question,
      multiSelect: rec.multiSelect === true || rec.is_multi_select === true,
      isOther: rec.isOther === true,
      isSecret: rec.isSecret === true,
      options: opts && opts.length > 0 ? opts : undefined,
    });
  }
  return out;
}

function summarizePayload(approval: ThreadApproval): { title: string; detail: string | null } {
  const p = approval.payload;
  const toolName =
    typeof p.toolName === "string"
      ? p.toolName
      : typeof p.title === "string"
        ? p.title
        : typeof p.kind === "string"
          ? p.kind
          : approval.kind;

  const command =
    typeof p.command === "string"
      ? p.command
      : Array.isArray(p.command)
        ? p.command.join(" ")
        : typeof p.cmd === "string"
          ? p.cmd
          : null;

  const reason =
    typeof p.reason === "string"
      ? p.reason
      : typeof p.description === "string"
        ? p.description
        : null;
  const path =
    typeof p.path === "string" ? p.path : typeof p.filePath === "string" ? p.filePath : null;

  const detail = command ?? path ?? reason ?? null;
  return { title: toolName, detail };
}

export function ApprovalCard({
  approval,
  onResolve,
  onJumpToThread,
  compact = false,
  variant = "banner",
  enableShortcuts = false,
}: ApprovalCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string[]>>({});
  const [customText, setCustomText] = useState<Record<string, string>>({});
  const [activeQuestionIdx, setActiveQuestionIdx] = useState(0);
  const [freeInput, setFreeInput] = useState("");

  const options = parseOptions(approval.payload);
  const questions = parseQuestions(approval.payload);
  const { title, detail } = summarizePayload(approval);

  const handleAction = useCallback(
    async (
      decision: ApprovalDecision,
      extra?: { option_id?: string; answers?: Record<string, string | string[]> },
    ) => {
      setSubmitting(true);
      setError(null);
      try {
        await onResolve({
          threadId: approval.thread_id,
          approvalId: approval.id,
          decision,
          ...extra,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [approval.id, approval.thread_id, onResolve],
  );

  const toggleQuestionOption = useCallback((q: UserInputQuestion, label: string) => {
    setSelectedOptions((prev) => {
      const current = prev[q.id] ?? [];
      if (q.multiSelect) {
        const exists = current.includes(label);
        return {
          ...prev,
          [q.id]: exists ? current.filter((v) => v !== label) : [...current, label],
        };
      }
      return { ...prev, [q.id]: [label] };
    });
    if (!q.multiSelect) {
      setCustomText((prev) => ({ ...prev, [q.id]: label }));
    }
  }, []);

  const handleSubmitUserInput = useCallback(async () => {
    const payloadAnswers: Record<string, string | string[]> = {};
    if (questions.length > 0) {
      for (const q of questions) {
        const picked = selectedOptions[q.id] ?? [];
        const typed = (customText[q.id] ?? "").trim();
        if (q.multiSelect) {
          const merged = [...picked];
          if (typed && !merged.includes(typed)) merged.push(typed);
          payloadAnswers[q.id] = merged;
        } else {
          payloadAnswers[q.id] = typed || picked[0] || "";
        }
      }
    } else {
      payloadAnswers.response = freeInput;
    }
    await handleAction("accept", { answers: payloadAnswers });
  }, [customText, freeInput, handleAction, questions, selectedOptions]);

  useEffect(() => {
    if (
      !enableShortcuts ||
      approval.state !== "pending" ||
      approval.kind !== "userInput" ||
      submitting ||
      questions.length === 0
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() ?? "";
      const inEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        e.preventDefault();
        void handleAction("cancel");
        return;
      }
      if (inEditable) return;

      if (e.key >= "1" && e.key <= "9") {
        const q = questions[Math.min(activeQuestionIdx, questions.length - 1)];
        const opt = q?.options?.[Number(e.key) - 1];
        if (q && opt) {
          e.preventDefault();
          toggleQuestionOption(q, opt.label);
        }
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void handleSubmitUserInput();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeQuestionIdx,
    approval.kind,
    approval.state,
    enableShortcuts,
    handleAction,
    handleSubmitUserInput,
    questions,
    submitting,
    toggleQuestionOption,
  ]);

  if (approval.state === "auto_approved") {
    return (
      <div
        data-testid={`approval-auto-${approval.id}`}
        className="inline-flex items-center gap-1.5 rounded-md bg-info-soft/70 px-2.5 py-1 text-2xs text-info"
      >
        <CheckCircle2 className="h-3 w-3 shrink-0" />
        <span className="font-medium">自动批准</span>
        <span className="truncate font-mono text-ink-muted">{detail ?? title}</span>
      </div>
    );
  }

  if (approval.state !== "pending") {
    return (
      <div className="inline-flex items-center gap-1.5 rounded-md bg-tile px-2.5 py-1 text-2xs text-ink-muted">
        <Check className="h-3 w-3 shrink-0" />
        <span>
          审批 #{approval.id} 已处理（{approval.decision ?? approval.state}）
        </span>
      </div>
    );
  }

  if (variant === "row" && approval.kind !== "userInput") {
    const commandText = detail ?? title;
    const showToolTag = Boolean(detail && title && title !== detail);
    return (
      <div
        data-testid={`approval-card-${approval.id}`}
        data-variant="row"
        className="cfx-glass rounded-xl border border-warning/40 bg-warning-soft/20 px-3 py-2"
      >
        <div className="flex items-center gap-2.5">
          <div
            className="flex min-w-0 flex-1 items-center gap-2"
            title={detail ? `${title}: ${detail}` : title}
          >
            <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-warning" />
            {showToolTag && (
              <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.5 font-mono text-2xs font-semibold text-warning">
                {title}
              </span>
            )}
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink">
              {commandText}
            </span>
          </div>

          {onJumpToThread && (
            <button
              type="button"
              title="前往工作台"
              onClick={() => onJumpToThread(approval.thread_id)}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          )}

          <div className="flex shrink-0 items-center gap-1.5">
            {options.length > 0 ? (
              options.map((opt) => {
                const isReject =
                  opt.kind?.toLowerCase().includes("reject") ||
                  opt.optionId.toLowerCase().includes("reject");
                return (
                  <button
                    key={opt.optionId}
                    type="button"
                    disabled={submitting}
                    data-testid={`approval-option-${opt.optionId}`}
                    onClick={() =>
                      void handleAction(isReject ? "decline" : "accept", { option_id: opt.optionId })
                    }
                    className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-2xs font-medium transition-colors disabled:opacity-50 ${
                      isReject
                        ? "border border-line-strong bg-surface text-danger hover:bg-danger-soft"
                        : "bg-accent font-semibold text-on-accent hover:bg-accent-deep"
                    }`}
                  >
                    {opt.name}
                  </button>
                );
              })
            ) : (
              <>
                <button
                  type="button"
                  disabled={submitting}
                  data-testid={`approval-decline-${approval.id}`}
                  onClick={() => void handleAction("decline")}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 text-2xs font-medium text-ink-muted transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger disabled:opacity-50"
                >
                  <X className="h-3 w-3" />
                  拒绝
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  data-testid={`approval-accept-${approval.id}`}
                  onClick={() => void handleAction("accept")}
                  className="cfx-tactile-primary inline-flex h-7 items-center gap-1 rounded-lg bg-accent px-2.5 text-2xs font-semibold text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-50"
                >
                  <Check className="h-3 w-3" />
                  允许
                </button>
              </>
            )}
          </div>
        </div>
        {error && (
          <div className="mt-1.5 flex items-center gap-1.5 text-2xs text-danger">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
        )}
      </div>
    );
  }

  const cardSurfaceCls =
    variant === "dock"
      ? "cfx-glass rounded-xl border border-accent/45 p-3.5 overscroll-contain"
      : `rounded-lg border border-warning/35 bg-warning-soft/40 ${compact ? "p-2.5" : "p-3"}`;

  return (
    <div data-testid={`approval-card-${approval.id}`} className={cardSurfaceCls}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {approval.kind === "userInput" ? (
            <MessageSquare
              className={`h-3.5 w-3.5 shrink-0 ${variant === "dock" ? "text-accent" : "text-warning"}`}
            />
          ) : (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" />
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-ink">
              {approval.kind === "userInput" ? "需要你的选择 / 输入" : "等待审批"}
            </span>
            {approval.thread_name && (
              <span className="inline-flex items-center gap-1 rounded bg-surface px-1.5 py-0.5 text-2xs text-ink-muted">
                {approval.runtime && <RuntimeGlyph runtime={approval.runtime} size={11} />}
                {approval.thread_name}
              </span>
            )}
            <span className="font-mono text-2xs text-ink-faint">{title}</span>
            {enableShortcuts && approval.kind === "userInput" && questions.length > 0 && (
              <span className="rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                1-9 快选 · Enter 提交 · Esc 取消
              </span>
            )}
          </div>
        </div>
        {onJumpToThread && (
          <button
            type="button"
            onClick={() => onJumpToThread(approval.thread_id)}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-accent hover:bg-accent-soft transition-colors"
          >
            前往工作台
            <ExternalLink className="h-3 w-3" />
          </button>
        )}
      </div>

      {detail && (
        <pre className="mt-2 max-h-24 overflow-auto overscroll-contain rounded-md bg-surface/90 px-2.5 py-1.5 font-mono text-2xs text-ink whitespace-pre-wrap break-all">
          {detail}
        </pre>
      )}

      {approval.kind === "userInput" ? (
        <div className="mt-2.5 space-y-3">
          {questions.length > 0 ? (
            questions.map((q, qIdx) => {
              const picked = selectedOptions[q.id] ?? [];
              return (
                <div
                  key={q.id}
                  onClick={() => setActiveQuestionIdx(qIdx)}
                  className="space-y-1.5"
                >
                  <label className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-ink">
                    {questions.length > 1 && (
                      <span className="rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                        {qIdx + 1}/{questions.length}
                      </span>
                    )}
                    <span>
                      {q.header ? `${q.header}: ` : ""}
                      {q.question}
                    </span>
                    {q.multiSelect && (
                      <span className="rounded bg-info-soft px-1.5 py-0.2 text-2xs text-info">
                        可多选
                      </span>
                    )}
                    {q.isSecret && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-warning-soft px-1.5 py-0.2 text-2xs text-warning">
                        <Lock className="h-2.5 w-2.5" />
                        保密输入
                      </span>
                    )}
                  </label>
                  {q.options && q.options.length > 0 && (
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      {q.options.map((opt, optIdx) => {
                        const active = picked.includes(opt.label);
                        return (
                          <button
                            key={opt.label}
                            type="button"
                            data-testid={`choice-option-${q.id}-${optIdx}`}
                            aria-pressed={active}
                            onClick={() => toggleQuestionOption(q, opt.label)}
                            className={`flex flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                              active
                                ? "cfx-tactile border-accent bg-accent-soft text-ink"
                                : "border-line bg-surface text-ink-muted hover:border-line-strong hover:bg-tile-hover hover:text-ink"
                            }`}
                          >
                            <div className="flex w-full items-center gap-1.5 text-xs font-medium">
                              <span
                                className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-2xs ${
                                  active
                                    ? "bg-accent text-on-accent"
                                    : "bg-elev text-ink-faint"
                                }`}
                              >
                                {active && q.multiSelect ? (
                                  <Check className="h-2.5 w-2.5" />
                                ) : (
                                  optIdx + 1
                                )}
                              </span>
                              <span className="truncate">{opt.label}</span>
                            </div>
                            {opt.description && (
                              <span className="pl-5.5 text-2xs leading-snug text-ink-faint">
                                {opt.description}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <input
                    type={q.isSecret ? "password" : "text"}
                    data-testid={`choice-input-${q.id}`}
                    value={customText[q.id] ?? ""}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomText((prev) => ({ ...prev, [q.id]: val }));
                      if (!q.multiSelect) {
                        setSelectedOptions((prev) => ({
                          ...prev,
                          [q.id]: val ? [val] : [],
                        }));
                      }
                    }}
                    placeholder={
                      q.isSecret
                        ? "输入保密内容（不会明文落盘）…"
                        : q.isOther || (q.options && q.options.length > 0)
                          ? "其他 / 自定义补充说明…"
                          : "输入回答..."
                    }
                    className="w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:border-accent"
                  />
                </div>
              );
            })
          ) : (
            <input
              type="text"
              value={freeInput}
              onChange={(e) => setFreeInput(e.target.value)}
              placeholder="输入回复给 Agent..."
              className="w-full rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-ink focus:border-accent"
            />
          )}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid={`choice-submit-${approval.id}`}
              disabled={submitting}
              onClick={() => void handleSubmitUserInput()}
              className="cfx-tactile-primary inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1 text-xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-50"
            >
              <Check className="h-3 w-3" />
              提交回答
            </button>
            <button
              type="button"
              data-testid={`choice-cancel-${approval.id}`}
              disabled={submitting}
              onClick={() => void handleAction("cancel")}
              className="rounded-md px-2 py-1 text-xs text-ink-muted hover:bg-tile-hover"
            >
              取消
            </button>
          </div>
        </div>
      ) : options.length > 0 ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {options.map((opt) => {
            const isReject =
              opt.kind?.toLowerCase().includes("reject") ||
              opt.optionId.toLowerCase().includes("reject");
            return (
              <button
                key={opt.optionId}
                type="button"
                disabled={submitting}
                data-testid={`approval-option-${opt.optionId}`}
                onClick={() =>
                  void handleAction(isReject ? "decline" : "accept", { option_id: opt.optionId })
                }
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                  isReject
                    ? "cfx-tactile bg-surface text-danger hover:bg-danger-soft"
                    : "cfx-tactile-primary bg-accent text-on-accent hover:bg-accent-deep"
                }`}
              >
                {isReject ? <X className="h-3 w-3" /> : <Check className="h-3 w-3" />}
                {opt.name}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={submitting}
            data-testid={`approval-accept-${approval.id}`}
            onClick={() => void handleAction("accept")}
            className="cfx-tactile-primary inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-50"
          >
            <Check className="h-3 w-3" />
            允许执行
          </button>
          <button
            type="button"
            disabled={submitting}
            data-testid={`approval-decline-${approval.id}`}
            onClick={() => void handleAction("decline")}
            className="cfx-tactile inline-flex items-center gap-1 rounded-md bg-surface px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger-soft disabled:opacity-50"
          >
            <X className="h-3 w-3" />
            拒绝
          </button>
        </div>
      )}

      {error && (
        <div className="mt-2 flex items-center gap-1.5 text-2xs text-danger">
          <AlertTriangle className="h-3 w-3 shrink-0" />
          <span>{error}</span>
        </div>
      )}
    </div>
  );
}
