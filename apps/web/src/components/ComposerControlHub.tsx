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
  FolderPlus,
  GitFork,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  SquareCode,
  Tag,
  TerminalSquare,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api";
import { AnchoredPopover } from "./AnchoredPopover";
import { HoverTooltip } from "./HoverTooltip";

export type ComposerHubTab = "tuning" | "dirs" | "session";

const THINKING_DISPLAY_OPTIONS = [
  { value: "summarized", label: "摘要" },
  { value: "highlights", label: "要点" },
  { value: "omitted", label: "隐藏" },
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

interface ComposerControlHubProps {
  thread: AgentThread;
  live: boolean;
  canActivate?: boolean;
  onActivate?: () => Promise<void>;
  onSelectThread: (threadId: string) => void;
  /** Optional external open request (e.g. clicking a status chip above the composer). */
  openRequest?: { tab: ComposerHubTab; seq: number } | null;
}

/**
 * Paseo/Orca-inspired single-button unified SDK & session control drawer:
 * packs all runtime tuning, Codex config/plugins/sandbox, workspace extra
 * directories, and session actions behind one calm `<SlidersHorizontal />`
 * trigger so the composer footer stays strictly single-row and clutter-free.
 */
export function ComposerControlHub({
  thread,
  live,
  canActivate = false,
  onActivate,
  onSelectThread,
  openRequest,
}: ComposerControlHubProps) {
  const qc = useQueryClient();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<ComposerHubTab>("tuning");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Claude tuning state
  const [outputStyles, setOutputStyles] = useState<string[]>([]);
  const [currentOutputStyle, setCurrentOutputStyle] = useState<string | null>(null);
  const [outputStylesSupported, setOutputStylesSupported] = useState(false);
  const [fastMode, setFastMode] = useState(false);
  const [effortLevel, setEffortLevel] = useState<string | null>(null);
  const [thinkingBudget, setThinkingBudget] = useState<number | null>(null);
  const [allowedToolsDraft, setAllowedToolsDraft] = useState("");
  const [disallowedToolsDraft, setDisallowedToolsDraft] = useState("");
  const [taskBudgetDraft, setTaskBudgetDraft] = useState("");
  const [planInstrDraft, setPlanInstrDraft] = useState("");

  // Codex config state
  const [codexFeatures, setCodexFeatures] = useState<CodexExperimentalFeature[]>([]);
  const [codexProfiles, setCodexProfiles] = useState<CodexPermissionProfile[]>([]);
  const [codexSkills, setCodexSkills] = useState<RuntimeSkillInfo[]>([]);
  const [codexSandboxStatus, setCodexSandboxStatus] = useState<WindowsSandboxReadinessState | null>(null);
  const [codexPlugins, setCodexPlugins] = useState<CodexPluginSummary[]>([]);
  const [codexApps, setCodexApps] = useState<CodexAppSummary[]>([]);
  const [codexHookCount, setCodexHookCount] = useState(0);
  const [codexCfgKey, setCodexCfgKey] = useState("");
  const [codexCfgVal, setCodexCfgVal] = useState("");

  // Workspace extra dirs state
  const [dirInput, setDirInput] = useState("");

  // Session ops state
  const [tagDraft, setTagDraft] = useState("");
  const [shellCommand, setShellCommand] = useState("");
  const [reviewBranch, setReviewBranch] = useState("");
  const [reviewSha, setReviewSha] = useState("");

  const isClaude = thread.runtime === "claude";
  const isCodex = thread.runtime === "codex";
  const supportsExtraDirs = isClaude || thread.runtime === "antigravity" || thread.runtime === "acp";
  const extraDirs = thread.additional_dirs ?? [];
  const has1mContext = Boolean(thread.sdk_config?.betas?.includes("context-1m-2025-08-07"));
  const archived = thread.archived === true;

  useEffect(() => {
    setOpen(false);
    setNotice(null);
    setError(null);
    setOutputStyles([]);
    setCurrentOutputStyle(null);
    setOutputStylesSupported(false);
    setFastMode(false);
    setEffortLevel(null);
    setThinkingBudget(null);
    setAllowedToolsDraft((thread.sdk_config?.allowed_tools ?? []).join(", "));
    setDisallowedToolsDraft((thread.sdk_config?.disallowed_tools ?? []).join(", "));
    setTaskBudgetDraft(
      thread.sdk_config?.task_budget_tokens ? String(thread.sdk_config.task_budget_tokens) : "",
    );
    setPlanInstrDraft(thread.sdk_config?.plan_mode_instructions ?? "");
    setCodexFeatures([]);
    setCodexProfiles([]);
    setCodexSkills([]);
    setCodexSandboxStatus(null);
    setCodexPlugins([]);
    setCodexApps([]);
    setCodexHookCount(0);
    setCodexCfgKey("");
    setCodexCfgVal("");
    setDirInput("");
    setTagDraft(thread.tag ?? "");
    setShellCommand("");
    setReviewBranch("");
    setReviewSha("");
  }, [thread.id]);

  useEffect(() => {
    setTagDraft(thread.tag ?? "");
  }, [thread.tag]);

  useEffect(() => {
    if (!openRequest) return;
    setTab(openRequest.tab);
    setOpen(true);
  }, [openRequest]);

  // Lazy-fetch live runtime config only when the hub is open on the tuning tab.
  useEffect(() => {
    if (!open || !live || tab !== "tuning") return;
    let cancelled = false;
    if (isClaude) {
      void api
        .getThreadOutputStyles(thread.id)
        .then((res) => {
          if (cancelled) return;
          setOutputStylesSupported(res.supported);
          setCurrentOutputStyle(res.current_style);
          setOutputStyles(res.available_styles);
        })
        .catch(() => {});
    } else if (isCodex) {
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
    return () => {
      cancelled = true;
    };
  }, [open, live, tab, isClaude, isCodex, thread.id]);

  const refreshThread = () => {
    void qc.invalidateQueries({ queryKey: ["thread", thread.id] });
    void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
  };

  const run = async (key: string, fn: () => Promise<void>) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const applyFlagPatch = (
    key: string,
    patch: Record<string, unknown>,
    okLabel: string,
    onSuccess?: () => void,
  ) =>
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

  const toggle1mContext = () => {
    const next = !has1mContext;
    const prevBetas = thread.sdk_config?.betas ?? [];
    const nextBetas = next
      ? [...new Set([...prevBetas, "context-1m-2025-08-07"])]
      : prevBetas.filter((b) => b !== "context-1m-2025-08-07");
    void run("1m-context", async () => {
      await api.updateThreadSdkConfig(thread.id, { betas: nextBetas });
      refreshThread();
      setNotice(next ? "已开启 1M 上下文" : "已关闭 1M 上下文");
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
      setNotice("已保存高级 SDK 配置");
    });
  };

  const addExtraDir = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed || extraDirs.includes(trimmed)) {
      setDirInput("");
      return;
    }
    setDirInput("");
    void run("dirs", async () => {
      await api.setThreadAdditionalDirs(thread.id, [...extraDirs, trimmed]);
      refreshThread();
      setNotice("已添加附加目录");
    });
  };

  const hasActiveIndicator = fastMode || has1mContext || extraDirs.length > 0 || Boolean(thread.tag) || archived;

  return (
    <>
      <HoverTooltip
        label="会话与 SDK 控制"
        detail={
          isClaude
            ? "1M 上下文 · 调优 · 附加目录 · 标签与分叉"
            : isCodex
              ? "技能 · 实验特性 · 沙箱 · 插件 · 评审与 Shell"
              : "附加目录 · 标签 · 归档 · 会话控制"
        }
        disabled={open}
        align="right"
      >
        <button
          ref={triggerRef}
          type="button"
          data-testid="composer-control-hub-btn"
          aria-label="会话与 SDK 控制"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`relative inline-flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
            open ? "bg-tile-active text-ink" : "text-ink-muted hover:bg-tile-hover hover:text-ink"
          }`}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {hasActiveIndicator && (
            <span
              className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
                fastMode ? "bg-warning" : "bg-accent"
              }`}
            />
          )}
        </button>
      </HoverTooltip>

      <AnchoredPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        ariaLabel="会话与 SDK 控制"
        testId="composer-control-hub-popover"
        align="right"
        width={344}
      >
        {/* Top segmented tab bar */}
        <div className="flex items-center gap-1 border-b border-line pb-2">
          <button
            type="button"
            data-testid="hub-tab-tuning"
            onClick={() => setTab("tuning")}
            className={`h-6 rounded-full px-2.5 text-2xs font-medium transition-colors ${
              tab === "tuning" ? "bg-tile-active text-ink" : "text-ink-muted hover:text-ink"
            }`}
          >
            {isCodex ? "Codex 配置" : isClaude ? "Claude 调优" : "运行时"}
          </button>
          {supportsExtraDirs && (
            <button
              type="button"
              data-testid="hub-tab-dirs"
              onClick={() => setTab("dirs")}
              className={`h-6 rounded-full px-2.5 text-2xs font-medium transition-colors ${
                tab === "dirs" ? "bg-tile-active text-ink" : "text-ink-muted hover:text-ink"
              }`}
            >
              目录{extraDirs.length > 0 ? ` (${extraDirs.length})` : ""}
            </button>
          )}
          <button
            type="button"
            data-testid="hub-tab-session"
            onClick={() => setTab("session")}
            className={`h-6 rounded-full px-2.5 text-2xs font-medium transition-colors ${
              tab === "session" ? "bg-tile-active text-ink" : "text-ink-muted hover:text-ink"
            }`}
          >
            会话操作
          </button>
        </div>

        {/* Inline status / error feedback */}
        {error && (
          <div role="alert" className="mt-2 rounded-lg bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
            {error}
          </div>
        )}
        {notice && !error && (
          <div className="mt-2 rounded-lg bg-success-soft px-2.5 py-1.5 text-2xs text-success">
            {notice}
          </div>
        )}

        {/* TAB 1: Tuning / Runtime Config */}
        {tab === "tuning" && (
          <div className="mt-2.5 max-h-80 space-y-3 overflow-y-auto pr-0.5 text-2xs">
            {!live && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-2.5 py-2 text-ink-muted">
                <span>{canActivate ? "连接实时会话后可热更新运行时配置" : "发送消息激活后生效"}</span>
                {canActivate && onActivate && (
                  <button
                    type="button"
                    data-testid="hub-activate-btn"
                    disabled={busy !== null}
                    onClick={() =>
                      void run("activate", async () => {
                        await onActivate();
                        refreshThread();
                        setNotice("已连接实时会话");
                      })
                    }
                    className="h-6 shrink-0 rounded-full bg-accent px-2.5 font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                  >
                    {busy === "activate" ? "连接中…" : "连接"}
                  </button>
                )}
              </div>
            )}

            {isClaude && (
              <>
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-ink">1M 上下文 (Beta)</span>
                  <button
                    type="button"
                    data-testid="hub-1m-context-btn"
                    disabled={busy !== null}
                    aria-pressed={has1mContext}
                    onClick={toggle1mContext}
                    className={`inline-flex h-6 items-center rounded-full border px-2.5 font-mono font-medium transition-colors disabled:opacity-45 ${
                      has1mContext
                        ? "border-accent/40 bg-accent/15 text-accent"
                        : "border-line bg-surface text-ink-muted hover:text-ink"
                    }`}
                  >
                    {has1mContext ? "1M 已开启" : "关闭"}
                  </button>
                </div>

                <div className="flex items-center justify-between border-t border-line pt-2.5">
                  <span className="font-semibold text-ink">快速模式 (Fast Mode)</span>
                  <button
                    type="button"
                    data-testid="hub-fast-mode-btn"
                    disabled={!live || busy !== null}
                    aria-pressed={fastMode}
                    onClick={() => {
                      const next = !fastMode;
                      applyFlagPatch("fast", { fastMode: next }, next ? "已开启 Fast Mode" : "已关闭 Fast Mode", () =>
                        setFastMode(next),
                      );
                    }}
                    className={`inline-flex h-6 items-center gap-1 rounded-full border px-2.5 font-medium transition-colors disabled:opacity-45 ${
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
                  <span className="font-semibold text-ink">思考展示</span>
                  <div className="flex items-center gap-1">
                    {THINKING_DISPLAY_OPTIONS.map((opt) => {
                      const active = (thread.thinking_display ?? "summarized") === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          data-testid={`hub-thinking-display-${opt.value}`}
                          disabled={!live || busy !== null}
                          onClick={() =>
                            void run("thinking", async () => {
                              const res = await api.setThreadThinking(thread.id, {
                                thinking_display: opt.value,
                              });
                              if (!res.supported) setNotice("当前会话不支持调整思考展示");
                              else {
                                refreshThread();
                                setNotice(`思考展示：${opt.label}`);
                              }
                            })
                          }
                          className={`h-6 rounded-full border px-2 transition-colors disabled:opacity-45 ${
                            active
                              ? "border-accent bg-accent/15 font-semibold text-accent"
                              : "border-line bg-surface text-ink-muted hover:text-ink"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-ink">推理强度</span>
                  <div className="flex items-center gap-1">
                    {EFFORT_LEVEL_PRESETS.map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        disabled={!live || busy !== null}
                        onClick={() =>
                          applyFlagPatch("effort", { effortLevel: lvl }, `推理强度：${lvl}`, () =>
                            setEffortLevel(lvl),
                          )
                        }
                        className={`h-6 rounded-full border px-2 font-mono transition-colors disabled:opacity-45 ${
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

                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="font-semibold text-ink">思考 Token 预算</div>
                  <div className="flex flex-wrap gap-1">
                    {THINKING_BUDGET_PRESETS.map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        disabled={!live || busy !== null}
                        onClick={() =>
                          void run("budget", async () => {
                            const res = await api.setThreadThinking(thread.id, {
                              thinking_display: thread.thinking_display ?? "summarized",
                              max_thinking_tokens: preset.value,
                            });
                            if (!res.supported) setNotice("当前会话不支持调整思考预算");
                            else {
                              setThinkingBudget(preset.value);
                              setNotice(`思考预算：${preset.label}`);
                            }
                          })
                        }
                        className={`h-6 rounded-full border px-2 font-mono transition-colors disabled:opacity-45 ${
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

                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-ink">输出风格</span>
                    <button
                      type="button"
                      disabled={!live || busy !== null}
                      onClick={() =>
                        void run("reload-styles", async () => {
                          const res = await api.reloadThreadOutputStyles(thread.id);
                          setOutputStylesSupported(res.supported);
                          setCurrentOutputStyle(res.current_style);
                          setOutputStyles(res.available_styles);
                          setNotice(`已重载输出风格 (${res.available_styles.length})`);
                        })
                      }
                      className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-45"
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
                          disabled={!live || busy !== null}
                          onClick={() =>
                            applyFlagPatch("style", { outputStyle: style }, `输出风格：${style}`, () =>
                              setCurrentOutputStyle(style),
                            )
                          }
                          className={`h-6 rounded-full border px-2 transition-colors disabled:opacity-45 ${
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
                    <div className="text-ink-faint">{currentOutputStyle ?? "默认风格"}</div>
                  )}
                </div>

                <div className="flex items-center justify-between border-t border-line pt-2.5">
                  <span className="text-ink-faint">持久化保存</span>
                  <div className="flex items-center gap-1">
                    {(["localSettings", "userSettings"] as const).map((source) => (
                      <button
                        key={source}
                        type="button"
                        disabled={!live || busy !== null}
                        onClick={() =>
                          void run(`persist-${source}`, async () => {
                            const res = await api.updateThreadRuntimeSettings(thread.id, source, {
                              fastMode,
                              ...(effortLevel ? { effortLevel } : {}),
                              ...(currentOutputStyle ? { outputStyle: currentOutputStyle } : {}),
                            });
                            setNotice(
                              res.ok
                                ? source === "localSettings"
                                  ? "已保存到项目本地"
                                  : "已保存到用户全局"
                                : "保存失败",
                            );
                          })
                        }
                        className="h-6 rounded-full border border-line bg-surface px-2 text-ink-muted hover:text-ink disabled:opacity-45"
                      >
                        {source === "localSettings" ? "项目本地" : "用户全局"}
                      </button>
                    ))}
                  </div>
                </div>

                <details className="border-t border-line pt-2.5">
                  <summary className="cursor-pointer select-none font-semibold text-ink-muted hover:text-ink">
                    高级 SDK 配置（工具限制 / 预算 / Plan）
                  </summary>
                  <div className="mt-2 space-y-1.5">
                    <input
                      type="text"
                      value={allowedToolsDraft}
                      onChange={(e) => setAllowedToolsDraft(e.target.value)}
                      placeholder="允许工具白名单（逗号分隔）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="text"
                      value={disallowedToolsDraft}
                      onChange={(e) => setDisallowedToolsDraft(e.target.value)}
                      placeholder="禁用工具黑名单（逗号分隔）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="number"
                      value={taskBudgetDraft}
                      onChange={(e) => setTaskBudgetDraft(e.target.value)}
                      placeholder="单任务 Token 预算（如 200000）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <textarea
                      rows={2}
                      value={planInstrDraft}
                      onChange={(e) => setPlanInstrDraft(e.target.value)}
                      placeholder="Plan 模式附加指令…"
                      className="w-full resize-none rounded border border-line bg-surface px-2 py-1 text-ink focus:border-ink focus:outline-none"
                    />
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={saveAdvancedSdkConfig}
                        className="h-6 rounded-full bg-accent px-2.5 font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                      >
                        保存高级配置
                      </button>
                    </div>
                  </div>
                </details>
              </>
            )}

            {isCodex && (
              <>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-ink">原生技能 ({codexSkills.length})</span>
                    <button
                      type="button"
                      disabled={!live || busy !== null}
                      onClick={() =>
                        void run("codex-skills", async () => {
                          const res = await api.listThreadRuntimeSkills(thread.id, true);
                          if (res.supported) setCodexSkills(res.skills);
                          setNotice(`已刷新 ${res.skills.length} 个技能`);
                        })
                      }
                      className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-ink-muted hover:text-ink disabled:opacity-45"
                    >
                      <RefreshCw className={`h-3 w-3 ${busy === "codex-skills" ? "animate-spin" : ""}`} />
                      刷新
                    </button>
                  </div>
                  {codexSkills.length > 0 ? (
                    <div className="max-h-24 space-y-1 overflow-y-auto">
                      {codexSkills.slice(0, 12).map((s) => (
                        <div key={s.path} className="flex items-center justify-between gap-2">
                          <span className="truncate text-ink">{s.name}</span>
                          <button
                            type="button"
                            disabled={!live || busy !== null}
                            onClick={() =>
                              void run(`skill-${s.name}`, async () => {
                                const next = !s.enabled;
                                await api.toggleThreadRuntimeSkill(thread.id, { path: s.path, enabled: next });
                                setCodexSkills((prev) =>
                                  prev.map((x) => (x.path === s.path ? { ...x, enabled: next } : x)),
                                );
                              })
                            }
                            className={`h-5 rounded-full border px-2 ${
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
                    <div className="text-ink-faint">暂无 Codex 技能</div>
                  )}
                </div>

                {(codexFeatures.length > 0 || codexProfiles.length > 0) && (
                  <div className="space-y-1.5 border-t border-line pt-2.5">
                    <div className="font-semibold text-ink">实验特性 ({codexFeatures.length})</div>
                    {codexFeatures.slice(0, 8).map((f) => (
                      <div key={f.name} className="flex items-center justify-between gap-2">
                        <span className="truncate text-ink">{f.display_name ?? f.name}</span>
                        <button
                          type="button"
                          disabled={!live || busy !== null}
                          onClick={() =>
                            void run(`feat-${f.name}`, async () => {
                              const next = !f.enabled;
                              await api.setThreadExperimentalFeatures(thread.id, { [f.name]: next });
                              setCodexFeatures((prev) =>
                                prev.map((x) => (x.name === f.name ? { ...x, enabled: next } : x)),
                              );
                            })
                          }
                          className={`h-5 rounded-full border px-2 ${
                            f.enabled
                              ? "border-accent/40 bg-accent/15 text-accent"
                              : "border-line bg-surface text-ink-faint"
                          }`}
                        >
                          {f.enabled ? "开" : "关"}
                        </button>
                      </div>
                    ))}
                    {codexProfiles.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-1">
                        {codexProfiles.map((p) => (
                          <span key={p.id} className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-ink-muted">
                            {p.id}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {codexSandboxStatus && (
                  <div className="flex items-center justify-between border-t border-line pt-2.5">
                    <span className="text-ink-muted">Windows 沙箱：{codexSandboxStatus}</span>
                    {codexSandboxStatus !== "ready" && (
                      <button
                        type="button"
                        disabled={!live || busy !== null}
                        onClick={() =>
                          void run("win-sandbox", async () => {
                            await api.startThreadWindowsSandboxSetup(thread.id, "unelevated");
                            setNotice("已触发 Windows 沙箱初始化");
                          })
                        }
                        className="h-5 rounded-full border border-accent/40 bg-accent/15 px-2 text-accent"
                      >
                        初始化
                      </button>
                    )}
                  </div>
                )}

                {(codexPlugins.length > 0 || codexApps.length > 0 || codexHookCount > 0) && (
                  <div className="space-y-1 border-t border-line pt-2.5">
                    <div className="text-ink-muted">
                      插件 {codexPlugins.length} · 应用 {codexApps.length} · Hooks {codexHookCount}
                    </div>
                    {codexPlugins.slice(0, 6).map((p) => (
                      <div key={p.id} className="flex items-center justify-between gap-2">
                        <span className="truncate text-ink">{p.name}</span>
                        <button
                          type="button"
                          disabled={!live || busy !== null}
                          onClick={() =>
                            void run(`plugin-${p.id}`, async () => {
                              if (p.installed) {
                                await api.uninstallThreadCodexPlugin(thread.id, p.id);
                              } else {
                                await api.installThreadCodexPlugin(thread.id, {
                                  plugin_name: p.name,
                                  marketplace_path: p.marketplace_path ?? null,
                                  remote_marketplace_name: p.marketplace_name ?? null,
                                });
                              }
                              setCodexPlugins((prev) =>
                                prev.map((x) => (x.id === p.id ? { ...x, installed: !p.installed } : x)),
                              );
                            })
                          }
                          className="h-5 rounded-full border border-line bg-surface px-2 text-ink-muted hover:text-ink"
                        >
                          {p.installed ? "卸载" : "安装"}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <details className="border-t border-line pt-2.5">
                  <summary className="cursor-pointer select-none font-semibold text-ink-muted hover:text-ink">
                    写入原生配置项 (config/write)
                  </summary>
                  <div className="mt-2 space-y-1.5">
                    <input
                      type="text"
                      value={codexCfgKey}
                      onChange={(e) => setCodexCfgKey(e.target.value)}
                      placeholder="key_path，如 model_reasoning_effort"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={codexCfgVal}
                        onChange={(e) => setCodexCfgVal(e.target.value)}
                        placeholder='JSON 或文本值，如 "high"'
                        className="h-6 min-w-0 flex-1 rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={!live || busy !== null || !codexCfgKey.trim()}
                        onClick={() =>
                          void run("codex-cfg", async () => {
                            let val: unknown = codexCfgVal.trim();
                            try {
                              val = JSON.parse(codexCfgVal.trim());
                            } catch {
                              // keep string
                            }
                            await api.writeThreadCodexConfig(thread.id, [{ key_path: codexCfgKey.trim(), value: val }]);
                            setCodexCfgKey("");
                            setCodexCfgVal("");
                            setNotice("已写入配置");
                          })
                        }
                        className="h-6 shrink-0 rounded bg-accent px-2 font-medium text-on-accent disabled:opacity-45"
                      >
                        写入
                      </button>
                    </div>
                  </div>
                </details>
              </>
            )}

            {!isClaude && !isCodex && (
              <div className="text-ink-faint">
                当前运行时为 {thread.runtime}；可在「目录」管理附加工作目录，或在「会话操作」管理标签与归档。
              </div>
            )}
          </div>
        )}

        {/* TAB 2: Additional Workspace Directories */}
        {tab === "dirs" && supportsExtraDirs && (
          <div className="mt-2.5 space-y-2.5 text-2xs" data-testid="hub-dirs-panel">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-ink">附加工作目录 ({extraDirs.length})</span>
              {typeof window !== "undefined" &&
                Boolean(window.confluxDesktop?.pickDirectory || window.confluxDesktop?.pickProjectDirectory) && (
                  <button
                    type="button"
                    data-testid="hub-dirs-pick-btn"
                    disabled={busy !== null}
                    onClick={() => {
                      const picker =
                        window.confluxDesktop?.pickDirectory ?? window.confluxDesktop?.pickProjectDirectory;
                      if (!picker) return;
                      void picker().then((picked) => {
                        if (picked) addExtraDir(picked);
                      });
                    }}
                    className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-accent hover:bg-accent/15 disabled:opacity-45"
                  >
                    <FolderPlus className="h-3 w-3" />
                    选择文件夹
                  </button>
                )}
            </div>

            {extraDirs.length > 0 ? (
              <div className="max-h-36 space-y-1 overflow-y-auto">
                {extraDirs.map((dir) => (
                  <div
                    key={dir}
                    className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-2 py-1"
                  >
                    <span className="truncate font-mono text-ink" title={dir}>
                      {dir}
                    </span>
                    <button
                      type="button"
                      aria-label={`移除目录 ${dir}`}
                      disabled={busy !== null}
                      onClick={() =>
                        void run("dirs", async () => {
                          await api.setThreadAdditionalDirs(
                            thread.id,
                            extraDirs.filter((d) => d !== dir),
                          );
                          refreshThread();
                          setNotice("已移除目录");
                        })
                      }
                      className="shrink-0 text-ink-faint hover:text-danger"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-ink-faint">暂未添加附加工作目录</div>
            )}

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                data-testid="hub-dirs-input"
                value={dirInput}
                onChange={(e) => setDirInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addExtraDir(dirInput);
                  }
                }}
                placeholder="输入绝对路径并回车…"
                className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
              />
              <button
                type="button"
                data-testid="hub-dirs-add-btn"
                disabled={busy !== null || !dirInput.trim()}
                onClick={() => addExtraDir(dirInput)}
                className="h-7 shrink-0 rounded-lg border border-line-strong bg-paper px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
              >
                添加
              </button>
            </div>
          </div>
        )}

        {/* TAB 3: Session Ops (Tag, Archive, Fork, Codex Revert / Shell / Review) */}
        {tab === "session" && (
          <div className="mt-2.5 space-y-3 text-2xs" data-testid="hub-session-panel">
            {/* Tag */}
            <div className="flex items-center gap-1.5">
              <Tag className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
              <input
                type="text"
                data-testid="hub-tag-input"
                value={tagDraft}
                maxLength={64}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void run("tag", async () => {
                      await api.tagThread(thread.id, tagDraft.trim() || null);
                      refreshThread();
                      setNotice(tagDraft.trim() ? `标签已更新` : "已清除标签");
                    });
                  }
                }}
                placeholder="会话标签（留空保存即清除）"
                className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 text-ink focus:border-ink focus:outline-none"
              />
              <button
                type="button"
                data-testid="hub-tag-save-btn"
                disabled={busy !== null}
                onClick={() =>
                  void run("tag", async () => {
                    await api.tagThread(thread.id, tagDraft.trim() || null);
                    refreshThread();
                    setNotice(tagDraft.trim() ? `标签已更新` : "已清除标签");
                  })
                }
                className="h-7 shrink-0 rounded-lg border border-line-strong bg-paper px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
              >
                保存
              </button>
            </div>

            {/* Action buttons row */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="hub-archive-btn"
                disabled={busy !== null}
                onClick={() =>
                  void run("archive", async () => {
                    await api.setThreadArchived(thread.id, !archived);
                    refreshThread();
                    setNotice(archived ? "已取消归档" : "已归档");
                  })
                }
                className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
              >
                {busy === "archive" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : archived ? (
                  <ArchiveRestore className="h-3 w-3" />
                ) : (
                  <Archive className="h-3 w-3" />
                )}
                {archived ? "取消归档" : "归档会话"}
              </button>

              {thread.kind === "managed" && thread.provider_thread_id && (
                <button
                  type="button"
                  data-testid="hub-fork-btn"
                  disabled={busy !== null}
                  onClick={() =>
                    void run("fork", async () => {
                      const res = await api.forkThread(thread.id, { native_fork: true });
                      setOpen(false);
                      onSelectThread(res.thread.id);
                    })
                  }
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
                >
                  <GitFork className="h-3 w-3" />
                  原生分叉
                </button>
              )}

              {isCodex && live && (
                <button
                  type="button"
                  data-testid="hub-revert-btn"
                  disabled={busy !== null}
                  onClick={() =>
                    void run("revert", async () => {
                      await api.revertThreadTurns(thread.id, 1);
                      refreshThread();
                      setNotice("已撤回上一轮");
                    })
                  }
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
                >
                  <Undo2 className="h-3 w-3" />
                  撤回上一轮
                </button>
              )}
            </div>

            {/* Codex native shell & code review */}
            {isCodex && live && (
              <div className="space-y-2 border-t border-line pt-2.5">
                <div className="flex items-center gap-1.5">
                  <TerminalSquare className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  <input
                    type="text"
                    value={shellCommand}
                    onChange={(e) => setShellCommand(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && shellCommand.trim()) {
                        e.preventDefault();
                        const cmd = shellCommand.trim();
                        setShellCommand("");
                        void run("shell", async () => {
                          await api.runThreadShell(thread.id, cmd);
                          setNotice(`已执行：${cmd}`);
                        });
                      }
                    }}
                    placeholder="Codex 原生 Shell 命令，回车执行"
                    className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 font-semibold text-ink-muted">
                    <SquareCode className="h-3.5 w-3.5" />
                    <span>Codex 原生代码评审</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() =>
                        void run("review", async () => {
                          await api.startThreadReview(thread.id, { type: "uncommitted" });
                          setOpen(false);
                        })
                      }
                      className="h-6 rounded-full border border-line-strong bg-surface px-2.5 text-ink hover:bg-tile-hover disabled:opacity-45"
                    >
                      未提交变更
                    </button>
                    <input
                      type="text"
                      value={reviewBranch}
                      onChange={(e) => setReviewBranch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && reviewBranch.trim()) {
                          e.preventDefault();
                          const b = reviewBranch.trim();
                          setReviewBranch("");
                          void run("review", async () => {
                            await api.startThreadReview(thread.id, { type: "base_branch", branch: b });
                            setOpen(false);
                          });
                        }
                      }}
                      placeholder="基准分支回车…"
                      className="h-6 w-24 rounded border border-line bg-surface px-1.5 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="text"
                      value={reviewSha}
                      onChange={(e) => setReviewSha(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && reviewSha.trim()) {
                          e.preventDefault();
                          const sha = reviewSha.trim();
                          setReviewSha("");
                          void run("review", async () => {
                            await api.startThreadReview(thread.id, { type: "commit", sha });
                            setOpen(false);
                          });
                        }
                      }}
                      placeholder="Commit SHA…"
                      className="h-6 w-24 rounded border border-line bg-surface px-1.5 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </AnchoredPopover>
    </>
  );
}
