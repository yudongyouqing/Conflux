import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  AgentThread,
  CodexAppSummary,
  CodexExperimentalFeature,
  CodexModelProviderSummary,
  CodexModelProvidersResponse,
  CodexPermissionProfile,
  CodexPluginSummary,
  CodexThreadGoalStatus,
  RuntimeHookEntry,
  RuntimeSkillInfo,
  ThreadGoalInfo,
  WindowsSandboxReadinessState,
} from "@conflux/shared";
import {
  Archive,
  ArchiveRestore,
  Crosshair,
  FolderPlus,
  GitBranch,
  GitFork,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  SquareCode,
  Syringe,
  Tag,
  TerminalSquare,
  Trash2,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api";
import { validateGitBranchName } from "../git-branch";
import { AnchoredPopover } from "./AnchoredPopover";
import { HoverTooltip } from "./HoverTooltip";
import { SmoothDisclosure } from "./SmoothDisclosure";
import { getThreadEphemeralState, updateThreadEphemeralState } from "../thread-ephemeral-store";

export type ComposerHubTab = "tuning" | "dirs" | "session";

const THINKING_DISPLAY_OPTIONS = [
  { value: "summarized", label: "摘要" },
  { value: "highlights", label: "要点" },
  { value: "omitted", label: "隐藏" },
] as const;

const THINKING_BUDGET_PRESETS: Array<{ value: number | null; label: string; key: string }> = [
  { value: null, label: "自动", key: "auto" },
  { value: 0, label: "关闭", key: "off" },
  { value: 4096, label: "4k", key: "4096" },
  { value: 8192, label: "8k", key: "8192" },
  { value: 16384, label: "16k", key: "16384" },
  { value: 32768, label: "32k", key: "32768" },
];

/** Common Claude output styles offered offline; the live list refines it once connected. */
const OFFLINE_OUTPUT_STYLE_PRESETS = ["default", "concise", "explanatory"] as const;

/** Goal lifecycle states exposed for manual control (Codex reports more). */
const GOAL_STATUS_OPTIONS: Array<{ value: CodexThreadGoalStatus; label: string }> = [
  { value: "active", label: "进行中" },
  { value: "paused", label: "已暂停" },
  { value: "complete", label: "已完成" },
];

const GOAL_STATUS_LABELS: Record<CodexThreadGoalStatus, string> = {
  active: "进行中",
  paused: "已暂停",
  blocked: "受阻",
  usageLimited: "用量受限",
  budgetLimited: "预算受限",
  complete: "已完成",
};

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
  // Launch-time-only SDK edits on a LIVE session cannot hot-apply: the saved
  // row offers the one-click stop+resume that makes them take effect.
  const [restartHint, setRestartHint] = useState(false);

  // Claude tuning state
  const [outputStyles, setOutputStyles] = useState<string[]>([]);
  const [currentOutputStyle, setCurrentOutputStyle] = useState<string | null>(null);
  const [outputStylesSupported, setOutputStylesSupported] = useState(false);
  const [fastMode, setFastMode] = useState(false);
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
  const [codexHooks, setCodexHooks] = useState<RuntimeHookEntry[]>([]);
  const [sandboxSetupElevated, setSandboxSetupElevated] = useState(false);
  const [codexCfgKey, setCodexCfgKey] = useState("");
  const [codexCfgVal, setCodexCfgVal] = useState("");
  // "展开全部" toggles for the truncated lists (skills / features / plugins).
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({});

  // Workspace extra dirs state
  const [dirInput, setDirInput] = useState("");

  // Session ops state
  const [tagDraft, setTagDraft] = useState("");
  const [shellCommand, setShellCommand] = useState("");
  const [reviewBranch, setReviewBranch] = useState("");
  const [reviewSha, setReviewSha] = useState("");
  const [reviewCustom, setReviewCustom] = useState("");
  const [revertTurns, setRevertTurns] = useState(1);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [deleteWithWorktree, setDeleteWithWorktree] = useState(false);
  // Direct -> worktree promotion state
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteBranch, setPromoteBranch] = useState("");
  const [promoteCarry, setPromoteCarry] = useState(false);
  // Codex native goal & context injection state
  const [goalInfo, setGoalInfo] = useState<ThreadGoalInfo | null>(null);
  const [goalObjective, setGoalObjective] = useState("");
  const [goalStatus, setGoalStatus] = useState<CodexThreadGoalStatus>("active");
  const [goalBudget, setGoalBudget] = useState("");
  const [injectText, setInjectText] = useState("");
  // Codex model provider state (modelProvider/list | default/set | config/write)
  const [providerInfo, setProviderInfo] = useState<CodexModelProvidersResponse | null>(null);
  const [provEditorOpen, setProvEditorOpen] = useState(false);
  const [provEditingId, setProvEditingId] = useState<string | null>(null);
  const [provName, setProvName] = useState("");
  const [provBaseUrl, setProvBaseUrl] = useState("");
  const [provEnvKey, setProvEnvKey] = useState("");

  const isClaude = thread.runtime === "claude";
  const isCodex = thread.runtime === "codex";
  // Codex maps additional_dirs onto sandboxPolicy.writableRoots, so it
  // supports extra dirs just like the ACP family.
  const supportsExtraDirs =
    isClaude || isCodex || thread.runtime === "antigravity" || thread.runtime === "acp";
  const extraDirs = thread.additional_dirs ?? [];
  const has1mContext = Boolean(thread.sdk_config?.betas?.includes("context-1m-2025-08-07"));
  const activeProfile = thread.sdk_config?.permission_profile ?? null;
  const archived = thread.archived === true;
  const promoteBranchIssue = promoteBranch.trim() ? validateGitBranchName(promoteBranch) : null;

  useEffect(() => {
    setOpen(false);
    setNotice(null);
    setError(null);
    setRestartHint(false);
    setOutputStyles([]);
    setOutputStylesSupported(false);
    // Persisted tuning wins over the ephemeral store: values saved while the
    // session was stopped hydrate the controls and apply on the next start.
    const persisted = thread.sdk_config ?? null;
    const stored = getThreadEphemeralState(thread.id);
    setFastMode(
      persisted?.fast_mode != null ? persisted.fast_mode === true : stored.fastMode === true,
    );
    setThinkingBudget(
      persisted?.max_thinking_tokens != null
        ? persisted.max_thinking_tokens
        : (stored.thinkingBudget ?? null),
    );
    setCurrentOutputStyle(persisted?.output_style ?? null);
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
    setCodexHooks([]);
    setSandboxSetupElevated(false);
    setCodexCfgKey("");
    setCodexCfgVal("");
    setExpandedLists({});
    setDirInput("");
    setTagDraft(thread.tag ?? "");
    setShellCommand("");
    setReviewBranch("");
    setReviewSha("");
    setReviewCustom("");
    setRevertTurns(1);
    setDeleteArmed(false);
    setDeleteWithWorktree(false);
    setPromoteOpen(false);
    setPromoteBranch("");
    setPromoteCarry(false);
    setGoalInfo(null);
    setGoalObjective("");
    setGoalStatus("active");
    setGoalBudget("");
    setInjectText("");
    setProviderInfo(null);
    setProvEditorOpen(false);
    setProvEditingId(null);
    setProvName("");
    setProvBaseUrl("");
    setProvEnvKey("");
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
          setCurrentOutputStyle(res.current_style ?? null);
          setOutputStyles(Array.isArray(res.available_styles) ? res.available_styles : []);
        })
        .catch(() => {});
    } else if (isCodex) {
      void Promise.all([
        api.getThreadCodexConfig(thread.id).catch(() => null),
        api.listThreadRuntimeSkills(thread.id).catch(() => null),
        api.getThreadWindowsSandbox(thread.id).catch(() => null),
        api.listThreadCodexPlugins(thread.id).catch(() => null),
        api.listThreadHooks(thread.id).catch(() => null),
        api.getCodexModelProviders(thread.id).catch(() => null),
      ]).then(([cfg, skills, sandbox, plugins, hooks, providers]) => {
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
          setCodexHooks(hooks.entries);
        }
        const normalizedProviders = providers ? normalizeProvidersResponse(providers) : null;
        if (normalizedProviders) setProviderInfo(normalizedProviders);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [open, live, tab, isClaude, isCodex, thread.id]);

  // Lazy-fetch the native Codex goal when the session tab opens on a live thread.
  useEffect(() => {
    if (!open || !live || tab !== "session" || !isCodex) return;
    let cancelled = false;
    void api
      .getThreadGoal(thread.id)
      .then((res) => {
        if (cancelled) return;
        setGoalInfo(res.goal);
        if (res.goal) {
          setGoalObjective(res.goal.objective);
          setGoalStatus(res.goal.status);
          setGoalBudget(res.goal.token_budget !== null ? String(res.goal.token_budget) : "");
        }
      })
      .catch(() => {
        // The section simply renders its empty state.
      });
    return () => {
      cancelled = true;
    };
  }, [open, live, tab, isCodex, thread.id]);

  const refreshThread = () => {
    void qc.invalidateQueries({ queryKey: ["thread-detail", thread.id] });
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
        refreshThread();
        setNotice(live ? okLabel : "已保存（下次启动时生效）");
      } else {
        setNotice("配置应用失败");
      }
    });

  /** Stop + resume so launch-time-only SDK edits take effect immediately. */
  const restartNow = () =>
    void run("restart", async () => {
      await api.stopThread(thread.id);
      await api.resumeThread(thread.id);
      refreshThread();
      setRestartHint(false);
      setNotice("已重启会话，配置已生效");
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
      if (live) setRestartHint(true);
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
      if (live) setRestartHint(true);
      setNotice("已保存高级限制");
    });
  };

  const togglePermissionProfile = (profileId: string) => {
    const next = activeProfile === profileId ? null : profileId;
    void run(`profile-${profileId}`, async () => {
      await api.updateThreadSdkConfig(thread.id, { permission_profile: next });
      refreshThread();
      if (live) setRestartHint(true);
      setNotice(
        next
          ? `权限预设：${next}${thread.sandbox_enabled === true ? "（沙箱开启时以沙箱为准）" : ""}`
          : "已清除权限预设",
      );
    });
  };

  const addExtraDir = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed || extraDirs.includes(trimmed)) {
      setDirInput("");
      return;
    }
    void run("dirs", async () => {
      await api.setThreadAdditionalDirs(thread.id, [...extraDirs, trimmed]);
      // Clear only after the server accepted it: a failed add keeps the path
      // editable instead of silently dropping the user's input.
      setDirInput("");
      refreshThread();
      setNotice("已添加附加目录");
    });
  };

  const hasActiveIndicator = fastMode || has1mContext || extraDirs.length > 0 || Boolean(thread.tag) || archived;

  const toggleExpandedList = (key: string) =>
    setExpandedLists((prev) => ({ ...prev, [key]: !prev[key] }));

  /**
   * Normalize one providers response for rendering: a malformed body (missing
   * arrays) never reaches the section, so partial mocks degrade to "hidden"
   * instead of crashing the popover.
   */
  const normalizeProvidersResponse = (
    res: CodexModelProvidersResponse,
  ): CodexModelProvidersResponse | null => {
    if (!res || res.supported !== true || !Array.isArray(res.providers)) return null;
    return res;
  };

  /** Hydrate the customGateway editor from one provider row (edit mode). */
  const startEditProvider = (p: CodexModelProviderSummary) => {
    const auth = p.settings.type === "customGateway" ? p.settings.auth ?? null : null;
    const envKey =
      auth && (auth.mode === "environmentVariable" || auth.mode === "externallyConfigured")
        ? auth.env_key ?? ""
        : "";
    setProvEditingId(p.id);
    setProvName(p.name);
    setProvBaseUrl(p.base_url ?? "");
    setProvEnvKey(envKey);
    setProvEditorOpen(true);
  };

  const resetProviderEditor = () => {
    setProvEditorOpen(false);
    setProvEditingId(null);
    setProvName("");
    setProvBaseUrl("");
    setProvEnvKey("");
  };

  const refreshModelProviders = async () => {
    const res = await api.getCodexModelProviders(thread.id);
    const normalized = normalizeProvidersResponse(res);
    if (normalized) setProviderInfo(normalized);
  };

  const saveProviderEditor = () =>
    void run("prov-save", async () => {
      const res = await api.writeCodexModelProviderConfig(thread.id, {
        type: "customGateway",
        ...(provEditingId ? { provider_id: provEditingId } : {}),
        name: provName.trim(),
        base_url: provBaseUrl.trim() || null,
        // Environment variable NAME only — a raw secret never travels this path.
        env_key: provEnvKey.trim() || null,
      });
      if (!res.supported) {
        setNotice("当前会话不支持配置模型提供商");
        return;
      }
      await refreshModelProviders();
      setNotice(provEditingId ? "已保存模型提供商" : "已创建模型提供商");
      resetProviderEditor();
    });

  const startReview = (
    target:
      | { type: "uncommitted" }
      | { type: "base_branch"; branch: string }
      | { type: "commit"; sha: string }
      | { type: "custom"; instructions: string },
  ) =>
    void run("review", async () => {
      await api.startThreadReview(thread.id, target);
      setOpen(false);
    });

  const saveGoal = () =>
    void run("goal-save", async () => {
      const budgetRaw = goalBudget.trim();
      const budgetNum = budgetRaw ? Number(budgetRaw) : null;
      if (budgetRaw && (!Number.isInteger(budgetNum) || (budgetNum ?? 0) < 0)) {
        setError("Token 预算须为非负整数");
        return;
      }
      const res = await api.setThreadGoal(thread.id, {
        objective: goalObjective.trim() || null,
        status: goalStatus,
        token_budget: budgetNum,
      });
      if (!res.supported) {
        setNotice("当前会话不支持目标设置");
        return;
      }
      setGoalInfo(res.goal);
      setNotice(res.goal ? "会话目标已保存" : "会话目标已更新");
    });

  const clearGoal = () =>
    void run("goal-clear", async () => {
      const res = await api.clearThreadGoal(thread.id);
      if (!res.supported) {
        setNotice("当前会话不支持目标设置");
        return;
      }
      setGoalInfo(null);
      setGoalObjective("");
      setGoalStatus("active");
      setGoalBudget("");
      setNotice(res.cleared ? "会话目标已清除" : "当前没有设置会话目标");
    });

  const injectContext = () => {
    const text = injectText.trim();
    if (!text) return;
    void run("inject", async () => {
      const res = await api.injectThreadContext(thread.id, text);
      if (!res.supported) {
        setNotice("当前会话不支持注入上下文");
        return;
      }
      // Cleared only after the server accepted it.
      setInjectText("");
      setNotice("上下文已注入");
    });
  };

  return (
    <>
      <HoverTooltip
        label="会话设置"
        detail={
          isClaude
            ? "1M 上下文 · 调优 · 目录 · 分叉"
            : isCodex
              ? "技能 · 特性 · 沙箱 · 插件 · 评审"
              : "目录 · 标签 · 归档"
        }
        disabled={open}
        align="right"
      >
        <button
          ref={triggerRef}
          type="button"
          data-testid="composer-control-hub-btn"
          aria-label="会话设置"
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
        ariaLabel="会话设置"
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
        {restartHint && !error && (
          <div
            data-testid="hub-restart-hint"
            className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-info-soft/70 px-2.5 py-1.5 text-2xs text-info"
          >
            <span>已保存（重启会话后生效）</span>
            <button
              type="button"
              data-testid="hub-restart-now-btn"
              disabled={busy !== null}
              onClick={restartNow}
              className="h-6 shrink-0 rounded-full bg-accent px-2.5 font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
            >
              {busy === "restart" ? "重启中…" : "立即重启生效"}
            </button>
          </div>
        )}

        {/* TAB 1: Tuning / Runtime Config */}
        {tab === "tuning" && (
          <div className="mt-2.5 max-h-80 space-y-3 overflow-y-auto overscroll-contain pr-0.5 text-2xs">
            {!live && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-2.5 py-2 text-ink-muted">
                <span>{canActivate ? "修改会先保存，连接后自动生效" : "修改会先保存，启动会话后自动生效"}</span>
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
                    disabled={busy !== null}
                    aria-pressed={fastMode}
                    onClick={() => {
                      const next = !fastMode;
                      applyFlagPatch("fast", { fastMode: next }, next ? "已开启 Fast Mode" : "已关闭 Fast Mode", () => {
                        setFastMode(next);
                        updateThreadEphemeralState(thread.id, { fastMode: next });
                      });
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
                          disabled={busy !== null}
                          onClick={() =>
                            void run("thinking", async () => {
                              const res = await api.setThreadThinking(thread.id, {
                                thinking_display: opt.value,
                              });
                              if (!res.supported) setNotice("当前会话不支持调整思考展示");
                              else {
                                refreshThread();
                                setNotice(live ? `思考展示：${opt.label}` : "已保存（下次启动时生效）");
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

                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <div className="font-semibold text-ink">思考 Token 预算</div>
                  <div className="flex flex-wrap gap-1">
                    {THINKING_BUDGET_PRESETS.map((preset) => (
                      <button
                        key={preset.key}
                        type="button"
                        data-testid={`hub-budget-${preset.key}`}
                        disabled={busy !== null}
                        onClick={() =>
                          void run("budget", async () => {
                            const res = await api.setThreadThinking(thread.id, {
                              thinking_display: thread.thinking_display ?? "summarized",
                              max_thinking_tokens: preset.value,
                            });
                            if (!res.supported) setNotice("当前会话不支持调整思考预算");
                            else {
                              setThinkingBudget(preset.value);
                              updateThreadEphemeralState(thread.id, { thinkingBudget: preset.value });
                              refreshThread();
                              setNotice(live ? `思考预算：${preset.label}` : "已保存（下次启动时生效）");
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
                  {live ? (
                    outputStylesSupported && outputStyles.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {outputStyles.map((style) => (
                          <button
                            key={style}
                            type="button"
                            data-testid={`hub-style-${style}`}
                            disabled={busy !== null}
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
                    )
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {[
                        ...OFFLINE_OUTPUT_STYLE_PRESETS,
                        ...(currentOutputStyle &&
                        !(OFFLINE_OUTPUT_STYLE_PRESETS as readonly string[]).includes(currentOutputStyle)
                          ? [currentOutputStyle]
                          : []),
                      ].map((style) => (
                        <button
                          key={style}
                          type="button"
                          data-testid={`hub-style-${style}`}
                          disabled={busy !== null}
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

                <SmoothDisclosure
                  className="border-t border-line pt-2.5"
                  summary="高级限制"
                  summaryClassName="font-semibold text-ink-muted hover:text-ink"
                  bodyClassName="mt-2 space-y-1.5"
                >
                    <input
                      type="text"
                      data-testid="hub-allowed-tools-input"
                      value={allowedToolsDraft}
                      onChange={(e) => setAllowedToolsDraft(e.target.value)}
                      placeholder="允许工具（逗号分隔）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="text"
                      data-testid="hub-disallowed-tools-input"
                      value={disallowedToolsDraft}
                      onChange={(e) => setDisallowedToolsDraft(e.target.value)}
                      placeholder="禁用工具（逗号分隔）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="number"
                      data-testid="hub-task-budget-input"
                      value={taskBudgetDraft}
                      onChange={(e) => setTaskBudgetDraft(e.target.value)}
                      placeholder="Token 预算（如 200000）"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <textarea
                      rows={2}
                      data-testid="hub-plan-instr-input"
                      value={planInstrDraft}
                      onChange={(e) => setPlanInstrDraft(e.target.value)}
                      placeholder="Plan 模式指令…"
                      className="w-full resize-none rounded border border-line bg-surface px-2 py-1 text-ink focus:border-ink focus:outline-none"
                    />
                    <div className="flex justify-end">
                      <button
                        type="button"
                        data-testid="hub-save-advanced-btn"
                        disabled={busy !== null}
                        onClick={saveAdvancedSdkConfig}
                        className="h-6 rounded-full bg-accent px-2.5 font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                      >
                        保存
                      </button>
                    </div>
                </SmoothDisclosure>
              </>
            )}

            {isCodex && (
              <>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-ink">原生技能 ({codexSkills.length})</span>
                    <div className="flex items-center gap-1.5">
                      {codexSkills.length > 12 && (
                        <button
                          type="button"
                          data-testid="hub-skills-expand-btn"
                          onClick={() => toggleExpandedList("skills")}
                          className="rounded px-1 text-ink-muted hover:text-ink"
                        >
                          {expandedLists.skills ? "收起" : "展开全部"}
                        </button>
                      )}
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
                  </div>
                  {codexSkills.length > 0 ? (
                    <div className="max-h-24 space-y-1 overflow-y-auto overscroll-contain">
                      {(expandedLists.skills ? codexSkills : codexSkills.slice(0, 12)).map((s) => (
                        <div key={s.path} className="flex items-center justify-between gap-2">
                          <span className="truncate text-ink" title={s.path}>{s.name}</span>
                          <button
                            type="button"
                            data-testid={`hub-skill-${s.name}`}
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
                            className={`h-5 shrink-0 rounded-full border px-2 ${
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
                    <div className="flex items-center justify-between">
                      <div className="font-semibold text-ink">实验特性 ({codexFeatures.length})</div>
                      {codexFeatures.length > 8 && (
                        <button
                          type="button"
                          data-testid="hub-features-expand-btn"
                          onClick={() => toggleExpandedList("features")}
                          className="rounded px-1 text-ink-muted hover:text-ink"
                        >
                          {expandedLists.features ? "收起" : "展开全部"}
                        </button>
                      )}
                    </div>
                    {(expandedLists.features ? codexFeatures : codexFeatures.slice(0, 8)).map((f) => (
                      <div key={f.name} className="flex items-center justify-between gap-2">
                        <span className="truncate text-ink" title={f.description ?? f.name}>
                          {f.display_name ?? f.name}
                        </span>
                        <button
                          type="button"
                          data-testid={`hub-feature-${f.name}`}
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
                          className={`h-5 shrink-0 rounded-full border px-2 ${
                            f.enabled
                              ? "border-accent/40 bg-accent/15 text-accent"
                              : "border-line bg-surface text-ink-faint"
                          }`}
                        >
                          {f.enabled ? "开" : "关"}
                        </button>
                      </div>
                    ))}
                    {codexProfiles.filter((p) => p.allowed).length > 0 && (
                      <div className="space-y-1 pt-1">
                        <div className="text-2xs text-ink-faint">
                          权限预设{thread.sandbox_enabled === true ? "（沙箱开启时以沙箱为准）" : "（点击启用，再点清除）"}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {codexProfiles
                            .filter((p) => p.allowed)
                            .map((p) => {
                              const active = activeProfile === p.id;
                              return (
                                <button
                                  key={p.id}
                                  type="button"
                                  data-testid={`hub-profile-${p.id}`}
                                  aria-pressed={active}
                                  title={p.description ?? undefined}
                                  disabled={busy !== null}
                                  onClick={() => togglePermissionProfile(p.id)}
                                  className={`h-5 rounded-full border px-2 font-mono transition-colors disabled:opacity-45 ${
                                    active
                                      ? "border-accent/40 bg-accent/15 font-semibold text-accent"
                                      : "border-line bg-surface text-ink-muted hover:text-ink"
                                  }`}
                                >
                                  {p.id}
                                </button>
                              );
                            })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {codexSandboxStatus && (
                  <div className="space-y-1.5 border-t border-line pt-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-ink-muted">Windows 沙箱：{codexSandboxStatus}</span>
                      {codexSandboxStatus !== "ready" && (
                        <button
                          type="button"
                          data-testid="hub-win-sandbox-setup-btn"
                          disabled={!live || busy !== null}
                          onClick={() =>
                            void run("win-sandbox", async () => {
                              await api.startThreadWindowsSandboxSetup(
                                thread.id,
                                sandboxSetupElevated ? "elevated" : "unelevated",
                              );
                              setNotice("已触发 Windows 沙箱初始化");
                            })
                          }
                          className="h-5 shrink-0 rounded-full border border-accent/40 bg-accent/15 px-2 text-accent disabled:opacity-45"
                        >
                          初始化
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      data-testid="hub-sandbox-mode-toggle"
                      role="switch"
                      aria-checked={sandboxSetupElevated}
                      disabled={!live || busy !== null}
                      onClick={() => setSandboxSetupElevated((v) => !v)}
                      className="text-ink-muted hover:text-ink disabled:opacity-45"
                    >
                      {sandboxSetupElevated ? "提权模式（elevated）" : "普通模式（unelevated）"}
                    </button>
                  </div>
                )}

                {(codexPlugins.length > 0 || codexApps.length > 0 || codexHooks.length > 0) && (
                  <div className="space-y-1.5 border-t border-line pt-2.5">
                    <div className="flex items-center justify-between">
                      <div className="text-ink-muted">
                        插件 {codexPlugins.length} · 应用 {codexApps.length} · Hooks{" "}
                        {codexHooks.reduce((acc, e) => acc + e.hooks.length, 0)}
                      </div>
                      {(codexPlugins.length > 6 || codexApps.length > 0 || codexHooks.length > 0) && (
                        <button
                          type="button"
                          data-testid="hub-extras-expand-btn"
                          onClick={() => toggleExpandedList("extras")}
                          className="rounded px-1 text-ink-muted hover:text-ink"
                        >
                          {expandedLists.extras ? "收起" : "展开全部"}
                        </button>
                      )}
                    </div>
                    {(expandedLists.extras ? codexPlugins : codexPlugins.slice(0, 6)).map((p) => (
                      <div key={p.id} className="flex items-center justify-between gap-2">
                        <span className="truncate text-ink" title={p.description ?? p.name}>{p.name}</span>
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
                          className="h-5 shrink-0 rounded-full border border-line bg-surface px-2 text-ink-muted hover:text-ink disabled:opacity-45"
                        >
                          {p.installed ? "卸载" : "安装"}
                        </button>
                      </div>
                    ))}
                    {expandedLists.extras && codexApps.length > 0 && (
                      <div className="space-y-1 pt-1" data-testid="hub-codex-apps-list">
                        {codexApps.map((app) => (
                          <div key={app.id} className="flex items-center justify-between gap-2">
                            <span className="truncate text-ink" title={app.description ?? app.name}>
                              {app.name}
                            </span>
                            <span className="shrink-0 font-mono text-2xs text-ink-faint">
                              {app.is_enabled ? (app.is_accessible ? "可用" : "不可达") : "未启用"}
                              {app.installed ? " · 已安装" : ""}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    {expandedLists.extras && codexHooks.length > 0 && (
                      <div className="space-y-1 pt-1" data-testid="hub-codex-hooks-list">
                        {codexHooks.map((entry, idx) => (
                          <div key={`${entry.cwd}-${idx}`} className="rounded-lg border border-line bg-surface px-2 py-1">
                            <div className="truncate font-mono text-2xs text-ink" title={entry.cwd}>
                              {entry.cwd}
                            </div>
                            {entry.hooks.map((hook, hIdx) => (
                              <div key={hIdx} className="truncate font-mono text-2xs text-ink-faint">
                                {String(hook.name ?? hook.type ?? `hook-${hIdx + 1}`)}
                              </div>
                            ))}
                            {(entry.warnings?.length ?? 0) > 0 && (
                              <div className="whitespace-pre-wrap text-2xs text-warning">
                                {entry.warnings!.join("\n")}
                              </div>
                            )}
                            {(entry.errors?.length ?? 0) > 0 && (
                              <div className="whitespace-pre-wrap text-2xs text-danger">
                                {entry.errors!.join("\n")}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <SmoothDisclosure
                  className="border-t border-line pt-2.5"
                  summary="写入配置项"
                  summaryClassName="font-semibold text-ink-muted hover:text-ink"
                  bodyClassName="mt-2 space-y-1.5"
                >
                    <input
                      type="text"
                      data-testid="hub-codex-cfg-key"
                      value={codexCfgKey}
                      onChange={(e) => setCodexCfgKey(e.target.value)}
                      placeholder="配置键，如 model_reasoning_effort"
                      className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        data-testid="hub-codex-cfg-val"
                        value={codexCfgVal}
                        onChange={(e) => setCodexCfgVal(e.target.value)}
                        placeholder='值，如 "high"'
                        className="h-6 min-w-0 flex-1 rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                      />
                      <button
                        type="button"
                        data-testid="hub-codex-cfg-write"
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
                </SmoothDisclosure>

                {providerInfo?.supported && (
                  <div
                    className="space-y-1.5 border-t border-line pt-2.5"
                    data-testid="codex-model-providers-section"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-ink">
                        模型提供商 ({providerInfo.providers.length})
                      </span>
                      {providerInfo.capabilities && (
                        <div className="flex items-center gap-1">
                          {providerInfo.capabilities.web_search && (
                            <span
                              data-testid="codex-provider-cap-web-search"
                              className="h-5 rounded-full border border-accent/40 bg-accent/15 px-2 text-2xs text-accent"
                            >
                              联网搜索
                            </span>
                          )}
                          {providerInfo.capabilities.image_generation && (
                            <span
                              data-testid="codex-provider-cap-image-generation"
                              className="h-5 rounded-full border border-accent/40 bg-accent/15 px-2 text-2xs text-accent"
                            >
                              图片生成
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    {providerInfo.providers.length > 0 ? (
                      <div className="max-h-28 space-y-1 overflow-y-auto overscroll-contain">
                        {providerInfo.providers.map((p) => {
                          const isDefault = p.id === providerInfo.default_provider_id;
                          const auth =
                            p.settings.type === "customGateway" ? p.settings.auth ?? null : null;
                          const envKey =
                            auth &&
                            (auth.mode === "environmentVariable" || auth.mode === "externallyConfigured")
                              ? auth.env_key ?? null
                              : null;
                          return (
                            <div
                              key={p.id}
                              className="flex items-center justify-between gap-2"
                              data-testid={`codex-provider-row-${p.id}`}
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate text-ink" title={p.id}>
                                    {p.name}
                                  </span>
                                  {isDefault && (
                                    <span className="shrink-0 rounded-full border border-accent/40 bg-accent/15 px-1.5 text-2xs text-accent">
                                      默认
                                    </span>
                                  )}
                                </div>
                                <div className="truncate font-mono text-2xs text-ink-faint" title={p.id}>
                                  {p.id}
                                  {p.base_url ? ` · ${p.base_url}` : ""}
                                  {envKey ? ` · $${envKey}` : ""}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                {p.settings.type === "customGateway" && p.can_edit && (
                                  <button
                                    type="button"
                                    data-testid={`codex-provider-edit-btn-${p.id}`}
                                    disabled={busy !== null}
                                    onClick={() => startEditProvider(p)}
                                    className="h-5 rounded-full border border-line bg-surface px-2 text-ink-muted hover:text-ink disabled:opacity-45"
                                  >
                                    编辑
                                  </button>
                                )}
                                <button
                                  type="button"
                                  data-testid={`codex-provider-default-btn-${p.id}`}
                                  disabled={
                                    !providerInfo.can_change_default || isDefault || busy !== null
                                  }
                                  onClick={() =>
                                    void run(`prov-default-${p.id}`, async () => {
                                      const res = await api.setCodexDefaultModelProvider(thread.id, p.id);
                                      if (!res.supported) {
                                        setNotice("当前会话不支持切换默认模型提供商");
                                        return;
                                      }
                                      await refreshModelProviders();
                                      setNotice(`已切换默认模型提供商：${p.name}`);
                                    })
                                  }
                                  className="h-5 shrink-0 rounded-full border border-accent/40 bg-accent/15 px-2 text-accent disabled:opacity-45"
                                >
                                  设为默认
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="text-ink-faint">暂无模型提供商</div>
                    )}
                    <SmoothDisclosure
                      open={provEditorOpen}
                      onOpenChange={setProvEditorOpen}
                      testId="codex-provider-editor"
                      className="rounded-lg bg-tile px-2.5 py-1.5"
                      summary={provEditingId ? "编辑自定义网关" : "新增自定义网关"}
                      summaryClassName="text-ink-muted hover:text-ink"
                      bodyClassName="mt-1.5 space-y-1.5"
                    >
                        <input
                          type="text"
                          data-testid="codex-provider-name-input"
                          value={provName}
                          onChange={(e) => setProvName(e.target.value)}
                          placeholder="名称，如 Internal Gateway"
                          className="h-6 w-full rounded border border-line bg-surface px-2 text-ink focus:border-ink focus:outline-none"
                        />
                        <input
                          type="text"
                          data-testid="codex-provider-baseurl-input"
                          value={provBaseUrl}
                          onChange={(e) => setProvBaseUrl(e.target.value)}
                          placeholder="Base URL（http(s)://…）"
                          className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                        />
                        <input
                          type="text"
                          data-testid="codex-provider-envkey-input"
                          value={provEnvKey}
                          onChange={(e) => setProvEnvKey(e.target.value)}
                          placeholder="环境变量名（如 OPENAI_API_KEY）"
                          className="h-6 w-full rounded border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                        />
                        <div className="flex items-center justify-end gap-1">
                          {provEditingId && (
                            <button
                              type="button"
                              data-testid="codex-provider-cancel-btn"
                              disabled={busy !== null}
                              onClick={resetProviderEditor}
                              className="h-6 rounded border border-line bg-surface px-2 text-ink-muted hover:text-ink disabled:opacity-45"
                            >
                              取消
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid="codex-provider-save-btn"
                            disabled={!live || busy !== null || !provName.trim()}
                            onClick={saveProviderEditor}
                            className="h-6 rounded bg-accent px-2 font-medium text-on-accent disabled:opacity-45"
                          >
                            保存
                          </button>
                        </div>
                    </SmoothDisclosure>
                  </div>
                )}
              </>
            )}

            {!isClaude && !isCodex && (
              <div className="py-2 text-ink-faint">暂无专属调优项</div>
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
              <div className="max-h-36 space-y-1 overflow-y-auto overscroll-contain">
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

        {/* TAB 3: Session Ops (Tag, Archive, Fork, Stop/Delete, Codex Revert / Shell / Review) */}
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
                      setNotice(
                        res.native
                          ? `已原生分叉「${res.thread.name}」`
                          : `已创建分支会话「${res.thread.name}」（全新上下文）`,
                      );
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
                <span className="inline-flex items-center gap-1.5">
                  <select
                    data-testid="hub-revert-turns-select"
                    aria-label="撤回轮数"
                    value={revertTurns}
                    disabled={busy !== null}
                    onChange={(e) => setRevertTurns(Number(e.target.value) || 1)}
                    className="h-7 rounded-lg border border-line-strong bg-surface px-1.5 font-mono text-ink focus:border-ink focus:outline-none"
                  >
                    {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                      <option key={n} value={n}>
                        {n} 轮
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="hub-revert-btn"
                    disabled={busy !== null}
                    onClick={() =>
                      void run("revert", async () => {
                        await api.revertThreadTurns(thread.id, revertTurns);
                        refreshThread();
                        setNotice(`已撤回 ${revertTurns} 轮`);
                      })
                    }
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
                  >
                    <Undo2 className="h-3 w-3" />
                    撤回轮次
                  </button>
                </span>
              )}
            </div>

            {thread.kind === "managed" && !thread.worktree_path && (
              <div className="space-y-1.5 border-t border-line pt-2.5" data-testid="hub-promote-section">
                {!promoteOpen ? (
                  <button
                    type="button"
                    data-testid="hub-promote-worktree-btn"
                    disabled={busy !== null}
                    onClick={() => {
                      setPromoteBranch("");
                      setPromoteCarry(false);
                      setPromoteOpen(true);
                    }}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
                  >
                    <GitBranch className="h-3 w-3" />
                    移入 Worktree
                  </button>
                ) : (
                  <div className="space-y-1.5 rounded-lg border border-line bg-surface px-2.5 py-2">
                    <div className="text-ink">移入独立 Worktree，会话与历史保持不变。</div>
                    <input
                      type="text"
                      data-testid="hub-promote-branch-input"
                      value={promoteBranch}
                      maxLength={120}
                      aria-invalid={promoteBranchIssue ? "true" : undefined}
                      onChange={(e) => setPromoteBranch(e.target.value)}
                      placeholder="分支名（可选，留空自动生成）"
                      className="h-7 w-full rounded-lg border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    {promoteBranchIssue && (
                      <div role="alert" className="text-2xs text-danger">
                        {promoteBranchIssue}
                      </div>
                    )}
                    <label className="flex items-center gap-1.5 text-ink">
                      <input
                        type="checkbox"
                        data-testid="hub-promote-carry-check"
                        checked={promoteCarry}
                        onChange={(e) => setPromoteCarry(e.target.checked)}
                      />
                      携带未提交改动
                    </label>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPromoteOpen(false)}
                        className="h-6 rounded-full px-3 text-ink-muted transition-colors hover:bg-tile-hover"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid="hub-promote-confirm-btn"
                        disabled={busy !== null || Boolean(promoteBranchIssue)}
                        onClick={() =>
                          void run("promote", async () => {
                            const res = await api.promoteThreadWorktree(thread.id, {
                              branch_name: promoteBranch.trim() || null,
                              carry_changes: promoteCarry,
                            });
                            setPromoteOpen(false);
                            refreshThread();
                            setNotice(`已移入 Worktree（分支 ${res.thread.worktree_branch ?? "自动生成"}）`);
                          })
                        }
                        className="h-6 rounded-full bg-accent px-2.5 font-medium text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-45"
                      >
                        {busy === "promote" ? "移入中…" : "确认移入"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Stop & permanent delete: release the writer lock (to apply
                launch-time config via restart) or remove the thread for good. */}
            {thread.kind === "managed" && (
              <div className="space-y-1.5 border-t border-line pt-2.5">
                {!deleteArmed ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {live && (
                      <button
                        type="button"
                        data-testid="hub-stop-btn"
                        disabled={busy !== null}
                        onClick={() =>
                          void run("stop", async () => {
                            await api.stopThread(thread.id);
                            refreshThread();
                            setNotice("已停止会话");
                          })
                        }
                        className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-warning/40 bg-warning-soft/60 px-2.5 font-medium text-warning hover:bg-warning-soft disabled:opacity-45"
                      >
                        {busy === "stop" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Zap className="h-3 w-3" />}
                        停止实时会话
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="hub-delete-btn"
                      disabled={busy !== null}
                      onClick={() => {
                        setDeleteWithWorktree(false);
                        setDeleteArmed(true);
                      }}
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-danger/40 bg-surface px-2.5 font-medium text-danger hover:bg-danger-soft disabled:opacity-45"
                    >
                      <Trash2 className="h-3 w-3" />
                      永久删除
                    </button>
                  </div>
                ) : (
                  <div className="space-y-1.5 rounded-lg border border-danger/40 bg-danger-soft/30 px-2.5 py-2" data-testid="hub-delete-confirm">
                    <div className="text-danger">永久删除该会话及其事件记录，不可恢复。</div>
                    {Boolean(thread.worktree_path) && (
                      <label className="flex items-center gap-1.5 text-ink">
                        <input
                          type="checkbox"
                          data-testid="hub-delete-worktree-check"
                          checked={deleteWithWorktree}
                          onChange={(e) => setDeleteWithWorktree(e.target.checked)}
                        />
                        同时删除 Worktree 目录与分支（{thread.worktree_branch ?? "当前分支"}）
                      </label>
                    )}
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setDeleteArmed(false)}
                        className="h-6 rounded-full px-2 text-ink-muted hover:bg-tile-hover"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid="hub-delete-confirm-btn"
                        disabled={busy !== null}
                        onClick={() =>
                          void run("delete", async () => {
                            await api.deleteThread(thread.id, deleteWithWorktree);
                            setOpen(false);
                            void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
                            void qc.invalidateQueries({ queryKey: ["graph"] });
                          })
                        }
                        className="inline-flex h-6 items-center gap-1 rounded-full bg-danger px-2.5 font-medium text-on-accent hover:opacity-90 disabled:opacity-45"
                      >
                        {busy === "delete" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                        确认永久删除
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Codex native goal, context injection, shell & code review */}
            {isCodex && live && (
              <div className="space-y-2 border-t border-line pt-2.5">
                <div className="space-y-1.5" data-testid="codex-goal-section">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-ink-muted">
                      <Crosshair className="h-3.5 w-3.5" />
                      <span>会话目标</span>
                    </div>
                    {goalInfo && (
                      <span
                        className="shrink-0 rounded-full border border-accent/40 bg-accent/15 px-2 text-accent"
                        data-testid="codex-goal-status-badge"
                      >
                        {GOAL_STATUS_LABELS[goalInfo.status]}
                        {goalInfo.token_budget !== null
                          ? ` · ${goalInfo.tokens_used.toLocaleString()}/${goalInfo.token_budget.toLocaleString()} tok`
                          : ` · ${goalInfo.tokens_used.toLocaleString()} tok`}
                      </span>
                    )}
                  </div>
                  {goalInfo && (
                    <div className="truncate text-ink-faint" title={goalInfo.objective}>
                      {goalInfo.objective}
                    </div>
                  )}
                  <input
                    type="text"
                    data-testid="codex-goal-objective-input"
                    value={goalObjective}
                    maxLength={2000}
                    onChange={(e) => setGoalObjective(e.target.value)}
                    placeholder="输入本轮目标"
                    className="h-7 w-full rounded-lg border border-line bg-surface px-2 text-ink focus:border-ink focus:outline-none"
                  />
                  <div className="flex items-center gap-1.5">
                    <select
                      data-testid="codex-goal-status-select"
                      aria-label="目标状态"
                      value={goalStatus}
                      disabled={busy !== null}
                      onChange={(e) => setGoalStatus(e.target.value as CodexThreadGoalStatus)}
                      className="h-7 shrink-0 rounded-lg border border-line-strong bg-surface px-1.5 text-ink focus:border-ink focus:outline-none"
                    >
                      {!GOAL_STATUS_OPTIONS.some((opt) => opt.value === goalStatus) && (
                        <option value={goalStatus}>{GOAL_STATUS_LABELS[goalStatus]}</option>
                      )}
                      {GOAL_STATUS_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      data-testid="codex-goal-budget-input"
                      value={goalBudget}
                      min={0}
                      onChange={(e) => setGoalBudget(e.target.value)}
                      placeholder="Token 预算（可选）"
                      className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <button
                      type="button"
                      data-testid="codex-goal-save-btn"
                      disabled={busy !== null || !goalObjective.trim()}
                      onClick={saveGoal}
                      className="h-7 shrink-0 rounded-lg border border-line-strong bg-paper px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
                    >
                      {busy === "goal-save" ? "保存中…" : "保存"}
                    </button>
                    <button
                      type="button"
                      data-testid="codex-goal-clear-btn"
                      disabled={busy !== null || !goalInfo}
                      onClick={clearGoal}
                      className="h-7 shrink-0 rounded-lg border border-line bg-surface px-2.5 text-ink-muted hover:text-danger disabled:opacity-45"
                    >
                      清除
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <Syringe className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  <input
                    type="text"
                    data-testid="codex-inject-input"
                    value={injectText}
                    onChange={(e) => setInjectText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && injectText.trim()) {
                        e.preventDefault();
                        injectContext();
                      }
                    }}
                    placeholder="补充上下文，回车发送"
                    className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 text-ink focus:border-ink focus:outline-none"
                  />
                  <button
                    type="button"
                    data-testid="codex-inject-btn"
                    disabled={busy !== null || !injectText.trim()}
                    onClick={injectContext}
                    className="h-7 shrink-0 rounded-lg border border-line-strong bg-paper px-2.5 font-medium text-ink hover:bg-tile-hover disabled:opacity-45"
                  >
                    {busy === "inject" ? "注入中…" : "注入"}
                  </button>
                </div>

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
                        void run("shell", async () => {
                          await api.runThreadShell(thread.id, cmd);
                          // Cleared only after the run succeeded.
                          setShellCommand("");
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
                      data-testid="hub-review-uncommitted"
                      disabled={busy !== null}
                      onClick={() => startReview({ type: "uncommitted" })}
                      className="h-6 rounded-full border border-line-strong bg-surface px-2.5 text-ink hover:bg-tile-hover disabled:opacity-45"
                    >
                      未提交变更
                    </button>
                    <input
                      type="text"
                      data-testid="hub-review-branch"
                      value={reviewBranch}
                      onChange={(e) => setReviewBranch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && reviewBranch.trim()) {
                          e.preventDefault();
                          const b = reviewBranch.trim();
                          void run("review", async () => {
                            await api.startThreadReview(thread.id, { type: "base_branch", branch: b });
                            setReviewBranch("");
                            setOpen(false);
                          });
                        }
                      }}
                      placeholder="基准分支回车…"
                      className="h-6 w-24 rounded border border-line bg-surface px-1.5 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                    <input
                      type="text"
                      data-testid="hub-review-sha"
                      value={reviewSha}
                      onChange={(e) => setReviewSha(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && reviewSha.trim()) {
                          e.preventDefault();
                          const sha = reviewSha.trim();
                          void run("review", async () => {
                            await api.startThreadReview(thread.id, { type: "commit", sha });
                            setReviewSha("");
                            setOpen(false);
                          });
                        }
                      }}
                      placeholder="Commit SHA…"
                      className="h-6 w-24 rounded border border-line bg-surface px-1.5 font-mono text-ink focus:border-ink focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      data-testid="hub-review-custom"
                      value={reviewCustom}
                      onChange={(e) => setReviewCustom(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && reviewCustom.trim()) {
                          e.preventDefault();
                          const instructions = reviewCustom.trim();
                          void run("review", async () => {
                            await api.startThreadReview(thread.id, { type: "custom", instructions });
                            setReviewCustom("");
                            setOpen(false);
                          });
                        }
                      }}
                      placeholder="自定义评审说明（custom）回车…"
                      className="h-6 min-w-0 flex-1 rounded border border-line bg-surface px-1.5 text-ink focus:border-ink focus:outline-none"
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
