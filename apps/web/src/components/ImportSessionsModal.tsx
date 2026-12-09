import { useEffect, useMemo, useState } from "react";
import type { ArchivedSessionSummary, Project, RuntimeId } from "@conflux/shared";
import { Check, Search, X } from "lucide-react";
import { api } from "../api";
import { RuntimeBadge, sourceVariantTag } from "./brand-icons";

interface ImportSessionsModalProps {
  open: boolean;
  initialDir?: string | null;
  projects: Project[];
  onClose: () => void;
  onImported: (threadId: string) => void;
}

type RuntimeFilter = "all" | "claude" | "codex" | "antigravity";

function shortDirName(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function sessionKey(s: Pick<ArchivedSessionSummary, "runtime" | "external_session_id">): string {
  return `${s.runtime}::${s.external_session_id}`;
}

export function ImportSessionsModal({
  open,
  initialDir,
  projects,
  onClose,
  onImported,
}: ImportSessionsModalProps) {
  const [query, setQuery] = useState("");
  const [dirFilter, setDirFilter] = useState<string>("all");
  const [runtimeFilter, setRuntimeFilter] = useState<RuntimeFilter>("all");
  const [sessions, setSessions] = useState<ArchivedSessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [batchImporting, setBatchImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDirFilter(initialDir?.trim() || "all");
    setRuntimeFilter("all");
    setQuery("");
    setSelectedKeys(new Set());
    setError(null);
  }, [open, initialDir]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void api
        .searchArchiveSessions(
          query,
          runtimeFilter === "all" ? undefined : runtimeFilter,
          80,
          {
            dir: dirFilter === "all" ? undefined : dirFilter,
            includeRecent: true,
          },
        )
        .then((res) => {
          if (!cancelled) {
            setSessions(res.sessions);
            setError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, dirFilter, runtimeFilter]);

  const dirOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.root_path, p.name || shortDirName(p.root_path));
    }
    if (initialDir?.trim() && !map.has(initialDir.trim())) {
      map.set(initialDir.trim(), shortDirName(initialDir.trim()));
    }
    for (const s of sessions) {
      if (s.cwd && !map.has(s.cwd)) {
        map.set(s.cwd, shortDirName(s.cwd));
      }
    }
    return Array.from(map.entries()).map(([path, name]) => ({ path, name }));
  }, [projects, initialDir, sessions]);

  if (!open) return null;

  const scopeLabel =
    dirFilter === "all"
      ? "全部目录"
      : dirOptions.find((d) => d.path === dirFilter)?.name || shortDirName(dirFilter);

  const toggleSelect = (s: ArchivedSessionSummary) => {
    if (s.already_imported) return;
    const key = sessionKey(s);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleImportSingle = async (s: ArchivedSessionSummary) => {
    const key = sessionKey(s);
    setImportingKey(key);
    setError(null);
    try {
      const res = await api.importArchiveSession({
        runtime: s.runtime as RuntimeId,
        external_session_id: s.external_session_id,
        ensure_project: true,
      });
      setSessions((prev) =>
        prev.map((item) =>
          sessionKey(item) === key ? { ...item, already_imported: true } : item,
        ),
      );
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      onImported(res.thread.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingKey(null);
    }
  };

  const handleBatchImport = async () => {
    const picked = sessions.filter(
      (s) => !s.already_imported && selectedKeys.has(sessionKey(s)),
    );
    if (picked.length === 0) return;
    setBatchImporting(true);
    setError(null);
    let lastThreadId: string | null = null;
    try {
      for (const s of picked) {
        const res = await api.importArchiveSession({
          runtime: s.runtime as RuntimeId,
          external_session_id: s.external_session_id,
          ensure_project: true,
        });
        lastThreadId = res.thread.id;
      }
      setSelectedKeys(new Set());
      if (lastThreadId) onImported(lastThreadId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchImporting(false);
    }
  };

  return (
    <div
      data-testid="import-sessions-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="cfx-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="导入会话"
        className="cfx-glass-overlay flex max-h-[84vh] w-full max-w-[660px] flex-col overflow-hidden rounded-xl"
      >
        <div className="flex items-center justify-between border-b border-line bg-paper/70 px-4 py-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-ink">导入会话</h2>
            <span className="rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-muted">
              {scopeLabel}
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="rounded-md p-1 text-ink-muted hover:bg-tile-hover hover:text-ink"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto overscroll-contain p-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex h-8 min-w-[200px] flex-1 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 focus-within:border-line-strong focus-within:ring-1 focus-within:ring-ink/25">
              <Search className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
              <input
                type="text"
                data-testid="import-sessions-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索标题、目录、分支..."
                className="w-full bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
              />
            </div>

            <select
              data-testid="import-sessions-dir-select"
              value={dirFilter}
              onChange={(e) => setDirFilter(e.target.value)}
              className="h-8 w-44 rounded-md border border-line-strong bg-elev px-2 font-mono text-2xs text-ink"
            >
              <option value="all">全部目录</option>
              {dirOptions.map((d) => (
                <option key={d.path} value={d.path}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "all", label: "全部" },
                { id: "claude", label: "Claude" },
                { id: "codex", label: "Codex" },
                { id: "antigravity", label: "AGY" },
              ] as const
            ).map((chip) => {
              const active = runtimeFilter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  data-testid={`import-runtime-chip-${chip.id}`}
                  onClick={() => setRuntimeFilter(chip.id)}
                  className={`inline-flex h-6 items-center rounded-full border px-2.5 text-2xs transition-colors ${
                    active
                      ? "border-accent bg-accent font-semibold text-on-accent"
                      : "border-line bg-paper text-ink-muted hover:border-line-strong hover:text-ink"
                  }`}
                >
                  {chip.label}
                </button>
              );
            })}
          </div>

          {error && (
            <div className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
              {error}
            </div>
          )}

          <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-paper">
            {loading ? (
              <div className="px-4 py-6 text-center text-xs text-ink-faint">搜索中...</div>
            ) : sessions.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-ink-faint">无匹配会话</div>
            ) : (
              sessions.map((s) => {
                const key = sessionKey(s);
                const checked = selectedKeys.has(key);
                const variant = sourceVariantTag(s.source_variant);
                return (
                  <div
                    key={key}
                    data-testid="import-session-row"
                    onClick={() => toggleSelect(s)}
                    className={`flex items-center gap-2.5 px-3.5 py-2.5 transition-colors ${
                      s.already_imported
                        ? "opacity-75"
                        : checked
                          ? "cursor-pointer bg-tile-active/70"
                          : "cursor-pointer hover:bg-tile-hover"
                    }`}
                  >
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                        s.already_imported
                          ? "border-line bg-surface opacity-40"
                          : checked
                            ? "border-accent bg-accent text-on-accent"
                            : "border-line-strong bg-surface"
                      }`}
                    >
                      {checked && <Check className="h-3 w-3" strokeWidth={3} />}
                    </span>

                    <RuntimeBadge
                      runtime={s.runtime}
                      sourceVariant={s.source_variant}
                      size="sm"
                    />

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-ink">{s.title}</span>
                        {variant && (
                          <span className="shrink-0 rounded bg-tile px-1 font-mono text-2xs text-ink-faint">
                            {variant}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-2xs text-ink-faint">
                        {shortDirName(s.cwd)} · {new Date(s.last_activity_at).toLocaleString()}
                      </div>
                    </div>

                    <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                      {s.already_imported ? (
                        <span className="rounded bg-success-soft px-2 py-0.5 font-mono text-2xs font-medium text-success">
                          已导入
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-testid="import-session-single-btn"
                          disabled={importingKey === key || batchImporting}
                          onClick={() => void handleImportSingle(s)}
                          className="inline-flex h-6 items-center rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                        >
                          {importingKey === key ? "导入中" : "导入"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line bg-paper/70 px-4 py-2.5">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-md border border-line-strong bg-elev px-3 text-xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
          >
            关闭
          </button>
          <button
            type="button"
            data-testid="import-sessions-batch-btn"
            disabled={selectedKeys.size === 0 || batchImporting}
            onClick={() => void handleBatchImport()}
            className="inline-flex h-8 items-center rounded-md bg-accent px-3.5 text-xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-45"
          >
            {batchImporting ? "导入中..." : `导入 (${selectedKeys.size})`}
          </button>
        </div>
      </div>
    </div>
  );
}
