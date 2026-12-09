import { useEffect, useMemo, useState } from "react";
import type { Project } from "@conflux/shared";
import { FolderOpen, Plus, X } from "lucide-react";
import { api } from "../api";
import { useDiscoveredProjects } from "../hooks";

interface AddProjectModalProps {
  open: boolean;
  projects: Project[];
  onClose: () => void;
  onChanged: () => Promise<void> | void;
}

function normalizePath(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase();
}

export function AddProjectModal({ open, projects, onClose, onChanged }: AddProjectModalProps) {
  const discoveredQuery = useDiscoveredProjects(open);
  const [customPath, setCustomPath] = useState("");
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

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
        runtimes: [],
        session_count: 0,
        recent_session_count: 0,
        last_activity_at: p.updated_at,
      }));
    return [...list, ...extra];
  }, [discoveredQuery.data?.projects, projects]);

  if (!open) return null;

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
    <div
      data-testid="add-project-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="cfx-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="添加项目目录"
        className="cfx-glass-overlay flex max-h-[82vh] w-full max-w-[580px] flex-col overflow-hidden rounded-xl"
      >
        <div className="flex items-center justify-between border-b border-line bg-paper/70 px-4 py-3">
          <h2 className="text-sm font-semibold text-ink">添加项目目录</h2>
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
              data-testid="add-project-submit-btn"
              disabled={!customPath.trim() || busyPath !== null}
              onClick={() => void handleAddPath()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md bg-accent px-3 text-xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>添加</span>
            </button>
          </div>

          {error && (
            <div className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
              {error}
            </div>
          )}

          <div className="text-2xs font-semibold text-ink-muted">候选目录</div>
          <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-paper">
            {discoveredQuery.isLoading && candidates.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-ink-faint">扫描中...</div>
            ) : candidates.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-ink-faint">无候选目录</div>
            ) : (
              candidates.map((c) => {
                const pinned = projectByKey.has(normalizePath(c.root_path));
                const busy = busyPath === c.root_path;
                return (
                  <div
                    key={c.root_path}
                    data-testid={`add-project-candidate-${c.name}`}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                  >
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
                      </div>
                      <div className="truncate font-mono text-2xs text-ink-faint">
                        {c.root_path}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggleProject(c.root_path, c.name)}
                      className={`inline-flex h-6 shrink-0 items-center rounded-md px-2.5 text-2xs font-medium transition-colors disabled:opacity-45 ${
                        pinned
                          ? "border border-line-strong bg-elev text-ink-muted hover:text-ink"
                          : "bg-accent font-semibold text-on-accent hover:bg-accent-deep"
                      }`}
                    >
                      {pinned ? "移出" : "+ 添加"}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="flex justify-end border-t border-line bg-paper/70 px-4 py-2.5">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-md border border-line-strong bg-elev px-3 text-xs font-medium text-ink hover:bg-tile-hover"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
