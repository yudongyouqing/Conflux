import { useEffect, useRef, useState } from "react";
import type { AgentThread } from "@conflux/shared";
import { ArrowUpRight, Check, Copy, Loader2, Send, Trash2, X } from "lucide-react";
import { api } from "../api";
import { MarkdownText } from "./MarkdownText";

export interface SideQuestionEntry {
  id: string;
  question: string;
  answer: string | null;
  error?: string | null;
  pending: boolean;
  durationMs?: number;
}

export interface ComposerBtwCardProps {
  open: boolean;
  thread: AgentThread;
  entries: SideQuestionEntry[];
  onEntriesChange: (updater: (prev: SideQuestionEntry[]) => SideQuestionEntry[]) => void;
  /** Optional trigger from typing `/btw <question>` in the composer or pressing ⌘E. */
  pendingTrigger?: { id: number; question: string } | null;
  onConsumeTrigger?: () => void;
  onPromoteToThread?: (question: string, answer: string) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Lightweight translucent `/btw` floating card docked right above the main chat
 * composer. Never occupies a fixed right-panel tab, never interrupts an active
 * turn, and never writes to the main thread timeline.
 */
export function ComposerBtwCard({
  open,
  thread,
  entries,
  onEntriesChange,
  pendingTrigger,
  onConsumeTrigger,
  onPromoteToThread,
  onClose,
}: ComposerBtwCardProps) {
  const [draft, setDraft] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastTriggerIdRef = useRef<number | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const submitQuestion = async (raw: string) => {
    const question = raw.trim();
    if (!question) return;
    const entryId = `btw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    onEntriesChange((prev) => [...prev, { id: entryId, question, answer: null, pending: true }]);
    setDraft("");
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
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [pendingTrigger]);

  useEffect(() => {
    if (!open) return;
    endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [open, entries.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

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
      onClose();
    } finally {
      setPromotingId(null);
    }
  };

  const latest = entries[entries.length - 1] ?? null;

  return (
    <div
      data-testid="composer-btw-card"
      className="cfx-glass-overlay mb-2 overflow-hidden rounded-xl border border-line-strong/80 shadow-raised"
    >
      {/* Compact Header */}
      <div className="flex items-center justify-between gap-2 border-b border-line/60 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded bg-elev px-1.5 py-0.5 font-mono text-2xs font-semibold text-ink">
            /btw
          </span>
          <span className="truncate text-2xs text-ink-faint">只读旁路提问 · 不写入对话</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {latest?.answer && (
            <>
              <button
                type="button"
                data-testid="btw-copy-btn"
                onClick={() => void copyAnswer(latest)}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
              >
                {copiedId === latest.id ? (
                  <>
                    <Check className="h-3 w-3 text-success" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>复制</span>
                  </>
                )}
              </button>
              {onPromoteToThread && (
                <button
                  type="button"
                  data-testid="btw-promote-btn"
                  disabled={promotingId === latest.id}
                  onClick={() => void handlePromote(latest)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-50"
                >
                  <ArrowUpRight className="h-3 w-3" />
                  <span>{promotingId === latest.id ? "创建中…" : "转为新会话"}</span>
                </button>
              )}
            </>
          )}
          {entries.length > 0 && (
            <button
              type="button"
              data-testid="btw-clear-btn"
              title="清空"
              onClick={() => onEntriesChange(() => [])}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            data-testid="btw-close-btn"
            aria-label="关闭旁路提问"
            onClick={onClose}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Answer Stream (compact, scrollable up to 220px) */}
      {entries.length > 0 && (
        <div className="max-h-56 space-y-2.5 overflow-y-auto overscroll-contain px-3 py-2.5">
          {entries.map((entry) => (
            <div key={entry.id} data-testid="btw-entry" className="space-y-1.5">
              <div className="text-xs font-medium text-ink">{entry.question}</div>
              {entry.pending ? (
                <div className="flex items-center gap-2 text-2xs text-ink-faint">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>只读检索中…</span>
                </div>
              ) : entry.error ? (
                <div className="rounded-md bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
                  {entry.error}
                </div>
              ) : (
                <div className="text-xs leading-relaxed text-ink-muted">
                  <MarkdownText>{entry.answer ?? ""}</MarkdownText>
                </div>
              )}
            </div>
          ))}
          <div ref={endRef} />
        </div>
      )}

      {/* Inline Quick Input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitQuestion(draft);
        }}
        className="flex items-center gap-2 border-t border-line/60 bg-surface/60 px-3 py-1.5"
      >
        <input
          ref={inputRef}
          type="text"
          data-testid="btw-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="继续只读提问… (Esc 关闭)"
          className="h-7 min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
        />
        <button
          type="submit"
          data-testid="btw-send-btn"
          disabled={!draft.trim()}
          aria-label="发送旁路提问"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-40"
        >
          <Send className="h-3 w-3" />
        </button>
      </form>
    </div>
  );
}
