import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentThread, GitFileChange, GitReviewScope } from "@conflux/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  Folder,
  FolderOpen,
  GitBranch,
  MessageSquarePlus,
  PanelLeft,
  RotateCcw,
  Rows3,
  Send,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { api, readWorktreeDirtyRefusal } from "../api";
import { useThreadGitDiff, useThreadGitStatus, useThreadPrDetail } from "../hooks";
import { AnchoredPopover } from "./AnchoredPopover";
import { GitPrPopover } from "./GitPrPopover";
import { usePulls } from "./PullRequestPicker";
import {
  buildHighlightedLineMap,
  buildSplitRows,
  ensureHighlighter,
  fileStatusBadge,
  formatAnnotationPrompt,
  getLoadedHighlighter,
  parseStructuredUnifiedDiff,
  type HighlightFn,
  type InlineDiffNote,
  type ParsedDiffLine,
} from "./git-diff-parser";

interface GitReviewPaneProps {
  thread: AgentThread;
  layout: "split" | "full";
  onCheckoutPr?: (dir: string, number: number) => void;
  onOpenThread?: (id: string) => void;
  onSendPromptToAgent: (promptText: string) => Promise<void> | void;
}

const SCOPE_OPTIONS: Array<{ id: GitReviewScope; label: string; desc: string }> = [
  { id: "uncommitted", label: "Uncommitted", desc: "当前未提交的工作区与暂存改动" },
  { id: "branch", label: "Branch", desc: "相对基线分支的累计全部改动" },
  { id: "agent", label: "Agent Edits", desc: "仅本会话 Agent 修改的文件" },
];

// View state persists across tab switches and session switches so an explicit
// user choice (e.g. Split) never snaps back to the layout-derived default.
const REVIEW_VIEW_MODE_KEY = "conflux.review-view-mode";
const REVIEW_TREE_OPEN_KEY = "conflux.review-tree-open";
const REVIEW_SCOPE_KEY = "conflux.review-scope";

function loadStoredString(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function saveStoredString(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage quota errors
  }
}

