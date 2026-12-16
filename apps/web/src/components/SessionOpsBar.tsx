import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  AgentThread,
  CodexAppSummary,
  CodexExperimentalFeature,
  CodexPermissionProfile,
  CodexPluginSummary,
  RuntimeSkillInfo,
  WindowsSandboxReadinessState,
} from "@conflux/shared";
import {
  Archive,
  ArchiveRestore,
  Brain,
  FolderPlus,
  GitFork,
  Loader2,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  SquareCode,
  Tag,
  TerminalSquare,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api";
import { HoverTooltip } from "./HoverTooltip";

const THINKING_DISPLAY_OPTIONS = [
  { value: "summarized", label: "思考·摘要" },
  { value: "highlights", label: "思考·要点" },
  { value: "omitted", label: "思考·隐藏" },
] as const;

const THINKING_BUDGET_PRESETS: Array<{ value: number | null; label: string }> = [
  { value: null, label: "自动" },
  { value: 0, label: "关闭" },
  { value: 4096, label: "4k" },
  { value: 8192, label: "8k" },
  { value: 16384, label: "16k" },
  { value: 32768, label: "32k" },
];

const EFFORT_LEVEL_PRESETS = ["low", "medium", "high", "max"] as const;

interface SessionOpsBarProps {
  thread: AgentThread;
  /** Live managed sessions can fork/revert/shell through their provider connection. */
  live: boolean;
  /** Whether a stopped managed session can be woken directly from popovers. */
  canActivate?: boolean;
  /** Wake/resume callback for stopped managed sessions. */
  onActivate?: () => Promise<void>;
  onSelectThread: (threadId: string) => void;
}

/**
 * Compact session operations in the composer header: quick tag editing,
 * archive toggle, native fork, Codex turn revert / shell / review / config,
 * dynamic workspace directories, and Claude thinking / tuning / 1M context.
 * Every action is best-effort; failures show inline instead of throwing.
 */
export function SessionOpsBar({
  thread,
  live,
  canActivate = false,
  onActivate,
  onSelectThread,
}: SessionOpsBarProps) {
  const qc = useQueryClient();
  const [editingTag, setEditingTag] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [shellOpen, setShellOpen] = useState(false);
  const [shellCommand, setShellCommand] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewBranch, setReviewBranch] = useState("");
  const [reviewSha, setReviewSha] = useState("");
  const [tuningOpen, setTuningOpen] = useState(false);
  const [outputStyles, setOutputStyles] = useState<string[]>([]);
  const [currentOutputStyle, setCurrentOutputStyle] = useState<string | null>(null);
  const [outputStylesSupported, setOutputStylesSupported] = useState(false);
  const [fastMode, setFastMode] = useState(false);
  const [effortLevel, setEffortLevel] = useState<string | null>(null);
  const [thinkingBudget, setThinkingBudget] = useState<number | null>(null);
  const [codexOpen, setCodexOpen] = useState(false);
  const [codexFeatures, setCodexFeatures] = useState<CodexExperimentalFeature[]>([]);
  const [codexProfiles, setCodexProfiles] = useState<CodexPermissionProfile[]>([]);
  const [codexSkills, setCodexSkills] = useState<RuntimeSkillInfo[]>([]);
  const [codexSandboxStatus, setCodexSandboxStatus] = useState<WindowsSandboxReadinessState | null>(null);
  const [codexPlugins, setCodexPlugins] = useState<CodexPluginSummary[]>([]);
  const [codexApps, setCodexApps] = useState<CodexAppSummary[]>([]);
  const [codexHookCount, setCodexHookCount] = useState<number>(0);
  const [codexCfgKey, setCodexCfgKey] = useState("");
  const [codexCfgVal, setCodexCfgVal] = useState("");
  const [allowedToolsDraft, setAllowedToolsDraft] = useState("");
  const [disallowedToolsDraft, setDisallowedToolsDraft] = useState("");
  const [taskBudgetDraft, setTaskBudgetDraft] = useState("");
  const [planInstrDraft, setPlanInstrDraft] = useState("");
  const [dirsOpen, setDirsOpen] = useState(false);
  const [dirInput, setDirInput] = useState("");
  const tagInputRef = useRef<HTMLInputElement>(null);
  const tuningRef = useRef<HTMLSpanElement>(null);
  const codexRef = useRef<HTMLSpanElement>(null);
  const dirsRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setEditingTag(false);
    setShellOpen(false);
    setShellCommand("");
    setReviewOpen(false);
    setReviewBranch("");
    setReviewSha("");
    setTuningOpen(false);
    setOutputStyles([]);
    setCurrentOutputStyle(null);
    setOutputStylesSupported(false);
    setFastMode(false);
    setEffortLevel(null);
    setThinkingBudget(null);
    setCodexOpen(false);
    setCodexFeatures([]);
    setCodexProfiles([]);
    setCodexSkills([]);
    setCodexSandboxStatus(null);
    setCodexPlugins([]);
    setCodexApps([]);
    setCodexHookCount(0);
    setCodexCfgKey("");
    setCodexCfgVal("");
    setAllowedToolsDraft((thread.sdk_config?.allowed_tools ?? []).join(", "));
    setDisallowedToolsDraft((thread.sdk_config?.disallowed_tools ?? []).join(", "));
    setTaskBudgetDraft(
      thread.sdk_config?.task_budget_tokens ? String(thread.sdk_config.task_budget_tokens) : "",
    );
    setPlanInstrDraft(thread.sdk_config?.plan_mode_instructions ?? "");
    setDirsOpen(false);
    setDirInput("");
    setError(null);
    setNotice(null);
  }, [thread.id]);

  useEffect(() => {
    if (!dirsOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (dirsRef.current && !dirsRef.current.contains(e.target as Node)) {
        setDirsOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDirsOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }, [dirsOpen]);

  useEffect(() => {
    if (!codexOpen) return;
    let cancelled = false;
    if (live) {
      void Promise.all([
        api.getThreadCodexConfig(thread.id).catch(() => null),
        api.listThreadRuntimeSkills(thread.id).catch(() => null),
        api.getThreadWindowsSandbox(thread.id).catch(() => null),
        api.listThreadCodexPlugins(thread.id).catch(() => null),
        api.listThreadHooks(thread.id).catch(() => null),
      ]).then(([cfg, skills, sandbox, plugins, hooks]) => {
        if (cancelled) return;
        if (cfg?.supported) {
          setCodexFeatures(cfg.experimental_features);
          setCodexProfiles(cfg.permission_profiles);
        }
        if (skills?.supported) setCodexSkills(skills.skills);
        if (sandbox?.supported) setCodexSandboxStatus(sandbox.status);
        if (plugins?.supported) {
          setCodexPlugins(plugins.plugins);
          setCodexApps(plugins.apps);
        }
        if (hooks?.supported) {
          setCodexHookCount(hooks.entries.reduce((acc, e) => acc + e.hooks.length, 0));
        }
      });
    }
    const onOutside = (e: MouseEvent) => {
      if (codexRef.current && !codexRef.current.contains(e.target as Node)) {
        setCodexOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCodexOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onKey);
    return () => {
      cancelled = true;
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }, [codexOpen, thread.id, live]);

  useEffect(() => {
    if (!tuningOpen) return;
    let cancelled = false;
    if (live) {
      void api
        .getThreadOutputStyles(thread.id)
        .then((res) => {
          if (cancelled) return;
          setOutputStylesSupported(res.supported);
          setCurrentOutputStyle(res.current_style);
          setOutputStyles(res.available_styles);
        })
        .catch(() => {
          // non-fatal: keep defaults
        });
    }
    const onOutside = (e: MouseEvent) => {
      if (tuningRef.current && !tuningRef.current.contains(e.target as Node)) {
        setTuningOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTuningOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onKey);
    return () => {
      cancelled = true;
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }, [tuningOpen, thread.id]);

  useEffect(() => {
    if (editingTag) tagInputRef.current?.focus();
  }, [editingTag]);

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    setNotice(null);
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
    void qc.invalidateQueries({ queryKey: ["archived-threads"] });
  };

  const saveTag = () => {
    const next = tagDraft.trim() || null;
    setEditingTag(false);
    void run("tag", async () => {
      await api.tagThread(thread.id, next);
      refreshThread();
    });
  };

  const startReview = (target: Parameters<typeof api.startThreadReview>[1]) =>
    run("review", async () => {
      const res = await api.startThreadReview(thread.id, target);
      setNotice(res.ok ? "已触发 Codex 原生评审" : (res.message ?? "评审触发失败"));
      setReviewOpen(false);
      setReviewBranch("");
      setReviewSha("");
      refreshThread();
    });

  const switchThinkingDisplay = (next: string) =>
    void run("thinking", async () => {
      const res = await api.setThreadThinking(thread.id, {
        thinking_display: next as "summarized" | "omitted" | "highlights",
      });
      if (!res.supported) setNotice("当前会话不支持调整思考显示");
      else if (!res.ok) setNotice("思考显示调整失败");
      refreshThread();
    });

  const switchThinkingBudget = (next: number | null) =>
    void run("budget", async () => {
      const res = await api.setThreadThinking(thread.id, { max_thinking_tokens: next });
      if (!res.supported) {
        setNotice("当前会话不支持调整思考预算");
      } else if (res.ok) {
        setThinkingBudget(next);
        setNotice(next === null ? "思考预算：自动" : next === 0 ? "已关闭思考预算" : `思考预算：${next}`);
      } else {
        setNotice("思考预算调整失败");
      }
      refreshThread();
    });

  const applyFlagPatch = (key: string, patch: Record<string, unknown>, okLabel: string, onSuccess?: () => void) =>
    void run(key, async () => {
      const res = await api.applyThreadFlagSettings(thread.id, patch);
      if (!res.supported) setNotice("当前会话不支持热更新配置");
      else if (res.ok) {
        onSuccess?.();
        setNotice(okLabel);
      } else {
        setNotice("配置应用失败");
      }
    });

  const reloadOutputStyles = () =>
    void run("reload-styles", async () => {
      const res = await api.reloadThreadOutputStyles(thread.id);
      setOutputStylesSupported(res.supported);
      setCurrentOutputStyle(res.current_style);
      setOutputStyles(res.available_styles);
      setNotice(res.ok ? `已重载输出风格 (${res.available_styles.length})` : "重载输出风格失败");
    });

  const archived = thread.archived === true;
  const isCodex = thread.runtime === "codex";
  const isClaude = thread.runtime === "claude";
  const supportsExtraDirs = isClaude || thread.runtime === "antigravity" || thread.runtime === "acp";
  const extraDirs = thread.additional_dirs ?? [];
  const extraDirCount = extraDirs.length;
  const has1mContext = Boolean(thread.sdk_config?.betas?.includes("context-1m-2025-08-07"));

  const updateExtraDirs = (nextDirs: string[], okMsg: string) =>
    void run("dirs", async () => {
      await api.setThreadAdditionalDirs(thread.id, nextDirs);
      refreshThread();
      setNotice(okMsg);
    });

  const addExtraDir = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    if (extraDirs.includes(trimmed)) {
      setDirInput("");
      return;
    }
    setDirInput("");
    updateExtraDirs([...extraDirs, trimmed], "已添加附加目录");
  };

  const toggle1mContext = () => {
    const next = !has1mContext;
    const prevBetas = thread.sdk_config?.betas ?? [];
    const nextBetas = next
      ? [...new Set([...prevBetas, "context-1m-2025-08-07"])]
      : prevBetas.filter((b) => b !== "context-1m-2025-08-07");
    void run("1m-context", async () => {
      await api.updateThreadSdkConfig(thread.id, { betas: nextBetas });
      refreshThread();
      setNotice(next ? "已开启 1M 上下文（下次会话连接生效）" : "已关闭 1M 上下文");
    });
  };

  const saveAdvancedSdkConfig = () => {
    const parseList = (raw: string) =>
      raw
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    const allowed = parseList(allowedToolsDraft);
    const disallowed = parseList(disallowedToolsDraft);
    const budgetRaw = taskBudgetDraft.trim();
    const budgetNum = budgetRaw ? Number(budgetRaw) : null;
    if (budgetRaw && (!Number.isInteger(budgetNum) || (budgetNum ?? 0) < 1000)) {
      setError("任务预算须为 >= 1000 的整数");
      return;
    }
    void run("adv-sdk", async () => {
      await api.updateThreadSdkConfig(thread.id, {
        allowed_tools: allowed.length > 0 ? allowed : null,
        disallowed_tools: disallowed.length > 0 ? disallowed : null,
        task_budget_tokens: budgetNum,
        plan_mode_instructions: planInstrDraft.trim() || null,
      });
      refreshThread();
      setNotice("已保存高级 SDK 配置（下次连接生效）");
    });
  };

  const writeCodexConfigEntry = () => {
    const keyPath = codexCfgKey.trim();
    if (!keyPath) return;
    let parsedValue: unknown = codexCfgVal.trim();
    if (codexCfgVal.trim()) {
      try {
        parsedValue = JSON.parse(codexCfgVal.trim());
      } catch {
        parsedValue = codexCfgVal.trim();
      }
    }
    void run("codex-cfg-write", async () => {
      const res = await api.writeThreadCodexConfig(thread.id, [{ key_path: keyPath, value: parsedValue }]);
      if (!res.supported) setNotice("当前会话不支持写入 Codex 配置");
      else {
        setCodexCfgKey("");
        setCodexCfgVal("");
        setNotice(`已写入配置 ${keyPath}`);
      }
    });
  };

  const activateSession = () => {
    if (!onActivate) return;
    void run("activate", async () => {
      await onActivate();
      refreshThread();
      setNotice("已连接实时会话");
    });
  };

  const persistCurrentTuning = (source: "localSettings" | "userSettings") => {
    const patch: Record<string, unknown> = {
      fastMode,
      ...(effortLevel ? { effortLevel } : {}),
      ...(currentOutputStyle ? { outputStyle: currentOutputStyle } : {}),
    };
    void run(`persist-${source}`, async () => {
      const res = await api.updateThreadRuntimeSettings(thread.id, source, patch);
      if (!res.supported) setNotice("当前会话不支持持久化保存设置");
      else if (res.ok) setNotice(source === "localSettings" ? "已保存到项目本地设置" : "已保存到用户全局设置");
      else setNotice("持久化保存失败");
    });
  };

  return (
    <div className="inline-flex items-center gap-0.5" data-testid="session-ops-bar">
      {/* Workspace scope indicators: 1M context + sandbox */}
      {has1mContext && (
        <HoverTooltip label="1M 超长上下文 (Beta)" detail="context-1m-2025-08-07">
          <span
            data-testid="thread-1m-badge"
            className="inline-flex h-6 items-center rounded-full bg-accent/15 px-1.5 font-mono text-2xs font-semibold text-accent"
          >
            1M
          </span>
        </HoverTooltip>
      )}
      {thread.sandbox_enabled === true && (
        <HoverTooltip label="运行时沙箱" detail="文件与网络隔离已启用">
          <span
            data-testid="thread-sandbox-badge"
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-success"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            <span className="sr-only">沙箱</span>
          </span>
        </HoverTooltip>
      )}
      {supportsExtraDirs && (
        <span ref={dirsRef} className="relative inline-flex items-center">
          <HoverTooltip
            label="附加工作目录"
            detail={extraDirCount > 0 ? extraDirs.join("\n") : "添加或移除附加目录"}
            disabled={dirsOpen}
          >
            <button
              type="button"
              data-testid={extraDirCount > 0 ? "thread-extra-dirs-badge" : "session-dirs-btn"}
              aria-label="附加工作目录"
              aria-expanded={dirsOpen}
              onClick={() => setDirsOpen((v) => !v)}
              className={`inline-flex h-7 items-center justify-center rounded-full text-2xs font-medium transition-colors ${
                extraDirCount > 0 ? "gap-1 px-2" : "w-7"
              } ${
                dirsOpen || extraDirCount > 0
                  ? "bg-accent/15 text-accent"
                  : "text-ink-muted hover:bg-tile-hover hover:text-ink"
              }`}
            >
              <FolderPlus className="h-3.5 w-3.5" />
              {extraDirCount > 0 && <span className="tabular-nums">+{extraDirCount}</span>}
            </button>
          </HoverTooltip>

          {dirsOpen && (
            <div
              data-testid="session-dirs-popover"
              className="absolute bottom-9 right-0 z-40 w-72 space-y-2.5 rounded-2xl border border-line-strong bg-elev p-3 shadow-card"
            >
              <div className="flex items-center justify-between">
                <span className="text-2xs font-semibold text-ink">附加工作目录 ({extraDirCount})</span>
                {typeof window !== "undefined" &&
                  Boolean(window.confluxDesktop?.pickDirectory || window.confluxDesktop?.pickProjectDirectory) && (
                    <button
                      type="button"
                      data-testid="session-dirs-pick-btn"
                      disabled={busy !== null}
                      onClick={() => {
                        const picker =
                          window.confluxDesktop?.pickDirectory ?? window.confluxDesktop?.pickProjectDirectory;
                        if (!picker) return;
                        void picker().then((picked) => {
                          if (picked) addExtraDir(picked);
                        });
                      }}
                      className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-2xs text-accent hover:bg-accent/15 disabled:opacity-45"
                    >
                      选择文件夹
                    </button>
                  )}
              </div>

              {extraDirs.length > 0 ? (
                <div className="max-h-32 space-y-1 overflow-y-auto">
                  {extraDirs.map((dir) => (
                    <div
                      key={dir}
                      className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-2 py-1 text-2xs"
                    >
                      <span className="truncate font-mono text-ink" title={dir}>
                        {dir}
                      </span>
                      <button
                        type="button"
                        aria-label={`移除目录 ${dir}`}
                        disabled={busy !== null}
                        onClick={() =>
                          updateExtraDirs(
                            extraDirs.filter((d) => d !== dir),
                            "已移除附加目录",
                          )
                        }
                        className="shrink-0 text-ink-faint hover:text-danger disabled:opacity-45"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-2xs text-ink-faint">暂未添加附加目录</div>
              )}

              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  data-testid="session-dirs-input"
                  value={dirInput}
                  onChange={(e) => setDirInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addExtraDir(dirInput);
                    }
                  }}
                  placeholder="输入绝对路径并回车…"
                  className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                />
                <button
                  type="button"
                  data-testid="session-dirs-add-btn"
                  disabled={busy !== null || !dirInput.trim()}
                  onClick={() => addExtraDir(dirInput)}
                  className="h-7 shrink-0 rounded-lg border border-line-strong bg-paper px-2 text-2xs font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
                >
                  添加
                </button>
              </div>
            </div>
          )}
        </span>
      )}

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
        <HoverTooltip
          label={thread.tag ? `标签：${thread.tag}` : "添加标签"}
          detail={thread.tag ? "点击编辑标签" : "为当前会话打标签"}
        >
          <button
            type="button"
            data-testid="session-tag-badge"
            aria-label={thread.tag ? `标签：${thread.tag}` : "添加标签"}
            onClick={() => {
              setTagDraft(thread.tag ?? "");
              setEditingTag(true);
            }}
            className={`inline-flex h-7 items-center justify-center rounded-full text-2xs font-medium transition-colors ${
              thread.tag
                ? "max-w-28 gap-1 bg-info-soft/70 px-2 text-info hover:bg-info-soft"
                : "w-7 text-ink-muted hover:bg-tile-hover hover:text-ink"
            }`}
          >
            <Tag className="h-3.5 w-3.5 shrink-0" />
            {thread.tag && <span className="truncate">{thread.tag}</span>}
          </button>
        </HoverTooltip>
      )}

      {/* Archive toggle */}
      <HoverTooltip
        label={archived ? "取消归档" : "归档会话"}
        detail={archived ? "恢复显示到会话列表" : "保留历史，从列表隐藏"}
      >
        <button
          type="button"
          data-testid="session-archive-btn"
          aria-label={archived ? "取消归档" : "归档会话"}
          disabled={busy !== null}
          onClick={() =>
            void run("archive", async () => {
              await api.setThreadArchived(thread.id, !archived);
              refreshThread();
            })
          }
          className={`inline-flex h-7 w-7 items-center justify-center rounded-full transition-colors disabled:opacity-45 ${
            archived
              ? "bg-warning-soft/70 text-warning hover:bg-warning-soft"
              : "text-ink-muted hover:bg-tile-hover hover:text-ink"
          }`}
        >
          {busy === "archive" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : archived ? (
            <ArchiveRestore className="h-3.5 w-3.5" />
          ) : (
            <Archive className="h-3.5 w-3.5" />
          )}
        </button>
      </HoverTooltip>

      {/* Native fork */}
      {thread.kind === "managed" && thread.provider_thread_id ? (
        <HoverTooltip label="原生分叉" detail="复制完整对话到新会话">
          <button
            type="button"
            data-testid="session-fork-btn"
            aria-label="原生分叉"
            disabled={busy !== null}
            onClick={() =>
              void run("fork", async () => {
                const res = await api.forkThread(thread.id, { native_fork: true });
                onSelectThread(res.thread.id);
              })
            }
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
          >
            {busy === "fork" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <GitFork className="h-3.5 w-3.5" />}
          </button>
        </HoverTooltip>
      ) : null}

      {/* Codex turn revert */}
      {isCodex && live ? (
        <HoverTooltip label="撤回上一轮" detail="还原对话历史（不回滚本地文件）">
          <button
            type="button"
            data-testid="session-revert-btn"
            aria-label="撤回上一轮"
            disabled={busy !== null}
            onClick={() =>
              void run("revert", async () => {
                await api.revertThreadTurns(thread.id, 1);
                refreshThread();
              })
            }
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
          >
            {busy === "revert" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Undo2 className="h-3.5 w-3.5" />}
          </button>
        </HoverTooltip>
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
          <HoverTooltip label="Codex Shell" detail="在当前会话 Shell 中执行命令">
            <button
              type="button"
              data-testid="session-shell-btn"
              aria-label="Codex Shell"
              disabled={busy !== null}
              onClick={() => setShellOpen(true)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
            >
              {busy === "shell" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <TerminalSquare className="h-3.5 w-3.5" />}
            </button>
          </HoverTooltip>
            )
        : null}

      {/* Codex native code review (review/start) */}
      {isCodex && live &&
        (reviewOpen ? (
          <span
            data-testid="session-review-popover"
            className="inline-flex h-7 items-center gap-1 rounded-full border border-line-strong bg-elev px-2"
          >
            <SquareCode className="h-3 w-3 shrink-0 text-accent" />
            <button
              type="button"
              data-testid="review-target-uncommitted"
              disabled={busy !== null}
              title="评审当前工作区的未提交变更"
              onClick={() => void startReview({ type: "uncommitted" })}
              className="text-2xs font-medium text-ink-muted transition-colors hover:text-ink disabled:opacity-45"
            >
              未提交
            </button>
            <span className="text-line-strong">|</span>
            <input
              type="text"
              data-testid="review-branch-input"
              value={reviewBranch}
              onChange={(e) => {
                setReviewBranch(e.target.value);
                setReviewSha("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && reviewBranch.trim()) {
                  e.preventDefault();
                  void startReview({ type: "base_branch", branch: reviewBranch.trim() });
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setReviewOpen(false);
                  setReviewBranch("");
                  setReviewSha("");
                }
              }}
              placeholder="基准分支…"
              className="h-6 w-20 rounded border border-line bg-surface px-1.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
            />
            <span className="text-line-strong">|</span>
            <input
              type="text"
              data-testid="review-sha-input"
              value={reviewSha}
              onChange={(e) => {
                setReviewSha(e.target.value);
                setReviewBranch("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && reviewSha.trim()) {
                  e.preventDefault();
                  void startReview({ type: "commit", sha: reviewSha.trim() });
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setReviewOpen(false);
                  setReviewBranch("");
                  setReviewSha("");
                }
              }}
              placeholder="Commit SHA…"
              className="h-6 w-20 rounded border border-line bg-surface px-1.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
            />
            <button
              type="button"
              aria-label="关闭评审选择"
              onClick={() => {
                setReviewOpen(false);
                setReviewBranch("");
                setReviewSha("");
              }}
              className="text-ink-faint transition-colors hover:text-ink"
            >
              ×
            </button>
          </span>
        ) : (
          <HoverTooltip label="代码评审" detail="未提交变更 / 基准分支 / 指定 Commit">
            <button
              type="button"
              data-testid="session-review-btn"
              aria-label="代码评审"
              disabled={busy !== null}
              onClick={() => setReviewOpen(true)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
            >
              {busy === "review" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <SquareCode className="h-3.5 w-3.5" />}
            </button>
          </HoverTooltip>
        ))}

      {/* Codex native config, skills, experimental features, sandbox & plugins popover (C3/C5/C6/C7/C8) */}
      {isCodex && (
        <span ref={codexRef} className="relative inline-flex items-center">
          <HoverTooltip
            label="Codex 配置"
            detail="原生技能 · 实验特性 · 权限预设 · 沙箱 · 插件"
            disabled={codexOpen}
            align="right"
          >
            <button
              type="button"
              data-testid="codex-config-btn"
              aria-label="Codex 配置"
              aria-expanded={codexOpen}
              onClick={() => setCodexOpen((v) => !v)}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
                codexOpen
                  ? "bg-accent/15 text-accent"
                  : "text-ink-muted hover:bg-tile-hover hover:text-ink"
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          </HoverTooltip>

          {codexOpen && (
            <div
              data-testid="codex-config-popover"
              className="absolute bottom-9 right-0 z-40 max-h-96 w-80 space-y-3 overflow-y-auto rounded-2xl border border-line-strong bg-elev p-3.5 shadow-card"
            >
              {!live && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-2.5 py-2 text-2xs text-ink-muted">
                  <span>{canActivate ? "连接实时会话后可管理技能与配置" : "发送消息激活后可管理技能与配置"}</span>
                  {canActivate && onActivate && (
                    <button
                      type="button"
                      data-testid="codex-activate-btn"
                      disabled={busy !== null}
                      onClick={activateSession}
                      className="h-6 shrink-0 rounded-full bg-accent px-2.5 text-2xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                    >
                      {busy === "activate" ? "连接中…" : "连接"}
                    </button>
                  )}
                </div>
              )}
              {/* C3: Native Codex Skills */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-2xs font-semibold text-ink">
                    原生技能 ({codexSkills.length})
                  </span>
                  <button
                    type="button"
                    data-testid="codex-reload-skills-btn"
                    disabled={!live || busy !== null}
                    onClick={() =>
                      void run("codex-skills", async () => {
                        const res = await api.listThreadRuntimeSkills(thread.id, true);
                        if (res.supported) setCodexSkills(res.skills);
                        setNotice(`已刷新 ${res.skills.length} 个 Codex 技能`);
                      })
                    }
                    className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-45"
                  >
                    <RefreshCw className={`h-3 w-3 ${busy === "codex-skills" ? "animate-spin" : ""}`} />
                    刷新
                  </button>
                </div>
                {codexSkills.length > 0 ? (
                  <div className="max-h-28 space-y-1 overflow-y-auto">
                    {codexSkills.slice(0, 12).map((s) => (
                      <div key={s.path} className="flex items-center justify-between gap-2 text-2xs">
                        <span className="truncate text-ink" title={s.description || s.path}>
                          {s.name}
                        </span>
                        <button
                          type="button"
                          data-testid={`codex-skill-toggle-${s.name}`}
                          disabled={busy !== null}
                          onClick={() =>
                            void run(`skill-${s.name}`, async () => {
                              const next = !s.enabled;
                              await api.toggleThreadRuntimeSkill(thread.id, {
                                path: s.path,
                                enabled: next,
                              });
                              setCodexSkills((prev) =>
                                prev.map((item) =>
                                  item.path === s.path ? { ...item, enabled: next } : item,
                                ),
                              );
                              setNotice(`${s.name}：${next ? "已启用" : "已禁用"}`);
                            })
                          }
                          className={`h-5 shrink-0 rounded-full border px-2 text-2xs transition-colors disabled:opacity-45 ${
                            s.enabled
                              ? "border-accent/40 bg-accent/15 text-accent"
                              : "border-line bg-surface text-ink-faint"
                          }`}
                        >
                          {s.enabled ? "启用" : "禁用"}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-2xs text-ink-faint">当前工作区未发现 Codex 技能</div>
                )}
              </div>

              {/* C5: Experimental Features & Permission Profiles */}
              {(codexFeatures.length > 0 || codexProfiles.length > 0) && (
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="text-2xs font-semibold text-ink">
                    实验特性 ({codexFeatures.length})
                  </div>
                  {codexFeatures.length > 0 && (
                    <div className="max-h-28 space-y-1 overflow-y-auto">
                      {codexFeatures.slice(0, 10).map((f) => (
                        <div key={f.name} className="flex items-center justify-between gap-2 text-2xs">
                          <span className="truncate text-ink" title={f.description ?? f.name}>
                            {f.display_name ?? f.name}
                          </span>
                          <button
                            type="button"
                            data-testid={`codex-feature-toggle-${f.name}`}
                            disabled={busy !== null}
                            onClick={() =>
                              void run(`feat-${f.name}`, async () => {
                                const next = !f.enabled;
                                await api.setThreadExperimentalFeatures(thread.id, { [f.name]: next });
                                setCodexFeatures((prev) =>
                                  prev.map((item) =>
                                    item.name === f.name ? { ...item, enabled: next } : item,
                                  ),
                                );
                                setNotice(`特性 ${f.name}：${next ? "已开启" : "已关闭"}`);
                              })
                            }
                            className={`h-5 shrink-0 rounded-full border px-2 text-2xs transition-colors disabled:opacity-45 ${
                              f.enabled
                                ? "border-accent/40 bg-accent/15 text-accent"
                                : "border-line bg-surface text-ink-faint"
                            }`}
                          >
                            {f.enabled ? "开" : "关"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {codexProfiles.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {codexProfiles.map((p) => (
                        <span
                          key={p.id}
                          title={p.description ?? p.id}
                          className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-2xs text-ink-muted"
                        >
                          {p.id}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* C6: Windows Sandbox Readiness */}
              {codexSandboxStatus && (
                <div className="flex items-center justify-between gap-2 border-t border-line pt-2.5 text-2xs">
                  <span className="text-ink-muted">Windows 沙箱：{codexSandboxStatus}</span>
                  {codexSandboxStatus !== "ready" && (
                    <button
                      type="button"
                      data-testid="codex-windows-sandbox-setup-btn"
                      disabled={busy !== null}
                      onClick={() =>
                        void run("win-sandbox", async () => {
                          await api.startThreadWindowsSandboxSetup(thread.id, "unelevated");
                          setNotice("已触发 Windows 沙箱初始化");
                        })
                      }
                      className="h-5 rounded-full border border-accent/40 bg-accent/15 px-2 text-2xs text-accent hover:bg-accent/25 disabled:opacity-45"
                    >
                      初始化
                    </button>
                  )}
                </div>
              )}

              {/* C7/C8: Plugins, Apps & Hooks summary */}
              {(codexPlugins.length > 0 || codexApps.length > 0 || codexHookCount > 0) && (
                <div className="space-y-1.5 border-t border-line pt-2.5 text-2xs">
                  <div className="flex items-center justify-between text-ink-muted">
                    <span>
                      Codex 插件 {codexPlugins.length} · 应用 {codexApps.length} · Hooks {codexHookCount}
                    </span>
                  </div>
                  {codexPlugins.slice(0, 6).map((p) => (
                    <div key={p.id} className="flex items-center justify-between gap-2">
                      <span className="truncate text-ink" title={p.description ?? p.id}>
                        {p.name}
                      </span>
                      {p.installed ? (
                        <button
                          type="button"
                          data-testid={`codex-plugin-uninstall-${p.id}`}
                          disabled={busy !== null}
                          onClick={() =>
                            void run(`uninstall-${p.id}`, async () => {
                              await api.uninstallThreadCodexPlugin(thread.id, p.id);
                              setCodexPlugins((prev) =>
                                prev.map((x) => (x.id === p.id ? { ...x, installed: false } : x)),
                              );
                              setNotice(`已卸载 ${p.name}`);
                            })
                          }
                          className="h-5 shrink-0 rounded-full border border-line bg-surface px-2 text-2xs text-danger/80 hover:text-danger disabled:opacity-45"
                        >
                          卸载
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-testid={`codex-plugin-install-${p.id}`}
                          disabled={busy !== null}
                          onClick={() =>
                            void run(`install-${p.id}`, async () => {
                              await api.installThreadCodexPlugin(thread.id, {
                                plugin_name: p.name,
                                marketplace_path: p.marketplace_path ?? null,
                                remote_marketplace_name: p.marketplace_name ?? null,
                              });
                              setCodexPlugins((prev) =>
                                prev.map((x) => (x.id === p.id ? { ...x, installed: true } : x)),
                              );
                              setNotice(`已安装 ${p.name}`);
                            })
                          }
                          className="h-5 shrink-0 rounded-full border border-accent/40 bg-accent/15 px-2 text-2xs text-accent disabled:opacity-45"
                        >
                          安装
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* C5: Write native Codex config entry */}
              <details data-testid="codex-config-write-section" className="border-t border-line pt-2.5 text-2xs">
                <summary className="cursor-pointer select-none font-semibold text-ink-muted hover:text-ink">
                  写入原生配置项 (config/write)
                </summary>
                <div className="mt-2 space-y-1.5">
                  <input
                    type="text"
                    data-testid="codex-config-key-input"
                    value={codexCfgKey}
                    onChange={(e) => setCodexCfgKey(e.target.value)}
                    placeholder="key_path，如 model_reasoning_effort"
                    className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                  />
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      data-testid="codex-config-value-input"
                      value={codexCfgVal}
                      onChange={(e) => setCodexCfgVal(e.target.value)}
                      placeholder='JSON 或文本值，如 "high" 或 true'
                      className="h-6 min-w-0 flex-1 rounded border border-line bg-surface px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                    />
                    <button
                      type="button"
                      data-testid="codex-config-write-btn"
                      disabled={!live || busy !== null || !codexCfgKey.trim()}
                      onClick={writeCodexConfigEntry}
                      className="h-6 shrink-0 rounded bg-accent px-2 text-2xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                    >
                      写入
                    </button>
                  </div>
                </div>
              </details>
            </div>
          )}
        </span>
      )}

      {/* Claude live thinking display switch + tuning popover (A1/A2/A3/B1) */}
      {isClaude ? (
        <>
          {live && (() => {
            const currentLabel =
              THINKING_DISPLAY_OPTIONS.find(
                (o) => o.value === (thread.thinking_display ?? "summarized"),
              )?.label ?? "思考·摘要";
            return (
              <span data-testid="thinking-display-toggle" className="inline-flex items-center">
                <HoverTooltip label={currentLabel} detail="点击切换思考内容展示方式">
                  <button
                    type="button"
                    data-testid="thinking-display-btn"
                    aria-label={currentLabel}
                    disabled={busy !== null}
                    onClick={() => {
                      const current = thread.thinking_display ?? "summarized";
                      const idx = THINKING_DISPLAY_OPTIONS.findIndex((o) => o.value === current);
                      const next = THINKING_DISPLAY_OPTIONS[(idx + 1) % THINKING_DISPLAY_OPTIONS.length];
                      switchThinkingDisplay(next.value);
                    }}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
                  >
                    {busy === "thinking" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Brain className="h-3.5 w-3.5" />
                    )}
                    <span className="sr-only">{currentLabel}</span>
                  </button>
                </HoverTooltip>
              </span>
            );
          })()}

          <span ref={tuningRef} className="relative inline-flex items-center">
            <HoverTooltip
              label="Claude 调优"
              detail="1M 上下文 · Fast Mode · 思考预算 · 输出风格"
              disabled={tuningOpen}
              align="right"
            >
              <button
                type="button"
                data-testid="claude-tuning-btn"
                aria-label="Claude 调优"
                aria-expanded={tuningOpen}
                onClick={() => setTuningOpen((v) => !v)}
                className={`relative inline-flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
                  tuningOpen || fastMode
                    ? "bg-accent/15 text-accent"
                    : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {(fastMode || has1mContext) && (
                  <span
                    className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
                      fastMode ? "bg-warning" : "bg-accent"
                    }`}
                  />
                )}
              </button>
            </HoverTooltip>

            {tuningOpen && (
              <div
                data-testid="claude-tuning-popover"
                className="absolute bottom-9 right-0 z-40 w-72 space-y-3 rounded-2xl border border-line-strong bg-elev p-3.5 shadow-card"
              >
                {!live && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-2.5 py-2 text-2xs text-ink-muted">
                    <span>{canActivate ? "连接实时会话后可热更新调优" : "发送消息激活后可实时调优"}</span>
                    {canActivate && onActivate && (
                      <button
                        type="button"
                        data-testid="tuning-activate-btn"
                        disabled={busy !== null}
                        onClick={activateSession}
                        className="h-6 shrink-0 rounded-full bg-accent px-2.5 text-2xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                      >
                        {busy === "activate" ? "连接中…" : "连接"}
                      </button>
                    )}
                  </div>
                )}

                {/* B1: 1M Context Beta */}
                <div className="flex items-center justify-between">
                  <span className="text-2xs font-semibold text-ink">1M 上下文 (Beta)</span>
                  <button
                    type="button"
                    data-testid="tuning-1m-context-btn"
                    disabled={busy !== null}
                    aria-pressed={has1mContext}
                    onClick={toggle1mContext}
                    className={`inline-flex h-6 items-center rounded-full border px-2.5 font-mono text-2xs font-medium transition-colors disabled:opacity-45 ${
                      has1mContext
                        ? "border-accent/40 bg-accent/15 text-accent"
                        : "border-line bg-surface text-ink-muted hover:text-ink"
                    }`}
                  >
                    {has1mContext ? "1M 已开启" : "关闭"}
                  </button>
                </div>

                {/* A2: Fast Mode & Effort */}
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-2xs font-semibold text-ink">快速模式 (Fast Mode)</span>
                    <button
                      type="button"
                      data-testid="tuning-fast-mode-btn"
                      disabled={!live || busy !== null}
                      aria-pressed={fastMode}
                      onClick={() => {
                        const next = !fastMode;
                        applyFlagPatch(
                          "fast",
                          { fastMode: next },
                          next ? "已开启 Fast Mode" : "已关闭 Fast Mode",
                          () => setFastMode(next),
                        );
                      }}
                      className={`inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-2xs font-medium transition-colors disabled:opacity-45 ${
                        fastMode
                          ? "border-warning/40 bg-warning-soft text-warning"
                          : "border-line bg-surface text-ink-muted hover:text-ink"
                      }`}
                    >
                      <Zap className="h-3 w-3" />
                      {fastMode ? "已开启" : "关闭"}
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-2xs font-semibold text-ink">推理强度</span>
                    <div className="flex items-center gap-1">
                      {EFFORT_LEVEL_PRESETS.map((lvl) => (
                        <button
                          key={lvl}
                          type="button"
                          data-testid={`tuning-effort-${lvl}`}
                          disabled={!live || busy !== null}
                          onClick={() =>
                            applyFlagPatch("effort", { effortLevel: lvl }, `推理强度：${lvl}`, () =>
                              setEffortLevel(lvl),
                            )
                          }
                          className={`h-6 rounded-full border px-2 font-mono text-2xs transition-colors disabled:opacity-45 ${
                            effortLevel === lvl
                              ? "border-accent bg-accent/15 font-semibold text-accent"
                              : "border-line bg-surface text-ink-muted hover:text-ink"
                          }`}
                        >
                          {lvl}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* A3: Thinking token budget */}
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="text-2xs font-semibold text-ink">思考 Token 预算</div>
                  <div className="flex flex-wrap gap-1">
                    {THINKING_BUDGET_PRESETS.map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        data-testid={`tuning-budget-${preset.value ?? "auto"}`}
                        disabled={!live || busy !== null}
                        onClick={() => switchThinkingBudget(preset.value)}
                        className={`h-6 rounded-full border px-2 font-mono text-2xs transition-colors disabled:opacity-45 ${
                          thinkingBudget === preset.value
                            ? "border-accent bg-accent/15 font-semibold text-accent"
                            : "border-line bg-surface text-ink-muted hover:text-ink"
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* A1: Output Style */}
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-2xs font-semibold text-ink">输出风格 (Output Style)</span>
                    <button
                      type="button"
                      data-testid="tuning-reload-styles-btn"
                      disabled={!live || busy !== null}
                      title="从磁盘重载自定义 Output Styles"
                      onClick={reloadOutputStyles}
                      className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
                    >
                      <RefreshCw className={`h-3 w-3 ${busy === "reload-styles" ? "animate-spin" : ""}`} />
                      重载
                    </button>
                  </div>
                  {outputStylesSupported && outputStyles.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {outputStyles.map((style) => (
                        <button
                          key={style}
                          type="button"
                          data-testid={`tuning-style-${style}`}
                          disabled={!live || busy !== null}
                          onClick={() =>
                            applyFlagPatch("style", { outputStyle: style }, `输出风格：${style}`, () =>
                              setCurrentOutputStyle(style),
                            )
                          }
                          className={`h-6 rounded-full border px-2 text-2xs transition-colors disabled:opacity-45 ${
                            currentOutputStyle === style
                              ? "border-accent bg-accent/15 font-semibold text-accent"
                              : "border-line bg-surface text-ink-muted hover:text-ink"
                          }`}
                        >
                          {style}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="text-2xs text-ink-faint">
                      {currentOutputStyle ? `当前：${currentOutputStyle}` : "当前会话未上报自定义风格"}
                    </div>
                  )}
                </div>

                {/* B5: Persist current tuning to localSettings / userSettings */}
                <div className="flex items-center justify-between gap-1.5 border-t border-line pt-2.5">
                  <span className="text-2xs text-ink-faint">持久化保存</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      data-testid="tuning-persist-local-btn"
                      disabled={!live || busy !== null}
                      onClick={() => persistCurrentTuning("localSettings")}
                      className="h-6 rounded-full border border-line bg-surface px-2 text-2xs text-ink-muted transition-colors hover:text-ink disabled:opacity-45"
                    >
                      项目本地
                    </button>
                    <button
                      type="button"
                      data-testid="tuning-persist-user-btn"
                      disabled={!live || busy !== null}
                      onClick={() => persistCurrentTuning("userSettings")}
                      className="h-6 rounded-full border border-line bg-surface px-2 text-2xs text-ink-muted transition-colors hover:text-ink disabled:opacity-45"
                    >
                      用户全局
                    </button>
                  </div>
                </div>

                {/* B2/B6: Advanced persisted SDK config (tool lists, task budget, plan instructions) */}
                <details data-testid="claude-advanced-sdk-section" className="border-t border-line pt-2.5 text-2xs">
                  <summary className="cursor-pointer select-none font-semibold text-ink-muted hover:text-ink">
                    高级 SDK 配置（工具限制 / 预算 / Plan）
                  </summary>
                  <div className="mt-2 space-y-1.5">
                    <input
                      type="text"
                      data-testid="tuning-allowed-tools-input"
                      value={allowedToolsDraft}
                      onChange={(e) => setAllowedToolsDraft(e.target.value)}
                      placeholder="允许工具白名单（逗号分隔，如 Read,Grep）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="text"
                      data-testid="tuning-disallowed-tools-input"
                      value={disallowedToolsDraft}
                      onChange={(e) => setDisallowedToolsDraft(e.target.value)}
                      placeholder="禁用工具黑名单（逗号分隔，如 Bash,Write）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="number"
                      data-testid="tuning-task-budget-input"
                      value={taskBudgetDraft}
                      onChange={(e) => setTaskBudgetDraft(e.target.value)}
                      placeholder="单任务 Token 预算（如 200000）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                    />
                    <textarea
                      rows={2}
                      data-testid="tuning-plan-instructions-input"
                      value={planInstrDraft}
                      onChange={(e) => setPlanInstrDraft(e.target.value)}
                      placeholder="Plan 模式附加指令…"
                      className="w-full resize-none rounded border border-line bg-surface px-2 py-1 text-2xs text-ink focus:border-ink focus:outline-none"
                    />
                    <div className="flex justify-end">
                      <button
                        type="button"
                        data-testid="tuning-save-advanced-btn"
                        disabled={busy !== null}
                        onClick={saveAdvancedSdkConfig}
                        className="h-6 rounded-full bg-accent px-2.5 text-2xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                      >
                        保存高级配置
                      </button>
                    </div>
                  </div>
                </details>
              </div>
            )}
          </span>
        </>
      ) : null}

      {notice && !error && (
        <span data-testid="session-ops-notice" className="max-w-48 truncate text-2xs text-success" title={notice}>
          {notice}
        </span>
      )}

      {error && (
        <span role="alert" data-testid="session-ops-error" className="max-w-48 truncate text-2xs text-danger" title={error}>
          {error}
        </span>
      )}
    </div>
  );
}
