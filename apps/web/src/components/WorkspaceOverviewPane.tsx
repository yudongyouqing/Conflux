import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type {
  AgentThread,
  GitFileChange,
  LiveBackgroundTask,
  Message,
  PrDetailInfo,
  PrSummary,
} from "@conflux/shared";
import {
  Check,
  CheckCircle2,
  ExternalLink,
  FileDiff,
  FileText,
  GitMerge,
  GitPullRequest,
  Globe,
  Loader2,
  MoreVertical,
  Network,
  PanelRight,
  Search,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { api } from "../api";
import { AnchoredPopover } from "./AnchoredPopover";
import { ParallelResearchCard } from "./ParallelResearchCard";
import type { WorkspaceToolTab } from "./WorkspaceToolPane";

export type OverviewSectionId = "files" | "pulls" | "subagents" | "tasks";

export interface OverviewSectionPrefs {
  files: boolean;
  pulls: boolean;
  subagents: boolean;
  tasks: boolean;
}

const OVERVIEW_SECTIONS_STORAGE_KEY = "conflux.overview-sections";

export const DEFAULT_OVERVIEW_SECTIONS: OverviewSectionPrefs = {
  files: true,
  pulls: true,
  subagents: true,
  tasks: true,
};

export function loadOverviewSectionPrefs(): OverviewSectionPrefs {
  try {
    const raw = window.localStorage.getItem(OVERVIEW_SECTIONS_STORAGE_KEY);
    if (!raw) return DEFAULT_OVERVIEW_SECTIONS;
    const parsed = JSON.parse(raw) as Partial<OverviewSectionPrefs>;
    return {
      files: typeof parsed.files === "boolean" ? parsed.files : true,
      pulls: typeof parsed.pulls === "boolean" ? parsed.pulls : true,
      subagents: typeof parsed.subagents === "boolean" ? parsed.subagents : true,
      tasks: typeof parsed.tasks === "boolean" ? parsed.tasks : true,
    };
  } catch {
    return DEFAULT_OVERVIEW_SECTIONS;
  }
}

export const OVERVIEW_SECTIONS_CHANGED_EVENT = "conflux:overview-sections-changed";

export function emitOverviewSectionPrefsChanged(prefs: OverviewSectionPrefs): void {
  window.dispatchEvent(new CustomEvent<OverviewSectionPrefs>(OVERVIEW_SECTIONS_CHANGED_EVENT, { detail: prefs }));
}

export function saveOverviewSectionPrefs(prefs: OverviewSectionPrefs): void {
  try {
    window.localStorage.setItem(OVERVIEW_SECTIONS_STORAGE_KEY, JSON.stringify(prefs));
  } catch { /* ignore */ }
  emitOverviewSectionPrefsChanged(prefs);
}

// Section visibility is owned by localStorage so Settings toggles apply on every
function useLiveSectionPrefs(): OverviewSectionPrefs {
  const [prefs, setPrefs] = useState<OverviewSectionPrefs>(() => loadOverviewSectionPrefs());
  useEffect(() => {
    const onPrefsChanged = (e: Event) => setPrefs((e as CustomEvent<OverviewSectionPrefs>).detail);
    window.addEventListener(OVERVIEW_SECTIONS_CHANGED_EVENT, onPrefsChanged);
    return () => window.removeEventListener(OVERVIEW_SECTIONS_CHANGED_EVENT, onPrefsChanged);
  }, []);
  return prefs;
}

const SECTION_LABELS: Array<{ id: OverviewSectionId; label: string }> = [
  { id: "pulls", label: "Pull Requests" },
  { id: "subagents", label: "子 Agent 与协作" },
  { id: "tasks", label: "后台任务" },
  { id: "files", label: "变更文件" },
];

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
  sectionPrefs?: OverviewSectionPrefs;
  onToggleSection?: (id: OverviewSectionId) => void;
  onSelectTool: (tool: WorkspaceToolTab) => void;
  onStopTask?: (taskId: string) => Promise<void> | void;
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

function CustomizeSectionsMenu({
  prefs,
  onToggle,
  testIdPrefix,
}: {
  prefs: OverviewSectionPrefs;
  onToggle: (id: OverviewSectionId) => void;
  testIdPrefix: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={`${testIdPrefix}-customize-btn`}
        aria-label="自定义显示区块"
        aria-expanded={open}
        title="自定义显示区块"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
      >
        <MoreVertical className="h-3.5 w-3.5" />
      </button>
      <AnchoredPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        ariaLabel="自定义 Overview 区块"
        testId={`${testIdPrefix}-customize-menu`}
        placement="bottom"
        align="right"
        width={210}
      >
        <div className="p-1.5 text-xs">
          <div className="px-2 py-1 text-2xs font-medium text-ink-faint">显示区块</div>
          {SECTION_LABELS.map((sec) => {
            const checked = prefs[sec.id];
            return (
              <button
                key={sec.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={checked}
                data-testid={`${testIdPrefix}-section-toggle-${sec.id}`}
                onClick={() => onToggle(sec.id)}
                className="flex h-7 w-full items-center justify-between gap-2 rounded-lg px-2 text-left text-xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <span>{sec.label}</span>
                {checked && <Check className="h-3.5 w-3.5 text-accent" />}
              </button>
            );
          })}
        </div>
      </AnchoredPopover>
    </>
  );
}

interface TerminalResumeNoticeState {
  text: string;
  command: string | null;
  copied: boolean;
}

// Unified single-session handoff action: hands the SAME provider session id to
// a native OS terminal. When the host cannot spawn a terminal (headless), the
// notice surfaces the exact copyable resume command instead.
function ResumeTerminalAction({ thread, testId }: { thread: AgentThread; testId: string }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<TerminalResumeNoticeState | null>(null);

  const handleResume = async () => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.resumeThreadInTerminal(thread.id);
      if (res.handed_off_to_terminal) {
        setNotice({ text: "已在系统终端恢复会话", command: null, copied: false });
      } else if (res.launched) {
        setNotice({
          text: res.fallback_reason ?? "已打开系统终端，可粘贴命令恢复会话",
          command: res.command || null,
          copied: false,
        });
      } else {
        setNotice({
          text: res.fallback_reason ?? "无法启动系统终端，可手动执行恢复命令",
          command: res.command || null,
          copied: false,
        });
      }
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), command: null, copied: false });
    } finally {
      setBusy(false);
    }
  };

  const copyCommand = async () => {
    if (!notice?.command) return;
    try {
      await navigator.clipboard.writeText(notice.command);
      setNotice({ ...notice, copied: true });
    } catch {
      // Clipboard unavailable (permissions/headless): the command stays selectable.
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid={testId}
        aria-label="在终端恢复会话"
        title="把当前会话交给系统终端继续（沿用同一会话 ID）"
        disabled={busy}
        onClick={() => void handleResume()}
        className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover focus-visible:bg-tile-hover focus-visible:outline-none disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-ink-muted" />
        ) : (
          <ExternalLink className="h-4 w-4 shrink-0 text-ink-muted" />
        )}
        <span className="flex-1">在终端恢复会话</span>
      </button>
      {notice && (
        <div
          data-testid="overview-resume-terminal-notice"
          className="mx-1 mt-0.5 rounded-lg bg-tile/70 px-2 py-1.5 text-2xs text-ink-muted"
        >
          <div className="flex items-start gap-1.5">
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            {notice.command && (
              <button
                type="button"
                data-testid="overview-resume-terminal-copy-btn"
                onClick={() => void copyCommand()}
                className="shrink-0 rounded px-1 py-0.5 text-2xs text-accent transition-colors hover:bg-tile-hover"
              >
                {notice.copied ? "已复制" : "复制"}
              </button>
            )}
          </div>
          {notice.command && (
            <code
              data-testid="overview-resume-terminal-command"
              className="mt-1 block break-all font-mono text-2xs text-ink"
            >
              {notice.command}
            </code>
          )}
        </div>
      )}
    </>
  );
}

