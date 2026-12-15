import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AgentThread } from "@conflux/shared";
import { Archive, ArchiveRestore, GitFork, Loader2, Tag, TerminalSquare, Undo2 } from "lucide-react";
import { api } from "../api";

interface SessionOpsBarProps {
  thread: AgentThread;
  /** Live managed sessions can fork/revert/shell through their provider connection. */
  live: boolean;
  onSelectThread: (threadId: string) => void;
}

/**
 * Compact session operations in the composer header: quick tag editing,
 * archive toggle, native fork, Codex turn revert and Codex shell commands.
 * Every action is best-effort; failures show inline instead of throwing.
 */
export function SessionOpsBar({ thread, live, onSelectThread }: SessionOpsBarProps) {
  const qc = useQueryClient();
  const [editingTag, setEditingTag] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shellOpen, setShellOpen] = useState(false);
  const [shellCommand, setShellCommand] = useState("");
  const tagInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setEditingTag(false);
    setShellOpen(false);
    setShellCommand("");
    setError(null);
  }, [thread.id]);

  useEffect(() => {
    if (editingTag) tagInputRef.current?.focus();
  }, [editingTag]);

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const refreshThread = () => {
    void qc.invalidateQueries({ queryKey: ["thread-detail", thread.id] });
    void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
  };

  const saveTag = () => {
    const next = tagDraft.trim() || null;
    setEditingTag(false);
    void run("tag", async () => {
      await api.tagThread(thread.id, next);
      refreshThread();
    });
  };

  const archived = thread.archived === true;
  const isCodex = thread.runtime === "codex";

  return (
    <div className="inline-flex items-center gap-1" data-testid="session-ops-bar">
      {/* Tag badge with quick edit */}
      {editingTag ? (
        <input
          ref={tagInputRef}
          type="text"
          data-testid="session-tag-input"
          value={tagDraft}
          maxLength={64}
          onChange={(e) => setTagDraft(e.target.value)}
          onBlur={saveTag}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              saveTag();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setEditingTag(false);
            }
          }}
          placeholder="标签…"
          className="h-7 w-24 rounded-full border border-line-strong bg-elev px-2.5 text-2xs text-ink focus:border-ink focus:outline-none"
        />
      ) : (
        <button
          type="button"
          data-testid="session-tag-badge"
          title={thread.tag ? `标签：${thread.tag}（点击修改）` : "添加标签"}
          onClick={() => {
            setTagDraft(thread.tag ?? "");
            setEditingTag(true);
          }}
          className={`inline-flex h-7 max-w-32 items-center gap-1 rounded-full px-2.5 text-2xs font-medium transition-colors ${
            thread.tag
              ? "bg-info-soft/70 text-info hover:bg-info-soft"
              : "bg-surface/80 text-ink-faint hover:bg-tile-hover hover:text-ink-muted"
          }`}
        >
          <Tag className="h-3 w-3 shrink-0" />
          <span className="truncate">{thread.tag || "标签"}</span>
        </button>
      )}

      {/* Archive toggle */}
      <button
        type="button"
        data-testid="session-archive-btn"
        disabled={busy !== null}
        title={archived ? "取消归档（恢复到会话列表）" : "归档（保留历史，从列表隐藏）"}
        onClick={() =>
          void run("archive", async () => {
            await api.setThreadArchived(thread.id, !archived);
            refreshThread();
          })
        }
        className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-2xs font-medium transition-colors disabled:opacity-45 ${
          archived
            ? "bg-warning-soft/70 text-warning hover:bg-warning-soft"
            : "bg-surface/80 text-ink-muted hover:bg-tile-hover hover:text-ink"
        }`}
      >
        {busy === "archive" ? (
          <Loader2 className="h-3 w-3 animate-spin" />
        ) : archived ? (
          <ArchiveRestore className="h-3 w-3" />
        ) : (
          <Archive className="h-3 w-3" />
        )}
        {archived ? "已归档" : "归档"}
      </button>

      {/* Native fork */}
      {thread.kind === "managed" && thread.provider_thread_id ? (
        <button
          type="button"
          data-testid="session-fork-btn"
          disabled={busy !== null}
          title="原生分叉：复制该会话的完整对话到新会话（Claude forkSession / Codex thread/fork）"
          onClick={() =>
            void run("fork", async () => {
              const res = await api.forkThread(thread.id, { native_fork: true });
              onSelectThread(res.thread.id);
            })
          }
          className="inline-flex h-7 items-center gap-1 rounded-full bg-surface/80 px-2.5 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
        >
          {busy === "fork" ? <Loader2 className="h-3 w-3 animate-spin" /> : <GitFork className="h-3 w-3" />}
          原生分叉
        </button>
      ) : null}

      {/* Codex turn revert */}
      {isCodex && live ? (
        <button
          type="button"
          data-testid="session-revert-btn"
          disabled={busy !== null}
          title="撤回上一轮：用 Codex 原生 thread/revert 还原对话历史（不回滚本地文件）"
          onClick={() =>
            void run("revert", async () => {
              await api.revertThreadTurns(thread.id, 1);
              refreshThread();
            })
          }
          className="inline-flex h-7 items-center gap-1 rounded-full bg-surface/80 px-2.5 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
        >
          {busy === "revert" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
          撤回上一轮
        </button>
      ) : null}

      {/* Codex shell command */}
      {isCodex && live
        ? shellOpen
          ? (
          <input
            type="text"
            data-testid="session-shell-input"
            value={shellCommand}
            onChange={(e) => setShellCommand(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && shellCommand.trim()) {
                e.preventDefault();
                const cmd = shellCommand.trim();
                setShellCommand("");
                void run("shell", async () => {
                  await api.runThreadShell(thread.id, cmd);
                });
              } else if (e.key === "Escape") {
                e.preventDefault();
                setShellOpen(false);
                setShellCommand("");
              }
            }}
            placeholder="Shell 命令，回车执行（Esc 关闭）"
            className="h-7 w-52 rounded-full border border-line-strong bg-elev px-2.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
          />
            )
          : (
          <button
            type="button"
            data-testid="session-shell-btn"
            disabled={busy !== null}
            title="通过 Codex 原生 thread/shellCommand 在该会话的 Shell 中执行命令"
            onClick={() => setShellOpen(true)}
            className="inline-flex h-7 items-center gap-1 rounded-full bg-surface/80 px-2.5 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
          >
            {busy === "shell" ? <Loader2 className="h-3 w-3 animate-spin" /> : <TerminalSquare className="h-3 w-3" />}
            Shell
          </button>
            )
        : null}

      {error && (
        <span role="alert" data-testid="session-ops-error" className="max-w-48 truncate text-2xs text-danger" title={error}>
          {error}
        </span>
      )}
    </div>
  );
}
