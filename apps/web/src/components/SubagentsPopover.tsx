import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { RuntimeAgentInfo, SubagentMessage, SubagentSummary } from "@conflux/shared";
import { Bot, ChevronRight, Loader2 } from "lucide-react";
import { api } from "../api";
import { AnchoredPopover } from "./AnchoredPopover";
import { HoverTooltip } from "./HoverTooltip";

/** Status copy for a subagent row; running ones pulse, finished ones fade. */
function subagentStatusBadge(summary: SubagentSummary): { label: string; tone: string } | null {
  switch (summary.status) {
    case "running":
      return { label: "运行中", tone: "text-accent" };
    case "completed":
      return { label: "已完成", tone: "text-ink-faint" };
    case "failed":
      return { label: "失败", tone: "text-danger" };
    case "stopped":
      return { label: "已停止", tone: "text-ink-faint" };
    default:
      return null;
  }
}

/** Pull readable text out of a raw SDK message object (user or assistant). */
export function subagentMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text);
    } else if (rec.type === "tool_use" && typeof rec.name === "string") {
      parts.push(`[工具 ${rec.name}]`);
    }
  }
  return parts.join("\n");
}

interface SubagentsPopoverProps {
  threadId: string;
  /** Only live Claude sessions expose subagent transcripts. */
  enabled: boolean;
  /** False for a stopped session: agent definitions need the live runtime. */
  live?: boolean;
}

/**
 * Composer pill listing a Claude session's subagents (live progress joined
 * with historical transcript ids) and an inline viewer for one subagent's
 * conversation.
 */
