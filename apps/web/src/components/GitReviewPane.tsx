import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentThread, GitFileChange, GitReviewScope } from "@conflux/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  ExternalLink,
  FileCode2,
  Folder,
  FolderOpen,
  GitBranch,
  GitMerge,
  GitPullRequest,
  MessageSquarePlus,
  PanelLeft,
  RefreshCw,
  RotateCcw,
  Rows3,
  Send,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api } from "../api";
import { useThreadGitDiff, useThreadGitStatus, useThreadPrDetail } from "../hooks";
import { AnchoredPopover } from "./AnchoredPopover";
import { PullRequestPicker, usePulls } from "./PullRequestPicker";

interface GitReviewPaneProps {
  thread: AgentThread;
  layout: "split" | "full";
  onCheckoutPr?: (dir: string, number: number) => void;
  onOpenThread?: (id: string) => void;
  onSendPromptToAgent: (promptText: string) => Promise<void> | void;
}

interface ParsedDiffLine {
  idx: number;
  filePath: string;
  oldLine: number | null;
  newLine: number | null;
  kind: "add" | "del" | "ctx";
  rawLine: string;
  code: string;
}

interface ParsedDiffHunk {
  id: string;
  header: string;
  lines: ParsedDiffLine[];
  patch: string;
}

interface ParsedDiffFile {
  path: string;
  headerLines: string[];
  hunks: ParsedDiffHunk[];
  additions: number;
  deletions: number;
  isUntracked: boolean;
}

interface InlineDiffNote {
  id: string;
  rowIdx: number;
  filePath: string;
  line: number | null;
  code: string;
  body: string;
}

type HighlightFn = (code: string, lang: string) => string | null;
let cachedHighlightFn: HighlightFn | null = null;
let highlightLoadPromise: Promise<HighlightFn> | null = null;

function ensureHighlighter(): Promise<HighlightFn> {
  if (cachedHighlightFn) return Promise.resolve(cachedHighlightFn);
  if (!highlightLoadPromise) {
    highlightLoadPromise = import("./code-highlight").then((mod) => {
      cachedHighlightFn = mod.highlightCodeBlock;
      return cachedHighlightFn;
    });
  }
  return highlightLoadPromise;
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  css: "css",
  html: "xml",
  xml: "xml",
  svg: "xml",
  json: "json",
  md: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
};

function langFromPath(filePath: string): string | null {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return null;
  return EXT_TO_LANG[filePath.slice(dot + 1).toLowerCase()] ?? null;
}

function parseStructuredUnifiedDiff(rawDiff: string, fallbackFile: string): ParsedDiffFile[] {
  const trimmed = rawDiff.replace(/\r?\n$/, "");
  if (!trimmed) return [];
  const rawLines = trimmed.split(/\r?\n/);

  const files: ParsedDiffFile[] = [];
  let curFile: ParsedDiffFile | null = null;
  let curHunk: {
    id: string;
    header: string;
    lines: ParsedDiffLine[];
    rawHunkLines: string[];
  } | null = null;
  let oldNum = 0;
  let newNum = 0;

  const flushHunk = () => {
    if (!curFile || !curHunk) return;
    const headerBlock =
      curFile.headerLines.length > 0
        ? curFile.headerLines.join("\n")
        : `diff --git a/${curFile.path} b/${curFile.path}\n--- a/${curFile.path}\n+++ b/${curFile.path}`;
    const patch = `${headerBlock}\n${curHunk.header}\n${curHunk.rawHunkLines.join("\n")}\n`;
    curFile.hunks.push({
      id: curHunk.id,
      header: curHunk.header,
      lines: curHunk.lines,
      patch,
    });
    curHunk = null;
  };

  const ensureFile = (path: string): ParsedDiffFile => {
    if (!curFile) {
      curFile = {
        path,
        headerLines: [],
        hunks: [],
        additions: 0,
        deletions: 0,
        isUntracked: false,
      };
      files.push(curFile);
    }
    return curFile;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.startsWith("diff --git ")) {
      flushHunk();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const nextPath = m ? m[2] : fallbackFile;
      curFile = {
        path: nextPath,
        headerLines: [line],
        hunks: [],
        additions: 0,
        deletions: 0,
        isUntracked: false,
      };
      files.push(curFile);
      continue;
    }
    if (
      !curHunk &&
      (line.startsWith("index ") ||
        line.startsWith("new file mode") ||
        line.startsWith("deleted file mode") ||
        line.startsWith("old mode") ||
        line.startsWith("new mode") ||
        line.startsWith("similarity index") ||
        line.startsWith("rename from ") ||
        line.startsWith("rename to ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ "))
    ) {
      const f = ensureFile(fallbackFile);
      f.headerLines.push(line);
      if (line.startsWith("new file mode")) f.isUntracked = true;
      if (line.startsWith("+++ b/")) {
        f.path = line.slice(6).trim() || f.path;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      flushHunk();
      const f = ensureFile(fallbackFile);
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldNum = m ? Number(m[1]) : 1;
      newNum = m ? Number(m[2]) : 1;
      curHunk = {
        id: `${f.path}::hunk-${f.hunks.length}-${i}`,
        header: line,
        lines: [],
        rawHunkLines: [],
      };
      continue;
    }
    if (!curHunk) continue;
    if (line.startsWith("\\ No newline")) {
      curHunk.rawHunkLines.push(line);
      continue;
    }
    const f = ensureFile(fallbackFile);
    if (line.startsWith("+")) {
      f.additions += 1;
      curHunk.rawHunkLines.push(line);
      curHunk.lines.push({
        idx: i,
        filePath: f.path,
        oldLine: null,
        newLine: newNum++,
        kind: "add",
        rawLine: line,
        code: line.slice(1),
      });
    } else if (line.startsWith("-")) {
      f.deletions += 1;
      curHunk.rawHunkLines.push(line);
      curHunk.lines.push({
        idx: i,
        filePath: f.path,
        oldLine: oldNum++,
        newLine: null,
        kind: "del",
        rawLine: line,
        code: line.slice(1),
      });
    } else {
      curHunk.rawHunkLines.push(line);
      curHunk.lines.push({
        idx: i,
        filePath: f.path,
        oldLine: oldNum++,
        newLine: newNum++,
        kind: "ctx",
        rawLine: line,
        code: line.startsWith(" ") ? line.slice(1) : line,
      });
    }
  }
  flushHunk();
  return files;
}

