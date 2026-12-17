import { useState } from "react";
import type { AgentThread, GitFileChange, PrDetailInfo } from "@conflux/shared";
import {
  Check,
  ChevronRight,
  Copy,
  Folder,
  GitBranch,
  GitPullRequest,
  Globe,
  Network,
  Terminal,
} from "lucide-react";
import { RuntimeGlyph, runtimeBaseLabel } from "./brand-icons";
import type { WorkspaceToolTab } from "./WorkspaceToolPane";

export interface OverviewRelatedCall {
  id: number;
  partnerId: string;
  partnerName: string;
  status: string;
  hop: number;
  question?: string;
}

export interface WorkspaceOverviewPaneProps {
  thread: AgentThread;
  branch?: string | null;
  ahead?: number;
  behind?: number;
  isGitRepo?: boolean;
  gitFiles: GitFileChange[];
  pr?: PrDetailInfo | null;
  relatedCalls: OverviewRelatedCall[];
  previewPortLabel?: string;
  onSelectTool: (tool: WorkspaceToolTab) => void;
  onSelectThread: (threadId: string) => void;
  onOpenGraph: () => void;
}

function statusDisplay(thread: AgentThread): { label: string; dotClass: string } {
  if ((thread.pending_approvals ?? 0) > 0 || thread.state === "waiting_approval") {
    return { label: "待审批", dotClass: "bg-warning" };
  }
  if (thread.lock?.reason === "waiting_user_input") {
    return { label: "等待选择", dotClass: "bg-warning" };
  }
  if (thread.state === "error") {
    return { label: "异常", dotClass: "bg-danger" };
  }
  if (thread.state === "running" || thread.lock?.locked) {
    return { label: "运行中", dotClass: "bg-success animate-pulse" };
  }
  if (thread.live) {
    return { label: "在线", dotClass: "bg-success" };
  }
  return { label: "空闲", dotClass: "bg-ink-faint/60" };
}

function gitChangeGlyph(status: GitFileChange["status"]): { code: string; cls: string } {
  switch (status) {
    case "added":
      return { code: "A", cls: "text-success" };
    case "deleted":
      return { code: "D", cls: "text-danger" };
    case "renamed":
      return { code: "R", cls: "text-info" };
    case "untracked":
      return { code: "?", cls: "text-ink-faint" };
    case "conflicted":
      return { code: "!", cls: "text-danger" };
    default:
      return { code: "M", cls: "text-warning" };
  }
}

