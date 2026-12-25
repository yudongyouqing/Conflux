import { useEffect, useMemo, useRef, useState } from "react";
import type { ArchivedSessionSummary as Session, CliProbeEntry, Project } from "@conflux/shared";
import { Bot, Folder, Layers, X } from "lucide-react";
import { api } from "../api";
import { formatRelativeTime, orderedAgents, pathKey } from "../picker-utils";
import { RuntimeBadge, RuntimeGlyph, runtimeBaseLabel, sourceVariantTag } from "./brand-icons";
import { PickerEmpty, PickerFilters, PickerSelect } from "./PickerControls";
import { ModalShell } from "./ModalShell";

interface ImportSessionsModalProps {
  open: boolean;
  initialDir?: string | null;
  projects: Project[];
  cliProbes?: CliProbeEntry[];
  /** When set, browses & imports archived sessions on the selected remote computer. */
  remoteTarget?: { nodeId: string; hostname: string; connected: boolean } | null;
  onClose: () => void;
  onImported: (threadId: string) => void;
}

const PAGE_SIZE = 12;
const keyOf = (session: Session) => session.runtime + "::" + session.external_session_id;

function inDirectory(session: Session, dir: string) {
  if (dir === "all") return true;
  const cwd = pathKey(session.cwd);
  return cwd === dir || cwd.startsWith(dir + "/");
}

function directoryOptions(projects: Project[], sessions: Session[], initial?: string | null) {
  const paths = new Map<string, string>();
  for (const { root_path } of projects) paths.set(pathKey(root_path), root_path);
  if (initial) paths.set(pathKey(initial), initial);
  const counts = new Map<string, number>();
  for (const session of sessions) {
    let key = pathKey(session.cwd);
    if (!paths.has(key)) paths.set(key, session.cwd);
    if (session.already_imported) continue;
    // Count each session once for its own folder and each ancestor.
    while (true) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (!key.includes("/")) break;
      key = key.slice(0, key.lastIndexOf("/"));
    }
  }
  const names = new Map<string, number>();
  const folders = Array.from(paths, ([value, detail]) => {
    const parts = detail.split(/[\\/]/).filter(Boolean);
    const name = parts[parts.length - 1] || detail;
    names.set(name, (names.get(name) ?? 0) + 1);
    return { value, detail, name, parts };
  });
  return [
    {
      value: "all",
      label: "全部目录",
      count: sessions.filter((s) => !s.already_imported).length,
      icon: <Layers size={14} />,
    },
    ...folders.map(({ value, detail, name, parts }) => ({
      value,
      detail,
      label: names.get(name)! > 1 ? parts.slice(-2).join("/") : name,
      count: counts.get(value) ?? 0,
      icon: <Folder size={14} />,
    })),
  ];
}

