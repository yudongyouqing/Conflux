import { useEffect, useMemo, useState } from "react";
import type { DiscoveredProjectCandidate, Project } from "@conflux/shared";
import { ArrowRight, Check, FolderOpen, Plus, Search } from "lucide-react";
import { api } from "../api";
import { useDiscoveredProjects } from "../hooks";
import { RuntimeBadge } from "./brand-icons";

interface HomeProjectPickerProps {
  localHostname: string;
  projects: Project[];
  onDone: (opts?: { focusThreadId?: string | null }) => void;
  onOpenImportModal: (dirPath?: string | null) => void;
  onRefreshWorkspace: () => Promise<void> | void;
}

function normalizePath(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase();
}

function shortDirName(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function formatRelativeTime(iso: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 30) return `${days} 天前`;
  return new Date(ts).toLocaleDateString();
}

export function HomeProjectPicker({
  localHostname,
  projects,
  onDone,
  onOpenImportModal,
  onRefreshWorkspace,
}: HomeProjectPickerProps) {
  const discoveredQuery = useDiscoveredProjects(true);
  const [search, setSearch] = useState("");
  const [customPath, setCustomPath] = useState("");
  const [customCandidates, setCustomCandidates] = useState<DiscoveredProjectCandidate[]>([]);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [initialized, setInitialized] = useState(false);
  const [importMode, setImportMode] = useState<"manual" | "recent">("manual");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const candidates = useMemo(() => {
    const byKey = new Map<string, DiscoveredProjectCandidate>();
    for (const c of customCandidates) {
      byKey.set(normalizePath(c.root_path), c);
    }
    for (const c of discoveredQuery.data?.projects ?? []) {
      const key = normalizePath(c.root_path);
      if (!byKey.has(key)) byKey.set(key, c);
    }
    for (const p of projects) {
      const key = normalizePath(p.root_path);
      if (!byKey.has(key)) {
        byKey.set(key, {
          root_path: p.root_path,
          name: p.name,
          is_git_repo: p.is_git_repo,
          default_branch: p.default_branch,
          project_id: p.id,
          runtimes: [],
          session_count: 0,
          recent_session_count: 0,
          last_activity_at: p.updated_at,
        });
      }
    }
    return Array.from(byKey.values());
  }, [customCandidates, discoveredQuery.data?.projects, projects]);

  useEffect(() => {
    if (initialized) return;
    if (discoveredQuery.isLoading && projects.length === 0) return;
    const next = new Set<string>();
    const existing = candidates.filter((c) => c.project_id !== null);
    if (existing.length > 0) {
      for (const c of existing) next.add(normalizePath(c.root_path));
    } else {
      for (const c of candidates.slice(0, 2)) next.add(normalizePath(c.root_path));
    }
    setSelectedPaths(next);
    setInitialized(true);
  }, [candidates, discoveredQuery.isLoading, initialized, projects.length]);

  const filteredCandidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.root_path.toLowerCase().includes(q) ||
        (c.default_branch ?? "").toLowerCase().includes(q),
    );
  }, [candidates, search]);

  const selectedCandidates = useMemo(
    () => candidates.filter((c) => selectedPaths.has(normalizePath(c.root_path))),
    [candidates, selectedPaths],
  );

  const recentSessionCount = useMemo(
    () => selectedCandidates.reduce((sum, c) => sum + c.recent_session_count, 0),
    [selectedCandidates],
  );

  const hasNativePicker = Boolean(
    typeof window !== "undefined" &&
      (window.confluxDesktop?.pickProjectDirectory || window.confluxDesktop?.pickDirectory),
  );

  const toggleCandidate = (rootPath: string) => {
    const key = normalizePath(rootPath);
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedPaths.size === candidates.length && candidates.length > 0) {
      setSelectedPaths(new Set());
    } else {
      setSelectedPaths(new Set(candidates.map((c) => normalizePath(c.root_path))));
    }
  };

  const handleAddCustomDir = async (rawDir?: string) => {
    const trimmed = (rawDir ?? customPath).trim().replace(/[\\/]+$/, "");
    if (!trimmed) return;
    setError(null);
    try {
      const res = await api.createProject({ root_path: trimmed });
      const proj = res.project;
      const entry: DiscoveredProjectCandidate = {
        root_path: proj.root_path,
        name: proj.name || shortDirName(proj.root_path),
        is_git_repo: proj.is_git_repo,
        default_branch: proj.default_branch,
        project_id: proj.id,
        runtimes: [],
        session_count: 0,
        recent_session_count: 0,
        last_activity_at: proj.updated_at,
      };
      setCustomCandidates((prev) => [
        entry,
        ...prev.filter((c) => normalizePath(c.root_path) !== normalizePath(proj.root_path)),
      ]);
      setSelectedPaths((prev) => new Set(prev).add(normalizePath(proj.root_path)));
      setCustomPath("");
      await onRefreshWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickNative = async () => {
    const picker =
      window.confluxDesktop?.pickProjectDirectory ?? window.confluxDesktop?.pickDirectory;
    if (!picker) return;
    const picked = await picker();
    if (picked) {
      setCustomPath(picked);
      await handleAddCustomDir(picked);
    }
  };

  const handleConfirm = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const existingByKey = new Map(projects.map((p) => [normalizePath(p.root_path), p]));

      // Add newly selected directories
      for (const c of selectedCandidates) {
        if (!existingByKey.has(normalizePath(c.root_path))) {
          await api.createProject({ root_path: c.root_path, name: c.name });
        }
      }

      // Unpin previously registered directories that were unchecked
      for (const p of projects) {
        if (!selectedPaths.has(normalizePath(p.root_path))) {
          await api.deleteProject(p.id);
        }
      }

      // Optionally import recent 7-day sessions for selected directories
      let focusThreadId: string | null = null;
      if (importMode === "recent" && selectedCandidates.length > 0) {
        for (const c of selectedCandidates) {
          try {
            const res = await api.searchArchiveSessions("", undefined, 25, {
              dir: c.root_path,
              includeRecent: true,
              days: 7,
            });
            for (const s of res.sessions) {
              if (s.already_imported) continue;
              const imported = await api.importArchiveSession({
                runtime: s.runtime,
                external_session_id: s.external_session_id,
                ensure_project: true,
              });
              if (!focusThreadId) focusThreadId = imported.thread.id;
            }
          } catch {
            // Continue importing remaining directories even if one directory fails
          }
        }
      }

      await onRefreshWorkspace();
      onDone({ focusThreadId });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const allSelected = candidates.length > 0 && selectedPaths.size === candidates.length;

  return (
    <section
      data-testid="home-project-picker"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface"
    >
      {/* Top Bar */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-line bg-paper px-4">
        <div className="flex items-center gap-2">
          <strong className="text-xs font-semibold text-ink">Conflux</strong>
          <span className="rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-faint">
            {localHostname}
          </span>
        </div>
      </header>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-6 py-7 sm:px-8">
        <div className="mx-auto flex max-w-[800px] flex-col gap-5">
          <h1 className="text-lg font-semibold tracking-tight text-ink">选择项目目录</h1>

          {error && (
            <div className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
              {error}
            </div>
          )}

          {/* Candidate Directories Panel */}
          <div className="overflow-hidden rounded-xl border border-line bg-paper">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-elev/60 px-3.5 py-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                <span>本机目录</span>
                <span
                  data-testid="home-selected-count"
                  className="rounded bg-tile px-1.5 py-0.5 font-mono text-2xs font-medium text-ink-muted tabular-nums"
                >
                  {selectedCandidates.length} / {candidates.length}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <div className="flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-surface px-2 focus-within:border-line-strong focus-within:ring-1 focus-within:ring-ink/25">
                  <Search className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  <input
                    type="text"
                    data-testid="home-dir-search-input"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="筛选目录..."
                    className="w-40 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
                  />
                </div>
                {candidates.length > 0 && (
                  <button
                    type="button"
                    data-testid="home-select-all-btn"
                    onClick={toggleSelectAll}
                    className="rounded px-2 py-1 text-2xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
                  >
                    {allSelected ? "取消全选" : "全选"}
                  </button>
                )}
              </div>
            </div>

            {/* Custom Path Bar */}
            <div className="flex items-center gap-2 border-b border-line bg-surface/50 px-3.5 py-2.5">
              <input
                type="text"
                data-testid="home-custom-path-input"
                value={customPath}
                onChange={(e) => setCustomPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddCustomDir();
                  }
                }}
                placeholder="输入目录路径，如 ~/code/my-app"
                className="h-8 flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink"
              />
              {hasNativePicker && (
                <button
                  type="button"
                  onClick={() => void handlePickNative()}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-xs text-ink hover:bg-tile-hover"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>浏览...</span>
                </button>
              )}
              <button
                type="button"
                data-testid="home-add-custom-dir-btn"
                disabled={!customPath.trim()}
                onClick={() => void handleAddCustomDir()}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-xs font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>添加</span>
              </button>
            </div>

            {/* Candidate List */}
            <div className="divide-y divide-line">
              {discoveredQuery.isLoading && candidates.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-ink-faint">扫描中...</div>
              ) : filteredCandidates.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-ink-faint">无匹配目录</div>
              ) : (
                filteredCandidates.map((c) => {
                  const checked = selectedPaths.has(normalizePath(c.root_path));
                  const relTime = formatRelativeTime(c.last_activity_at);
                  return (
                    <div
                      key={c.root_path}
                      role="checkbox"
                      aria-checked={checked}
                      tabIndex={0}
                      data-testid={`home-dir-row-${c.name}`}
                      onClick={() => toggleCandidate(c.root_path)}
                      onKeyDown={(e) => {
                        if (e.key === " " || e.key === "Enter") {
                          e.preventDefault();
                          toggleCandidate(c.root_path);
                        }
                      }}
                      className={`flex cursor-pointer items-center gap-3 px-3.5 py-2.5 transition-colors ${
                        checked ? "bg-tile-active/70" : "hover:bg-tile-hover"
                      }`}
                    >
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                          checked
                            ? "border-accent bg-accent text-on-accent"
                            : "border-line-strong bg-surface"
                        }`}
                      >
                        {checked && <Check className="h-3 w-3" strokeWidth={3} />}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-mono text-xs font-semibold text-ink">
                            {c.name}
                          </span>
                          {c.is_git_repo && c.default_branch && (
                            <span className="shrink-0 rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-faint">
                              ⎇ {c.default_branch}
                            </span>
                          )}
                          {relTime && (
                            <span className="shrink-0 text-2xs text-ink-faint">{relTime}</span>
                          )}
                        </div>
                        <div className="truncate font-mono text-2xs text-ink-faint">
                          {c.root_path}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {c.runtimes.length > 0 && (
                          <span className="inline-flex items-center gap-1">
                            {c.runtimes.map((rt) => (
                              <RuntimeBadge key={rt} runtime={rt} size="xs" />
                            ))}
                          </span>
                        )}
                        {c.session_count > 0 && (
                          <span className="rounded bg-info-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-info">
                            {c.session_count} 条会话
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Optional History Import Panel */}
          <div className="overflow-hidden rounded-xl border border-line bg-paper">
            <div className="flex items-center justify-between border-b border-line bg-elev/60 px-3.5 py-2.5">
              <span className="text-xs font-semibold text-ink">历史会话</span>
              <button
                type="button"
                data-testid="home-manual-import-btn"
                onClick={() => onOpenImportModal(null)}
                className="text-2xs font-medium text-info hover:underline"
              >
                手动挑选 →
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 p-3 sm:grid-cols-2">
              <button
                type="button"
                data-testid="home-import-mode-manual"
                onClick={() => setImportMode("manual")}
                className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  importMode === "manual"
                    ? "border-ink/60 bg-elev text-ink"
                    : "border-line bg-surface text-ink-muted hover:border-line-strong"
                }`}
              >
                <span
                  className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                    importMode === "manual" ? "border-accent" : "border-line-strong"
                  }`}
                >
                  {importMode === "manual" && (
                    <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                  )}
                </span>
                <span className="text-xs font-medium">仅添加目录</span>
              </button>

              <button
                type="button"
                data-testid="home-import-mode-recent"
                onClick={() => setImportMode("recent")}
                className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  importMode === "recent"
                    ? "border-ink/60 bg-elev text-ink"
                    : "border-line bg-surface text-ink-muted hover:border-line-strong"
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <span
                    className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                      importMode === "recent" ? "border-accent" : "border-line-strong"
                    }`}
                  >
                    {importMode === "recent" && (
                      <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                    )}
                  </span>
                  <span className="text-xs font-medium">导入近 7 天会话</span>
                </span>
                <span className="rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-muted tabular-nums">
                  {recentSessionCount} 条
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer className="shrink-0 border-t border-line bg-paper px-6 py-3 sm:px-8">
        <div className="mx-auto flex max-w-[800px] items-center justify-between gap-3">
          <span className="text-xs text-ink-muted">
            {selectedCandidates.length > 0
              ? `已选 ${selectedCandidates.length} 个目录${
                  importMode === "recent" && recentSessionCount > 0
                    ? ` · 导入 ${recentSessionCount} 条会话`
                    : ""
                }`
              : "未选目录"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="home-skip-btn"
              onClick={() => onDone()}
              className="inline-flex h-8 items-center rounded-md border border-line-strong bg-elev px-3 text-xs font-medium text-ink-muted hover:bg-tile-hover hover:text-ink"
            >
              跳过
            </button>
            <button
              type="button"
              data-testid="home-confirm-btn"
              disabled={submitting}
              onClick={() => void handleConfirm()}
              className="cfx-tactile-primary inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3.5 text-xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
            >
              <span>{submitting ? "保存中..." : "进入工作区"}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </footer>
    </section>
  );
}
