import { useEffect, useState } from "react";
import type { ProviderTurnItemEntry, ProviderTurnSummary } from "@conflux/shared";
import { ChevronRight, History, Loader2 } from "lucide-react";
import { api } from "../api";

interface CodexProviderHistoryPanelProps {
  threadId: string;
}

/**
 * On-demand lazy paginated history browser backed by Codex app-server
 * `thread/turns/list` + `thread/items/list` (C4), keeping initial thread
 * hydration fast while letting users inspect earlier provider turns.
 */
export function CodexProviderHistoryPanel({ threadId }: CodexProviderHistoryPanelProps) {
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<ProviderTurnSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [expandedTurnId, setExpandedTurnId] = useState<string | null>(null);
  const [itemsByTurn, setItemsByTurn] = useState<Record<string, ProviderTurnItemEntry[]>>({});
  // Per-turn item pagination cursors from `thread/items/list` (`next_cursor`).
  const [itemCursorsByTurn, setItemCursorsByTurn] = useState<Record<string, string | null>>({});
  const [itemsLoading, setItemsLoading] = useState<string | null>(null);

  // The panel may be reused across thread switches (not only remounted via
  // its React key): one thread's loaded history never bleeds into the next.
  useEffect(() => {
    setOpen(false);
    setTurns([]);
    setNextCursor(null);
    setError(null);
    setLoadedOnce(false);
    setExpandedTurnId(null);
    setItemsByTurn({});
    setItemCursorsByTurn({});
    setItemsLoading(null);
  }, [threadId]);

  const loadTurns = async (cursor?: string) => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.listThreadProviderTurns(threadId, {
        ...(cursor ? { cursor } : {}),
        limit: 10,
      });
      if (!res.supported) {
        setError("当前会话不支持分页历史回放");
      } else {
        setTurns((prev) => (cursor ? [...prev, ...res.turns] : res.turns));
        setNextCursor(res.next_cursor ?? null);
      }
      setLoadedOnce(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const loadTurnItems = async (turnId: string, cursor?: string) => {
    setItemsLoading(turnId);
    try {
      const res = await api.listThreadProviderItems(threadId, {
        turnId,
        ...(cursor ? { cursor } : {}),
        limit: 20,
      });
      setItemsByTurn((prev) => ({
        ...prev,
        [turnId]: cursor ? [...(prev[turnId] ?? []), ...(res.items ?? [])] : (res.items ?? []),
      }));
      setItemCursorsByTurn((prev) => ({ ...prev, [turnId]: res.next_cursor ?? null }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemsLoading(null);
    }
  };

  const toggleTurnItems = async (turnId: string) => {
    if (expandedTurnId === turnId) {
      setExpandedTurnId(null);
      return;
    }
    setExpandedTurnId(turnId);
    if (itemsByTurn[turnId]) return;
    await loadTurnItems(turnId);
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-end">
        <button
          type="button"
          data-testid="codex-provider-history-btn"
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next && !loadedOnce) void loadTurns();
          }}
          className="inline-flex items-center gap-1 rounded border border-line bg-elev px-2 py-0.5 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
        >
          <History className="h-3 w-3" />
          <span>{open ? "收起 Codex 历史轮次" : "Codex 分页历史"}</span>
        </button>
      </div>

      {open && (
        <div
          data-testid="codex-provider-history-panel"
          className="space-y-2 rounded-xl border border-line bg-paper p-3 text-2xs"
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-ink">Codex 原生历史轮次 ({turns.length})</span>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadTurns()}
              className="text-ink-muted hover:text-ink disabled:opacity-45"
            >
              {loading ? "加载中…" : "刷新"}
            </button>
          </div>

          {error && <div className="rounded bg-danger-soft px-2 py-1 text-danger">{error}</div>}

          {!loading && turns.length === 0 && !error && (
            <div className="text-ink-faint">暂无分页历史轮次</div>
          )}

          {turns.length > 0 && (
            <ul className="max-h-56 space-y-1 overflow-y-auto overscroll-contain" data-testid="codex-provider-turns-list">
              {turns.map((turn) => {
                const isOpen = expandedTurnId === turn.id;
                const turnItems = itemsByTurn[turn.id] ?? [];
                const itemCursor = itemCursorsByTurn[turn.id] ?? null;
                return (
                  <li key={turn.id} className="rounded-lg border border-line bg-surface">
                    <button
                      type="button"
                      data-testid={`codex-turn-row-${turn.id}`}
                      onClick={() => void toggleTurnItems(turn.id)}
                      className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left hover:bg-tile"
                    >
                      <ChevronRight
                        className={`h-3 w-3 shrink-0 text-ink-faint transition-transform ${isOpen ? "rotate-90" : ""}`}
                      />
                      <span className="min-w-0 flex-1 truncate text-ink" title={turn.final_text ?? turn.id}>
                        {turn.final_text?.trim() || turn.id}
                      </span>
                      <span className="shrink-0 font-mono text-ink-faint">
                        {turn.item_count} 项{turn.status ? ` · ${turn.status}` : ""}
                      </span>
                    </button>
                    {isOpen && (
                      <div
                        data-testid={`codex-turn-items-${turn.id}`}
                        className="border-t border-line px-3 py-1.5 font-mono text-ink-muted"
                      >
                        {itemsLoading === turn.id && turnItems.length === 0 ? (
                          <span className="inline-flex items-center gap-1 text-ink-faint">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            读取条目中…
                          </span>
                        ) : turnItems.length === 0 ? (
                          <span className="text-ink-faint">无条目明细</span>
                        ) : (
                          <>
                            <ul className="space-y-1">
                              {turnItems.map((entry, idx) => (
                                <li key={`${turn.id}-${idx}`} className="truncate">
                                  {String(entry.item.type ?? "item")}:{" "}
                                  {String(
                                    entry.item.text ??
                                      entry.item.command ??
                                      entry.item.name ??
                                      JSON.stringify(entry.item).slice(0, 120),
                                  )}
                                </li>
                              ))}
                            </ul>
                            {itemCursor && (
                              <button
                                type="button"
                                data-testid={`codex-turn-items-more-${turn.id}`}
                                disabled={itemsLoading !== null}
                                onClick={() => void loadTurnItems(turn.id, itemCursor)}
                                className="mt-1 rounded-full border border-line-strong bg-elev px-2.5 py-0.5 text-2xs text-ink hover:bg-tile-hover disabled:opacity-45"
                              >
                                {itemsLoading === turn.id ? "加载中…" : "加载更多条目"}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {nextCursor && (
            <div className="flex justify-center pt-1">
              <button
                type="button"
                data-testid="codex-provider-turns-more-btn"
                disabled={loading}
                onClick={() => void loadTurns(nextCursor)}
                className="rounded-full border border-line-strong bg-elev px-3 py-1 text-2xs text-ink hover:bg-tile-hover disabled:opacity-45"
              >
                {loading ? "加载中…" : "加载更多轮次"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
