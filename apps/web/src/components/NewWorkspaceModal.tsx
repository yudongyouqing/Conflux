import { useEffect, useMemo, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";
import {
  joinModelEffort,
  type AgentThread,
  type ApprovalMode,
  type CliProbeEntry,
  type Project,
  type PrSummary,
  type RuntimeId,
  type WorkspaceCreateMode,
} from "@conflux/shared";
import {
  ChevronRight,
  Cpu,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  Shield,
  ShieldCheck,
  Wallet,
  X,
} from "lucide-react";
import { pathKey } from "../picker-utils";
import { normalizeGitBranchName, validateGitBranchName } from "../git-branch";
import { api } from "../api";
import { ModelEffortSelect } from "./ModelEffortSelect";
import { PillSelect } from "./PillSelect";
import { RuntimeGlyph } from "./brand-icons";
import { isMacPlatform } from "./CommandPalette";

interface NewWorkspaceModalProps {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  defaultDir?: string | null;
  defaultPrNumber?: number;
  threads?: AgentThread[];
  cliProbes: CliProbeEntry[];
  /** When set, creates a managed session directly on the selected remote federation computer. */
  remoteTarget?: { nodeId: string; hostname: string; connected: boolean } | null;
  onCreated: (thread: AgentThread) => void;
}

const PRIMARY_RUNTIMES: Array<{ id: RuntimeId; title: string }> = [
  { id: "claude", title: "Claude Code" },
  { id: "codex", title: "Codex" },
  { id: "antigravity", title: "Antigravity" },
];

/** Generic ACP joins the engine picker only when its CLI is actually probed. */
function engineChoicesFor(cliProbes: CliProbeEntry[]): Array<{ id: RuntimeId; title: string }> {
  return cliProbes.some((p) => p.runtime === "acp" && p.available)
    ? [...PRIMARY_RUNTIMES, { id: "acp" as RuntimeId, title: "ACP Agent" }]
    : PRIMARY_RUNTIMES;
}

export function NewWorkspaceModal({
  open,
  onClose,
  projects,
  defaultDir,
  defaultPrNumber,
  threads = [],
  cliProbes,
  remoteTarget = null,
  onCreated,
}: NewWorkspaceModalProps) {
  const [runtime, setRuntime] = useState<RuntimeId>("claude");
  const [workdir, setWorkdir] = useState("");
  const [name, setName] = useState("");
  const [mode, setMode] = useState<WorkspaceCreateMode>("direct");
  const [branchName, setBranchName] = useState("");
  const [prNumber, setPrNumber] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("ask");
  const [agentName, setAgentName] = useState("");
  const [initialPrompt, setInitialPrompt] = useState("");
  const [maxBudget, setMaxBudget] = useState("");
  const [maxTurns, setMaxTurns] = useState("");
  const [fallbackModel, setFallbackModel] = useState("");
  const [thinkingDisplay, setThinkingDisplay] = useState<"" | "summarized" | "omitted" | "highlights">("");
  const [extraDirs, setExtraDirs] = useState<string[]>([]);
  const [extraDirDraft, setExtraDirDraft] = useState("");
  const [sandboxEnabled, setSandboxEnabled] = useState(false);
  const [context1m, setContext1m] = useState(false);
  const [taskBudgetTokens, setTaskBudgetTokens] = useState("");
  const [allowedToolsDraft, setAllowedToolsDraft] = useState("");
  const [disallowedToolsDraft, setDisallowedToolsDraft] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const mac = useMemo(() => isMacPlatform(), []);

  const initialized = useRef(false);
  useEffect(() => {
    if (!open) initialized.current = false;
    if (!open || initialized.current) return;
    initialized.current = true;
    setError(null);
    setName("");
    setBranchName("");
    setPrNumber(defaultPrNumber ? String(defaultPrNumber) : "");
    setInitialPrompt("");
    setAgentName("");
    setMaxBudget("");
    setMaxTurns("");
    setFallbackModel("");
    setThinkingDisplay("");
    setExtraDirs([]);
    setExtraDirDraft("");
    setSandboxEnabled(false);
    setContext1m(false);
    setTaskBudgetTokens("");
    setAllowedToolsDraft("");
    setDisallowedToolsDraft("");
    setMode(defaultPrNumber ? "pr" : "direct");
    setShowAdvanced(false);
    const firstDir = defaultDir?.trim() || projects[0]?.root_path || "";
    setWorkdir(firstDir);
    const available = engineChoicesFor(cliProbes).find((r) =>
      cliProbes.some((p) => p.runtime === r.id && p.available),
    );
    const pickedRuntime = available?.id ?? "claude";
    setRuntime(pickedRuntime);
    setModel("");
    setEffort("");
    const pickedProbe = cliProbes.find((p) => p.runtime === pickedRuntime);
    setApprovalMode((pickedProbe?.default_mode as ApprovalMode | undefined) ?? "ask");
  }, [open, defaultDir, defaultPrNumber, projects, cliProbes]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !submitting) {
        e.preventDefault();
        formRef.current?.requestSubmit();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, submitting]);

  const project = projects.find(p => pathKey(p.root_path) === pathKey(workdir));
  const number = prNumber.trim().replace(/^#/, "");
  const validNumber = /^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number));
  const projectId = project?.id;
  const lookupKey = open && mode === "pr" && validNumber && projectId ? projectId + ":" + number : "";
  const [preview, setPreview] = useState<{ key: string; pr?: PrSummary }>();
  useEffect(() => {
    if (!lookupKey || !projectId) return;
    let stale = false;
    const timer = setTimeout(() => {
      void api.projectPull(projectId, Number(number)).then(pr => {
        if (!stale) setPreview({ key: lookupKey, pr });
      }).catch(() => { if (!stale) setPreview({ key: lookupKey }); });
    }, 250);
    return () => { stale = true; clearTimeout(timer); };
  }, [lookupKey, number, projectId]);
  const target = lookupKey && preview?.key === lookupKey ? preview.pr : undefined;
  // Same rules the server enforces in createWorktree: invalid custom branch
  // names are flagged inline and block submission instead of surfacing raw
  // git stderr after the request fails.
  const branchIssue =
    mode === "worktree" && branchName.trim() ? validateGitBranchName(branchName) : null;
  const canSubmit =
    !branchIssue && (mode !== "pr" || (validNumber && (!!target || !defaultPrNumber)));

  const engineChoices = engineChoicesFor(cliProbes);
  const activeProbe = cliProbes.find((p) => p.runtime === runtime);
  // Claude (--agent) and Antigravity (agy acp --agent) select a main agent by
  // name; the definitions live in the runtime's own config, so this is a free
  // entry with the known list as suggestions.
  const supportsAgentPick = runtime === "claude" || runtime === "antigravity";

  const handlePickNativeDir = async () => {
    const picker =
      window.confluxDesktop?.pickProjectDirectory ?? window.confluxDesktop?.pickDirectory;
    if (!picker) return;
    const picked = await picker();
    if (picked) setWorkdir(picked);
  };

  const remoteDisconnected = Boolean(remoteTarget && !remoteTarget.connected);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (remoteDisconnected) {
      setError(`${remoteTarget?.hostname ?? "远程电脑"} 已断线，无法新建远程会话`);
      return;
    }
    if (!workdir.trim()) {
      setError(remoteTarget ? "请输入或选择一个远程项目目录" : "请输入或选择一个本地项目目录");
      return;
    }
    if (branchIssue) {
      // The inline hint under the branch input already shows the reason.
      return;
    }
    if (!canSubmit || submitting) {
      setError("检出 PR 模式请输入 PR 编号（例如 42）");
      return;
    }
    if (mode === "pr" && target?.workspaceId) {
      const existing = threads.find(t => t.id === target.workspaceId);
      if (existing) {
        onCreated(existing);
        onClose();
        return;
      }
    }
    setSubmitting(true);
    setError(null);
    try {
      const matchedProject = project;
      const pendingExtraDir = extraDirDraft.trim();
      const allExtraDirs =
        pendingExtraDir && !extraDirs.includes(pendingExtraDir) && extraDirs.length < 16
          ? [...extraDirs, pendingExtraDir]
          : extraDirs;
      const res = await api.createThread({
        project_id: matchedProject?.id ?? null,
        workdir: workdir.trim(),
        ...(remoteTarget ? { remote_node_id: remoteTarget.nodeId } : {}),
        name: name.trim() || undefined,
        runtime,
        model: joinModelEffort(model, effort) || null,
        approval_mode: approvalMode,
        workspace_mode: mode,
        use_worktree: mode === "worktree",
        branch_name:
          mode === "worktree" && branchName.trim() ? normalizeGitBranchName(branchName) : null,
        pr_number: mode === "pr" ? number : null,
        initial_prompt: initialPrompt.trim() || null,
        ...(supportsAgentPick && agentName.trim() ? { agent: agentName.trim() } : {}),
        ...(runtime === "claude" && maxBudget.trim() ? { max_budget_usd: Number(maxBudget.trim()) } : {}),
        ...(runtime === "claude" && maxTurns.trim() ? { max_turns: Number(maxTurns.trim()) } : {}),
        ...(runtime === "claude" && fallbackModel.trim() ? { fallback_model: fallbackModel.trim() } : {}),
        ...(runtime === "claude" && thinkingDisplay ? { thinking_display: thinkingDisplay } : {}),
        ...(allExtraDirs.length > 0 ? { additional_dirs: allExtraDirs } : {}),
        ...(sandboxEnabled ? { sandbox_enabled: true } : {}),
        ...(runtime === "claude"
          ? (() => {
              const splitList = (raw: string) =>
                raw
                  .split(/[,\n]+/)
                  .map((s) => s.trim())
                  .filter(Boolean);
              const allowed = splitList(allowedToolsDraft);
              const disallowed = splitList(disallowedToolsDraft);
              const budgetVal = taskBudgetTokens.trim() ? Number(taskBudgetTokens.trim()) : null;
              const cfg = {
                ...(context1m ? { betas: ["context-1m-2025-08-07"] } : {}),
                ...(allowed.length > 0 ? { allowed_tools: allowed } : {}),
                ...(disallowed.length > 0 ? { disallowed_tools: disallowed } : {}),
                ...(budgetVal && Number.isFinite(budgetVal) ? { task_budget_tokens: Math.floor(budgetVal) } : {}),
              };
              return Object.keys(cfg).length > 0 ? { sdk_config: cfg } : {};
            })()
          : {}),
      });
      onCreated(res.thread);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const hasNativePicker = Boolean(
    !remoteTarget &&
      typeof window !== "undefined" &&
      (window.confluxDesktop?.pickProjectDirectory || window.confluxDesktop?.pickDirectory),
  );

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId="new-workspace-modal"
      ariaLabel={remoteTarget ? `新建远程工作区 · ${remoteTarget.hostname}` : "新建工作区"}
      panelClassName="flex max-h-[88vh] w-full max-w-[540px] flex-col overflow-hidden rounded-[24px] border border-line-strong/80 shadow-overlay"
    >
        <div className="flex items-center justify-between px-5 pt-4 pb-2">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-[15px] font-semibold tracking-tight text-ink">
              {remoteTarget ? "新建远程工作区" : "新建工作区"}
            </h2>
            {remoteTarget && (
              <span
                data-testid="new-workspace-remote-badge"
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium ${
                  remoteTarget.connected
                    ? "bg-info-soft text-info"
                    : "bg-danger-soft text-danger"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    remoteTarget.connected ? "bg-success" : "bg-danger"
                  }`}
                />
                <span>{remoteTarget.hostname} · 远程</span>
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-muted hover:bg-tile-hover hover:text-ink"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>

        <form ref={formRef} onSubmit={(e) => void handleSubmit(e)} className="space-y-4 overflow-y-auto overscroll-contain px-5 pb-5 pt-2">
          {/* Engine Picker */}
          <div>
            <label className="mb-1.5 block text-2xs font-medium text-ink-muted">引擎</label>
            <div className={`grid gap-2 ${engineChoices.length === 4 ? "grid-cols-4" : "grid-cols-3"}`}>
              {engineChoices.map((item) => {
                const probe = cliProbes.find((p) => p.runtime === item.id);
                const selected = runtime === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`engine-card-${item.id}`}
                    onClick={() => {
                      setRuntime(item.id);
                      setModel("");
                      setEffort("");
                      setApprovalMode((probe?.default_mode as ApprovalMode | undefined) ?? "ask");
                    }}
                    className={`flex flex-col items-center justify-center gap-1 rounded-2xl border py-2.5 text-xs transition-[background-color,border-color,color,box-shadow] duration-150 ${
                      selected
                        ? "border-line-strong bg-tile-active font-semibold text-ink shadow-card"
                        : "border-transparent bg-elev/80 text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <RuntimeGlyph runtime={item.id} size={13} />
                      <span>{item.title}</span>
                    </span>
                    <span className="font-mono text-2xs text-ink-faint">
                      {probe?.available ? probe.version || "已就绪" : "未检测到"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Local Directory Picker */}
          <div>
            <label className="mb-1.5 block text-2xs font-medium text-ink-muted">
              {remoteTarget ? "远程项目目录" : "本地项目目录"}
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                required
                data-testid="new-workspace-dir-input"
                value={workdir}
                onChange={(e) => setWorkdir(e.target.value)}
                placeholder="例如 C:\Projects\my-app 或 /Users/you/dev/repo"
                className="h-8 flex-1 rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink focus:border-ink"
              />
              {hasNativePicker && (
                <button
                  type="button"
                  onClick={() => void handlePickNativeDir()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-elev px-2.5 text-xs text-ink hover:bg-tile-hover"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>选择目录</span>
                </button>
              )}
            </div>
            {projects.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {projects.slice(0, 6).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setWorkdir(p.root_path)}
                    className={`rounded border px-2 py-0.5 font-mono text-2xs transition-colors ${
                      workdir === p.root_path
                        ? "border-line-strong bg-tile-active text-ink"
                        : "border-line bg-paper text-ink-faint hover:text-ink"
                    }`}
                  >
                    {p.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 3-Mode Workspace Selector */}
          <div>
            <label className="mb-1.5 block text-2xs font-medium text-ink-muted">
              隔离与 PR 模式
            </label>
            <div className="grid grid-cols-3 gap-1 rounded-lg border border-line bg-rail p-1">
              {(
                [
                  { id: "direct", label: "直连目录", icon: null },
                  { id: "worktree", label: "Worktree 新分支", icon: GitBranch },
                  { id: "pr", label: "检出 PR #", icon: GitPullRequest },
                ] as const
              ).map((opt) => {
                const active = mode === opt.id;
                const Icon = opt.icon;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`ws-mode-${opt.id}`}
                    onClick={() => setMode(opt.id)}
                    className={`inline-flex h-7 items-center justify-center gap-1 rounded-md text-xs transition-colors ${
                      active
                        ? "bg-elev font-semibold text-ink shadow-card"
                        : "text-ink-faint hover:text-ink"
                    }`}
                  >
                    {Icon && <Icon className="h-3 w-3" />}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>

            {mode === "worktree" && (
              <>
                <input
                  type="text"
                  data-testid="new-workspace-branch-input"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="新分支名（留空自动生成，如 feat/login）"
                  aria-invalid={branchIssue ? true : undefined}
                  aria-describedby={branchIssue ? "new-workspace-branch-error" : undefined}
                  className={`mt-2 h-8 w-full rounded-md border bg-elev px-2.5 font-mono text-xs text-ink focus:border-ink ${
                    branchIssue ? "border-danger/50" : "border-line-strong"
                  }`}
                />
                {branchIssue && (
                  <div
                    id="new-workspace-branch-error"
                    role="alert"
                    data-testid="new-workspace-branch-error"
                    className="mt-1 text-2xs text-danger"
                  >
                    {branchIssue}
                  </div>
                )}
              </>
            )}

            {mode === "pr" && (
              <input
                type="text"
                data-testid="new-workspace-pr-input"
                value={prNumber}
                onChange={(e) => setPrNumber(e.target.value)}
                placeholder="输入已有 PR 编号（如 42），通过 gh 检出到独立 Worktree"
                className="mt-2 h-8 w-full rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink focus:border-ink"
              />
            )}
          </div>

          {mode === "pr" && prNumber.trim() && (
            <div role="status" className="break-all text-xs text-ink-muted">
              {!validNumber ? "请输入有效的 PR 编号" : target
                ? target.url.split("/").slice(3, 5).join("/") + " · #" + target.number + " · " + target.headRefName + " → " + target.baseRefName
                : lookupKey && preview?.key !== lookupKey ? "正在核对 PR…"
                  : lookupKey ? "无法找到该 PR，请检查仓库和编号" : defaultPrNumber ? "请选择可查询 PR 的项目目录" : ""}
            </div>
          )}

          {/* Progressive Disclosure: Advanced Options */}
          <div className="rounded-2xl border border-line/70 bg-elev/50">
            <button
              type="button"
              data-testid="new-workspace-advanced-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-2xs font-medium text-ink-muted transition-colors hover:text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <ChevronRight
                  className={`h-3.5 w-3.5 transition-transform duration-150 ${
                    showAdvanced ? "rotate-90" : ""
                  }`}
                />
                <span>高级选项</span>
              </span>
              <span className="truncate text-2xs text-ink-faint">
                {[
                  name.trim() || "自动命名",
                  model || activeProbe?.default_model || activeProbe?.models[0] || "默认模型",
                  effort ? (effort === "xhigh" ? "XHigh" : effort.charAt(0).toUpperCase() + effort.slice(1)) : null,
                  activeProbe?.modes?.find((m) => m.id === approvalMode)?.name ?? (approvalMode === "auto" ? "Auto" : "Ask"),
                  supportsAgentPick && agentName.trim() ? `Agent ${agentName.trim()}` : null,
                  initialPrompt.trim() ? "含首条指令" : null,
                  maxBudget.trim() ? `预算 $${maxBudget.trim()}` : null,
                  maxTurns.trim() ? `${maxTurns.trim()} 轮` : null,
                  context1m && runtime === "claude" ? "1M 上下文" : null,
                  sandboxEnabled ? "沙箱" : null,
                  extraDirs.length > 0 ? `+${extraDirs.length} 目录` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </button>

            <div className="cfx-acc-group" data-open={showAdvanced ? "true" : "false"}>
              <div className="cfx-acc-inner">
                <div className="space-y-3 border-t border-line/60 px-3.5 pb-3.5 pt-3">
                  <div>
                    <label className="mb-1 block text-2xs font-medium text-ink-muted">
                      名称（可选）
                    </label>
                    <input
                      type="text"
                      data-testid="new-agent-name-input"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="留空按引擎与目录命名"
                      className="h-8 w-full rounded-xl border border-line-strong/80 bg-surface px-3 text-xs text-ink focus:border-ink focus:outline-none"
                    />
                  </div>
                  {supportsAgentPick && (
                    <div>
                      <label className="mb-1 block text-2xs font-medium text-ink-muted">
                        主 Agent（可选）
                      </label>
                      <input
                        type="text"
                        data-testid="new-workspace-agent-input"
                        value={agentName}
                        onChange={(e) => setAgentName(e.target.value)}
                        placeholder={
                          runtime === "claude"
                            ? "如 code-reviewer（.claude/agents 中定义，留空为默认）"
                            : "Antigravity Agent 名称（留空为默认）"
                        }
                        className="h-8 w-full rounded-xl border border-line-strong/80 bg-surface px-3 font-mono text-xs text-ink focus:border-ink focus:outline-none"
                      />
                    </div>
                  )}
                  <div>
                    <label className="mb-1.5 block text-2xs font-medium text-ink-muted">
                      模型、思考强度与权限
                    </label>
                    {(() => {
                      const opts = activeProbe?.model_options ?? [];
                      const optById = new Map(opts.map((o) => [o.id, o]));
                      const probeModels = activeProbe?.models ?? [];
                      const effModelId = model || activeProbe?.default_model || probeModels[0] || "";
                      const effOpt = effModelId ? optById.get(effModelId) : undefined;
                      const effortLevels = effOpt?.efforts ?? [];
                      const defaultEffort = effOpt?.default_effort ?? activeProbe?.default_effort ?? null;
                      const displayedEffort =
                        effort ||
                        (defaultEffort && effortLevels.includes(defaultEffort)
                          ? defaultEffort
                          : (effortLevels[0] ?? ""));
                      const runtimeModes =
                        activeProbe?.modes && activeProbe.modes.length > 0
                          ? activeProbe.modes
                          : [
                              { id: "ask", name: "Ask" },
                              { id: "auto", name: "Auto" },
                            ];
                      const currentMode = runtimeModes.some((m) => m.id === approvalMode)
                        ? approvalMode
                        : (activeProbe?.default_mode ?? runtimeModes[0]?.id ?? "ask");
                      return (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {probeModels.length > 0 && (
                            <ModelEffortSelect
                              testId="new-workspace-model-select"
                              ariaLabel="选择模型与思考强度"
                              placement="bottom"
                              icon={<Cpu className="h-3.5 w-3.5" />}
                              options={probeModels.map((m) => {
                                const opt = optById.get(m);
                                return {
                                  value: m,
                                  label: opt?.name ?? m,
                                  efforts: opt?.efforts,
                                  defaultEffort: opt?.default_effort ?? activeProbe?.default_effort ?? null,
                                };
                              })}
                              modelValue={effModelId}
                              effortValue={displayedEffort}
                              onChange={(nextBase, nextEffort) => {
                                setModel(nextBase);
                                setEffort(nextEffort);
                              }}
                            />
                          )}
                          <PillSelect
                            ariaLabel="执行权限模式"
                            placement="bottom"
                            icon={<Shield className="h-3.5 w-3.5" />}
                            options={runtimeModes.map((m) => ({
                              value: m.id,
                              label: m.name,
                              description: m.description,
                            }))}
                            value={currentMode}
                            onChange={(nextMode) => setApprovalMode(nextMode as ApprovalMode)}
                          />
                        </div>
                      );
                    })()}
                  </div>

                  <div>
                    <label className="mb-1 block text-2xs font-medium text-ink-muted">
                      首条指令（可选）
                    </label>
                    <textarea
                      rows={2}
                      data-testid="new-workspace-initial-prompt"
                      value={initialPrompt}
                      onChange={(e) => setInitialPrompt(e.target.value)}
                      placeholder="创建后立即发送给该 Agent 的任务…"
                      className="w-full resize-none rounded-xl border border-line-strong/80 bg-surface px-3 py-2 text-xs text-ink focus:border-ink focus:outline-none"
                    />
                  </div>

                  {/* Session guardrails: budget / turns / fallback / thinking display (Claude) */}
                  {runtime === "claude" && (
                  <div>
                    <label className="mb-1 flex items-center gap-1 text-2xs font-medium text-ink-muted">
                      <Wallet className="h-3 w-3" />
                      会话护栏（可选）
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        data-testid="new-workspace-budget-input"
                        value={maxBudget}
                        onChange={(e) => setMaxBudget(e.target.value)}
                        placeholder="预算上限 USD"
                        className="h-8 w-28 rounded-xl border border-line-strong/80 bg-surface px-2.5 text-xs tabular-nums text-ink focus:border-ink focus:outline-none"
                      />
                      <input
                        type="number"
                        min="1"
                        step="1"
                        data-testid="new-workspace-max-turns-input"
                        value={maxTurns}
                        onChange={(e) => setMaxTurns(e.target.value)}
                        placeholder="最大轮数"
                        className="h-8 w-24 rounded-xl border border-line-strong/80 bg-surface px-2.5 text-xs tabular-nums text-ink focus:border-ink focus:outline-none"
                      />
                      <input
                        type="text"
                        data-testid="new-workspace-fallback-model-input"
                        value={fallbackModel}
                        onChange={(e) => setFallbackModel(e.target.value)}
                        placeholder="回退模型（可选）"
                        maxLength={128}
                        className="h-8 w-40 rounded-xl border border-line-strong/80 bg-surface px-2.5 font-mono text-xs text-ink focus:border-ink focus:outline-none"
                      />
                      <PillSelect
                        testId="new-workspace-thinking-display-select"
                        ariaLabel="思考显示"
                        placement="bottom"
                        options={[
                          { value: "", label: "思考显示：默认" },
                          { value: "summarized", label: "思考显示：摘要" },
                          { value: "omitted", label: "思考显示：隐藏" },
                        ]}
                        value={thinkingDisplay}
                        onChange={(next) =>
                          setThinkingDisplay(next as "" | "summarized" | "omitted" | "highlights")
                        }
                      />
                      <button
                        type="button"
                        data-testid="new-workspace-1m-toggle"
                        aria-pressed={context1m}
                        title="启用 Claude 1M 超长上下文 Beta（context-1m-2025-08-07）"
                        onClick={() => setContext1m((v) => !v)}
                        className={`inline-flex h-8 items-center gap-1 rounded-xl border px-2.5 font-mono text-xs font-medium transition-colors ${
                          context1m
                            ? "border-accent bg-accent/15 text-accent"
                            : "border-line-strong/80 bg-surface text-ink-muted hover:text-ink"
                        }`}
                      >
                        1M 上下文
                      </button>
                      <input
                        type="number"
                        min="1000"
                        step="1000"
                        data-testid="new-workspace-task-budget-input"
                        value={taskBudgetTokens}
                        onChange={(e) => setTaskBudgetTokens(e.target.value)}
                        placeholder="任务 Token 预算"
                        className="h-8 w-32 rounded-xl border border-line-strong/80 bg-surface px-2.5 text-xs tabular-nums text-ink focus:border-ink focus:outline-none"
                      />
                    </div>
                    <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      <input
                        type="text"
                        data-testid="new-workspace-allowed-tools-input"
                        value={allowedToolsDraft}
                        onChange={(e) => setAllowedToolsDraft(e.target.value)}
                        placeholder="工具白名单（逗号分隔，如 Read,Grep）"
                        className="h-8 rounded-xl border border-line-strong/80 bg-surface px-2.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                      />
                      <input
                        type="text"
                        data-testid="new-workspace-disallowed-tools-input"
                        value={disallowedToolsDraft}
                        onChange={(e) => setDisallowedToolsDraft(e.target.value)}
                        placeholder="工具黑名单（逗号分隔，如 Bash,Write）"
                        className="h-8 rounded-xl border border-line-strong/80 bg-surface px-2.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                      />
                    </div>
                  </div>
                  )}

                  {/* Multi-directory workspace & runtime sandbox */}
                  <div>
                    <label className="mb-1 flex items-center gap-1 text-2xs font-medium text-ink-muted">
                      <FolderOpen className="h-3 w-3" />
                      附加目录与沙箱（可选）
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="text"
                        data-testid="new-workspace-extra-dir-input"
                        value={extraDirDraft}
                        onChange={(e) => setExtraDirDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && extraDirDraft.trim()) {
                            e.preventDefault();
                            const dir = extraDirDraft.trim();
                            if (!extraDirs.includes(dir) && extraDirs.length < 16) {
                              setExtraDirs([...extraDirs, dir]);
                            }
                            setExtraDirDraft("");
                          }
                        }}
                        placeholder="附加工作目录绝对路径，回车添加"
                        className="h-8 min-w-48 flex-1 rounded-xl border border-line-strong/80 bg-surface px-2.5 font-mono text-xs text-ink focus:border-ink focus:outline-none"
                      />
                      <button
                        type="button"
                        data-testid="new-workspace-sandbox-toggle"
                        aria-pressed={sandboxEnabled}
                        title="启用运行时沙箱：文件与网络访问隔离（Claude sandbox / Codex workspace-write / ACP --sandbox）"
                        onClick={() => setSandboxEnabled((v) => !v)}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition-colors ${
                          sandboxEnabled
                            ? "border-success/50 bg-success-soft/60 text-success"
                            : "border-line-strong/80 bg-surface text-ink-muted hover:text-ink"
                        }`}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {sandboxEnabled ? "沙箱已开启" : "沙箱"}
                      </button>
                    </div>
                    {extraDirs.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1" data-testid="new-workspace-extra-dir-chips">
                        {extraDirs.map((dir) => (
                          <button
                            key={dir}
                            type="button"
                            title="点击移除该目录"
                            onClick={() => setExtraDirs(extraDirs.filter((d) => d !== dir))}
                            className="inline-flex items-center gap-1 rounded border border-line bg-paper px-1.5 py-0.5 font-mono text-2xs text-ink-faint transition-colors hover:text-danger"
                          >
                            <span className="max-w-56 truncate">{dir}</span>
                            <span aria-hidden="true">×</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <p className="mt-1 text-2xs text-ink-faint">
                      {runtime === "codex"
                        ? "附加目录会作为 Codex 沙箱的可写根传入；开启沙箱后以 workspace-write 隔离模式运行。"
                        : "目录必须已存在且会在创建时校验；最多 16 个。"}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {remoteDisconnected && (
            <div
              data-testid="new-workspace-remote-disconnected"
              className="rounded-xl bg-danger-soft px-3.5 py-2 text-xs text-danger"
            >
              {remoteTarget?.hostname} 已断线，恢复连接后即可在其上新建远程会话。
            </div>
          )}

          {error && (
            <div className="rounded-xl bg-danger-soft px-3.5 py-2 text-xs text-danger">{error}</div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              data-testid="new-workspace-cancel-btn"
              onClick={onClose}
              className="h-8 rounded-full px-3.5 text-xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting || !canSubmit || remoteDisconnected}
              data-testid="new-agent-submit-btn"
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-accent px-4 text-xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
            >
              <span>{submitting ? "创建中…" : target?.workspaceId ? "打开工作区" : "创建并进入"}</span>
              <span className="font-mono text-2xs opacity-80">{mac ? "⌘↵" : "Ctrl+↵"}</span>
            </button>
          </div>
        </form>
    </ModalShell>
  );
}
