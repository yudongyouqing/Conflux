import { useEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import type { AgentThread } from "@conflux/shared";
import { X } from "lucide-react";
import { RuntimeGlyph, runtimeBaseLabel, sourceVariantTag } from "./brand-icons";

interface SessionRowProps {
  thread: AgentThread;
  project: string;
  inbox: boolean;
  active: boolean;
  detailed: boolean;
  online: boolean;
  locked: boolean;
  pending: number;
  call?: { partnerName: string; hop: number };
  onSelect: (id: string) => void;
  onDismiss?: (id: string) => Promise<void> | void;
  onRename?: (id: string, name: string) => Promise<void> | void;
  onPrefetch?: (thread: AgentThread) => void;
  draggable?: boolean;
  onDragStart?: (e: DragEvent<HTMLButtonElement>) => void;
  onDragEnd?: () => void;
}

export function sessionPr(thread: AgentThread) {
  const fromUrl = thread.pr_url?.match(/\/pull\/(\d+)/);
  const checkout = thread.worktree_path?.match(/[\\/]\.conflux-worktrees[\\/]pr-(\d+)-/);
  return fromUrl?.[1] ?? checkout?.[1];
}

export function SessionRow({
  thread,
  project,
  inbox,
  active,
  detailed,
  online,
  locked,
  pending,
  call,
  onSelect,
  onDismiss,
  onRename,
  onPrefetch,
  draggable = false,
  onDragStart,
  onDragEnd,
}: SessionRowProps) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(thread.name);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const committedRef = useRef(false);
  const timer = useRef<number>();
  const prefetchTimer = useRef<number>();
  const hide = () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(prefetchTimer.current);
    setAnchor(null);
  };
  const show = (target: HTMLButtonElement) => {
    if (editing) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setAnchor(target.getBoundingClientRect()), 400);
    if (onPrefetch && !active) {
      window.clearTimeout(prefetchTimer.current);
      prefetchTimer.current = window.setTimeout(() => onPrefetch(thread), 50);
    }
  };
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      window.clearTimeout(prefetchTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!editing) setDraftName(thread.name);
  }, [editing, thread.name]);
  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);
  useEffect(() => {
    if (!anchor) return;
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [anchor]);

  const region = inbox ? "inbox" : "sidebar";
  const remote = Boolean(thread.remote_node_id || thread.id.startsWith("remote::"));
  const canRename = Boolean(onRename && !remote);
  const startRename = () => {
    if (!canRename) return;
    hide();
    committedRef.current = false;
    setDraftName(thread.name);
    setEditing(true);
  };
  const commitRename = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    setEditing(false);
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== thread.name) {
      void onRename?.(thread.id, trimmed);
    } else {
      setDraftName(thread.name);
    }
  };
  const cancelRename = () => {
    committedRef.current = true;
    setEditing(false);
    setDraftName(thread.name);
  };
  const waiting = thread.lock?.reason === "waiting_user_input";
  const pr = sessionPr(thread);
  const agent = runtimeBaseLabel(thread.runtime);
  const source = thread.kind === "external" ? sourceVariantTag(thread.source_variant) : null;
  const branch = thread.worktree_branch || thread.base_branch;
  const metadata = [agent, source, inbox && project, branch, remote && thread.host]
    .filter(Boolean)
    .join(" · ");
  const port = thread.preview_url?.match(/:(\d{2,5})/)?.[1];
  const needsAttention = pending > 0 || thread.state === "waiting_approval" || waiting;
  const dot = needsAttention
    ? "bg-warning"
    : call
      ? "bg-info"
      : thread.state === "error"
        ? "bg-danger"
        : online || locked
          ? "bg-success"
          : "";
  const activeCall = call && "⇄ " + call.partnerName + " · hop " + call.hop;
  return (
    <div className="group/row relative min-w-0">
      {editing ? (
        <div className="flex min-h-[36px] w-full items-center gap-2.5 rounded-xl bg-tile-active px-2.5 py-1 text-left text-[13px] font-medium text-ink">
          <span
            className="relative inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center"
            data-runtime-badge={thread.runtime}
          >
            <RuntimeGlyph
              runtime={thread.runtime}
              size={16}
              className={
                thread.runtime === "claude"
                  ? "text-orange-500" // token-exception: Claude brand terracotta on the runtime glyph
                  : thread.runtime === "acp"
                    ? "text-violet-400" // token-exception: ACP identity violet on the runtime glyph
                    : "text-ink"
              }
            />
          </span>
          <input
            ref={inputRef}
            type="text"
            maxLength={120}
            aria-label="重命名会话"
            data-testid={region + "-rename-input-" + thread.id}
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={commitRename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                commitRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelRename();
              }
            }}
            className="min-w-0 flex-1 rounded-lg border border-accent bg-elev px-2 py-0.5 text-[13px] font-medium text-ink focus-visible:ring-2 focus-visible:ring-ink/30"
          />
        </div>
      ) : (
      <button
        type="button"
        draggable={draggable || undefined}
        onDragStart={(e) => {
          hide();
          onDragStart?.(e);
        }}
        onDragEnd={onDragEnd}
        aria-current={active ? "true" : undefined}
        aria-label={[
          thread.name,
          agent,
          source,
          online ? "在线" : "离线",
          pr && "PR #" + pr,
          pending ? "待批 " + pending : waiting ? "等待选择" : locked ? "运行中" : activeCall,
        ]
          .filter(Boolean)
          .join(" · ")}
        data-testid={region + "-thread-" + thread.id}
        onMouseEnter={(e) => show(e.currentTarget)}
        onMouseLeave={hide}
        onPointerDown={() => {
          if (onPrefetch && !active) onPrefetch(thread);
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) show(e.currentTarget);
        }}
        onBlur={hide}
        onKeyDown={(e) => {
          if (e.key === "Escape") hide();
        }}
        onClick={() => {
          hide();
          onSelect(thread.id);
        }}
        onDoubleClick={(e) => {
          if (!canRename) return;
          e.preventDefault();
          e.stopPropagation();
          startRename();
        }}
        className={`flex min-h-[36px] w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition-colors
          ${draggable ? "cursor-grab active:cursor-grabbing" : ""}
          ${onDismiss ? "group-hover/row:pr-7 group-focus-within/row:pr-7" : ""}
          ${
            active
              ? inbox
                ? "bg-tile font-medium text-ink ring-1 ring-inset ring-line-strong/60"
                : "bg-tile-active font-medium text-ink"
              : "text-ink-muted hover:bg-tile-hover hover:text-ink"
          }`}
      >
        <span
          className="relative inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center"
          data-runtime-badge={thread.runtime}
        >
          <RuntimeGlyph
            runtime={thread.runtime}
            size={16}
            className={
              thread.runtime === "claude"
                ? "text-orange-500" // token-exception: Claude brand terracotta on the runtime glyph
                : thread.runtime === "acp"
                  ? "text-violet-400" // token-exception: ACP identity violet on the runtime glyph
                  : "text-ink"
            }
          />
          {dot && (
            <span
              className={`absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full ring-2 ring-paper ${dot}`}
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate">{thread.name}</span>
          {detailed && <span className="block truncate text-2xs font-normal text-ink-faint">{metadata}</span>}
        </span>
        <span className="inline-flex shrink-0 items-center text-2xs font-medium tabular-nums">
          {pending > 0 || thread.state === "waiting_approval" ? (
            <span
              className="inline-flex items-center gap-1 text-warning"
              data-testid={region + "-approval-badge-" + thread.id}
            >
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning" />
              待批 {pending || 1}
            </span>
          ) : locked ? (
            <span
              className={`inline-flex items-center gap-1 ${waiting ? "text-warning" : "text-success"}`}
              data-testid={region + "-lock-badge-" + thread.id}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${waiting ? "bg-warning" : "bg-success"}`}
              />
              {waiting ? "等待选择" : "运行中"}
            </span>
          ) : call ? (
            <span className="inline-flex items-center gap-1 text-info">
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-info" />
              互调
            </span>
          ) : pr ? (
            <span>PR #{pr}</span>
          ) : remote ? (
            <span className="text-info">远程</span>
          ) : null}
        </span>
      </button>
      )}
      {onDismiss && !editing && (
        <button
          type="button"
          data-testid={"sidebar-dismiss-thread-" + thread.id}
          aria-label="从列表移除会话"
          title="从侧边栏移除（不删除本机记录文件，可随时重新导入）"
          onClick={() => onDismiss(thread.id)}
          className="pointer-events-none absolute right-1 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-ink-faint opacity-0 hover:bg-tile-active hover:text-ink group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
        >
          <X size={12} />
        </button>
      )}
      {anchor &&
        createPortal(
          <div
            role="tooltip"
            className="pointer-events-none fixed z-50 max-h-[42vh] w-72 max-w-[88vw] overflow-hidden break-words rounded-lg border border-line-strong bg-elev px-3 py-2 text-xs leading-relaxed text-ink-muted shadow-raised"
            style={{
              left: Math.max(8, Math.min(anchor.right + 12, window.innerWidth - 300)),
              ...(anchor.top > window.innerHeight / 2
                ? { bottom: window.innerHeight - anchor.bottom }
                : { top: anchor.top }),
            }}
          >
            <div className="font-semibold text-ink">{thread.name}</div>
            <div>
              {agent} · {source || (thread.kind === "managed" ? "Conflux 新建" : "外部会话")} ·{" "}
              {online ? "在线" : "离线"}
            </div>
            <div>
              {project}
              {branch && " / " + branch}
            </div>
            <div className="break-all text-ink-faint">{thread.workdir}</div>
            <div>
              {[pr && "PR #" + pr, port && ":" + port, remote && thread.host].filter(Boolean).join(" · ")}
            </div>
            {activeCall && <div>{activeCall}</div>}
          </div>,
          document.body,
        )}
    </div>
  );
}