function buildSplitRows(lines: ParsedDiffLine[]): Array<{
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}> {
  const rows: Array<{ left: ParsedDiffLine | null; right: ParsedDiffLine | null }> = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === "ctx") {
      rows.push({ left: lines[i], right: lines[i] });
      i++;
    } else {
      const dels: ParsedDiffLine[] = [];
      const adds: ParsedDiffLine[] = [];
      while (i < lines.length && lines[i].kind === "del") dels.push(lines[i++]);
      while (i < lines.length && lines[i].kind === "add") adds.push(lines[i++]);
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k++) {
        rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
      }
    }
  }
  return rows;
}

function fileStatusBadge(status: GitFileChange["status"]): { letter: string; cls: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "text-success" };
    case "deleted":
      return { letter: "D", cls: "text-danger" };
    case "renamed":
      return { letter: "R", cls: "text-info" };
    case "untracked":
      return { letter: "U", cls: "text-success" };
    case "conflicted":
      return { letter: "!", cls: "text-danger" };
    default:
      return { letter: "M", cls: "text-warning" };
  }
}

function formatAnnotationPrompt(notes: InlineDiffNote[]): string {
  if (notes.length === 1) {
    const n = notes[0];
    return [
      "请根据以下本地代码 Diff 批注修改代码：",
      `File: ${n.filePath}`,
      ...(n.line !== null ? [`Line: ${n.line}`] : []),
      `Code: ${n.code}`,
      `User comment: "${n.body}"`,
    ].join("\n");
  }
  return [
    `请依次处理以下 ${notes.length} 条本地 Diff 行内批注：`,
    ...notes.map(
      (n, i) =>
        `\n${i + 1}. ${n.filePath}${n.line !== null ? `:${n.line}` : ""}\n   Code: ${n.code}\n   Comment: ${n.body}`,
    ),
  ].join("\n");
}

function renderCodeSpan(code: string, lang: string | null, hl: HighlightFn | null) {
  if (hl && lang && code.length > 0 && code.length < 4000) {
    const html = hl(code, lang);
    if (html !== null) {
      return <span dangerouslySetInnerHTML={{ __html: html }} />;
    }
  }
  return <span>{code || " "}</span>;
}

const SCOPE_OPTIONS: Array<{ id: GitReviewScope; label: string; desc: string }> = [
  { id: "uncommitted", label: "Uncommitted", desc: "当前未提交的工作区与暂存改动" },
  { id: "branch", label: "Branch", desc: "相对基线分支的累计全部改动" },
  { id: "agent", label: "Agent Edits", desc: "仅本会话 Agent 修改的文件" },
];

