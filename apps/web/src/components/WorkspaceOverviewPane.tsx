import { useMemo, useState, type RefObject } from "react";
import type {
  AgentThread,
  GitFileChange,
  LiveBackgroundTask,
  PrDetailInfo,
  PrSummary,
} from "@conflux/shared";
import {
  Check,
  CheckCircle2,
  Copy,
  FileDiff,
  FileText,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Globe,
  Loader2,
  Network,
  PanelRight,
  Search,
  Terminal,
  X,
} from "lucide-react";
import { AnchoredPopover } from "./AnchoredPopover";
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

export interface OverviewSubagentItem {
  id: string;
  name: string;
  status: "running" | "completed" | "waiting" | "idle";
  subtitle?: string;
  threadId?: string;
}

export interface OverviewPullItem {
  number: number;
  title: string;
  state: string;
  isDraft?: boolean;
}

export interface WorkspaceOverviewDataProps {
  thread: AgentThread;
  branch?: string | null;
  ahead?: number;
  behind?: number;
  isGitRepo?: boolean;
  gitFiles: GitFileChange[];
  pr?: PrDetailInfo | null;
  pulls?: PrSummary[];
  subagents: OverviewSubagentItem[];
  backgroundTasks: LiveBackgroundTask[];
  previewPortLabel?: string;
  onSelectTool: (tool: WorkspaceToolTab) => void;
  onSelectThread: (threadId: string) => void;
  onOpenGraph: () => void;
}

function mergePullItems(pr: PrDetailInfo | null | undefined, pulls: PrSummary[] | undefined): OverviewPullItem[] {
  const out: OverviewPullItem[] = [];
  const seen = new Set<number>();
  if (pr) {
    seen.add(pr.number);
    out.push({ number: pr.number, title: pr.title, state: pr.state, isDraft: pr.is_draft });
  }
  for (const item of pulls ?? []) {
    if (seen.has(item.number)) continue;
    seen.add(item.number);
    out.push({
      number: item.number,
      title: item.title,
      state: item.state,
      isDraft: item.isDraft,
    });
  }
  return out;
}

