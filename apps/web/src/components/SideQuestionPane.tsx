import { useEffect, useRef, useState } from "react";
import type { AgentThread } from "@conflux/shared";
import { ArrowUpRight, Check, Copy, Loader2, Send, Trash2 } from "lucide-react";
import { api } from "../api";
import { MarkdownText } from "./MarkdownText";

export interface SideQuestionEntry {
  id: string;
  question: string;
  answer: string | null;
  error: string | null;
  pending: boolean;
  durationMs?: number;
}

export interface SideQuestionPaneProps {
  thread: AgentThread;
  entries: SideQuestionEntry[];
  onEntriesChange: (updater: (prev: SideQuestionEntry[]) => SideQuestionEntry[]) => void;
  /** Optional question pre-triggered via `/btw <question>` from the main composer. */
  pendingTrigger?: { id: number; question: string } | null;
  onConsumeTrigger?: () => void;
  onPromoteToThread?: (question: string, answer: string) => Promise<void> | void;
}

export function SideQuestionPane({
  thread,
  entries,
  onEntriesChange,
  pendingTrigger,
  onConsumeTrigger,
  onPromoteToThread,
}: SideQuestionPaneProps) {
  const [draft, setDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const lastTriggerIdRef = useRef<number | null>(null);

  const busy = entries.some((e) => e.pending);

  const submitQuestion = async (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (!question || busy) return;
    const entryId = `btw-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    onEntriesChange((prev) => [
      ...prev,
      { id: entryId, question, answer: null, error: null, pending: true },
    ]);
    try {
      const res = await api.askSideQuestion(thread.id, question);
      onEntriesChange((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? { ...item, answer: res.answer, pending: false, durationMs: res.duration_ms }
            : item,
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "旁路提问失败";
      onEntriesChange((prev) =>
        prev.map((item) =>
          item.id === entryId ? { ...item, error: message, pending: false } : item,
        ),
      );
    }
  };

  useEffect(() => {
    if (!pendingTrigger || pendingTrigger.id === lastTriggerIdRef.current) return;
    lastTriggerIdRef.current = pendingTrigger.id;
    onConsumeTrigger?.();
    if (pendingTrigger.question.trim()) {
      void submitQuestion(pendingTrigger.question);
    } else {
      inputRef.current?.focus();
    }
  }, [pendingTrigger]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [entries.length]);

  const copyAnswer = async (entry: SideQuestionEntry) => {
    if (!entry.answer) return;
    try {
      await navigator.clipboard.writeText(entry.answer);
      setCopiedId(entry.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === entry.id ? null : cur)), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handlePromote = async (entry: SideQuestionEntry) => {
    if (!entry.answer || !onPromoteToThread || promotingId) return;
    setPromotingId(entry.id);
    try {
      await onPromoteToThread(entry.question, entry.answer);
    } finally {
      setPromotingId(null);
    }
  };

  return (
    <div
      data-testid="workspace-side-question-pane"
      className="flex min-h-0 flex-1 flex-col bg-paper text-xs"
    >
      <div className="flex items-center justify-between border-b border-line/60 px-4 py-2 text-2xs text-ink-faint">
        <span>只读旁路提问（/btw）· 不打断主回合，不写入主对话</span>
        {entries.length > 0 && !busy && (
          <button
            type="button"
            data-testid="btw-clear-btn"
            onClick={() => onEntriesChange(() => [])}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <Trash2 className="h-3 w-3" />
            <span>清空</span>
          </button>
        )}
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4">
        {entries.length === 0 ? (
          <div className="py-10 text-center text-2xs text-ink-faint">
            直接输入问题，或随时在主输入框键入 <code className="font-mono text-ink-muted">/btw 问题</code>
          </div>
        ) : (
          entries.map((entry) => (
            <article
              key={entry.id}
              data-testid="btw-entry"
              className="space-y-2 border-b border-line/60 pb-4 last:border-b-0"
            >
              <div className="rounded-xl bg-elev/80 px-3 py-2 text-xs font-medium text-ink">
                {entry.question}
              </div>

              {entry.pending ? (
                <div className="flex items-center gap-2 px-1 text-2xs text-ink-faint">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                  <span>正在只读检索上下文…</span>
                </div>
              ) : entry.error ? (
                <div className="rounded-lg bg-danger-soft px-3 py-2 text-2xs text-danger">
                  {entry.error}
                </div>
              ) : (
                <div className="space-y-2 px-1">
                  <div className="text-[13px] leading-relaxed text-ink">
                    <MarkdownText>{entry.answer ?? ""}</MarkdownText>
                  </div>
                  <div className="flex items-center gap-2 text-2xs text-ink-faint">
                    {typeof entry.durationMs === "number" && (
                      <span className="font-mono tabular-nums">
                        {(entry.durationMs / 1000).toFixed(1)}s
                      </span>
                    )}
                    <button
                      type="button"
                      data-testid="btw-copy-btn"
                      onClick={() => void copyAnswer(entry)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-tile-hover hover:text-ink"
                    >
                      {copiedId === entry.id ? (
                        <Check className="h-3 w-3 text-success" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      <span>{copiedId === entry.id ? "已复制" : "复制"}</span>
                    </button>
                    {onPromoteToThread && (
                      <button
                        type="button"
                        data-testid="btw-promote-btn"
                        disabled={promotingId === entry.id}
                        onClick={() => void handlePromote(entry)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-50"
                      >
                        <ArrowUpRight className="h-3 w-3" />
                        <span>{promotingId === entry.id ? "创建中…" : "转为新会话"}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </article>
          ))
        )}
        <div ref={endRef} />
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const q = draft;
          setDraft("");
          void submitQuestion(q);
        }}
        className="border-t border-line/60 bg-surface/80 p-3"
      >
        <div className="flex items-end gap-2 rounded-xl border border-line-strong bg-surface px-3 py-2 focus-within:border-accent">
          <textarea
            ref={inputRef}
            rows={1}
            data-testid="btw-input"
            value={draft}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                const q = draft;
                setDraft("");
                void submitQuestion(q);
              }
            }}
            placeholder="问一句不影响主任务的旁路问题…"
            className="max-h-28 min-w-0 flex-1 resize-none bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none disabled:opacity-60"
          />
          <button
            type="submit"
            data-testid="btw-send-btn"
            disabled={busy || !draft.trim()}
            aria-label="发送旁路提问"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-40"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          </button>
        </div>
      </form>
    </div>
  );
}