// Image 1 (Expanded Right Panel Overview / New Tab search hub):
export function WorkspaceOverviewPane({
  thread,
  isGitRepo,
  gitFiles,
  pr,
  pulls,
  subagents,
  backgroundTasks,
  previewPortLabel = "",
  onSelectTool,
  onStopTask,
  onSelectThread,
  onOpenGraph,
}: WorkspaceOverviewDataProps) {
  const sectionPrefs = useLiveSectionPrefs();
  const [query, setQuery] = useState("");
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [showAllPulls, setShowAllPulls] = useState(false);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [stoppingTaskId, setStoppingTaskId] = useState<string | null>(null);

  const toggleSection = (id: OverviewSectionId) => {
    saveOverviewSectionPrefs({ ...sectionPrefs, [id]: !sectionPrefs[id] });
  };

  const needle = query.trim().toLowerCase();
  const allPulls = useMemo(() => mergePullItems(pr, pulls), [pr, pulls]);

  const orderedTasks = useMemo(() => {
    const running = backgroundTasks.filter((t) => t.status === "running");
    const rest = backgroundTasks.filter((t) => t.status !== "running");
    return [...running, ...rest];
  }, [backgroundTasks]);

  const actions = useMemo(
    () => [
      {
        id: "git" as const,
        testId: "overview-open-git-btn",
        label: "变更审查",
        keywords: "review git diff pr 变更 审查",
        icon: FileDiff,
        kind: "tool" as const,
      },
      {
        id: "files" as const,
        testId: "overview-open-files-btn",
        label: "打开文件",
        keywords: "open file files 文件 浏览",
        icon: FileText,
        kind: "tool" as const,
      },
      {
        id: "term" as const,
        testId: "overview-open-term-btn",
        label: "终端",
        keywords: "terminal shell 终端 命令",
        icon: Terminal,
        kind: "tool" as const,
      },
      {
        id: "term-resume" as const,
        testId: "overview-open-resume-terminal-btn",
        label: "在终端恢复会话",
        keywords: "terminal resume 恢复 终端 会话 handoff",
        icon: ExternalLink,
        kind: "resume" as const,
      },
      {
        id: "preview" as const,
        testId: "overview-open-preview-btn",
        label: previewPortLabel ? `预览 ${previewPortLabel.trim()}` : "预览",
        keywords: "preview web 预览",
        icon: Globe,
        kind: "tool" as const,
      },
    ],
    [previewPortLabel],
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
        ? orderedTasks.filter(
            (t) =>
              t.description.toLowerCase().includes(needle) ||
              (t.summary ?? "").toLowerCase().includes(needle) ||
              (t.last_tool_name ?? "").toLowerCase().includes(needle),
          )
        : orderedTasks,
    [orderedTasks, needle],
  );

  const visibleFiles = showAllFiles || needle ? filteredFiles : filteredFiles.slice(0, 4);
  const visiblePulls = showAllPulls || needle ? filteredPulls : filteredPulls.slice(0, 4);
  const visibleTasks = showAllTasks || needle ? filteredTasks : filteredTasks.slice(0, 4);

  const handleStopTask = async (taskId: string) => {
    if (!onStopTask || stoppingTaskId) return;
    setStoppingTaskId(taskId);
    try {
      await onStopTask(taskId);
    } finally {
      setStoppingTaskId(null);
    }
  };

  return (
    <div
      data-testid="workspace-overview-pane"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain bg-paper px-4 py-4 text-xs"
    >
      <div className="mx-auto flex w-full max-w-[540px] flex-1 flex-col space-y-5">
        <div className="flex items-center gap-1.5">
          <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full border border-line-strong bg-surface/80 px-3.5 text-ink-muted transition-colors focus-within:border-accent focus-within:bg-surface">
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
          <CustomizeSectionsMenu
            prefs={sectionPrefs}
            onToggle={toggleSection}
            testIdPrefix="overview-pane"
          />
        </div>

        {filteredActions.length > 0 && (
          <div className="space-y-0.5">
            {filteredActions.map((act) => {
              if (act.kind === "resume") {
                return (
                  <ResumeTerminalAction
                    key={`resume-terminal-${thread.id}`}
                    thread={thread}
                    testId={act.testId}
                  />
                );
              }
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
                </button>
              );
            })}
          </div>
        )}

        {(sectionPrefs.files || Boolean(needle)) && (filteredFiles.length > 0 || (!needle && isGitRepo !== false)) && (
          <section data-testid="overview-section-files" className="space-y-1.5">
            <div className="flex items-center gap-2 px-2">
              <span className="text-2xs font-medium text-ink-faint">变更文件</span>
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
                    </button>
                  );
                })}
                {!needle && filteredFiles.length > 4 && (
                  <button
                    type="button"
                    onClick={() => setShowAllFiles((v) => !v)}
                    className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                  >
                    {showAllFiles ? "收起" : "展开全部"}
                  </button>
                )}
              </div>
            ) : (
              <div className="px-2 text-2xs text-ink-faint">工作区干净</div>
            )}
          </section>
        )}

        {(sectionPrefs.pulls || Boolean(needle)) && filteredPulls.length > 0 && (
          <section data-testid="overview-section-pulls" className="space-y-1.5">
            <div className="flex items-center gap-2 px-2">
              <span className="text-2xs font-medium text-ink-faint">Pull Requests</span>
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
              {!needle && filteredPulls.length > 4 && (
                <button
                  type="button"
                  data-testid="overview-pulls-see-all-btn"
                  onClick={() => setShowAllPulls((v) => !v)}
                  className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  {showAllPulls ? "收起" : "展开全部"}
                </button>
              )}
            </div>
          </section>
        )}

        {(sectionPrefs.subagents || Boolean(needle)) && filteredSubagents.length > 0 && (
          <section data-testid="overview-section-subagents" className="space-y-1.5">
            <div className="flex items-center justify-between px-2">
              <span className="text-2xs font-medium text-ink-faint">子 Agent 与协作</span>
              <button
                type="button"
                onClick={onOpenGraph}
                className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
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

        {(sectionPrefs.tasks || Boolean(needle)) && filteredTasks.length > 0 && (
          <section data-testid="overview-section-tasks" className="space-y-1.5">
            <div className="flex items-center gap-2 px-2">
              <span className="text-2xs font-medium text-ink-faint">后台任务</span>
            </div>
            <div className="space-y-0.5">
              {visibleTasks.map((task) => (
                <div
                  key={task.task_id}
                  className="group flex h-7 items-center gap-2 rounded-lg px-2 text-xs text-ink-muted transition-colors hover:bg-tile-hover"
                >
                  {task.status === "running" ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  ) : (
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {task.description || task.summary || task.last_tool_name || task.task_id}
                  </span>
                  {task.status === "running" && onStopTask && (
                    <button
                      type="button"
                      data-testid={`overview-stop-task-${task.task_id}`}
                      disabled={stoppingTaskId === task.task_id}
                      title="停止后台任务"
                      onClick={() => void handleStopTask(task.task_id)}
                      className="inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-2xs text-danger opacity-0 transition-opacity hover:bg-danger-soft group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-50"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" />
                      <span>停止</span>
                    </button>
                  )}
                </div>
              ))}
              {!needle && filteredTasks.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllTasks((v) => !v)}
                  className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  {showAllTasks ? "收起" : "展开全部"}
                </button>
              )}
            </div>
          </section>
        )}

        {needle &&
          filteredActions.length === 0 &&
          filteredFiles.length === 0 &&
          filteredPulls.length === 0 &&
          filteredSubagents.length === 0 &&
          filteredTasks.length === 0 && (
            <div className="py-8 text-center text-2xs text-ink-faint">没有匹配项</div>
          )}
      </div>
    </div>
  );
}

