import { useState, type RefObject } from "react";
import type { AgentThread, PrDetailInfo, PrSummary } from "@conflux/shared";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { AnchoredPopover } from "./AnchoredPopover";
import { InlineConfirmActions } from "./InlineConfirmActions";
import { PullRequestPicker, type usePulls } from "./PullRequestPicker";

export interface GitPrPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  thread: AgentThread;
  branchName?: string | null;
  agentShortName: string;
  pr: PrDetailInfo | null;
  prMessage?: string | null;
  browsingPr: boolean;
  pickedPending: boolean;
  selectedPrSummary?: PrSummary;
  picker: ReturnType<typeof usePulls>;
  gitBusy: boolean;
  onRefetchPr: () => void;
  onCreatePr: (opts: { title?: string; draft: boolean }) => Promise<boolean>;
  onMergePr: () => Promise<void>;
  onMergeWorktree: () => Promise<void>;
  onCleanupWorktree: () => Promise<void>;
  onCheckoutPr?: (dir: string, number: number) => void;
  onOpenThread?: (id: string) => void;
  onSendPromptToAgent: (promptText: string) => Promise<void> | void;
}

export function GitPrPopover({
  open,
  onClose,
  anchorRef,
  thread,
  branchName,
  agentShortName,
  pr,
  prMessage,
  browsingPr,
  pickedPending,
  selectedPrSummary,
  picker,
  gitBusy,
  onRefetchPr,
  onCreatePr,
  onMergePr,
  onMergeWorktree,
  onCleanupWorktree,
  onCheckoutPr,
  onOpenThread,
  onSendPromptToAgent,
}: GitPrPopoverProps) {
  const [showCreatePrForm, setShowCreatePrForm] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prDraft, setPrDraft] = useState(false);
  const [ciChecksExpanded, setCiChecksExpanded] = useState(false);
  // Two-step confirm guards for the destructive merge/cleanup actions.
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [confirmCleanup, setConfirmCleanup] = useState(false);

  const prFailedChecks = pr ? pr.checks.filter((c) => c.status === "fail").length : 0;
  const prPendingChecks = pr ? pr.checks.filter((c) => c.status === "pending").length : 0;

  const checkoutAction =
    selectedPrSummary &&
    (selectedPrSummary.workspaceId ? (
      <button
        type="button"
        onClick={() => onOpenThread?.(selectedPrSummary.workspaceId!)}
        className="inline-flex h-7 items-center rounded-md border border-line-strong bg-surface px-2.5 text-2xs text-ink hover:bg-tile-hover"
      >
        打开工作区
      </button>
    ) : (
      onCheckoutPr && (
        <button
          type="button"
          onClick={() =>
            onCheckoutPr(picker.result.data?.directory ?? thread.workdir, selectedPrSummary.number)
          }
          className="inline-flex h-7 items-center rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
        >
          检出到 Worktree
        </button>
      )
    ));

  const submitCreate = async () => {
    const ok = await onCreatePr({ title: prTitle.trim() || undefined, draft: prDraft });
    if (ok) {
      setShowCreatePrForm(false);
      setPrTitle("");
    }
  };

  return (
    <AnchoredPopover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      ariaLabel="Pull Request 详情与操作"
      testId="workspace-pr-card"
      placement="bottom"
      align="right"
      width={420}
    >
      <div className="max-h-[70vh] space-y-3 overflow-y-auto overscroll-contain p-3.5 text-xs">
        {browsingPr && !pr ? (
          <div className="space-y-2 text-ink-muted">
            <div className="font-medium text-ink">
              #{selectedPrSummary?.number} {selectedPrSummary?.title}
            </div>
            <div className="text-2xs">
              {pickedPending ? "正在读取 PR…" : prMessage || "读取详情失败"}
            </div>
            {checkoutAction}
          </div>
        ) : pr ? (
          <>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded bg-success-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-success">
                    <GitPullRequest className="h-3 w-3" />
                    #{pr.number} · {pr.state}
                  </span>
                  <span className="font-mono text-2xs text-ink-faint">
                    {pr.head_branch} → {pr.base_branch}
                  </span>
                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="pr-external-link"
                    className="inline-flex items-center gap-0.5 text-2xs text-ink-muted hover:text-ink"
                  >
                    <ExternalLink className="h-3 w-3" /> GitHub
                  </a>
                </div>
                <div className="mt-1.5 text-xs font-semibold text-ink">{pr.title}</div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  title="刷新 PR"
                  onClick={onRefetchPr}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-surface text-ink-muted hover:bg-tile-hover hover:text-ink"
                >
                  <RefreshCw className="h-3 w-3" />
                </button>
                {!browsingPr &&
                  (confirmMerge ? (
                    <InlineConfirmActions
                      prefix="merge-pr"
                      busy={gitBusy}
                      icon={<GitMerge className="h-3 w-3" />}
                      confirmLabel="确认合并"
                      onConfirm={() => {
                        setConfirmMerge(false);
                        void onMergePr();
                      }}
                      onCancel={() => setConfirmMerge(false)}
                      cancelCls="inline-flex h-7 items-center rounded-md border border-line bg-surface px-2.5 text-2xs text-ink-muted hover:bg-tile-hover"
                      confirmCls="inline-flex h-7 items-center gap-1 rounded-md bg-danger px-2.5 text-2xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                    />
                  ) : (
                    <button
                      type="button"
                      disabled={gitBusy}
                      data-testid="merge-pr-btn"
                      onClick={() => setConfirmMerge(true)}
                      className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                    >
                      <GitMerge className="h-3 w-3" />
                      <span>合并 PR</span>
                    </button>
                  ))}
              </div>
            </div>

            {confirmMerge && !browsingPr && (
              <div data-testid="merge-pr-confirm-hint" className="text-2xs text-ink-faint">
                将合并 #{pr.number}（{pr.head_branch} → {pr.base_branch}）
                {thread.worktree_path ? "，并删除分支与清理 Worktree" : ""}
              </div>
            )}

            {checkoutAction && <div>{checkoutAction}</div>}

            {pr.checks.length > 0 && (() => {
              const passedCount = pr.checks.filter((c) => c.status === "pass").length;
              return (
                <div className="rounded-lg border border-line bg-surface/70">
                  <button
                    type="button"
                    data-testid="pr-ci-checks-toggle"
                    aria-expanded={ciChecksExpanded}
                    onClick={() => setCiChecksExpanded((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-2xs transition-colors hover:bg-tile-hover"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                      {ciChecksExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5 text-ink-faint" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-ink-faint" />
                      )}
                      <span>CI Checks</span>
                      <span className="font-normal tabular-nums text-ink-faint">
                        ({passedCount}/{pr.checks.length})
                      </span>
                    </span>
                    <span className="tabular-nums">
                      {prFailedChecks > 0 ? (
                        <span className="font-medium text-danger">{prFailedChecks} 失败</span>
                      ) : prPendingChecks > 0 ? (
                        <span className="font-medium text-warning">{prPendingChecks} 进行中</span>
                      ) : (
                        <span className="font-medium text-success">全部通过</span>
                      )}
                    </span>
                  </button>
                  {ciChecksExpanded && (
                    <div className="space-y-1 border-t border-line p-2" data-testid="pr-ci-checks-list">
                      {pr.checks.map((c, idx) => (
                        <div
                          key={`${c.name}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-md bg-elev/60 px-2 py-1 text-2xs"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={
                                c.status === "pass"
                                  ? "font-bold text-success"
                                  : c.status === "fail"
                                    ? "font-bold text-danger"
                                    : "font-bold text-warning"
                              }
                            >
                              {c.status === "pass" ? "✓" : c.status === "fail" ? "✗" : "○"}
                            </span>
                            <span className="truncate font-mono text-ink">{c.name}</span>
                          </span>
                          {c.status === "fail" && (
                            <button
                              type="button"
                              data-testid={`fix-check-btn-${idx}`}
                              onClick={() => {
                                onClose();
                                void onSendPromptToAgent(
                                  `请排查并修复 PR #${pr.number} 失败的 CI Check「${c.name}」${
                                    c.description ? `：${c.description}` : ""
                                  }`,
                                );
                              }}
                              className="h-5 shrink-0 rounded border border-line-strong bg-surface px-2 text-2xs text-ink hover:bg-tile-hover"
                            >
                              交给 Agent 修
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {pr.comments.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-2xs font-medium text-ink-faint">
                  Review 评论 ({pr.comments.length})
                </div>
                {pr.comments.map((cm) => (
                  <div
                    key={cm.id}
                    className="space-y-1.5 rounded-lg border border-line bg-surface p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-2xs text-ink-muted">
                        <strong className="text-ink">{cm.author}</strong>
                        {cm.path ? ` · ${cm.path}${cm.line ? `:${cm.line}` : ""}` : ""}
                      </span>
                      <button
                        type="button"
                        data-testid={`send-review-fix-${cm.id}`}
                        onClick={() => {
                          onClose();
                          void onSendPromptToAgent(
                            `请处理 PR #${pr.number} Review 评论${
                              cm.path ? ` (${cm.path}${cm.line ? `:${cm.line}` : ""})` : ""
                            }：\n${cm.body}`,
                          );
                        }}
                        className="inline-flex h-6 shrink-0 items-center rounded-md bg-accent px-2 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                      >
                        发给 {agentShortName} 修复
                      </button>
                    </div>
                    <div className="whitespace-pre-wrap leading-relaxed text-ink">{cm.body}</div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-ink">Pull Request</div>
                <div className="truncate text-2xs text-ink-faint">
                  {prMessage || `当前分支 ${branchName || "—"} 尚未关联 PR`}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {thread.worktree_path && (
                  <>
                    <button
                      type="button"
                      disabled={gitBusy}
                      data-testid="merge-worktree-btn"
                      onClick={() => void onMergeWorktree()}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong bg-surface px-2 text-2xs text-ink hover:bg-tile-hover"
                    >
                      <GitMerge className="h-3 w-3" />
                      <span>合并回 {thread.base_branch || "main"}</span>
                    </button>
                    {confirmCleanup ? (
                      <InlineConfirmActions
                        prefix="cleanup-worktree"
                        busy={gitBusy}
                        icon={<Trash2 className="h-3 w-3" />}
                        confirmLabel="确认清理"
                        onConfirm={() => {
                          setConfirmCleanup(false);
                          void onCleanupWorktree();
                        }}
                        onCancel={() => setConfirmCleanup(false)}
                        cancelCls="inline-flex h-7 items-center rounded-md border border-line bg-surface px-2 text-2xs text-ink-muted hover:bg-tile-hover"
                        confirmCls="inline-flex h-7 items-center gap-1 rounded-md bg-danger px-2 text-2xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                      />
                    ) : (
                      <button
                        type="button"
                        disabled={gitBusy}
                        title="清理 Worktree"
                        data-testid="cleanup-worktree-btn"
                        onClick={() => setConfirmCleanup(true)}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line-strong bg-surface text-ink-muted hover:text-danger"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  data-testid="toggle-create-pr-btn"
                  onClick={() => setShowCreatePrForm((v) => !v)}
                  className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                >
                  <GitPullRequest className="h-3 w-3" />
                  <span>创建 PR</span>
                </button>
              </div>
            </div>

            {showCreatePrForm && (
              <div className="space-y-2 rounded-lg border border-line bg-surface p-2.5">
                <input
                  type="text"
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder="PR 标题（留空按最新 commit 自动填充）"
                  className="h-7 w-full rounded border border-line bg-elev px-2 text-2xs text-ink focus:border-ink-muted focus:outline-none"
                />
                <div className="flex items-center justify-between">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-2xs text-ink-muted">
                    <input
                      type="checkbox"
                      checked={prDraft}
                      onChange={(e) => setPrDraft(e.target.checked)}
                    />
                    <span>Draft PR</span>
                  </label>
                  <button
                    type="button"
                    disabled={gitBusy}
                    data-testid="submit-create-pr-btn"
                    onClick={() => void submitCreate()}
                    className="h-7 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                  >
                    确认创建 PR
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="border-t border-line/60 pt-2.5">
          <PullRequestPicker
            model={picker}
            currentUrl={selectedPrSummary?.url ?? pr?.url}
            action={checkoutAction}
          />
        </div>
      </div>
    </AnchoredPopover>
  );
}