export function GitReviewPane({
  thread,
  layout,
  onCheckoutPr,
  onOpenThread,
  onSendPromptToAgent,
}: GitReviewPaneProps) {
  const qc = useQueryClient();
  const [reviewScope, setReviewScope] = useState<GitReviewScope>("uncommitted");
  const [selectedGitFile, setSelectedGitFile] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"unified" | "split">(() =>
    layout === "full" ? "split" : "unified",
  );
  const [treeOpen, setTreeOpen] = useState<boolean>(() => layout === "full");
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

  // Git & PR state
  const [commitMsg, setCommitMsg] = useState("");
  const [gitBusy, setGitBusy] = useState(false);
  const [gitNotice, setGitNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRevertFile, setConfirmRevertFile] = useState<string | null>(null);
  const [showCreatePrForm, setShowCreatePrForm] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prDraft, setPrDraft] = useState(false);
  const [ciChecksExpanded, setCiChecksExpanded] = useState(false);

  // Inline diff annotation state
  const [annotatingRowIdx, setAnnotatingRowIdx] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [queuedNotes, setQueuedNotes] = useState<InlineDiffNote[]>([]);

  // Lazy syntax highlighter
  const [highlighter, setHighlighter] = useState<HighlightFn | null>(() => cachedHighlightFn);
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

  // Adapt file tree default when toggling split <-> full unless the user explicitly toggled it.
  useEffect(() => {
    if (!userToggledTreeRef.current) {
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
    () => parseStructuredUnifiedDiff(gitDiff.data?.diff ?? "", selectedGitFile || files[0]?.path || "diff"),
    [gitDiff.data?.diff, selectedGitFile, files],
  );

  // Group files by parent directory for nested tree navigation (Paseo / AGY / CC pattern).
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

  // Reset per-thread state on thread switch
  useEffect(() => {
    setSelectedGitFile(null);
    setAnnotatingRowIdx(null);
    setNoteDraft("");
    setQueuedNotes([]);
    setGitNotice(null);
    setConfirmRevertFile(null);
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

  const handleToggleStage = async (path: string, nextStaged: boolean) => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      await api.stageGitFiles(thread.id, { paths: [path], staged: nextStaged });
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleStageHunk = async (patch: string) => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await api.stageGitHunk(thread.id, patch, false);
      setGitNotice({ ok: res.ok, text: res.message });
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleRevertHunk = async (patch: string) => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await api.revertGitHunk(thread.id, patch);
      setGitNotice({ ok: res.ok, text: res.message });
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleRevertFile = async (path: string) => {
    setGitBusy(true);
    setGitNotice(null);
    setConfirmRevertFile(null);
    try {
      const res = await api.revertGitFile(thread.id, path);
      setGitNotice({ ok: res.ok, text: res.message });
      if (selectedGitFile === path) setSelectedGitFile(null);
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleCommit = async () => {
    const msg = commitMsg.trim();
    if (!msg) {
      setGitNotice({ ok: false, text: "请输入 Commit 信息" });
      return;
    }
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await api.commitGitChanges(thread.id, msg);
      setGitNotice({ ok: res.ok, text: res.message });
      if (res.ok) {
        setCommitMsg("");
        setCommitMenuOpen(false);
      }
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handlePush = async () => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await api.pushGitBranch(thread.id);
      setGitNotice({ ok: res.ok, text: res.message });
      if (res.ok) setCommitMenuOpen(false);
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleCreatePr = async () => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await api.createWorktreePr(thread.id, {
        title: prTitle.trim() || undefined,
        draft: prDraft,
      });
      setGitNotice({ ok: res.ok, text: res.message });
      if (res.ok) {
        setShowCreatePrForm(false);
        setPrTitle("");
      }
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleMergePr = async () => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await api.mergeGitPr(thread.id, {
        method: "squash",
        cleanup_worktree: Boolean(thread.worktree_path),
      });
      setGitNotice({ ok: res.ok, text: res.message });
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleMergeWorktree = async () => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await api.mergeWorktree(thread.id);
      setGitNotice({ ok: res.ok, text: res.message });
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
  };

  const handleCleanupWorktree = async () => {
    setGitBusy(true);
    setGitNotice(null);
    try {
      await api.cleanupWorktree(thread.id);
      setGitNotice({ ok: true, text: "已清理 Worktree 目录" });
      invalidateGit();
    } catch (err) {
      setGitNotice({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setGitBusy(false);
    }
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

  const checkoutAction =
    selectedPrSummary &&
    (selectedPrSummary.workspaceId ? (
      <button
        type="button"
        onClick={() => onOpenThread?.(selectedPrSummary.workspaceId!)}
        className="inline-flex h-7 items-center rounded-md border border-line-strong bg-surface px-2.5 text-2xs text-ink hover:bg-tile-hover"
      >
        打开工作区
      </button>
    ) : (
      onCheckoutPr && (
        <button
          type="button"
          onClick={() =>
            onCheckoutPr(picker.result.data?.directory ?? thread.workdir, selectedPrSummary.number)
          }
          className="inline-flex h-7 items-center rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
        >
          检出到 Worktree
        </button>
      )
    ));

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
      {/* 1. Single-Line 40px Review Toolbar (AGY / CC / Codex / Paseo / Orca synthesis) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line/70 bg-paper px-3">
        {/* Left: Scope Dropdown + Compact Diff Stats */}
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

        {/* Right: Unified|Split + Tree Toggle + PR Popover + Commit Popover */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Unified / Split segmented toggle */}
          <div className="inline-flex h-7 items-center rounded-md border border-line bg-surface p-0.5">
            <button
              type="button"
              data-testid="git-view-unified"
              aria-pressed={viewMode === "unified"}
              title="Unified 视图"
              onClick={() => setViewMode("unified")}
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
              onClick={() => setViewMode("split")}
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

          {/* Collapsible File Tree toggle */}
          <button
            type="button"
            data-testid="git-tree-toggle-btn"
            aria-pressed={treeOpen}
            title={treeOpen ? "收起文件树" : "展开文件树"}
            onClick={() => {
              userToggledTreeRef.current = true;
              setTreeOpen((v) => !v);
            }}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
              treeOpen
                ? "border-line-strong bg-tile-active text-ink"
                : "border-line bg-surface text-ink-muted hover:bg-tile-hover hover:text-ink"
            }`}
          >
            <PanelLeft className="h-3.5 w-3.5" />
          </button>

          {/* Compact PR Pill Trigger -> Popover */}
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

          {/* Commit Popover Trigger (strictly gated to Uncommitted scope) */}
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

      {/* Commit & Push Frosted Popover (only in Uncommitted scope) */}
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
      <AnchoredPopover
        open={prMenuOpen}
        onClose={() => setPrMenuOpen(false)}
        anchorRef={prBtnRef}
        ariaLabel="Pull Request 详情与操作"
        testId="workspace-pr-card"
        placement="bottom"
        align="right"
        width={420}
      >
        <div className="max-h-[70vh] space-y-3 overflow-y-auto overscroll-contain p-3.5 text-xs">
          {browsingPr && !pr ? (
            <div className="space-y-2 text-ink-muted">
              <div className="font-medium text-ink">
                #{selectedPrSummary?.number} {selectedPrSummary?.title}
              </div>
              <div className="text-2xs">
                {pickedPr.isPending ? "正在读取 PR…" : prDetail.data?.message || "读取详情失败"}
              </div>
              {checkoutAction}
            </div>
          ) : pr ? (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded bg-success-soft px-1.5 py-0.5 font-mono text-2xs font-medium text-success">
                      <GitPullRequest className="h-3 w-3" />
                      #{pr.number} · {pr.state}
                    </span>
                    <span className="font-mono text-2xs text-ink-faint">
                      {pr.head_branch} → {pr.base_branch}
                    </span>
                    <a
                      href={pr.url}
                      target="_blank"
                      rel="noreferrer"
                      data-testid="pr-external-link"
                      className="inline-flex items-center gap-0.5 text-2xs text-ink-muted hover:text-ink"
                    >
                      <ExternalLink className="h-3 w-3" /> GitHub
                    </a>
                  </div>
                  <div className="mt-1.5 text-xs font-semibold text-ink">{pr.title}</div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title="刷新 PR"
                    onClick={() => void prDetail.refetch()}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-surface text-ink-muted hover:bg-tile-hover hover:text-ink"
                  >
                    <RefreshCw className="h-3 w-3" />
                  </button>
                  {!browsingPr && (
                    <button
                      type="button"
                      disabled={gitBusy}
                      data-testid="merge-pr-btn"
                      onClick={() => void handleMergePr()}
                      className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                    >
                      <GitMerge className="h-3 w-3" />
                      <span>合并 PR</span>
                    </button>
                  )}
                </div>
              </div>

              {checkoutAction && <div>{checkoutAction}</div>}

              {pr.checks.length > 0 && (() => {
                const passedCount = pr.checks.filter((c) => c.status === "pass").length;
                return (
                  <div className="rounded-lg border border-line bg-surface/70">
                    <button
                      type="button"
                      data-testid="pr-ci-checks-toggle"
                      aria-expanded={ciChecksExpanded}
                      onClick={() => setCiChecksExpanded((prev) => !prev)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-2xs transition-colors hover:bg-tile-hover"
                    >
                      <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                        {ciChecksExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5 text-ink-faint" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-ink-faint" />
                        )}
                        <span>CI Checks</span>
                        <span className="font-normal tabular-nums text-ink-faint">
                          ({passedCount}/{pr.checks.length})
                        </span>
                      </span>
                      <span className="tabular-nums">
                        {prFailedChecks > 0 ? (
                          <span className="font-medium text-danger">{prFailedChecks} 失败</span>
                        ) : prPendingChecks > 0 ? (
                          <span className="font-medium text-warning">{prPendingChecks} 进行中</span>
                        ) : (
                          <span className="font-medium text-success">全部通过</span>
                        )}
                      </span>
                    </button>
                    {ciChecksExpanded && (
                      <div className="space-y-1 border-t border-line p-2" data-testid="pr-ci-checks-list">
                        {pr.checks.map((c, idx) => (
                          <div
                            key={`${c.name}-${idx}`}
                            className="flex items-center justify-between gap-2 rounded-md bg-elev/60 px-2 py-1 text-2xs"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={
                                  c.status === "pass"
                                    ? "font-bold text-success"
                                    : c.status === "fail"
                                      ? "font-bold text-danger"
                                      : "font-bold text-warning"
                                }
                              >
                                {c.status === "pass" ? "✓" : c.status === "fail" ? "✗" : "○"}
                              </span>
                              <span className="truncate font-mono text-ink">{c.name}</span>
                            </span>
                            {c.status === "fail" && (
                              <button
                                type="button"
                                data-testid={`fix-check-btn-${idx}`}
                                onClick={() => {
                                  setPrMenuOpen(false);
                                  void onSendPromptToAgent(
                                    `请排查并修复 PR #${pr.number} 失败的 CI Check「${c.name}」${
                                      c.description ? `：${c.description}` : ""
                                    }`,
                                  );
                                }}
                                className="h-5 shrink-0 rounded border border-line-strong bg-surface px-2 text-2xs text-ink hover:bg-tile-hover"
                              >
                                交给 Agent 修
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {pr.comments.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-2xs font-medium text-ink-faint">
                    Review 评论 ({pr.comments.length})
                  </div>
                  {pr.comments.map((cm) => (
                    <div
                      key={cm.id}
                      className="space-y-1.5 rounded-lg border border-line bg-surface p-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-2xs text-ink-muted">
                          <strong className="text-ink">{cm.author}</strong>
                          {cm.path ? ` · ${cm.path}${cm.line ? `:${cm.line}` : ""}` : ""}
                        </span>
                        <button
                          type="button"
                          data-testid={`send-review-fix-${cm.id}`}
                          onClick={() => {
                            setPrMenuOpen(false);
                            void onSendPromptToAgent(
                              `请处理 PR #${pr.number} Review 评论${
                                cm.path ? ` (${cm.path}${cm.line ? `:${cm.line}` : ""})` : ""
                              }：\n${cm.body}`,
                            );
                          }}
                          className="inline-flex h-6 shrink-0 items-center rounded-md bg-accent px-2 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                        >
                          发给 {agentShortName} 修复
                        </button>
                      </div>
                      <div className="whitespace-pre-wrap leading-relaxed text-ink">{cm.body}</div>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink">Pull Request</div>
                  <div className="truncate text-2xs text-ink-faint">
                    {prDetail.data?.message || `当前分支 ${status?.branch || "—"} 尚未关联 PR`}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {thread.worktree_path && (
                    <>
                      <button
                        type="button"
                        disabled={gitBusy}
                        data-testid="merge-worktree-btn"
                        onClick={() => void handleMergeWorktree()}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong bg-surface px-2 text-2xs text-ink hover:bg-tile-hover"
                      >
                        <GitMerge className="h-3 w-3" />
                        <span>合并回 {thread.base_branch || "main"}</span>
                      </button>
                      <button
                        type="button"
                        disabled={gitBusy}
                        title="清理 Worktree"
                        onClick={() => void handleCleanupWorktree()}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line-strong bg-surface text-ink-muted hover:text-danger"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    data-testid="toggle-create-pr-btn"
                    onClick={() => setShowCreatePrForm((v) => !v)}
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                  >
                    <GitPullRequest className="h-3 w-3" />
                    <span>创建 PR</span>
                  </button>
                </div>
              </div>

              {showCreatePrForm && (
                <div className="space-y-2 rounded-lg border border-line bg-surface p-2.5">
                  <input
                    type="text"
                    value={prTitle}
                    onChange={(e) => setPrTitle(e.target.value)}
                    placeholder="PR 标题（留空按最新 commit 自动填充）"
                    className="h-7 w-full rounded border border-line bg-elev px-2 text-2xs text-ink focus:border-ink-muted focus:outline-none"
                  />
                  <div className="flex items-center justify-between">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-2xs text-ink-muted">
                      <input
                        type="checkbox"
                        checked={prDraft}
                        onChange={(e) => setPrDraft(e.target.checked)}
                      />
                      <span>Draft PR</span>
                    </label>
                    <button
                      type="button"
                      disabled={gitBusy}
                      data-testid="submit-create-pr-btn"
                      onClick={() => void handleCreatePr()}
                      className="h-7 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                    >
                      确认创建 PR
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="border-t border-line/60 pt-2.5">
            <PullRequestPicker
              model={picker}
              currentUrl={selectedPrSummary?.url ?? pr?.url}
              action={checkoutAction}
            />
          </div>
        </div>
      </AnchoredPopover>

      {/* Subtle Action Notice Bar */}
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

      {/* Batch Inline Review Comments Floating Strip (Orca + CC pattern) */}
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

      {/* 2. Master-Detail Body: Collapsible Nested Directory Tree + Continuous Multi-File Diff */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Collapsible Directory File Tree */}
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

        {/* Right Continuous Multi-File Diff Stream (no outer box, sticky file headers) */}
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
              const lang = langFromPath(fileSec.path);
              const canHunkMutate = isUncommitted && !fileSec.isUntracked && fileMeta?.status !== "untracked";
              return (
                <section
                  key={fileSec.path}
                  data-testid={`diff-file-section-${fileSec.path}`}
                  className="border-b border-line/70 last:border-b-0"
                >
                  {/* Sticky File Header */}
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

                  {/* Hunks */}
                  {!isCollapsed &&
                    fileSec.hunks.map((hunk, hunkIdx) => (
                      <div key={hunk.id}>
                        {/* Hunk Header with Codex / Orca-style Stage Hunk & Revert */}
                        <div className="flex items-center justify-between gap-2 border-b border-line/40 bg-info-soft/25 px-3 py-1 font-mono text-2xs text-ink-faint">
                          <span className="truncate">{hunk.header}</span>
                          {canHunkMutate && (
                            <div className="flex shrink-0 items-center gap-1 font-sans">
                              <button
                                type="button"
                                disabled={gitBusy}
                                data-testid={`diff-stage-hunk-${hunkIdx}`}
                                onClick={() => void handleStageHunk(hunk.patch)}
                                className="rounded px-1.5 py-0.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                              >
                                Stage Hunk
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

                        {/* Unified vs Split Diff Body */}
                        {viewMode === "unified" ? (
                          <div className="overflow-x-auto font-mono text-2xs leading-[1.6]">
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
                                      className={`mr-1.5 my-auto inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-opacity ${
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
                                      {renderCodeSpan(line.code, lang, highlighter)}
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
                            className="overflow-x-auto font-mono text-2xs leading-[1.6]"
                          >
                            {buildSplitRows(hunk.lines).map((pair, pIdx) => {
                              const anchorLine = pair.right ?? pair.left;
                              return (
                                <div key={`${hunk.id}-split-${pIdx}`}>
                                  <div className="grid min-w-[600px] grid-cols-2 divide-x divide-line/60">
                                    {/* Left (Old) */}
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
                                        {pair.left
                                          ? renderCodeSpan(pair.left.code, lang, highlighter)
                                          : " "}
                                      </span>
                                    </div>
                                    {/* Right (New) */}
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
                                          className={`mr-1 my-auto inline-flex h-4 w-4 shrink-0 items-center justify-center rounded transition-opacity ${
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
                                        {pair.right
                                          ? renderCodeSpan(pair.right.code, lang, highlighter)
                                          : " "}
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
