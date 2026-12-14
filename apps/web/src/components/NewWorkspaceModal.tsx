import { useEffect, useMemo, useRef, useState } from "react";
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
import { Brain, ChevronRight, FolderOpen, GitBranch, GitPullRequest, Shield, X } from "lucide-react";
import { pathKey } from "../picker-utils";
import { api } from "../api";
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
  onCreated: (thread: AgentThread) => void;
}

const PRIMARY_RUNTIMES: Array<{ id: RuntimeId; title: string }> = [
  { id: "claude", title: "Claude Code" },
  { id: "codex", title: "Codex" },
  { id: "antigravity", title: "Antigravity" },
];

export function NewWorkspaceModal({
  open,
  onClose,
  projects,
  defaultDir,
  defaultPrNumber,
  threads = [],
  cliProbes,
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
  const [initialPrompt, setInitialPrompt] = useState("");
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
    setMode(defaultPrNumber ? "pr" : "direct");
    setShowAdvanced(false);
    const firstDir = defaultDir?.trim() || projects[0]?.root_path || "";
    setWorkdir(firstDir);
    const available = PRIMARY_RUNTIMES.find((r) =>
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
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !submitting) {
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
  const canSubmit = mode !== "pr" || (validNumber && (!!target || !defaultPrNumber));

  if (!open) return null;

  const activeProbe = cliProbes.find((p) => p.runtime === runtime);

  const handlePickNativeDir = async () => {
    const picker =
      window.confluxDesktop?.pickProjectDirectory ?? window.confluxDesktop?.pickDirectory;
    if (!picker) return;
    const picked = await picker();
    if (picked) setWorkdir(picked);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workdir.trim()) {
      setError("请输入或选择一个本地项目目录");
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
      const res = await api.createThread({
        project_id: matchedProject?.id ?? null,
        workdir: workdir.trim(),
        name: name.trim() || undefined,
        runtime,
        model: joinModelEffort(model, effort) || null,
        approval_mode: approvalMode,
        workspace_mode: mode,
        use_worktree: mode === "worktree",
        branch_name: mode === "worktree" && branchName.trim() ? branchName.trim() : null,
        pr_number: mode === "pr" ? number : null,
        initial_prompt: initialPrompt.trim() || null,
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
    typeof window !== "undefined" &&
      (window.confluxDesktop?.pickProjectDirectory || window.confluxDesktop?.pickDirectory),
  );

  return (
    <div
      data-testid="new-workspace-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="cfx-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="新建工作区"
        className="cfx-glass-overlay flex max-h-[88vh] w-full max-w-[540px] flex-col overflow-hidden rounded-xl"
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold text-ink">新建工作区</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="rounded-md p-1 text-ink-muted hover:bg-tile-hover hover:text-ink"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>

        <form ref={formRef} onSubmit={(e) => void handleSubmit(e)} className="space-y-4 overflow-y-auto overscroll-contain p-4">
          {/* Engine Picker */}
          <div>
            <label className="mb-1.5 block text-2xs font-medium text-ink-muted">引擎</label>
            <div className="grid grid-cols-3 gap-1.5">
              {PRIMARY_RUNTIMES.map((item) => {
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
                    className={`flex flex-col items-center justify-center gap-0.5 rounded-lg border py-2 text-xs transition-colors ${
                      selected
                        ? "border-line-strong bg-tile-active font-semibold text-ink"
                        : "border-line bg-elev text-ink-muted hover:border-line-strong hover:text-ink"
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
            <label className="mb-1.5 block text-2xs font-medium text-ink-muted">本地项目目录</label>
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
              <input
                type="text"
                data-testid="new-workspace-branch-input"
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="新分支名（留空自动生成，如 feat/login）"
                className="mt-2 h-8 w-full rounded-md border border-line-strong bg-elev px-2.5 font-mono text-xs text-ink focus:border-ink"
              />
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
          <div className="rounded-lg border border-line bg-paper/60">
            <button
              type="button"
              data-testid="new-workspace-advanced-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-2xs font-medium text-ink-muted transition-colors hover:text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <ChevronRight
                  className={`h-3.5 w-3.5 transition-transform duration-150 ${
                    showAdvanced ? "rotate-90" : ""
                  }`}
                />
                <span>高级选项</span>
              </span>
              <span className="truncate font-mono text-2xs text-ink-faint">
                {[
                  name.trim() || "自动命名",
                  model || activeProbe?.default_model || activeProbe?.models[0] || "默认模型",
                  effort ? (effort === "xhigh" ? "XHigh" : effort.charAt(0).toUpperCase() + effort.slice(1)) : null,
                  activeProbe?.modes?.find((m) => m.id === approvalMode)?.name ?? (approvalMode === "auto" ? "Auto" : "Ask"),
                  initialPrompt.trim() ? "含首条指令" : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </button>

            <div className="cfx-acc-group" data-open={showAdvanced ? "true" : "false"}>
              <div className="cfx-acc-inner">
                <div className="space-y-3 border-t border-line px-3 pb-3 pt-2.5">
                  <div className="grid grid-cols-2 gap-2.5">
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
                        className="h-8 w-full rounded-md border border-line-strong bg-elev px-2.5 text-xs text-ink focus:border-ink"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-2xs font-medium text-ink-muted">
                        模型 / 思考强度 / 权限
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
                        return (
                          <div className="flex flex-wrap gap-1.5">
                            <select
                              value={effModelId}
                              onChange={(e) => {
                                const nextBase = e.target.value;
                                setModel(nextBase);
                                const nextOpt = nextBase ? optById.get(nextBase) : undefined;
                                if (effort && nextOpt?.efforts && !nextOpt.efforts.includes(effort)) {
                                  setEffort("");
                                }
                              }}
                              className="h-8 min-w-0 flex-1 rounded-md border border-line-strong bg-elev px-2 text-xs text-ink"
                            >
                              {probeModels.length === 0 && <option value="">默认模型</option>}
                              {probeModels.map((m) => (
                                <option key={m} value={m}>
                                  {optById.get(m)?.name ?? m}
                                </option>
                              ))}
                            </select>
                            {effortLevels.length > 0 && (
                              <label
                                title="思考强度"
                                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2 text-ink-muted"
                              >
                                <Brain className="h-3.5 w-3.5 shrink-0 opacity-70" />
                                <select
                                  data-testid="new-workspace-effort-select"
                                  aria-label="思考强度"
                                  value={displayedEffort}
                                  onChange={(e) => setEffort(e.target.value)}
                                  className="cursor-pointer bg-transparent text-xs text-ink focus:outline-none"
                                >
                                  {effortLevels.map((lvl) => (
                                    <option key={lvl} value={lvl}>
                                      {lvl === "xhigh" ? "XHigh" : lvl.charAt(0).toUpperCase() + lvl.slice(1)}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                            {(() => {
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
                                <label
                                  title="执行权限模式"
                                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2 text-ink-muted"
                                >
                                  <Shield className="h-3.5 w-3.5 shrink-0 opacity-70" />
                                  <select
                                    aria-label="执行权限模式"
                                    value={currentMode}
                                    onChange={(e) => setApprovalMode(e.target.value as ApprovalMode)}
                                    className="cursor-pointer bg-transparent text-xs text-ink focus:outline-none"
                                  >
                                    {runtimeModes.map((m) => (
                                      <option key={m.id} value={m.id}>
                                        {m.name}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              );
                            })()}
                          </div>
                        );
                      })()}
                    </div>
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
                      className="w-full resize-none rounded-md border border-line-strong bg-elev px-2.5 py-1.5 text-xs text-ink focus:border-ink"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>

          {error && (
            <div className="rounded-md bg-danger-soft px-3 py-2 text-xs text-danger">{error}</div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
            <button
              type="button"
              data-testid="new-workspace-cancel-btn"
              onClick={onClose}
              className="h-7 rounded-md px-3 text-xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting || !canSubmit}
              data-testid="new-agent-submit-btn"
              className="inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3.5 text-xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
            >
              <span>{submitting ? "创建中…" : target?.workspaceId ? "打开工作区" : "创建并进入"}</span>
              <span className="font-mono text-2xs opacity-80">{mac ? "⌘↵" : "Ctrl+↵"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