export function SubagentsPopover({ threadId, enabled, live = true }: SubagentsPopoverProps) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"runs" | "defs">("runs");
  const [selected, setSelected] = useState<string | null>(null);
  const [messages, setMessages] = useState<SubagentMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const loadSeqRef = useRef(0);
  // The panel instance can be reused across thread switches: one thread's
  // viewer state must not bleed into the next.
  useEffect(() => {
    setTab("runs");
    setSelected(null);
    setMessages([]);
    setMessagesLoading(false);
    setError(null);
    loadSeqRef.current += 1;
  }, [threadId]);
  // Live subagent progress rides the same rows because the server joins its
  // task tracker into the response; the panel open just refreshes faster.
  const subagentsQuery = useQuery({
    queryKey: ["thread-subagents", threadId],
    queryFn: () => api.getThreadSubagents(threadId),
    enabled: Boolean(threadId) && enabled,
    staleTime: 5_000,
    refetchInterval: open ? 10_000 : false,
    retry: false,
  });
  const agentsQuery = useQuery({
    queryKey: ["thread-agents", threadId],
    queryFn: () => api.getThreadAgents(threadId),
    enabled: Boolean(threadId) && enabled && open && live,
    staleTime: 15_000,
    retry: false,
  });

  const close = () => {
    loadSeqRef.current += 1;
    setOpen(false);
    setSelected(null);
    setMessages([]);
    setError(null);
  };

  const load = async (agentId: string) => {
    if (selected === agentId) {
      loadSeqRef.current += 1;
      setSelected(null);
      setMessages([]);
      return;
    }
    const seq = ++loadSeqRef.current;
    setSelected(agentId);
    setMessages([]);
    setError(null);
    setMessagesLoading(true);
    try {
      const res = await api.getThreadSubagentMessages(threadId, agentId);
      if (loadSeqRef.current !== seq) return;
      setMessages(res.messages);
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadSeqRef.current === seq) setMessagesLoading(false);
    }
  };

  const subagents: SubagentSummary[] = subagentsQuery.data?.subagents ?? [];
  const agents: RuntimeAgentInfo[] = agentsQuery.data?.agents ?? [];
  const runningCount = subagents.filter((s) => s.status === "running").length;
  // The surface only exists once the runtime has answered at least once (or
  // the panel is open and the answer is on its way).
  const supported =
    subagents.length > 0 ||
    agents.length > 0 ||
    subagentsQuery.data?.supported === true ||
    open;

  if (!enabled || !supported) return null;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["thread-subagents", threadId] });
    void qc.invalidateQueries({ queryKey: ["thread-agents", threadId] });
  };

  const subTooltipDetail =
    subagents.length === 0
      ? "查看历史与运行中子代理"
      : `${subagents.length} 个子代理${runningCount > 0 ? ` · ${runningCount} 运行中` : ""}`;

  return (
    <>
      <HoverTooltip label="子 Agent" detail={subTooltipDetail} disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          data-testid="subagents-pill"
          aria-label="子 Agent"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next) refresh();
            else {
              setSelected(null);
              setMessages([]);
            }
          }}
          onKeyDown={(e) => {
            if (open) return;
            if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setOpen(true);
              refresh();
            }
          }}
          className={`inline-flex h-6 items-center justify-center gap-1 rounded-full border px-2 text-2xs font-medium transition-colors ${
            open
              ? "border-line-strong bg-tile-active text-ink"
              : "border-line/70 bg-elev/80 text-ink-muted hover:border-line-strong hover:bg-tile-hover hover:text-ink"
          }`}
        >
          <Bot className="h-3 w-3 shrink-0" />
          <span>{subagents.length > 0 ? `子 Agent ${subagents.length}` : "子 Agent"}</span>
        </button>
      </HoverTooltip>

      <AnchoredPopover
        open={open}
        onClose={close}
        anchorRef={triggerRef}
        ariaLabel="子 Agent"
        testId="subagents-popover"
        align="right"
        width={380}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold text-ink">子 Agent</div>
            <div className="mt-0.5 text-2xs text-ink-muted">
              {subagents.length === 0
                ? "该会话暂无子 Agent 记录"
                : `${subagents.length} 个子 Agent${runningCount > 0 ? `，${runningCount} 个运行中` : ""}`}
            </div>
          </div>
          <button
            type="button"
            data-testid="subagents-refresh-btn"
            onClick={() => {
              refresh();
            }}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-line-strong bg-paper px-2.5 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
          >
            刷新
          </button>
        </div>

        {error && (
          <div role="alert" className="mt-2 rounded-lg bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
            {error}
          </div>
        )}

        <div className="mt-2.5 flex items-center gap-1 border-b border-line pb-2">
          <button
            type="button"
            data-testid="subagents-tab-runs"
            onClick={() => setTab("runs")}
            className={`h-6 rounded-full px-2.5 text-2xs font-medium transition-colors ${
              tab === "runs" ? "bg-tile-active text-ink" : "text-ink-muted hover:text-ink"
            }`}
          >
            运行记录 ({subagents.length})
          </button>
          <button
            type="button"
            data-testid="subagents-tab-defs"
            onClick={() => setTab("defs")}
            className={`h-6 rounded-full px-2.5 text-2xs font-medium transition-colors ${
              tab === "defs" ? "bg-tile-active text-ink" : "text-ink-muted hover:text-ink"
            }`}
          >
            可用定义 ({agents.length})
          </button>
        </div>

        {tab === "defs" ? (
          agentsQuery.isFetching && agents.length === 0 ? (
            <div className="mt-2.5 flex items-center gap-1.5 text-2xs text-ink-faint">
              <Loader2 className="h-3 w-3 animate-spin" />
              正在读取可用 Agent 定义…
            </div>
          ) : agents.length === 0 ? (
            <div className="mt-2.5 text-2xs text-ink-faint">
              {live
                ? "当前会话未上报自定义 Agent 定义"
                : "自定义 Agent 定义需在实时会话中读取；连接会话后再试"}
            </div>
          ) : (
            <ul className="mt-2.5 max-h-52 space-y-1.5 overflow-y-auto overscroll-contain" data-testid="subagent-defs-list">
              {agents.map((ag) => (
                <li
                  key={ag.name}
                  data-testid={`subagent-def-${ag.name}`}
                  className="rounded-xl border border-line bg-surface px-2.5 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs font-medium text-ink">{ag.name}</span>
                    {ag.model && (
                      <span className="shrink-0 rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-muted">
                        {ag.model}
                      </span>
                    )}
                  </div>
                  {ag.description && (
                    <p className="mt-1 line-clamp-2 text-2xs leading-relaxed text-ink-muted">{ag.description}</p>
                  )}
                </li>
              ))}
            </ul>
          )
        ) : subagents.length > 0 && (
          <ul className="mt-2.5 max-h-44 space-y-1 overflow-y-auto overscroll-contain" data-testid="subagents-list">
            {subagents.map((sub) => {
              const badge = subagentStatusBadge(sub);
              const isOpen = selected === sub.agent_id;
              return (
                <li key={sub.agent_id}>
                  <button
                    type="button"
                    data-testid={`subagent-row-${sub.agent_id}`}
                    aria-expanded={isOpen}
                    onClick={() => void load(sub.agent_id)}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-tile"
                  >
                    <ChevronRight
                      className={`h-3 w-3 shrink-0 text-ink-faint transition-transform ${isOpen ? "rotate-90" : ""}`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-xs text-ink" title={sub.agent_id}>
                        {sub.agent_type || sub.agent_id}
                      </span>
                      <span className="block truncate text-2xs text-ink-faint">
                        {[sub.description, sub.summary ?? sub.last_tool_name].filter(Boolean).join(" · ") || sub.agent_id}
                      </span>
                    </span>
                    {badge && (
                      <span className={`shrink-0 text-2xs font-medium ${badge.tone}`}>{badge.label}</span>
                    )}
                  </button>

                  {isOpen && (
                    <div className="ml-6 mr-1 mt-1 rounded-xl bg-tile px-2.5 py-2" data-testid={`subagent-messages-${sub.agent_id}`}>
                      {messagesLoading ? (
                        <div className="flex items-center gap-1.5 text-2xs text-ink-faint">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          正在读取消息…
                        </div>
                      ) : messages.length === 0 ? (
                        <div className="text-2xs text-ink-faint">暂无消息记录</div>
                      ) : (
                        <div className="max-h-44 space-y-1.5 overflow-y-auto overscroll-contain">
                          {messages.map((msg) => {
                            const text = subagentMessageText(msg.message);
                            return (
                              <div key={msg.uuid} className="text-2xs leading-relaxed">
                                <span
                                  className={`mr-1 font-medium ${
                                    msg.type === "assistant" ? "text-accent" : "text-ink-muted"
                                  }`}
                                >
                                  {msg.type === "assistant" ? "子 Agent" : msg.type === "user" ? "主 Agent" : "系统"}
                                </span>
                                <span className="whitespace-pre-wrap break-all text-ink">{text}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </AnchoredPopover>
    </>
  );
}
