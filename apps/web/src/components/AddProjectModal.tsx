import { useEffect, useMemo, useState } from "react";
import type { Project, RuntimeId } from "@conflux/shared";
import { ArrowRight, Check, Folder, FolderOpen, Plus, Search, X } from "lucide-react";
import { api } from "../api";
import { useDiscoveredProjects } from "../hooks";
import { ModalShell } from "./ModalShell";

interface AddProjectModalProps {
  open: boolean;
  projects: Project[];
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  onOpenImportSessions?: () => void;
}

const RUNTIME_SHORT_NAMES: Record<RuntimeId, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  acp: "ACP",
};

function normalizePath(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase();
}

function formatRuntimeProvenance(runtimes: RuntimeId[] | undefined, rootPath: string): string {
  if (!runtimes || runtimes.length === 0) return rootPath;
  const labels = Array.from(new Set(runtimes.map((r) => RUNTIME_SHORT_NAMES[r] ?? r)));
  return `曾在 ${labels.join(" · ")} 使用\n${rootPath}`;
}

export function AddProjectModal({
  open,
  projects,
  onClose,
  onChanged,
  onOpenImportSessions,
}: AddProjectModalProps) {
  const discoveredQuery = useDiscoveredProjects(open);
  const [filterQuery, setFilterQuery] = useState("");
  const [customPath, setCustomPath] = useState("");
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setFilterQuery("");
  }, [open]);

  const projectByKey = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(normalizePath(p.root_path), p);
    return map;
  }, [projects]);

  const candidates = useMemo(() => {
    const list = discoveredQuery.data?.projects ?? [];
    const seen = new Set(list.map((c) => normalizePath(c.root_path)));
    const extra = projects
      .filter((p) => !seen.has(normalizePath(p.root_path)))
      .map((p) => ({
        root_path: p.root_path,
        name: p.name,
        is_git_repo: p.is_git_repo,
        default_branch: p.default_branch,
        project_id: p.id,
        runtimes: [] as RuntimeId[],
        session_count: 0,
        recent_session_count: 0,
        last_activity_at: p.updated_at,
      }));
    return [...list, ...extra];
  }, [discoveredQuery.data?.projects, projects]);

  const filteredCandidates = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return candidates;
    return candidates.filter(
      (c) =>
        c.name.toLowerCase().includes(needle) ||
        c.root_path.toLowerCase().includes(needle),
    );
  }, [candidates, filterQuery]);

  const hasNativePicker = Boolean(
    typeof window !== "undefined" &&
      (window.confluxDesktop?.pickProjectDirectory || window.confluxDesktop?.pickDirectory),
  );

  const handleAddPath = async (rawPath?: string) => {
    const trimmed = (rawPath ?? customPath).trim().replace(/[\\/]+$/, "");
    if (!trimmed) return;
    setBusyPath(trimmed);
    setError(null);
    try {
      await api.createProject({ root_path: trimmed });
      setCustomPath("");
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPath(null);
    }
  };

  const handleToggleProject = async (rootPath: string, name: string) => {
    const existing = projectByKey.get(normalizePath(rootPath));
    setBusyPath(rootPath);
    setError(null);
    try {
      if (existing) {
        await api.deleteProject(existing.id);
      } else {
        await api.createProject({ root_path: rootPath, name });
      }
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPath(null);
    }
  };

  const handlePickNative = async () => {
    const picker =
      window.confluxDesktop?.pickProjectDirectory ?? window.confluxDesktop?.pickDirectory;
    if (!picker) return;
    const picked = await picker();
    if (picked) {
      setCustomPath(picked);
      await handleAddPath(picked);
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId="add-project-modal"
      ariaLabel="添加工作区"
      panelClassName="flex max-h-[82vh] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl"
    >
      <div className="flex items-center justify-between border-b border-line bg-elev/95 px-5 py-3.5">
        <h2 className="text-sm font-semibold tracking-tight text-ink">添加工作区</h2>
        <button
          type="button"
          aria-label="关闭"
          onClick={onClose}
          className="rounded-md p-1 text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain bg-surface/95 px-5 py-4">
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            {error}
          </div>
        )}

        {/* Block 1: Directories already detected in other local Agents */}
        <section className="space-y-2.5" aria-label="其他 Agent 已有目录">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-semibold text-ink">其他 Agent 已有目录</span>
            {candidates.length > 0 && (
              <label className="flex h-7 w-44 items-center gap-1.5 rounded-lg border border-line bg-elev/80 px-2 text-ink-muted transition-colors focus-within:border-line-strong focus-within:bg-surface">
                <Search aria-hidden="true" className="h-3 w-3 shrink-0 opacity-70" />
                <input
                  type="search"
                  data-testid="add-project-filter-input"
                  aria-label="筛选目录"
                  value={filterQuery}
                  onChange={(e) => setFilterQuery(e.target.value)}
                  placeholder="筛选目录…"
                  className="min-w-0 flex-1 bg-transparent text-2xs text-ink placeholder:text-ink-faint focus:outline-none"
                />
              </label>
            )}
          </div>

          <div className="max-h-60 divide-y divide-line overflow-y-auto overscroll-contain rounded-xl border border-line bg-paper">
            {discoveredQuery.isLoading && candidates.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-ink-faint">正在扫描本机目录…</div>
            ) : filteredCandidates.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-ink-faint">
                {filterQuery.trim() ? "没有匹配的目录" : "未发现其他 Agent 目录"}
              </div>
            ) : (
              filteredCandidates.map((c) => {
                const pinned = projectByKey.has(normalizePath(c.root_path));
                const busy = busyPath === c.root_path;
                return (
                  <div
                    key={c.root_path}
                    data-testid={`add-project-candidate-${c.name}`}
                    title={formatRuntimeProvenance(c.runtimes, c.root_path)}
                    className="flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-tile-hover/60"
                  >
                    <Folder aria-hidden="true" className="h-4 w-4 shrink-0 text-ink-faint" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-ink">{c.name}</div>
                      <div className="truncate font-mono text-2xs text-ink-faint">
                        {c.root_path}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={pinned ? `移出 ${c.name}` : `添加 ${c.name}`}
                      onClick={() => void handleToggleProject(c.root_path, c.name)}
                      className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2.5 text-2xs font-medium transition-colors disabled:opacity-45 ${
                        pinned
                          ? "border border-line-strong bg-elev text-ink-muted hover:border-danger/40 hover:bg-danger-soft/50 hover:text-danger"
                          : "bg-accent font-semibold text-on-accent hover:bg-accent-deep"
                      }`}
                    >
                      {pinned ? (
                        <>
                          <Check className="h-3 w-3" />
                          <span>已添加</span>
                        </>
                      ) : (
                        <>
                          <Plus className="h-3 w-3" />
                          <span>添加</span>
                        </>
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Block 2: Import a local directory path */}
        <section className="space-y-2 border-t border-line pt-4" aria-label="导入目录">
          <div className="text-xs font-semibold text-ink">导入目录</div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              data-testid="add-project-path-input"
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleAddPath();
                }
              }}
              placeholder="输入目录路径，如 ~/code/my-app"
              className="h-8 min-w-0 flex-1 rounded-lg border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-ink focus:outline-none"
            />
            {hasNativePicker && (
              <button
                type="button"
                data-testid="add-project-pick-btn"
                onClick={() => void handlePickNative()}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line-strong bg-elev px-2.5 text-xs text-ink transition-colors hover:bg-tile-hover"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>选择文件夹</span>
              </button>
            )}
            <button
              type="button"
              data-testid="add-project-submit-btn"
              disabled={!customPath.trim() || busyPath !== null}
              onClick={() => void handleAddPath()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-accent px-3 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>添加</span>
            </button>
          </div>
        </section>
      </div>

      <div className="flex items-center justify-between border-t border-line bg-elev/95 px-5 py-3">
        {onOpenImportSessions ? (
          <button
            type="button"
            data-testid="add-project-import-sessions-btn"
            onClick={onOpenImportSessions}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <span>导入会话</span>
            <ArrowRight className="h-3 w-3" />
          </button>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-8 items-center rounded-lg border border-line-strong bg-elev px-3.5 text-xs font-medium text-ink transition-colors hover:bg-tile-hover"
        >
          完成
        </button>
      </div>
    </ModalShell>
  );
}
