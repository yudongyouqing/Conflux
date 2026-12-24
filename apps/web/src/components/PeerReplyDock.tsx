import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentThread, Message, RuntimeId } from "@conflux/shared";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  GitBranch,
  PhoneOff,
  Send,
  X,
} from "lucide-react";
import { RuntimeGlyph } from "./brand-icons";

const DISMISSED_STORAGE_KEY = "conflux.peerReplyDock.dismissed.v1";

function loadDismissedIds(): Set<number> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.sessionStorage.getItem(DISMISSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((n): n is number => typeof n === "number"));
  } catch {
    return new Set();
  }
}

function saveDismissedIds(ids: Set<number>): void {
  if (typeof window === "undefined") return;
  try {
    const bounded = Array.from(ids).slice(-200);
    window.sessionStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // ignore storage quota failures
  }
}

export interface PeerReplyDockProps {
  threadId: string;
  peerCalls: Message[];
  allThreads: AgentThread[];
  canInjectDirect: boolean;
  onInjectDirect: (call: Message, partnerName: string) => Promise<void>;
  onFillComposer: (call: Message, partnerName: string) => void;
  onSelectThread: (threadId: string) => void;
  onOpenGraph?: () => void;
  onApproveCall: (callId: number) => Promise<void>;
  onHangupCall: (callId: number) => Promise<void>;
}

/**
 * Lightweight bottom-right peer collaboration dock for the active workbench.
 * Renders nothing when there are no active calls or unread replies, auto-opens
 * when a peer reply or approval gate arrives, and provides one-click injection
 * back into the current conversation without auto-burning tokens.
 */