export function ImportSessionsModal({
  open,
  initialDir,
  projects,
  cliProbes = [],
  remoteTarget = null,
  onClose,
  onImported,
}: ImportSessionsModalProps) {
  const [dir, setDir] = useState("all");
  const [agent, setAgent] = useState("all");
  const [query, setQuery] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [hasMore, setHasMore] = useState(false);
  const [reload, setReload] = useState(0);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [selected, setSelected] = useState(new Set<string>());
  const [failures, setFailures] = useState(new Map<string, string>());
  const [failedOnly, setFailedOnly] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [agent, query, dir, failedOnly]);
  const task = useRef<{ navigate: boolean } | null>(null);
  const remoteDisconnected = Boolean(remoteTarget && !remoteTarget.connected);

  function resetFilters() {
    setAgent("all");
    setQuery("");
    setLimit(PAGE_SIZE);
    setFailedOnly(false);
  }

  useEffect(() => {
    if (!open) {
      if (task.current) task.current.navigate = false;
      return;
    }
    const scope = initialDir ? pathKey(initialDir) : "all";
    setDir(scope);
    resetFilters();
    // A reopened dialog shares the in-flight batch, including partial results.
    if (task.current) return;
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    setHasMore(false);
    const fetchSessions = remoteTarget
      ? api.listRemoteArchivedSessions(remoteTarget.nodeId, {
          includeRecent: true,
          catalog: true,
        })
      : api.searchArchiveSessions("", undefined, PAGE_SIZE, { includeRecent: true, catalog: true });
    fetchSessions
      .then(({ sessions: items, has_more }) => {
        if (cancelled) return;
        setSessions(items);
        setHasMore(has_more === true);
        setSelected(
          new Set(
            items
              .filter((s) => inDirectory(s, scope) && !s.already_imported && failures.has(keyOf(s)))
              .map(keyOf),
          ),
        );
      })
      .catch((err) => {
        if (!cancelled) setLoadError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, initialDir, reload, remoteTarget?.nodeId]);

  const directories = useMemo(
    () => directoryOptions(projects, sessions, initialDir),
    [projects, sessions, initialDir],
  );
  const scoped = useMemo(() => sessions.filter((s) => inDirectory(s, dir)), [sessions, dir]);
  const available = useMemo(() => scoped.filter((s) => !s.already_imported), [scoped]);
  const agents = new Map(cliProbes.map((p) => [p.runtime, p.label]));
  for (const s of sessions) if (!agents.has(s.runtime)) agents.set(s.runtime, runtimeBaseLabel(s.runtime));
  const agentOptions = [
    { value: "all", label: "全部 Agent", count: available.length, icon: <Bot size={14} /> },
    ...orderedAgents(Array.from(agents, ([runtime, label]) => ({ runtime, label }))).map(
      ({ runtime: value, label }) => ({
        value,
        label,
        icon: <RuntimeGlyph runtime={value} />,
        count: available.filter((s) => s.runtime === value).length,
      }),
    ),
  ];
  const needle = query.trim().toLowerCase();
  const filtered = available.filter(
    (s) =>
      (!failedOnly || failures.has(keyOf(s))) &&
      (agent === "all" || agent === s.runtime) &&
      (!needle ||
        [s.title, s.cwd, s.external_session_id].some((field) => field.toLowerCase().includes(needle))),
  );
  const failed = available.filter((s) => failures.has(keyOf(s)));
  const picked = available.filter((s) => selected.has(keyOf(s)));

  function changeDir(value: string) {
    if (task.current) task.current.navigate = false;
    setDir(value);
    setSelected(new Set());
    setLimit(PAGE_SIZE);
    setFailedOnly(false);
  }

  function toggle(key: string) {
    if (task.current) return;
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  }

  async function runImport(items: Session[]) {
    if (task.current || !items.length) return;
    // Keyboard Enter bypasses the disabled buttons; block the same way the
    // NewWorkspaceModal does when the remote computer dropped mid-dialog.
    if (remoteTarget && !remoteTarget.connected) {
      setLoadError(`${remoteTarget.hostname} 已断线，恢复连接后即可导入其会话`);
      return;
    }
    const current = { navigate: true };
    task.current = current;
    setProgress({ done: 0, total: items.length });
    const errors = new Map(failures);
    const successful = new Set<string>();
    let last = "";
    for (const item of items) {
      const key = keyOf(item);
      try {
        const result = remoteTarget
          ? await api.importRemoteArchivedSession(remoteTarget.nodeId, {
              runtime: item.runtime,
              external_session_id: item.external_session_id,
              ensure_project: true,
            })
          : await api.importArchiveSession({
              runtime: item.runtime,
              external_session_id: item.external_session_id,
              ensure_project: true,
            });
        last = result.thread.id;
        successful.add(key);
        errors.delete(key);
      } catch (err) {
        errors.set(key, err instanceof Error ? err.message : String(err));
      }
      setProgress((prev) => prev && { ...prev, done: prev.done + 1 });
    }
    task.current = null;
    setSessions((prev) => prev.map((s) => (successful.has(keyOf(s)) ? { ...s, already_imported: true } : s)));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const item of items) {
        const key = keyOf(item);
        if (successful.has(key)) next.delete(key);
        else next.add(key);
      }
      return next;
    });
    setFailures(errors);
    setProgress(null);
    if (last && current.navigate && successful.size === items.length) {
      onImported(last);
      onClose();
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId="import-sessions-modal"
      ariaLabel="导入会话"
      panelClassName="flex max-h-[84vh] w-full max-w-[660px] flex-col rounded-xl"
    >
        <div className="flex items-center justify-between rounded-t-xl border-b border-line bg-paper/70 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-sm font-semibold text-ink">导入会话</h2>
            {remoteTarget && (
              <span
                data-testid="import-sessions-remote-badge"
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium ${
                  remoteTarget.connected ? "bg-info-soft text-info" : "bg-danger-soft text-danger"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    remoteTarget.connected ? "bg-success" : "bg-danger"
                  }`}
                />
                <span>
                  {remoteTarget.hostname} · {remoteTarget.connected ? "远程" : "远程 · 已断线"}
                </span>
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="rounded-md p-1 hover:bg-tile-hover"
          >
            <X size={16} />
          </button>
        </div>
        <div className="px-4 pt-4">
          <PickerFilters
            autoFocus
            placeholder="搜索标题、目录或会话 ID"
            query={query}
            testId="import-sessions-search-input"
            onDown={() => list.current?.querySelector<HTMLElement>('[role="option"]')?.focus()}
            onSearch={(text) => {
              setQuery(text);
              setFailedOnly(false);
              setLimit(PAGE_SIZE);
            }}
          >
            <PickerSelect label="目录范围" value={dir} options={directories} onChange={changeDir} />
            <PickerSelect
              label="Agent"
              value={agent}
              options={agentOptions}
              onChange={(value) => {
                setAgent(value);
                setLimit(PAGE_SIZE);
                setFailedOnly(false);
              }}
            />
          </PickerFilters>
          {failed.length > 0 && !progress && (
            <div
              role="alert"
              className="mt-3 flex items-center justify-between gap-2 rounded-md bg-danger-soft px-3 py-2 text-xs text-danger"
            >
              <span className="break-all">
                {failed.length} 条导入失败 · {failures.get(keyOf(failed[0]))}
              </span>
              <button
                className="shrink-0 underline"
                onClick={() => {
                  resetFilters();
                  setFailedOnly(!failedOnly);
                }}
              >
                {failedOnly ? "查看全部" : "查看失败项"}
              </button>
            </div>
          )}
        </div>
        <div
          ref={list}
          className="mx-4 mb-4 mt-3 min-h-0 overflow-y-auto overscroll-contain rounded-lg border border-line bg-paper"
        >
          {loading ? (
            <div className="p-6 text-center text-xs">正在查找会话…</div>
          ) : loadError ? (
            <PickerEmpty title={loadError} action="重试" onClick={() => setReload((n) => n + 1)} />
          ) : !available.length ? (
            <PickerEmpty
              title={!scoped.length ? "这个目录还没有历史会话" : "这个目录下的会话都已经导入"}
              action={dir === "all" ? "刷新" : "查看全部目录"}
              onClick={() => {
                if (dir === "all") setReload((n) => n + 1);
                else {
                  changeDir("all");
                  resetFilters();
                }
              }}
            />
          ) : !filtered.length ? (
            <PickerEmpty title="没有匹配的会话" action="清除筛选" onClick={resetFilters} />
          ) : (
            <div
              role="listbox"
              aria-label="历史会话"
              aria-multiselectable="true"
              className="divide-y divide-line"
            >
              {filtered.slice(0, limit).map((s, index) => {
                const key = keyOf(s);
                const checked = selected.has(key);
                const variant = sourceVariantTag(s.source_variant);
                return (
                  <div
                    key={key}
                    role="option"
                    aria-selected={checked}
                    tabIndex={index === 0 ? 0 : -1}
                    data-testid="import-session-row"
                    onClick={() => toggle(key)}
                    className={"picker-row " + (checked ? "bg-tile-active" : "")}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const row =
                          e.key === "ArrowDown"
                            ? e.currentTarget.nextElementSibling
                            : e.currentTarget.previousElementSibling;
                        if (row instanceof HTMLElement) {
                          row.focus();
                          row.scrollIntoView?.({ block: "nearest" });
                        }
                      } else if (e.key === " ") {
                        e.preventDefault();
                        toggle(key);
                      } else if (e.key === "Enter") void runImport([s]);
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      readOnly
                      disabled={!!progress}
                      tabIndex={-1}
                      aria-label={s.title}
                      className="accent-ink"
                    />
                    <RuntimeBadge runtime={s.runtime} sourceVariant={s.source_variant} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium" title={s.title}>
                          {s.title}
                        </span>
                        {variant && <span className="text-2xs text-ink-muted">{variant}</span>}
                      </div>
                      <time className="text-2xs text-ink-muted" dateTime={s.last_activity_at}>
                        {formatRelativeTime(s.last_activity_at)}
                      </time>
                    </div>
                    <span className={s.online ? "text-2xs text-success" : "text-2xs text-ink-muted"}>
                      {s.online ? "在线" : "离线"}
                    </span>
                    <button
                      type="button"
                      data-testid="import-session-single-btn"
                      disabled={!!progress || remoteDisconnected}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runImport([s]);
                      }}
                      className="rounded-md bg-accent px-2.5 py-1 text-2xs font-medium text-on-accent disabled:opacity-50"
                    >
                      导入
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {filtered.length > limit && (
            <button
              className="w-full border-t border-line py-2 text-xs text-ink-muted hover:bg-tile-hover"
              onClick={() => setLimit((n) => n + PAGE_SIZE)}
            >
              加载更早的会话
            </button>
          )}
          {hasMore && filtered.length <= limit && (
            <div
              data-testid="import-sessions-truncated-hint"
              className="border-t border-line px-3 py-2 text-center text-2xs text-ink-muted"
            >
              历史会话较多，仅显示最近的记录
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 rounded-b-xl border-t border-line px-4 py-2.5 text-xs">
          <div className="mr-auto text-ink-muted">
            {picked.length > 0 && (
              <>
                已选 {picked.length} 条
                <button
                  disabled={!!progress}
                  className="ml-2 hover:underline"
                  onClick={() => setSelected(new Set())}
                >
                  清空
                </button>
              </>
            )}
          </div>
          <button className="h-8 rounded-md border border-line-strong px-3" onClick={onClose}>
            关闭
          </button>
          <button
            data-testid="import-sessions-batch-btn"
            disabled={!picked.length || !!progress || loading || !!loadError || remoteDisconnected}
            className="h-8 rounded-md bg-accent px-3 text-on-accent disabled:opacity-45"
            onClick={() => void runImport(picked)}
          >
            {progress ? "导入中 " + progress.done + "/" + progress.total : "导入 (" + picked.length + ")"}
          </button>
        </div>
    </ModalShell>
  );
}