export interface WorkspaceOverviewPopoverProps extends WorkspaceOverviewDataProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  peerCalls?: Message[];
  onInterruptThread?: (threadId: string) => void | Promise<void>;
  onClose: () => void;
  onOpenFullPanel: () => void;
}

// Floating Card Overview Popover paired with bottom-right Parallel Research Execution Card:
export function WorkspaceOverviewPopover({
  open,
  anchorRef,
  peerCalls,
  onInterruptThread,
  onClose,
  onOpenFullPanel,
  thread,
  gitFiles,
  pr,
  pulls,
  subagents,
  backgroundTasks,
  previewPortLabel = "",
  onSelectTool,
  onStopTask,
  onSelectThread,
  onOpenGraph,
}: WorkspaceOverviewPopoverProps) {
  const sectionPrefs = useLiveSectionPrefs();
  const researchCardRef = useRef<HTMLDivElement>(null);
  const ignoreOutsideRefs = useMemo(() => [researchCardRef], []);
  const allPulls = useMemo(() => mergePullItems(pr, pulls), [pr, pulls]);
  const [subagentsExpanded, setSubagentsExpanded] = useState(false);
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const [pullsExpanded, setPullsExpanded] = useState(false);
  const [filesExpanded, setFilesExpanded] = useState(false);

  const toggleSection = (id: OverviewSectionId) => {
    saveOverviewSectionPrefs({ ...sectionPrefs, [id]: !sectionPrefs[id] });
  };

  const pickTool = (tool: WorkspaceToolTab) => {
    onClose();
    onSelectTool(tool);
  };

  const topMaxHeight =
    typeof window !== "undefined"
      ? Math.max(180, Math.min(288, Math.floor(window.innerHeight * 0.36)))
      : 280;

  return (
    <>
      <AnchoredPopover
        open={open}
        onClose={onClose}
        anchorRef={anchorRef}
        ignoreOutsideRefs={ignoreOutsideRefs}
        ariaLabel="概览卡片"
        testId="workspace-overview-popover"
        placement="bottom"
        align="right"
        width={348}
        fixedRightPx={16}
        maxHeightPx={topMaxHeight}
        flush
      >
        <div className="flex max-h-[min(36vh,288px)] flex-col overflow-y-auto overscroll-contain divide-y divide-line/60 text-xs">
        <div className="p-2">
          <div className="flex items-center justify-between px-2 pb-1.5 pt-0.5">
            <span className="text-xs font-medium text-ink-muted">概览</span>
            <div className="flex items-center gap-0.5">
              <CustomizeSectionsMenu
                prefs={sectionPrefs}
                onToggle={toggleSection}
                testIdPrefix="overview-popover"
              />
              <button
                type="button"
                data-testid="overview-popover-dock-btn"
                aria-label="在右侧分屏展开完整概览"
                title="在右侧分屏展开完整概览"
                onClick={() => {
                  onClose();
                  onOpenFullPanel();
                }}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <PanelRight className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-testid="overview-popover-close-btn"
                aria-label="关闭概览"
                title="关闭概览"
                onClick={onClose}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="space-y-0.5">
            <button
              type="button"
              data-testid="overview-popover-review-btn"
              onClick={() => pickTool("git")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <FileDiff className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">变更审查</span>
            </button>
            <button
              type="button"
              data-testid="overview-popover-files-btn"
              onClick={() => pickTool("files")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <FileText className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">打开文件</span>
            </button>
            <button
              type="button"
              data-testid="overview-popover-term-btn"
              onClick={() => pickTool("term")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <Terminal className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">终端</span>
            </button>
            <ResumeTerminalAction
              key={`resume-terminal-${thread.id}`}
              thread={thread}
              testId="overview-popover-resume-terminal-btn"
            />
            <button
              type="button"
              data-testid="overview-popover-preview-btn"
              onClick={() => pickTool("preview")}
              className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-ink transition-colors hover:bg-tile-hover"
            >
              <Globe className="h-4 w-4 shrink-0 text-ink-muted" />
              <span className="flex-1">预览</span>
              {previewPortLabel && (
                <span className="font-mono text-2xs text-ink-faint">{previewPortLabel.trim()}</span>
              )}
            </button>
          </div>
        </div>

        {sectionPrefs.pulls && allPulls.length > 0 && (
          <div className="p-2">
            <div className="flex items-center gap-2 px-2 pb-1 pt-0.5">
              <span className="text-xs font-medium text-ink-muted">Pull Requests</span>
            </div>
            <div className="space-y-0.5">
              {(pullsExpanded ? allPulls : allPulls.slice(0, 4)).map((item) => (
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
              {allPulls.length > 4 && (
                <button
                  type="button"
                  data-testid="overview-popover-pulls-see-all-btn"
                  onClick={() => setPullsExpanded((v) => !v)}
                  className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  {pullsExpanded ? "收起" : "展开全部"}
                </button>
              )}
            </div>
          </div>
        )}

        {sectionPrefs.subagents && subagents.length > 0 && (
          <div className="p-2">
            <button
              type="button"
              onClick={() => setSubagentsExpanded((v) => !v)}
              className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
            >
              <span className="text-xs font-medium text-ink-muted">子 Agent 与协作</span>
            </button>
            {subagentsExpanded && (
              <div className="mt-0.5 space-y-0.5">
                {subagents.slice(0, 4).map((item) => (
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

        {sectionPrefs.tasks && backgroundTasks.length > 0 && (
          <div className="p-2">
            <button
              type="button"
              onClick={() => setTasksExpanded((v) => !v)}
              className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-tile-hover"
            >
              <span className="text-xs font-medium text-ink-muted">后台任务</span>
            </button>
            {(tasksExpanded || backgroundTasks.some((t) => t.status === "running")) && (
              <div className="mt-0.5 space-y-0.5">
                {backgroundTasks
                  .filter((t) => tasksExpanded || t.status === "running")
                  .slice(0, 4)
                  .map((task) => (
                    <div
                      key={task.task_id}
                      className="group flex h-7 items-center gap-2 rounded-lg px-2 text-xs text-ink-muted hover:bg-tile-hover"
                    >
                      {task.status === "running" ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                      ) : (
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {task.description || task.summary || task.last_tool_name || task.task_id}
                      </span>
                      {task.status === "running" && onStopTask && (
                        <button
                          type="button"
                          title="停止后台任务"
                          onClick={() => void onStopTask(task.task_id)}
                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-danger opacity-0 transition-opacity hover:bg-danger-soft group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                        </button>
                      )}
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}

        {sectionPrefs.files && gitFiles.length > 0 && (
          <div className="p-2">
            <div className="flex items-center gap-2 px-2 pb-1 pt-0.5">
              <span className="text-xs font-medium text-ink-muted">变更文件</span>
            </div>
            <div className="space-y-0.5">
              {(filesExpanded ? gitFiles : gitFiles.slice(0, 4)).map((file) => {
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
              {gitFiles.length > 4 && (
                <button
                  type="button"
                  data-testid="overview-popover-files-see-all-btn"
                  onClick={() => setFilesExpanded((v) => !v)}
                  className="px-2 py-1 text-2xs text-ink-faint transition-colors hover:text-ink"
                >
                  {filesExpanded ? "收起" : "展开全部"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      </AnchoredPopover>
      <ParallelResearchCard
        open={open}
        cardRef={researchCardRef}
        thread={thread}
        subagents={subagents}
        backgroundTasks={backgroundTasks}
        peerCalls={peerCalls}
        onStopTask={onStopTask}
        onInterruptThread={onInterruptThread}
        onSelectThread={onSelectThread}
        onClose={onClose}
      />
    </>
  );
}