export function PeerReplyDock({
  threadId,
  peerCalls,
  allThreads,
  canInjectDirect,
  onInjectDirect,
  onFillComposer,
  onSelectThread,
  onOpenGraph,
  onApproveCall,
  onHangupCall,
}: PeerReplyDockProps) {
  const [dismissedIds, setDismissedIds] = useState<Set<number>>(() => loadDismissedIds());
  const [expanded, setExpanded] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [expandedReplyIds, setExpandedReplyIds] = useState<Record<number, boolean>>({});

  const threadById = useMemo(
    () => new Map(allThreads.map((t) => [t.id, t])),
    [allThreads],
  );

  // Relevant calls for this thread:
  // 1) Pending approval calls involving this thread (incoming or outgoing)
  // 2) Outgoing calls initiated by this thread that have replied (awaiting user decision)
  // 3) Outgoing in-flight calls initiated by this thread
  const items = useMemo(() => {
    const relevant = peerCalls.filter((c) => {
      if (dismissedIds.has(c.id)) return false;
      const isOutgoing = c.from_session === threadId;
      const isIncoming = c.to_session === threadId;
      if (!isOutgoing && !isIncoming) return false;
      if (c.status === "awaiting_approval") return true;
      if (isOutgoing && c.status === "replied" && Boolean(c.reply?.trim())) return true;
      if (isOutgoing && (c.status === "pending" || c.status === "seen")) return true;
      return false;
    });
    const priority = (c: Message) => {
      if (c.status === "awaiting_approval") return 0;
      if (c.status === "replied") return 1;
      return 2;
    };
    return [...relevant].sort((a, b) => priority(a) - priority(b) || b.id - a.id).slice(0, 6);
  }, [peerCalls, threadId, dismissedIds]);

  // Auto-open when a brand-new reply or approval gate arrives on the active thread.
  const prevAttentionSigRef = useRef("");
  const attentionSig = items
    .filter((c) => c.status === "replied" || c.status === "awaiting_approval")
    .map((c) => `${c.id}:${c.status}`)
    .join(",");
  useEffect(() => {
    if (attentionSig && attentionSig !== prevAttentionSigRef.current) {
      setExpanded(true);
    }
    prevAttentionSigRef.current = attentionSig;
  }, [attentionSig]);

  if (items.length === 0) return null;

  const dismissCall = (callId: number) => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(callId);
      saveDismissedIds(next);
      return next;
    });
  };

  const partnerMeta = (call: Message) => {
    const isOutgoing = call.from_session === threadId;
    const partnerId = isOutgoing ? call.to_session : call.from_session;
    const partner = threadById.get(partnerId);
    const name = isOutgoing
      ? call.to_name || partner?.name || partnerId.slice(0, 8)
      : call.from_name || partner?.name || partnerId.slice(0, 8);
    const host = isOutgoing ? (call.to_host || partner?.host) : (call.from_host || partner?.host);
    const isRemote = Boolean(
      call.remote_node_id || partner?.remote_node_id || partnerId.startsWith("remote::"),
    );
    const runtime: RuntimeId = partner?.runtime ?? "claude";
    return { isOutgoing, partnerId, partner, name, host, isRemote, runtime };
  };

  const repliedCount = items.filter((c) => c.status === "replied").length;
  const approvalCount = items.filter((c) => c.status === "awaiting_approval").length;
  const primary = items[0];
  const primaryMeta = partnerMeta(primary);

  const summaryLabel =
    approvalCount > 0
      ? `${approvalCount} 条待放行来电`
      : repliedCount > 0
        ? items.length === 1
          ? `@${primaryMeta.name} 已回复`
          : `${repliedCount} 条同伴回复`
        : `@${primaryMeta.name} 处理中`;

  const dotClass =
    approvalCount > 0
      ? "bg-warning animate-pulse"
      : repliedCount > 0
        ? "bg-success"
        : "bg-info animate-pulse";

  if (!expanded) {
    return (
      <div
        data-testid="peer-reply-dock"
        className="pointer-events-none absolute right-4 bottom-3 z-20 flex justify-end"
      >
        <button
          type="button"
          data-testid="peer-reply-dock-pill"
          onClick={() => setExpanded(true)}
          className="cfx-glass-overlay pointer-events-auto inline-flex h-8 items-center gap-2 rounded-full border border-line-strong/80 px-3 text-xs font-medium text-ink shadow-raised transition-colors hover:bg-tile-hover"
        >
          <span className={`h-2 w-2 rounded-full ${dotClass}`} />
          <span className="max-w-[180px] truncate">{summaryLabel}</span>
          <ChevronUp className="h-3.5 w-3.5 text-ink-faint" />
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="peer-reply-dock"
      className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex flex-col items-end sm:inset-x-auto sm:right-4 sm:max-w-[344px]"
    >
      <div className="cfx-glass-overlay pointer-events-auto w-full max-w-[332px] overflow-hidden rounded-xl border border-line-strong/80 shadow-card">
        {/* Compact Header */}
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-ink">
            <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
            <span className="truncate">同伴协作</span>
            <span className="rounded bg-tile px-1.5 py-0.2 font-mono text-2xs font-normal text-ink-faint">
              {items.length}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {onOpenGraph && (
              <button
                type="button"
                data-testid="peer-dock-open-graph"
                onClick={onOpenGraph}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <GitBranch className="h-3 w-3" />
                <span>图谱</span>
              </button>
            )}
            <button
              type="button"
              aria-label="收起同伴协作浮层"
              data-testid="peer-dock-collapse"
              onClick={() => setExpanded(false)}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Scrollable Items */}
        <div className="max-h-[300px] divide-y divide-line overflow-y-auto overscroll-contain">
          {items.map((call) => {
            const meta = partnerMeta(call);
            const isBusy = busyId === call.id;
            const replyExpanded = Boolean(expandedReplyIds[call.id]);
            const isLongReply = (call.reply?.length ?? 0) > 180;

            return (
              <div
                key={call.id}
                data-testid={`peer-dock-item-${call.id}`}
                className="space-y-2 px-3 py-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <RuntimeGlyph runtime={meta.runtime} size={13} className="shrink-0 text-ink-muted" />
                    <span className="truncate font-semibold text-ink">@{meta.name}</span>
                    {meta.isRemote && meta.host && (
                      <span className="shrink-0 rounded bg-info-soft px-1.5 py-0.2 font-mono text-2xs text-info">
                        远程 · {meta.host}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <span
                      className={`font-mono text-2xs ${
                        call.status === "replied"
                          ? "text-success"
                          : call.status === "awaiting_approval"
                            ? "text-warning"
                            : "text-info"
                      }`}
                    >
                      {call.status === "replied"
                        ? "已回复"
                        : call.status === "awaiting_approval"
                          ? "待放行"
                          : "处理中"}
                    </span>
                    {call.status === "replied" && (
                      <button
                        type="button"
                        aria-label="忽略此条回复"
                        data-testid={`peer-dock-dismiss-${call.id}`}
                        onClick={() => dismissCall(call.id)}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="truncate text-2xs text-ink-faint" title={call.question}>
                  {meta.isOutgoing ? "问：" : "来电："}
                  {call.question}
                </div>

                {call.status === "replied" && call.reply && (
                  <div className="border-l-2 border-success/65 pl-2.5 py-0.5 text-xs leading-relaxed text-ink">
                    <div
                      className={`whitespace-pre-wrap break-words ${
                        replyExpanded ? "" : "line-clamp-4"
                      }`}
                    >
                      {call.reply}
                    </div>
                    {isLongReply && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedReplyIds((prev) => ({
                            ...prev,
                            [call.id]: !prev[call.id],
                          }))
                        }
                        className="mt-1 text-2xs font-medium text-accent hover:underline"
                      >
                        {replyExpanded ? "收起全文" : "展开全文"}
                      </button>
                    )}
                  </div>
                )}

                {/* Action Row */}
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {call.status === "replied" && (
                    <>
                      {canInjectDirect && (
                        <button
                          type="button"
                          disabled={isBusy}
                          data-testid={`peer-dock-inject-${call.id}`}
                          onClick={async () => {
                            setBusyId(call.id);
                            try {
                              await onInjectDirect(call, meta.name);
                              dismissCall(call.id);
                            } finally {
                              setBusyId(null);
                            }
                          }}
                          className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-50"
                        >
                          <Send className="h-3 w-3" />
                          <span>投入对话</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`peer-dock-fill-${call.id}`}
                        onClick={() => {
                          onFillComposer(call, meta.name);
                          dismissCall(call.id);
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded-md bg-tile px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                      >
                        <CornerDownLeft className="h-3 w-3" />
                        <span>填入输入框</span>
                      </button>
                    </>
                  )}

                  {call.status === "awaiting_approval" && (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`peer-dock-approve-${call.id}`}
                        onClick={async () => {
                          setBusyId(call.id);
                          try {
                            await onApproveCall(call.id);
                          } finally {
                            setBusyId(null);
                          }
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-50"
                      >
                        <Check className="h-3 w-3" />
                        <span>放行</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`peer-dock-hangup-${call.id}`}
                        onClick={async () => {
                          setBusyId(call.id);
                          try {
                            await onHangupCall(call.id);
                            dismissCall(call.id);
                          } finally {
                            setBusyId(null);
                          }
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded-md bg-danger-soft px-2 text-2xs font-medium text-danger transition-colors hover:bg-danger/20 disabled:opacity-50"
                      >
                        <PhoneOff className="h-3 w-3" />
                        <span>挂断</span>
                      </button>
                    </>
                  )}

                  {(call.status === "pending" || call.status === "seen") && (
                    <button
                      type="button"
                      disabled={isBusy}
                      data-testid={`peer-dock-hangup-${call.id}`}
                      onClick={async () => {
                        setBusyId(call.id);
                        try {
                          await onHangupCall(call.id);
                          dismissCall(call.id);
                        } finally {
                          setBusyId(null);
                        }
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded-md bg-tile px-2 text-2xs text-ink-muted transition-colors hover:bg-danger-soft hover:text-danger disabled:opacity-50"
                    >
                      <PhoneOff className="h-3 w-3" />
                      <span>挂断</span>
                    </button>
                  )}

                  {meta.partner && (
                    <button
                      type="button"
                      data-testid={`peer-dock-jump-${call.id}`}
                      onClick={() => onSelectThread(meta.partnerId)}
                      className="ml-auto inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                    >
                      <span>进入会话</span>
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