export function WorkspaceOverviewPane({
  thread,
  branch,
  ahead,
  behind,
  isGitRepo,
  gitFiles,
  pr,
  relatedCalls,
  previewPortLabel = "",
  onSelectTool,
  onSelectThread,
  onOpenGraph,
}: WorkspaceOverviewPaneProps) {
  const [copiedPath, setCopiedPath] = useState(false);
  const st = statusDisplay(thread);
  const previewFiles = gitFiles.slice(0, 8);
  const prPassed = pr ? pr.checks.filter((c) => c.status === "pass").length : 0;
  const prFailed = pr ? pr.checks.filter((c) => c.status === "fail").length : 0;

  const copyWorkdir = async () => {
    try {
      await navigator.clipboard.writeText(thread.workdir);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      // ignore clipboard errors in non-secure test environments
    }
  };

  return (
    <div
      data-testid="workspace-overview-pane"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain divide-y divide-line/60 bg-paper text-xs"
    >
      {/* 1. Session status & environment */}
      <section className="space-y-2.5 px-4 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex min-w-0 items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${st.dotClass}`} aria-hidden="true" />
            <span className="font-semibold text-ink">{st.label}</span>
            <span className="text-ink-faint">·</span>
            <span className="inline-flex min-w-0 items-center gap-1.5 text-ink-muted">
              <RuntimeGlyph runtime={thread.runtime} size={13} />
              <span className="truncate">{runtimeBaseLabel(thread.runtime)}</span>
            </span>
          </div>
          {thread.model && (
            <span className="max-w-[48%] truncate font-mono text-2xs text-ink-faint" title={thread.model}>
              {thread.model}
            </span>
          )}
        </div>

        <div className="space-y-1.5 text-2xs text-ink-muted">
          {branch && (
            <div className="flex items-center gap-1.5">
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
              <span className="truncate font-mono text-ink">{branch}</span>
              {(ahead ?? 0) > 0 && (
                <span className="font-mono tabular-nums text-success">↑{ahead}</span>
              )}
              {(behind ?? 0) > 0 && (
                <span className="font-mono tabular-nums text-warning">↓{behind}</span>
              )}
              {thread.worktree_path && (
                <span className="rounded bg-elev px-1.5 py-0.5 text-2xs text-ink-faint">Worktree</span>
              )}
            </div>
          )}

          <div className="flex items-center gap-1.5">
            <Folder className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
            <span className="min-w-0 flex-1 truncate font-mono text-ink-faint" title={thread.workdir}>
              {thread.workdir}
            </span>
            <button
              type="button"
              onClick={() => void copyWorkdir()}
              title="复制工作目录路径"
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
            >
              {copiedPath ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
            </button>
          </div>
        </div>
      </section>

      {/* 2. Changes & Pull Request */}
      <section className="space-y-2 px-4 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs font-semibold text-ink-muted">
            变更与 PR
            {gitFiles.length > 0 && (
              <span className="ml-1.5 font-mono tabular-nums text-ink-faint">{gitFiles.length}</span>
            )}
          </span>
          <button
            type="button"
            data-testid="overview-open-git-btn"
            onClick={() => onSelectTool("git")}
            className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-2xs text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <span>查看 Diff</span>
            <ChevronRight className="h-3 w-3" />
          </button>
        </div>

        {pr && (
          <button
            type="button"
            onClick={() => onSelectTool("git")}
            className="flex w-full items-center justify-between gap-2 rounded-lg bg-elev/70 px-2.5 py-2 text-left transition-colors hover:bg-tile-hover"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-success" />
              <span className="shrink-0 font-mono font-medium text-ink">#{pr.number}</span>
              <span className="truncate text-ink-muted">{pr.title}</span>
            </span>
            {pr.checks.length > 0 && (
              <span
                className={`shrink-0 font-mono text-2xs tabular-nums ${
                  prFailed > 0 ? "text-danger" : prPassed === pr.checks.length ? "text-success" : "text-warning"
                }`}
              >
                {prPassed}/{pr.checks.length}
              </span>
            )}
          </button>
        )}

        {previewFiles.length > 0 ? (
          <div className="space-y-0.5">
            {previewFiles.map((file) => {
              const glyph = gitChangeGlyph(file.status);
              return (
                <button
                  key={`${file.staged ? "s" : "u"}:${file.path}`}
                  type="button"
                  onClick={() => onSelectTool("git")}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-tile-hover"
                >
                  <span className={`w-3 shrink-0 text-center font-mono text-2xs font-semibold ${glyph.cls}`}>
                    {glyph.code}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-muted">
                    {file.path}
                  </span>
                  {(file.additions !== undefined || file.deletions !== undefined) && (
                    <span className="shrink-0 font-mono text-2xs tabular-nums text-ink-faint">
                      {file.additions ? <span className="text-success">+{file.additions}</span> : null}
                      {file.additions && file.deletions ? " " : null}
                      {file.deletions ? <span className="text-danger">-{file.deletions}</span> : null}
                    </span>
                  )}
                </button>
              );
            })}
            {gitFiles.length > previewFiles.length && (
              <button
                type="button"
                onClick={() => onSelectTool("git")}
                className="w-full px-2 py-1 text-left text-2xs text-ink-faint transition-colors hover:text-ink"
              >
                其余 {gitFiles.length - previewFiles.length} 个文件…
              </button>
            )}
          </div>
        ) : (
          <div className="text-2xs text-ink-faint">
            {isGitRepo === false ? "非 Git 仓库" : "工作区干净"}
          </div>
        )}
      </section>

      {/* 3. Related Peer Calls (only shown when calls exist for this thread) */}
      {relatedCalls.length > 0 && (
        <section className="space-y-2 px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-semibold text-ink-muted">
              协作会话
              <span className="ml-1.5 font-mono tabular-nums text-ink-faint">{relatedCalls.length}</span>
            </span>
            <button
              type="button"
              onClick={onOpenGraph}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
            >
              <Network className="h-3 w-3" />
              <span>图谱</span>
            </button>
          </div>
          <div className="space-y-1">
            {relatedCalls.slice(0, 5).map((call) => (
              <button
                key={call.id}
                type="button"
                onClick={() => onSelectThread(call.partnerId)}
                className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-tile-hover"
              >
                <span className="min-w-0 flex-1 truncate text-ink">{call.partnerName}</span>
                <span className="shrink-0 font-mono text-2xs text-info">
                  {call.status === "open" ? `通话中 · hop ${call.hop}` : call.status}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* 4. Direct workspace tool actions */}
      <section className="space-y-2 px-4 py-3.5">
        <span className="block text-2xs font-semibold text-ink-muted">工具面板</span>
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            data-testid="overview-open-term-btn"
            onClick={() => onSelectTool("term")}
            className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-elev/80 px-2 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <Terminal className="h-3.5 w-3.5" />
            <span>终端</span>
          </button>
          <button
            type="button"
            data-testid="overview-open-files-btn"
            onClick={() => onSelectTool("files")}
            className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-elev/80 px-2 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <Folder className="h-3.5 w-3.5" />
            <span>文件</span>
          </button>
          <button
            type="button"
            data-testid="overview-open-preview-btn"
            onClick={() => onSelectTool("preview")}
            className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-elev/80 px-2 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
          >
            <Globe className="h-3.5 w-3.5" />
            <span className="truncate">预览{previewPortLabel}</span>
          </button>
        </div>
      </section>
    </div>
  );
}