export function GitReviewPane({
  thread,
  layout,
  onCheckoutPr,
  onOpenThread,
  onSendPromptToAgent,
}: GitReviewPaneProps) {
  const qc = useQueryClient();
  const [reviewScope, setReviewScope] = useState<GitReviewScope>(() => {
    const saved = loadStoredString(REVIEW_SCOPE_KEY);
    return saved === "branch" || saved === "agent" ? saved : "uncommitted";
  });
  const [selectedGitFile, setSelectedGitFile] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"unified" | "split">(() => {
    const saved = loadStoredString(REVIEW_VIEW_MODE_KEY);
    if (saved === "unified" || saved === "split") return saved;
    return layout === "full" ? "split" : "unified";
  });
  const [treeOpen, setTreeOpen] = useState<boolean>(() => {
    const saved = loadStoredString(REVIEW_TREE_OPEN_KEY);
    if (saved === "true") return true;
    if (saved === "false") return false;
    return layout === "full";
  });
  const hasStoredTreePrefRef = useRef(loadStoredString(REVIEW_TREE_OPEN_KEY) !== null);
  const userToggledTreeRef = useRef(false);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});

  // Toolbar popovers
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [commitMenuOpen, setCommitMenuOpen] = useState(false);
  const [prMenuOpen, setPrMenuOpen] = useState(false);
  const scopeBtnRef = useRef<HTMLButtonElement | null>(null);
  const commitBtnRef = useRef<HTMLButtonElement | null>(null);
  const prBtnRef = useRef<HTMLButtonElement | null>(null);

  // Git action & inline annotation state
  const [commitMsg, setCommitMsg] = useState("");
  const [gitBusy, setGitBusy] = useState(false);
  const [gitNotice, setGitNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRevertFile, setConfirmRevertFile] = useState<string | null>(null);
  // Set when the server refused merge/cleanup with 409 WORKTREE_DIRTY; count
  // is null when dirtiness could not be verified (crashed git state).
  const [dirtyGuard, setDirtyGuard] = useState<{
    kind: "mergePr" | "cleanup";
    count: number | null;
  } | null>(null);
  const [annotatingRowIdx, setAnnotatingRowIdx] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [queuedNotes, setQueuedNotes] = useState<InlineDiffNote[]>([]);

  // Lazy syntax highlighter
  const [highlighter, setHighlighter] = useState<HighlightFn | null>(() => getLoadedHighlighter());
  useEffect(() => {
    if (highlighter) return;
    let active = true;
    void ensureHighlighter().then((fn) => {
      if (active) setHighlighter(() => fn);
    });
    return () => {
      active = false;
    };
  }, [highlighter]);

  // Layout-driven default only applies while neither an explicit toggle nor a
  // stored preference exists.
  useEffect(() => {
    if (!userToggledTreeRef.current && !hasStoredTreePrefRef.current) {
      setTreeOpen(layout === "full");
    }
  }, [layout]);

  const gitStatus = useThreadGitStatus(thread.id, reviewScope);
  const gitDiff = useThreadGitDiff(thread.id, selectedGitFile, reviewScope);
  const currentPr = useThreadPrDetail(thread.id);
  const picker = usePulls(thread.id);
  const selectedPrSummary = picker.selected;
  const browsingPr = Boolean(selectedPrSummary && selectedPrSummary.url !== currentPr.data?.pr?.url);
  const pickedPr = useQuery({
    queryKey: ["thread-pr-detail", thread.id, selectedPrSummary?.url],
    queryFn: () => api.getPrDetail(thread.id, selectedPrSummary!.number),
    enabled: browsingPr,
    staleTime: 30_000,
  });
  const prDetail = browsingPr ? pickedPr : currentPr;
  const pr = prDetail.data?.pr ?? null;

  const status = gitStatus.data;
  const files = useMemo(() => status?.files ?? [], [status?.files]);
  const fileByPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const totalAdd =
    typeof status?.total_additions === "number"
      ? status.total_additions
      : files.reduce((s, f) => s + (f.additions ?? 0), 0);
  const totalDel =
    typeof status?.total_deletions === "number"
      ? status.total_deletions
      : files.reduce((s, f) => s + (f.deletions ?? 0), 0);

  const parsedFiles = useMemo(
    () =>
      parseStructuredUnifiedDiff(gitDiff.data?.diff ?? "", selectedGitFile || files[0]?.path || "diff"),
    [gitDiff.data?.diff, selectedGitFile, files],
  );

  // Memoize highlighted HTML per diff line so large multi-file diffs never thrash LRU cache on re-renders.
  const highlightedLines = useMemo(
    () => buildHighlightedLineMap(parsedFiles, highlighter),
    [parsedFiles, highlighter],
  );

  const directoryGroups = useMemo(() => {
    const groups = new Map<string, GitFileChange[]>();
    for (const f of files) {
      const normalized = f.path.replace(/\\/g, "/");
      const slash = normalized.lastIndexOf("/");
      const dir = slash > 0 ? normalized.slice(0, slash) : ".";
      const arr = groups.get(dir) ?? [];
      arr.push(f);
      groups.set(dir, arr);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [files]);

  useEffect(() => {
    setSelectedGitFile(null);
    setAnnotatingRowIdx(null);
    setNoteDraft("");
    setQueuedNotes([]);
    setGitNotice(null);
    setConfirmRevertFile(null);
    setDirtyGuard(null);
  }, [thread.id]);

  const agentShortName = thread.name || thread.runtime;
  const isUncommitted = reviewScope === "uncommitted";

  const invalidateGit = () => {
    void qc.invalidateQueries({ queryKey: ["thread-git-status", thread.id] });
    void qc.invalidateQueries({ queryKey: ["thread-git-diff", thread.id] });
    void qc.invalidateQueries({ queryKey: ["thread-pr-detail", thread.id] });
    void qc.invalidateQueries({ queryKey: ["thread-pulls", thread.id] });
    void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
  };

  const runGitAction = async (
    fn: () => Promise<{ ok: boolean; message: string } | void>,
    dirtyKind?: "mergePr" | "cleanup",
  ) => {
    setGitBusy(true);
    setGitNotice(null);
    setDirtyGuard(null);
    try {
      const res = await fn();
      if (res) setGitNotice({ ok: res.ok, text: res.message });
      invalidateGit();
      return res?.ok ?? true;
    } catch (err) {
      const refusal = readWorktreeDirtyRefusal(err);
      if (refusal && dirtyKind) {
        setDirtyGuard({ kind: dirtyKind, count: refusal.count });
      } else {
        setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
      }
      return false;
    } finally {
      setGitBusy(false);
    }
  };

  // Each guarded action is defined once with a `force` param so the dirty-guard
  // retry can never drift from the normal (non-forced) request shape.
  const runMergePr = (force = false) =>
    runGitAction(
      () =>
        api.mergeGitPr(thread.id, {
          method: "squash",
          cleanup_worktree: Boolean(thread.worktree_path),
          ...(force ? { force: true } : {}),
        }),
      "mergePr",
    );

  const runCleanupWorktree = (force = false) =>
    runGitAction(
      async () => {
        await api.cleanupWorktree(thread.id, { force });
        return { ok: true, message: "已清理 Worktree 目录" };
      },
      "cleanup",
    );

  const handleForceDirtyAction = () => {
    const guard = dirtyGuard;
    if (!guard) return;
    if (guard.kind === "mergePr") void runMergePr(true);
    else void runCleanupWorktree(true);
  };

  const handleToggleStage = (path: string, nextStaged: boolean) =>
    runGitAction(async () => {
      await api.stageGitFiles(thread.id, { paths: [path], staged: nextStaged });
    });

  const handleStageHunk = (patch: string, unstage: boolean) =>
    runGitAction(() => api.stageGitHunk(thread.id, patch, unstage));

  const handleRevertHunk = (patch: string) =>
    runGitAction(() => api.revertGitHunk(thread.id, patch));

  const handleRevertFile = (path: string) => {
    setConfirmRevertFile(null);
    return runGitAction(async () => {
      const res = await api.revertGitFile(thread.id, path);
      if (res.ok && selectedGitFile === path) setSelectedGitFile(null);
      return res;
    });
  };

  const handleCommit = async () => {
    const msg = commitMsg.trim();
    if (!msg) {
      setGitNotice({ ok: false, text: "请输入 Commit 信息" });
      return;
    }
    const ok = await runGitAction(() => api.commitGitChanges(thread.id, msg));
    if (ok) {
      setCommitMsg("");
      setCommitMenuOpen(false);
    }
  };

  const handlePush = async () => {
    const ok = await runGitAction(() => api.pushGitBranch(thread.id));
    if (ok) setCommitMenuOpen(false);
  };

  const buildNoteForLine = (line: ParsedDiffLine, body: string): InlineDiffNote => ({
    id: `note-${line.idx}-${Date.now()}`,
    rowIdx: line.idx,
    filePath: line.filePath,
    line: line.newLine ?? line.oldLine,
    code: line.code.trim(),
    body: body.trim(),
  });

  const handleQueueInlineNote = (line: ParsedDiffLine) => {
    const body = noteDraft.trim();
    if (!body) return;
    setQueuedNotes((prev) => [...prev, buildNoteForLine(line, body)]);
    setNoteDraft("");
    setAnnotatingRowIdx(null);
  };

  const handleSendSingleInlineNote = async (line: ParsedDiffLine) => {
    const body = noteDraft.trim();
    if (!body) return;
    const note = buildNoteForLine(line, body);
    setNoteDraft("");
    setAnnotatingRowIdx(null);
    await onSendPromptToAgent(formatAnnotationPrompt([note]));
    setGitNotice({
      ok: true,
      text: `已将 ${note.filePath}${note.line ? `:${note.line}` : ""} 批注发给 ${agentShortName}`,
    });
  };

  const handleSendAllQueuedNotes = async () => {
    if (queuedNotes.length === 0) return;
    const batch = [...queuedNotes];
    setQueuedNotes([]);
    await onSendPromptToAgent(formatAnnotationPrompt(batch));
    setGitNotice({ ok: true, text: `已批量发送 ${batch.length} 条行内批注给 ${agentShortName}` });
  };

  const prFailedChecks = pr ? pr.checks.filter((c) => c.status === "fail").length : 0;
  const prPendingChecks = pr ? pr.checks.filter((c) => c.status === "pending").length : 0;
  const prDotClass = !pr
    ? "bg-ink-faint/50"
    : prFailedChecks > 0
      ? "bg-danger"
      : prPendingChecks > 0
        ? "bg-warning"
        : "bg-success";

  const scopeButtonLabel =
    reviewScope === "branch" && status?.compare_base
      ? `Branch vs ${status.compare_base}`
      : SCOPE_OPTIONS.find((s) => s.id === reviewScope)?.label ?? "Uncommitted";

  const renderCodeCell = (line: ParsedDiffLine) => {
    const html = highlightedLines.get(line.idx);
    if (html !== undefined) return <span dangerouslySetInnerHTML={{ __html: html }} />;
    return <span>{line.code || " "}</span>;
  };

  const renderInlineComposerAndNotes = (line: ParsedDiffLine) => {
    const rowNotes = queuedNotes.filter((n) => n.rowIdx === line.idx);
    const isAnnotating = annotatingRowIdx === line.idx;
    if (rowNotes.length === 0 && !isAnnotating) return null;
    return (
      <div className="border-y border-line/50 bg-paper/70 px-3 py-2 font-sans">
        {rowNotes.map((note) => (
          <div
            key={note.id}
            data-testid={`diff-queued-note-${note.rowIdx}`}
            className="mb-1.5 flex items-start justify-between gap-2 rounded-lg border border-line bg-elev px-3 py-2 text-xs text-ink last:mb-0"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="font-mono text-2xs text-info">
                {note.filePath}
                {note.line !== null ? `:${note.line}` : ""} · 待发
              </div>
              <div className="whitespace-pre-wrap">{note.body}</div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                title="立即发送此条"
                onClick={async () => {
                  setQueuedNotes((prev) => prev.filter((x) => x.id !== note.id));
                  await onSendPromptToAgent(formatAnnotationPrompt([note]));
                }}
                className="inline-flex h-6 items-center rounded-md bg-accent px-2 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
              >
                <Send className="h-3 w-3" />
              </button>
              <button
                type="button"
                title="删除批注"
                onClick={() => setQueuedNotes((prev) => prev.filter((x) => x.id !== note.id))}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint hover:bg-tile-hover hover:text-danger"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
        ))}
        {isAnnotating && (
          <div
            data-testid={`diff-note-composer-${line.idx}`}
            className="space-y-2 rounded-lg border border-line-strong bg-elev p-2.5 text-xs shadow-card"
          >
            <div className="flex items-center justify-between text-2xs text-ink-muted">
              <span className="font-mono">
                {line.filePath}
                {(line.newLine ?? line.oldLine) !== null ? `:${line.newLine ?? line.oldLine}` : ""}
              </span>
              <button
                type="button"
                onClick={() => setAnnotatingRowIdx(null)}
                className="text-ink-faint hover:text-ink"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            <textarea
              rows={2}
              autoFocus
              data-testid="diff-note-textarea"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSendSingleInlineNote(line);
                }
              }}
              placeholder={`写下修改意见，⌘↵ 直发 ${agentShortName}…`}
              className="w-full resize-none rounded-md border border-line bg-surface px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
            />
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                data-testid="diff-note-queue-btn"
                disabled={!noteDraft.trim()}
                onClick={() => handleQueueInlineNote(line)}
                className="h-6 rounded-md border border-line-strong bg-surface px-2.5 text-2xs text-ink hover:bg-tile-hover disabled:opacity-40"
              >
                加入待发队列
              </button>
              <button
                type="button"
                data-testid="diff-note-send-btn"
                disabled={!noteDraft.trim()}
                onClick={() => void handleSendSingleInlineNote(line)}
                className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
                <span>发给 {agentShortName}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="workspace-git-pane"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface text-xs"
    >
      {/* 1. Single-Line 40px Review Toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line/70 bg-paper px-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            ref={scopeBtnRef}
            type="button"
            data-testid="git-scope-trigger"
            aria-haspopup="menu"
            aria-expanded={scopeMenuOpen}
            onClick={() => {
              setScopeMenuOpen((v) => !v);
              setCommitMenuOpen(false);
              setPrMenuOpen(false);
            }}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
          >
            <span className="max-w-[140px] truncate">{scopeButtonLabel}</span>
            <ChevronDown className="h-3 w-3 shrink-0 text-ink-faint" />
          </button>

          <span className="hidden shrink-0 text-2xs tabular-nums text-ink-faint sm:inline">
            {files.length} 文件
          </span>
          {(totalAdd > 0 || totalDel > 0) && (
            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
              {totalAdd > 0 && <span className="text-success">+{totalAdd}</span>}
              {totalDel > 0 && <span className="text-danger">-{totalDel}</span>}
            </span>
          )}
          {!isUncommitted && (
            <span className="hidden rounded bg-elev px-1.5 py-0.5 text-2xs text-ink-faint sm:inline">
              只读
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="inline-flex h-7 items-center rounded-md border border-line bg-surface p-0.5">
            <button
              type="button"
              data-testid="git-view-unified"
              aria-pressed={viewMode === "unified"}
              title="Unified 视图"
              onClick={() => {
                setViewMode("unified");
                saveStoredString(REVIEW_VIEW_MODE_KEY, "unified");
              }}
              className={`inline-flex h-full items-center gap-1 rounded px-2 text-2xs transition-colors ${
                viewMode === "unified"
                  ? "bg-tile-active font-medium text-ink"
                  : "text-ink-faint hover:text-ink"
              }`}
            >
              <Rows3 className="h-3 w-3" />
              <span className="hidden sm:inline">Unified</span>
            </button>
            <button
              type="button"
              data-testid="git-view-split"
              aria-pressed={viewMode === "split"}
              title="Split 并排视图"
              onClick={() => {
                setViewMode("split");
                saveStoredString(REVIEW_VIEW_MODE_KEY, "split");
              }}
              className={`inline-flex h-full items-center gap-1 rounded px-2 text-2xs transition-colors ${
                viewMode === "split"
                  ? "bg-tile-active font-medium text-ink"
                  : "text-ink-faint hover:text-ink"
              }`}
            >
              <Columns2 className="h-3 w-3" />
              <span className="hidden sm:inline">Split</span>
            </button>
          </div>

          <button
            type="button"
            data-testid="git-tree-toggle-btn"
            aria-pressed={treeOpen}
            title={treeOpen ? "收起文件树" : "展开文件树"}
            onClick={() => {
              userToggledTreeRef.current = true;
              const next = !treeOpen;
              setTreeOpen(next);
              saveStoredString(REVIEW_TREE_OPEN_KEY, String(next));
            }}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
              treeOpen
                ? "border-line-strong bg-tile-active text-ink"
                : "border-line bg-surface text-ink-muted hover:bg-tile-hover hover:text-ink"
            }`}
          >
            <PanelLeft className="h-3.5 w-3.5" />
          </button>

          <button
            ref={prBtnRef}
            type="button"
            data-testid="git-pr-trigger"
            aria-expanded={prMenuOpen}
            title="查看或管理 Pull Request"
            onClick={() => {
              setPrMenuOpen((v) => !v);
              setScopeMenuOpen(false);
              setCommitMenuOpen(false);
            }}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-2xs transition-colors ${
              prMenuOpen
                ? "border-line-strong bg-tile-active text-ink"
                : "border-line bg-surface text-ink-muted hover:bg-tile-hover hover:text-ink"
            }`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${prDotClass}`} aria-hidden="true" />
            <span className="font-mono">{pr ? `#${pr.number}` : "PR"}</span>
            {pr && pr.comments.length > 0 && (
              <span className="rounded bg-elev px-1 font-mono text-2xs text-ink">
                {pr.comments.length}
              </span>
            )}
          </button>

          {isUncommitted && (
            <button
              ref={commitBtnRef}
              type="button"
              data-testid="git-commit-trigger"
              aria-expanded={commitMenuOpen}
              onClick={() => {
                setCommitMenuOpen((v) => !v);
                setScopeMenuOpen(false);
                setPrMenuOpen(false);
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent transition-colors hover:bg-accent-deep"
            >
              <span>Commit</span>
              <ChevronDown className="h-3 w-3 opacity-80" />
            </button>
          )}
        </div>
      </div>

      {/* Scope Dropdown Popover */}
      <AnchoredPopover
        open={scopeMenuOpen}
        onClose={() => setScopeMenuOpen(false)}
        anchorRef={scopeBtnRef}
        ariaLabel="切换 Diff 审查范围"
        testId="git-review-scope-bar"
        placement="bottom"
        align="left"
        width={236}
      >
        <div className="p-1.5">
          {SCOPE_OPTIONS.map((opt) => {
            const active = reviewScope === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`git-scope-${opt.id}`}
                aria-pressed={active}
                onClick={() => {
                  setReviewScope(opt.id);
                  saveStoredString(REVIEW_SCOPE_KEY, opt.id);
                  setSelectedGitFile(null);
                  setScopeMenuOpen(false);
                }}
                className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                  active ? "bg-tile-active text-ink" : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium text-ink">{opt.label}</div>
                  <div className="text-2xs text-ink-faint">{opt.desc}</div>
                </div>
                {active && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />}
              </button>
            );
          })}
        </div>
      </AnchoredPopover>

      {/* Commit & Push Popover */}
      {isUncommitted && (
        <AnchoredPopover
          open={commitMenuOpen}
          onClose={() => setCommitMenuOpen(false)}
          anchorRef={commitBtnRef}
          ariaLabel="提交与推送"
          testId="git-commit-popover"
          placement="bottom"
          align="right"
          width={310}
        >
          <div className="space-y-2.5 p-3">
            <div className="flex items-center justify-between text-2xs">
              <span className="font-semibold text-ink">Commit &amp; Push</span>
              {status?.branch && (
                <span className="inline-flex items-center gap-1 font-mono text-ink-faint">
                  <GitBranch className="h-3 w-3" />
                  {status.branch}
                </span>
              )}
            </div>
            <input
              type="text"
              autoFocus
              data-testid="git-commit-input"
              value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCommit();
              }}
              placeholder="Commit message (如 feat: refine diff)…"
              className="h-8 w-full rounded-md border border-line bg-surface px-2.5 text-xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={gitBusy}
                data-testid="git-commit-btn"
                onClick={() => void handleCommit()}
                className="inline-flex h-7 flex-1 items-center justify-center rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
              >
                Commit
              </button>
              <button
                type="button"
                disabled={gitBusy}
                data-testid="git-push-btn"
                onClick={() => void handlePush()}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong bg-surface px-2.5 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-50"
              >
                <Upload className="h-3 w-3" />
                <span>Push</span>
              </button>
            </div>
          </div>
        </AnchoredPopover>
      )}

      {/* PR Details, Checks, Comments & Picker Popover */}
      <GitPrPopover
        open={prMenuOpen}
        onClose={() => setPrMenuOpen(false)}
        anchorRef={prBtnRef}
        thread={thread}
        branchName={status?.branch}
        agentShortName={agentShortName}
        pr={pr}
        prMessage={prDetail.data?.message}
        browsingPr={browsingPr}
        pickedPending={pickedPr.isPending}
        selectedPrSummary={selectedPrSummary}
        picker={picker}
        gitBusy={gitBusy}
        onRefetchPr={() => void prDetail.refetch()}
        onCreatePr={(opts) => runGitAction(() => api.createWorktreePr(thread.id, opts))}
        onMergePr={async () => {
          await runMergePr();
        }}
        onMergeWorktree={async () => {
          await runGitAction(() => api.mergeWorktree(thread.id));
        }}
        onCleanupWorktree={async () => {
          await runCleanupWorktree();
        }}
        onCheckoutPr={onCheckoutPr}
        onOpenThread={onOpenThread}
        onSendPromptToAgent={onSendPromptToAgent}
      />

      {dirtyGuard && (
        <div
          data-testid="dirty-worktree-warn"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line/60 bg-danger-soft/70 px-3 py-1.5 text-2xs text-danger"
        >
          <span className="min-w-0">
            {dirtyGuard.count !== null
              ? `Worktree 有 ${dirtyGuard.count} 个文件未提交，${dirtyGuard.kind === "mergePr" ? "合并并清理" : "清理"}将丢弃这些改动`
              : `Worktree 状态无法确认，${dirtyGuard.kind === "mergePr" ? "合并并清理" : "清理"}可能丢弃未提交改动`}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="dirty-worktree-cancel"
              onClick={() => setDirtyGuard(null)}
              className="h-6 rounded-md px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
            >
              取消
            </button>
            <button
              type="button"
              disabled={gitBusy}
              data-testid="dirty-worktree-force"
              onClick={handleForceDirtyAction}
              className="inline-flex h-6 items-center gap-1 rounded-md bg-danger px-2.5 font-semibold text-white hover:opacity-90 disabled:opacity-50"
            >
              <AlertTriangle className="h-3 w-3" />
              <span>强制清理（丢弃未提交改动）</span>
            </button>
          </span>
        </div>
      )}

      {gitNotice && (
        <div
          data-testid="git-notice-banner"
          className={`flex shrink-0 items-center justify-between gap-2 border-b border-line/60 px-3 py-1.5 text-2xs ${
            gitNotice.ok ? "bg-success-soft/70 text-success" : "bg-danger-soft/70 text-danger"
          }`}
        >
          <span className="truncate">{gitNotice.text}</span>
          <button
            type="button"
            onClick={() => setGitNotice(null)}
            className="shrink-0 opacity-70 hover:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {queuedNotes.length > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/70 bg-elev/80 px-3 py-1.5 text-2xs">
          <span className="text-ink-muted">
            已暂存 <strong className="text-ink">{queuedNotes.length}</strong> 条行内批注
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setQueuedNotes([])}
              className="h-6 rounded-md px-2 text-2xs text-ink-faint hover:bg-tile-hover hover:text-ink"
            >
              清空
            </button>
            <button
              type="button"
              data-testid="diff-send-all-notes-btn"
              onClick={() => void handleSendAllQueuedNotes()}
              className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
            >
              <Sparkles className="h-3 w-3" />
              <span>发送 {queuedNotes.length} 条批注给 {agentShortName}</span>
            </button>
          </div>
        </div>
      )}

      {/* 2. Master-Detail Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {treeOpen && (
          <aside
            data-testid="git-file-tree"
            className="flex w-[228px] shrink-0 flex-col border-r border-line/70 bg-rail/50"
          >
            <div className="flex h-8 shrink-0 items-center justify-between border-b border-line/60 px-2.5 text-2xs text-ink-faint">
              <span>更改文件 ({files.length})</span>
              {selectedGitFile && (
                <button
                  type="button"
                  onClick={() => setSelectedGitFile(null)}
                  className="text-accent hover:underline"
                >
                  全部
                </button>
              )}
            </div>
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-1.5">
              {directoryGroups.length === 0 ? (
                <div className="px-2 py-4 text-center text-2xs text-ink-faint">暂无改动文件</div>
              ) : (
                directoryGroups.map(([dir, dirFiles]) => {
                  const isCollapsed = Boolean(collapsedDirs[dir]);
                  return (
                    <div key={dir}>
                      {dir !== "." && (
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedDirs((prev) => ({ ...prev, [dir]: !prev[dir] }))
                          }
                          className="flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left font-mono text-2xs text-ink-faint hover:bg-tile-hover hover:text-ink"
                        >
                          {isCollapsed ? (
                            <Folder className="h-3 w-3 shrink-0 opacity-75" />
                          ) : (
                            <FolderOpen className="h-3 w-3 shrink-0 opacity-75" />
                          )}
                          <span className="truncate">{dir}/</span>
                        </button>
                      )}
                      {!isCollapsed && (
                        <div className="mt-0.5 space-y-0.5">
                          {dirFiles.map((f) => {
                            const badge = fileStatusBadge(f.status);
                            const active = selectedGitFile === f.path;
                            const slash = f.path.lastIndexOf("/");
                            const baseName = slash >= 0 ? f.path.slice(slash + 1) : f.path;
                            return (
                              <div
                                key={f.path}
                                data-testid={`git-tree-file-${f.path}`}
                                className={`group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-2xs transition-colors ${
                                  active
                                    ? "bg-tile-active text-ink"
                                    : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                                }`}
                              >
                                {isUncommitted && (
                                  <input
                                    type="checkbox"
                                    checked={f.staged}
                                    disabled={gitBusy}
                                    aria-label={`暂存 ${f.path}`}
                                    onChange={(e) => void handleToggleStage(f.path, e.target.checked)}
                                    className="h-3 w-3 shrink-0 cursor-pointer accent-accent"
                                  />
                                )}
                                <span className={`w-3 shrink-0 font-mono font-semibold ${badge.cls}`}>
                                  {badge.letter}
                                </span>
                                <button
                                  type="button"
                                  title={f.path}
                                  onClick={() =>
                                    setSelectedGitFile((prev) => (prev === f.path ? null : f.path))
                                  }
                                  className="min-w-0 flex-1 truncate text-left font-mono text-ink"
                                >
                                  {baseName}
                                </button>
                                <span className="inline-flex shrink-0 items-center gap-1 font-mono tabular-nums">
                                  {typeof f.additions === "number" && f.additions > 0 && (
                                    <span className="text-success">+{f.additions}</span>
                                  )}
                                  {typeof f.deletions === "number" && f.deletions > 0 && (
                                    <span className="text-danger">-{f.deletions}</span>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* Continuous Multi-File Diff Stream */}
        <div
          data-testid="git-diff-viewer"
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain bg-surface"
        >
          {parsedFiles.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 py-16 text-center">
              <div className="text-xs font-medium text-ink-muted">
                {status?.is_git_repo === false
                  ? "当前目录不是 Git 仓库"
                  : reviewScope === "agent"
                    ? "本会话暂无 Agent 改写的文件"
                    : reviewScope === "branch"
                      ? "相对基线分支暂无改动"
                      : "工作区干净，暂无未提交改动"}
              </div>
              {selectedGitFile && (
                <button
                  type="button"
                  onClick={() => setSelectedGitFile(null)}
                  className="text-2xs text-accent hover:underline"
                >
                  查看全部文件
                </button>
              )}
            </div>
          ) : (
            parsedFiles.map((fileSec) => {
              const isCollapsed = Boolean(collapsedFiles[fileSec.path]);
              const fileMeta = fileByPath.get(fileSec.path);
              const isStaged = fileMeta?.staged ?? false;
              const canHunkMutate =
                isUncommitted && !fileSec.isUntracked && fileMeta?.status !== "untracked";
              return (
                <section
                  key={fileSec.path}
                  data-testid={`diff-file-section-${fileSec.path}`}
                  className="border-b border-line/70 last:border-b-0"
                >
                  <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-line/60 bg-elev/95 px-3 py-1.5 backdrop-blur-sm">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedFiles((prev) => ({
                          ...prev,
                          [fileSec.path]: !prev[fileSec.path],
                        }))
                      }
                      className="flex min-w-0 items-center gap-1.5 text-left"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                      )}
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                      <span className="truncate font-mono text-2xs font-medium text-ink">
                        {fileSec.path}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
                        {fileSec.additions > 0 && (
                          <span className="text-success">+{fileSec.additions}</span>
                        )}
                        {fileSec.deletions > 0 && (
                          <span className="text-danger">-{fileSec.deletions}</span>
                        )}
                      </span>
                    </button>

                    {isUncommitted && (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={gitBusy}
                          data-testid={`diff-stage-file-${fileSec.path}`}
                          onClick={() => void handleToggleStage(fileSec.path, !isStaged)}
                          className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-2xs transition-colors ${
                            isStaged
                              ? "border-line-strong bg-tile-active text-ink"
                              : "border-line bg-surface text-ink-muted hover:bg-tile-hover hover:text-ink"
                          }`}
                        >
                          {isStaged && <Check className="h-3 w-3 text-success" />}
                          <span>{isStaged ? "已暂存" : "Stage"}</span>
                        </button>
                        {confirmRevertFile === fileSec.path ? (
                          <button
                            type="button"
                            disabled={gitBusy}
                            data-testid={`diff-revert-file-confirm-${fileSec.path}`}
                            onClick={() => void handleRevertFile(fileSec.path)}
                            className="inline-flex h-6 items-center gap-1 rounded-md bg-danger px-2 text-2xs font-semibold text-white"
                          >
                            确认还原
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={gitBusy}
                            data-testid={`diff-revert-file-${fileSec.path}`}
                            title="还原该文件全部改动"
                            onClick={() => setConfirmRevertFile(fileSec.path)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-danger"
                          >
                            <RotateCcw className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {!isCollapsed &&
                    fileSec.hunks.map((hunk, hunkIdx) => (
                      <div key={hunk.id}>
                        <div className="flex items-center justify-between gap-2 border-b border-line/40 bg-info-soft/25 px-3 py-1 font-mono text-2xs text-ink-faint">
                          <span className="truncate">{hunk.header}</span>
                          {canHunkMutate && (
                            <div className="flex shrink-0 items-center gap-1 font-sans">
                              <button
                                type="button"
                                disabled={gitBusy}
                                data-testid={`diff-stage-hunk-${hunkIdx}`}
                                onClick={() => void handleStageHunk(hunk.patch, isStaged)}
                                className="rounded px-1.5 py-0.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                              >
                                {isStaged ? "Unstage Hunk" : "Stage Hunk"}
                              </button>
                              <button
                                type="button"
                                disabled={gitBusy}
                                data-testid={`diff-revert-hunk-${hunkIdx}`}
                                onClick={() => void handleRevertHunk(hunk.patch)}
                                className="rounded px-1.5 py-0.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-danger"
                              >
                                Revert
                              </button>
                            </div>
                          )}
                        </div>

                        {viewMode === "unified" ? (
                          <div className="overflow-x-auto overscroll-contain font-mono text-2xs leading-[1.6]">
                            {hunk.lines.map((line) => {
                              const rowCls =
                                line.kind === "add"
                                  ? "bg-success-soft/45 text-ink"
                                  : line.kind === "del"
                                    ? "bg-danger-soft/45 text-ink"
                                    : "text-ink-muted";
                              const sign =
                                line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
                              const signCls =
                                line.kind === "add"
                                  ? "text-success"
                                  : line.kind === "del"
                                    ? "text-danger"
                                    : "text-ink-faint/50";
                              const isAnnotating = annotatingRowIdx === line.idx;
                              const hasNotes = queuedNotes.some((n) => n.rowIdx === line.idx);
                              return (
                                <div key={line.idx}>
                                  <div
                                    data-testid={`diff-row-${line.idx}`}
                                    className={`group flex min-w-max items-stretch px-2 py-[1px] ${rowCls}`}
                                  >
                                    <span className="w-8 shrink-0 select-none pr-1.5 text-right tabular-nums text-ink-faint/70">
                                      {line.oldLine ?? ""}
                                    </span>
                                    <span className="w-8 shrink-0 select-none pr-1.5 text-right tabular-nums text-ink-faint/70">
                                      {line.newLine ?? ""}
                                    </span>
                                    <button
                                      type="button"
                                      data-testid={`diff-annotate-btn-${line.idx}`}
                                      title="在此行添加 AI 批注"
                                      onClick={() => {
                                        setAnnotatingRowIdx(isAnnotating ? null : line.idx);
                                        setNoteDraft("");
                                      }}
                                      className={`my-auto mr-1.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-opacity ${
                                        isAnnotating || hasNotes
                                          ? "bg-accent text-on-accent opacity-100"
                                          : "bg-elev text-ink-muted opacity-0 hover:bg-accent hover:text-on-accent group-hover:opacity-100 focus:opacity-100"
                                      }`}
                                    >
                                      <MessageSquarePlus className="h-2.5 w-2.5" />
                                    </button>
                                    <span className={`w-3.5 shrink-0 select-none ${signCls}`}>
                                      {sign}
                                    </span>
                                    <span className="whitespace-pre pr-4">
                                      {renderCodeCell(line)}
                                    </span>
                                  </div>
                                  {renderInlineComposerAndNotes(line)}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div
                            data-testid="git-split-diff-grid"
                            className="overflow-x-auto overscroll-contain font-mono text-2xs leading-[1.6]"
                          >
                            {buildSplitRows(hunk.lines).map((pair, pIdx) => {
                              const anchorLine = pair.right ?? pair.left;
                              return (
                                <div key={`${hunk.id}-split-${pIdx}`}>
                                  <div className="grid min-w-[600px] grid-cols-2 divide-x divide-line/60">
                                    <div
                                      className={`flex min-w-0 items-stretch px-2 py-[1px] ${
                                        pair.left?.kind === "del"
                                          ? "bg-danger-soft/45 text-ink"
                                          : "text-ink-muted"
                                      }`}
                                    >
                                      <span className="w-8 shrink-0 select-none pr-1.5 text-right tabular-nums text-ink-faint/70">
                                        {pair.left?.oldLine ?? ""}
                                      </span>
                                      <span className="w-3 shrink-0 select-none text-danger">
                                        {pair.left?.kind === "del" ? "-" : " "}
                                      </span>
                                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">
                                        {pair.left ? renderCodeCell(pair.left) : " "}
                                      </span>
                                    </div>
                                    <div
                                      className={`group flex min-w-0 items-stretch px-2 py-[1px] ${
                                        pair.right?.kind === "add"
                                          ? "bg-success-soft/45 text-ink"
                                          : "text-ink-muted"
                                      }`}
                                    >
                                      <span className="w-8 shrink-0 select-none pr-1.5 text-right tabular-nums text-ink-faint/70">
                                        {pair.right?.newLine ?? ""}
                                      </span>
                                      {anchorLine && (
                                        <button
                                          type="button"
                                          data-testid={`diff-annotate-btn-${anchorLine.idx}`}
                                          title="在此行添加 AI 批注"
                                          onClick={() => {
                                            setAnnotatingRowIdx(
                                              annotatingRowIdx === anchorLine.idx
                                                ? null
                                                : anchorLine.idx,
                                            );
                                            setNoteDraft("");
                                          }}
                                          className={`my-auto mr-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-opacity ${
                                            annotatingRowIdx === anchorLine.idx
                                              ? "bg-accent text-on-accent opacity-100"
                                              : "bg-elev text-ink-muted opacity-0 hover:bg-accent hover:text-on-accent group-hover:opacity-100 focus:opacity-100"
                                          }`}
                                        >
                                          <MessageSquarePlus className="h-2.5 w-2.5" />
                                        </button>
                                      )}
                                      <span className="w-3 shrink-0 select-none text-success">
                                        {pair.right?.kind === "add" ? "+" : " "}
                                      </span>
                                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">
                                        {pair.right ? renderCodeCell(pair.right) : " "}
                                      </span>
                                    </div>
                                  </div>
                                  {anchorLine && renderInlineComposerAndNotes(anchorLine)}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ))}
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