function PrStateIcon({ state, isDraft }: { state: string; isDraft?: boolean }) {
  const normalized = state.toUpperCase();
  if (normalized === "MERGED") {
    return <GitMerge className="h-3.5 w-3.5 shrink-0 text-purple-400" />;
  }
  if (normalized === "OPEN") {
    return (
      <GitPullRequest
        className={`h-3.5 w-3.5 shrink-0 ${isDraft ? "text-ink-faint" : "text-success"}`}
      />
    );
  }
  return <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-danger/80" />;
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

function CountPill({ count }: { count: number }) {
  return (
    <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-elev px-1.5 py-0.5 font-mono text-2xs leading-none tabular-nums text-ink-faint">
      {count}
    </span>
  );
}

/**
 * Image 1 (Expanded Right Panel Overview):
 * Search pill at top + clean vertical tool actions + hairline-free spacious
 * sections (Changed Files, Pull Requests, Subagents, Background Tasks).
 */
export function WorkspaceOverviewPane({
  thread,
  branch,
  ahead,
  behind,
  isGitRepo,
  gitFiles,
  pr,
  pulls,
  subagents,
  backgroundTasks,
  previewPortLabel = "",
  onSelectTool,
  onSelectThread,
  onOpenGraph,
}: WorkspaceOverviewDataProps) {
  const [query, setQuery] = useState("");
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [showAllPulls, setShowAllPulls] = useState(false);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);

  const needle = query.trim().toLowerCase();
  const allPulls = useMemo(() => mergePullItems(pr, pulls), [pr, pulls]);

  const actions = useMemo(
    () => [
      {
        id: "git" as const,
        testId: "overview-open-git-btn",
        label: "Review",
        keywords: "review git diff pr 变更 审查",
        icon: FileDiff,
        badge: gitFiles.length > 0 ? String(gitFiles.length) : undefined,
      },
      {
        id: "files" as const,
        testId: "overview-open-files-btn",
        label: "Open File",
        keywords: "open file files 文件 浏览",
        icon: FileText,
      },
      {
        id: "term" as const,
        testId: "overview-open-term-btn",
        label: "Terminal",
        keywords: "terminal shell 终端 命令",
        icon: Terminal,
      },
      {
        id: "preview" as const,
        testId: "overview-open-preview-btn",
        label: previewPortLabel ? `Preview ${previewPortLabel.trim()}` : "Preview",
        keywords: "preview web 预览",
        icon: Globe,
      },
    ],
    [gitFiles.length, previewPortLabel],
  );

  const filteredActions = useMemo(
    () =>
      needle
        ? actions.filter(
            (a) =>
              a.label.toLowerCase().includes(needle) || a.keywords.toLowerCase().includes(needle),
          )
        : actions,
    [actions, needle],
  );

  const filteredFiles = useMemo(
    () => (needle ? gitFiles.filter((f) => f.path.toLowerCase().includes(needle)) : gitFiles),
    [gitFiles, needle],
  );

  const filteredPulls = useMemo(
    () =>
      needle
        ? allPulls.filter(
            (p) =>
              p.title.toLowerCase().includes(needle) ||
              `#${p.number}`.includes(needle) ||
              String(p.number).includes(needle),
          )
        : allPulls,
    [allPulls, needle],
  );

  const filteredSubagents = useMemo(
    () =>
      needle
        ? subagents.filter(
            (s) =>
              s.name.toLowerCase().includes(needle) ||
              (s.subtitle ?? "").toLowerCase().includes(needle),
          )
        : subagents,
    [subagents, needle],
  );

  const filteredTasks = useMemo(
    () =>
      needle
        ? backgroundTasks.filter(
            (t) =>
              t.description.toLowerCase().includes(needle) ||
              (t.summary ?? "").toLowerCase().includes(needle) ||
              (t.last_tool_name ?? "").toLowerCase().includes(needle),
          )
        : backgroundTasks,
    [backgroundTasks, needle],
  );

  const visibleFiles = showAllFiles || needle ? filteredFiles : filteredFiles.slice(0, 5);
  const visiblePulls = showAllPulls || needle ? filteredPulls : filteredPulls.slice(0, 5);
  const visibleTasks = showAllTasks || needle ? filteredTasks : filteredTasks.slice(0, 4);

  const copyWorkdir = async () => {
    try {
      await navigator.clipboard.writeText(thread.workdir);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      // ignore clipboard errors in test env
    }
  };

  return (
    <div
      data-testid="workspace-overview-pane"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain bg-paper px-4 py-4 text-xs"
    >
      <div className="mx-auto flex w-full max-w-[540px] flex-1 flex-col space-y-5">
        {/* Top Search Pill (AGY Image 1 style) */}
        <label className="flex h-9 items-center gap-2 rounded-full border border-line-strong bg-surface/80 px-3.5 text-ink-muted transition-colors focus-within:border-accent focus-within:bg-surface">
          <Search className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
          <input
            type="search"
            data-testid="overview-search-input"
            aria-label="搜索标签、文件或 PR"
            placeholder="搜索标签、文件、PR 或任务"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清除搜索"
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint hover:bg-tile-hover hover:text-ink"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </label>

        {/* Primary Vertical Action Rows */}
        {filteredActions.length > 0 && (
          <div className="space-y-0.5">
            {filteredActions.map((act) => {
              const Icon = act.icon;
              return (
                <button
                  key={act.id}
                  type="button"
                  data-testid={act.testId}
                  onClick={() => onSelectTool(act.id)}
                  className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                >
                  <Icon className="h-4 w-4 shrink-0 text-ink-faint" />
                  <span className="min-w-0 flex-1 truncate">{act.label}</span>
                  {act.badge && <CountPill count={Number(act.badge)} />}
                </button>
              );
            })}
          </div>
        )}

        {/* Changed Files */}
        {(filteredFiles.length > 0 || (!needle && isGitRepo !== false)) && (
          <section className="space-y-1.5">
            <div className="flex items-center gap-2 px-2">
              <span className="text-2xs font-medium text-ink-faint">Changed Files</span>
              {filteredFiles.length > 0 && <CountPill count={filteredFiles.length} />}
            </div>
            {visibleFiles.length > 0 ? (
              <div className="space-y-0.5">
                {visibleFiles.map((file) => {
                  const glyph = gitChangeGlyph(file.status);
                  return (
                    <button
                      key={`${file.staged ? "s" : "u"}:${file.path}`}
                      type="button"
                      onClick={() => onSelectTool("git")}
                      className="flex h-7 w-full items-center gap-2.5 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
                    >
                      <span className={`w-3.5 shrink-0 text-center font-mono text-2xs font-semibold ${glyph.cls}`}>
                        {glyph.code}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-muted">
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
                {!needle && filteredFiles.length > 5 && (
                  <button
                    type="button"
                    onClick={() => setShowAllFiles((v) => !v)}
                    className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                  >
                    {showAllFiles ? "收起" : `查看全部 (${filteredFiles.length})`}
                  </button>
                )}
              </div>
            ) : (
              <div className="px-2 text-2xs text-ink-faint">工作区干净</div>
            )}
          </section>
        )}

        {/* Pull Requests */}
        {filteredPulls.length > 0 && (
          <section className="space-y-1.5">
            <div className="flex items-center gap-2 px-2">
              <span className="text-2xs font-medium text-ink-faint">Pull Requests</span>
              <CountPill count={filteredPulls.length} />
            </div>
            <div className="space-y-0.5">
              {visiblePulls.map((item) => (
                <button
                  key={item.number}
                  type="button"
                  onClick={() => onSelectTool("git")}
                  className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
                >
                  <PrStateIcon state={item.state} isDraft={item.isDraft} />
                  <span className="shrink-0 font-mono text-xs font-medium text-ink">
                    #{item.number}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">
                    {item.title}
                  </span>
                </button>
              ))}
              {!needle && filteredPulls.length > 5 && (
                <button
                  type="button"
                  onClick={() => setShowAllPulls((v) => !v)}
                  className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  {showAllPulls ? "收起" : `查看全部 (${filteredPulls.length})`}
                </button>
              )}
            </div>
          </section>
        )}

        {/* Subagents & Peer Calls */}
        {filteredSubagents.length > 0 && (
          <section className="space-y-1.5">
            <div className="flex items-center justify-between px-2">
              <div className="flex items-center gap-2">
                <span className="text-2xs font-medium text-ink-faint">Subagents & 协作</span>
                <CountPill count={filteredSubagents.length} />
              </div>
              <button
                type="button"
                onClick={onOpenGraph}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <Network className="h-3 w-3" />
                <span>图谱</span>
              </button>
            </div>
            <div className="space-y-0.5">
              {filteredSubagents.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => (item.threadId ? onSelectThread(item.threadId) : onOpenGraph())}
                  className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
                >
                  {item.status === "running" ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-success" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">{item.name}</span>
                  {item.subtitle && (
                    <span className="shrink-0 font-mono text-2xs text-ink-faint">{item.subtitle}</span>
                  )}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Background Tasks */}
        {filteredTasks.length > 0 && (
          <section className="space-y-1.5">
            <div className="flex items-center gap-2 px-2">
              <span className="text-2xs font-medium text-ink-faint">Background Tasks</span>
              <CountPill count={filteredTasks.length} />
            </div>
            <div className="space-y-0.5">
              {visibleTasks.map((task) => (
                <div
                  key={task.task_id}
                  className="flex h-7 items-center gap-2 rounded-lg px-2 text-xs text-ink-muted"
                >
                  {task.status === "running" ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  ) : (
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {task.description || task.summary || task.last_tool_name || task.task_id}
                  </span>
                </div>
              ))}
              {!needle && filteredTasks.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllTasks((v) => !v)}
                  className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  {showAllTasks ? "收起" : "See all"}
                </button>
              )}
            </div>
          </section>
        )}

        {/* Empty search state */}
        {needle &&
          filteredActions.length === 0 &&
          filteredFiles.length === 0 &&
          filteredPulls.length === 0 &&
          filteredSubagents.length === 0 &&
          filteredTasks.length === 0 && (
            <div className="py-8 text-center text-2xs text-ink-faint">没有匹配项</div>
          )}

        {/* Quiet environment footer */}
        <div className="mt-auto flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-line/60 pt-3 text-2xs text-ink-faint">
          <span className="inline-flex items-center gap-1 text-ink-muted">
            <RuntimeGlyph runtime={thread.runtime} size={12} />
            <span>{runtimeBaseLabel(thread.runtime)}</span>
          </span>
          {branch && (
            <span className="inline-flex items-center gap-1 font-mono">
              <GitBranch className="h-3 w-3" />
              <span>{branch}</span>
              {(ahead ?? 0) > 0 && <span className="text-success">↑{ahead}</span>}
              {(behind ?? 0) > 0 && <span className="text-warning">↓{behind}</span>}
            </span>
          )}
          <button
            type="button"
            onClick={() => void copyWorkdir()}
            title={`复制工作目录：${thread.workdir}`}
            className="ml-auto inline-flex max-w-full items-center gap-1 truncate font-mono transition-colors hover:text-ink"
          >
            <span className="truncate">{thread.workdir}</span>
            {copiedPath ? (
              <Check className="h-3 w-3 shrink-0 text-success" />
            ) : (
              <Copy className="h-3 w-3 shrink-0" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface WorkspaceOverviewPopoverProps extends WorkspaceOverviewDataProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  onOpenFullPanel: () => void;
}

/**
 * Image 2 (Floating Compact Toggle Overview Panel):
 * Compact frosted-glass card anchored below the top-right Overview toggle when
 * the full split pane is closed. Selecting any row docks into the right panel.
 */
export function WorkspaceOverviewPopover({
  open,
  onClose,
  anchorRef,
  onOpenFullPanel,
  gitFiles,
  pr,
  pulls,
  subagents,
  backgroundTasks,
  previewPortLabel = "",
  onSelectTool,
  onSelectThread,
  onOpenGraph,
}: WorkspaceOverviewPopoverProps) {
  const allPulls = useMemo(() => mergePullItems(pr, pulls), [pr, pulls]);
  const [subagentsExpanded, setSubagentsExpanded] = useState(false);
  const [tasksExpanded, setTasksExpanded] = useState(false);

  const pickTool = (tool: WorkspaceToolTab) => {
    onClose();
    onSelectTool(tool);
  };

  return (
    <AnchoredPopover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      ariaLabel="Overview 浮层面板"
      testId="workspace-overview-popover"
      placement="bottom"
      align="right"
      width={296}
    >
      <div className="max-h-[72vh] overflow-y-auto overscroll-contain divide-y divide-line/60 text-xs">
        {/* Top section: Overview + quick tool rows */}
        <div className="p-2">
          <div className="flex items-center justify-between px-2 pb-1.5 pt-0.5">
            <span className="text-xs font-medium text-ink-muted">Overview</span>
            <button
              type="button"
              data-testid="overview-popover-dock-btn"
              title="在右侧分屏展开完整概览"
              onClick={() => {
                onClose();
                onOpenFullPanel();
              }}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-0.5">
            <button
              type="button"
              data-testid="overview-popover-review-btn"
              onClick={() => pickTool("git")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <FileDiff className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">Review</span>
              {gitFiles.length > 0 && <CountPill count={gitFiles.length} />}
            </button>
            <button
              type="button"
              data-testid="overview-popover-files-btn"
              onClick={() => pickTool("files")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <FileText className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">Files</span>
            </button>
            <button
              type="button"
              data-testid="overview-popover-term-btn"
              onClick={() => pickTool("term")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <Terminal className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">Terminal</span>
            </button>
            <button
              type="button"
              data-testid="overview-popover-preview-btn"
              onClick={() => pickTool("preview")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <Globe className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">Preview</span>
              {previewPortLabel && (
                <span className="font-mono text-2xs text-ink-faint">{previewPortLabel.trim()}</span>
              )}
            </button>
          </div>
        </div>

        {/* Pull Requests section */}
        {allPulls.length > 0 && (
          <div className="p-2">
            <div className="flex items-center gap-2 px-2 pb-1 pt-0.5">
              <span className="text-xs font-medium text-ink-muted">Pull Requests</span>
              <CountPill count={allPulls.length} />
            </div>
            <div className="space-y-0.5">
              {allPulls.slice(0, 4).map((item) => (
                <button
                  key={item.number}
                  type="button"
                  onClick={() => pickTool("git")}
                  className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
                >
                  <PrStateIcon state={item.state} isDraft={item.isDraft} />
                  <span className="shrink-0 font-mono text-xs font-medium text-ink">
                    #{item.number}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">
                    {item.title}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Subagents & Peer Calls */}
        {subagents.length > 0 && (
          <div className="p-2">
            <button
              type="button"
              onClick={() => setSubagentsExpanded((v) => !v)}
              className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
            >
              <span className="text-xs font-medium text-ink-muted">Subagents</span>
              <CountPill count={subagents.length} />
            </button>
            {subagentsExpanded && (
              <div className="mt-0.5 space-y-0.5">
                {subagents.slice(0, 5).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onClose();
                      if (item.threadId) onSelectThread(item.threadId);
                      else onOpenGraph();
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
                  >
                    {item.status === "running" ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-success" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-xs text-ink-muted">
                      {item.name}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Background Tasks */}
        {backgroundTasks.length > 0 && (
          <div className="p-2">
            <button
              type="button"
              onClick={() => setTasksExpanded((v) => !v)}
              className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
            >
              <span className="text-xs font-medium text-ink-muted">Background Tasks</span>
              <CountPill count={backgroundTasks.length} />
            </button>
            {tasksExpanded && (
              <div className="mt-0.5 space-y-0.5">
                {backgroundTasks.slice(0, 5).map((task) => (
                  <div
                    key={task.task_id}
                    className="flex h-7 items-center gap-2 rounded-lg px-2 text-xs text-ink-muted"
                  >
                    {task.status === "running" ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                    ) : (
                      <Terminal className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {task.description || task.summary || task.last_tool_name || task.task_id}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Changed Files preview */}
        {gitFiles.length > 0 && (
          <div className="p-2">
            <div className="flex items-center gap-2 px-2 pb-1 pt-0.5">
              <span className="text-xs font-medium text-ink-muted">Changed Files</span>
              <CountPill count={gitFiles.length} />
            </div>
            <div className="space-y-0.5">
              {gitFiles.slice(0, 4).map((file) => {
                const glyph = gitChangeGlyph(file.status);
                return (
                  <button
                    key={`${file.staged ? "s" : "u"}:${file.path}`}
                    type="button"
                    onClick={() => pickTool("git")}
                    className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
                  >
                    <span className={`w-3 shrink-0 text-center font-mono text-2xs font-semibold ${glyph.cls}`}>
                      {glyph.code}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-muted">
                      {file.path}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </AnchoredPopover>
  );
}
