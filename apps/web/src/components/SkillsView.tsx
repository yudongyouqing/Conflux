import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  SkillAgent,
  SkillDeployment,
  SkillInventoryEntry,
  SkillScope,
} from "@conflux/shared";
import {
  ArrowLeft,
  Check,
  Copy,
  Edit3,
  Eye,
  Folder,
  Globe,
  Power,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api } from "../api";
import { useSkillsInventory } from "../hooks";
import { MarkdownText } from "./MarkdownText";

const AGENT_META: Record<SkillAgent, { label: string; short: string; tone: string }> = {
  shared: {
    label: "通用 (.agents)",
    short: ".agents",
    tone: "border-line-strong bg-elev text-ink",
  },
  claude: {
    label: "Claude Code",
    short: "Claude",
    tone: "border-warning/35 bg-warning-soft text-warning",
  },
  codex: {
    label: "Codex",
    short: "Codex",
    tone: "border-success/35 bg-success-soft text-success",
  },
  antigravity: {
    label: "Antigravity",
    short: "AGY",
    tone: "border-info/35 bg-info-soft text-info",
  },
};

const ALL_AGENTS: SkillAgent[] = ["shared", "claude", "codex", "antigravity"];

function syncStateBadge(dep: SkillDeployment): { label: string; cls: string } {
  if (dep.sync_state === "canonical") {
    return { label: "基准源", cls: "bg-elev text-ink-muted" };
  }
  if (dep.sync_state === "synced") {
    return { label: "已同步", cls: "bg-success-soft text-success" };
  }
  return { label: "已本地定制", cls: "bg-warning-soft text-warning" };
}

interface SkillsViewProps {
  onBackToWorkspace?: () => void;
}

export function SkillsView({ onBackToWorkspace }: SkillsViewProps = {}) {
  const qc = useQueryClient();
  const inventoryQuery = useSkillsInventory(true);
  const skills = useMemo(() => inventoryQuery.data?.skills ?? [], [inventoryQuery.data]);
  const projects = useMemo(() => inventoryQuery.data?.projects ?? [], [inventoryQuery.data]);

  const [agentFilter, setAgentFilter] = useState<SkillAgent | "all">("all");
  const [scopeFilter, setScopeFilter] = useState<SkillScope | "all">("all");
  const [projectFilter, setProjectFilter] = useState<number | "all">("all");
  const [search, setSearch] = useState("");
  const [selectedSkillName, setSelectedSkillName] = useState<string | null>(null);
  const [activeDeploymentId, setActiveDeploymentId] = useState<string | null>(null);

  // SKILL.md viewer / editor state
  const [contentLoading, setContentLoading] = useState(false);
  const [contentText, setContentText] = useState("");
  const [draftText, setDraftText] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  // Deploy copy controls
  const [deployAgent, setDeployAgent] = useState<SkillAgent>("claude");
  const [deployScope, setDeployScope] = useState<SkillScope>("project");
  const [deployProjectId, setDeployProjectId] = useState<number | "">("");
  const [deployOverwrite, setDeployOverwrite] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDeleteDir, setConfirmDeleteDir] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (projects.length > 0 && deployProjectId === "") {
      setDeployProjectId(projects[0].id);
    }
  }, [projects, deployProjectId]);

  const filteredSkills = useMemo<SkillInventoryEntry[]>(() => {
    const needle = search.trim().toLowerCase();
    return skills.filter((entry) => {
      if (agentFilter !== "all" && !entry.agents.includes(agentFilter)) return false;
      if (scopeFilter !== "all" && !entry.scopes.includes(scopeFilter)) return false;
      if (
        scopeFilter === "project" &&
        projectFilter !== "all" &&
        !entry.deployments.some((d) => d.scope === "project" && d.project_id === projectFilter)
      ) {
        return false;
      }
      if (!needle) return true;
      const hay = [
        entry.skill_name,
        entry.description,
        ...entry.deployments.map((d) => `${d.project_name ?? "global"} ${d.agent} ${d.dir_name}`),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [skills, agentFilter, scopeFilter, projectFilter, search]);

  const selectedSkill = useMemo<SkillInventoryEntry | null>(() => {
    if (filteredSkills.length === 0) return null;
    if (selectedSkillName) {
      const found = filteredSkills.find((s) => s.skill_name === selectedSkillName);
      if (found) return found;
    }
    return filteredSkills[0];
  }, [filteredSkills, selectedSkillName]);

  const activeDeployment = useMemo<SkillDeployment | null>(() => {
    if (!selectedSkill || selectedSkill.deployments.length === 0) return null;
    if (activeDeploymentId) {
      const found = selectedSkill.deployments.find((d) => d.id === activeDeploymentId);
      if (found) return found;
    }
    return selectedSkill.deployments[0];
  }, [selectedSkill, activeDeploymentId]);

  // Load SKILL.md content whenever the focused deployment changes.
  useEffect(() => {
    if (!activeDeployment) {
      setContentText("");
      setDraftText("");
      setEditing(false);
      return;
    }
    let cancelled = false;
    setContentLoading(true);
    setEditing(false);
    void api
      .getSkillContent(activeDeployment.skill_file)
      .then((res) => {
        if (cancelled) return;
        setContentText(res.content);
        setDraftText(res.content);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setContentLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeDeployment]);

  const refreshInventory = async () => {
    await qc.invalidateQueries({ queryKey: ["skills-inventory"] });
  };

  const handleToggle = async (dep: SkillDeployment) => {
    setBusyAction(`toggle:${dep.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.toggleSkill({
        skill_dir: dep.skill_dir,
        agent: dep.agent,
        enabled: !dep.enabled,
      });
      await refreshInventory();
      setNotice(`${dep.skill_name} 已${dep.enabled ? "禁用" : "启用"}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeployCopy = async () => {
    if (!activeDeployment) return;
    if (deployScope === "project" && deployProjectId === "") {
      setError("请先选择一个目标项目");
      return;
    }
    setBusyAction("deploy");
    setError(null);
    setNotice(null);
    try {
      const res = await api.deploySkill({
        source_dir: activeDeployment.skill_dir,
        target_agent: deployAgent,
        target_scope: deployScope,
        project_id: deployScope === "project" ? Number(deployProjectId) : null,
        overwrite: deployOverwrite,
      });
      await refreshInventory();
      setNotice(`已复制部署到 ${res.target_dir}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveContent = async () => {
    if (!activeDeployment) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.saveSkillContent(activeDeployment.skill_file, draftText);
      setContentText(res.content);
      setEditing(false);
      await refreshInventory();
      setNotice(`已保存 SKILL.md（hash: ${res.content_hash}）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteDeployment = async (dep: SkillDeployment) => {
    setBusyAction(`delete:${dep.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.deleteSkillDeployment(dep.skill_dir);
      setConfirmDeleteDir(null);
      await refreshInventory();
      setNotice(`已删除部署副本：${dep.skill_dir}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      data-testid="skills-view"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface text-ink md:flex-row"
    >
      {/* Contextual Left Sidebar: directly replaces WorkspaceSidebar next to ActivityRail */}
      <aside className="cfx-sidebar-swap flex max-h-[44vh] w-full shrink-0 flex-col border-b border-line bg-paper md:max-h-none md:w-72 md:border-b-0 md:border-r lg:w-80">
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
          <div className="flex min-w-0 items-center gap-2">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
            <span className="truncate text-xs font-semibold text-ink-muted">Skills 管理</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {onBackToWorkspace && (
              <button
                type="button"
                data-testid="skills-back-workspace-btn"
                onClick={onBackToWorkspace}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs font-medium text-ink-faint hover:bg-tile-hover hover:text-ink transition-colors"
              >
                <ArrowLeft className="h-3 w-3" />
                <span>工作区</span>
              </button>
            )}
            <button
              type="button"
              data-testid="skills-refresh-btn"
              onClick={() => void refreshInventory()}
              title="重新扫描本机 Skills"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-faint hover:bg-tile-hover hover:text-ink"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${inventoryQuery.isFetching ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Search Input */}
        <div className="border-b border-line px-3 py-2">
          <div className="flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 focus-within:border-line-strong focus-within:ring-1 focus-within:ring-ink/25">
            <Search className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
            <input
              type="text"
              data-testid="skills-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索 Skill 名称、说明或项目…"
              className="min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
            />
          </div>
        </div>

        {/* Classification Axis 1: Agent */}
        <div className="space-y-2 border-b border-line px-3 py-2.5">
          <div className="text-2xs font-semibold text-ink-faint">按 Agent 分类</div>
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              data-testid="skills-filter-agent-all"
              onClick={() => setAgentFilter("all")}
              className={`rounded-md border px-2 py-0.5 text-2xs transition-colors ${
                agentFilter === "all"
                  ? "border-line-strong bg-tile-active font-semibold text-ink"
                  : "border-transparent bg-elev text-ink-muted hover:text-ink"
              }`}
            >
              全部
            </button>
            {ALL_AGENTS.map((a) => (
              <button
                key={a}
                type="button"
                data-testid={`skills-filter-agent-${a}`}
                onClick={() => setAgentFilter(a)}
                className={`rounded-md border px-2 py-0.5 text-2xs transition-colors ${
                  agentFilter === a
                    ? "border-line-strong bg-tile-active font-semibold text-ink"
                    : "border-transparent bg-elev text-ink-muted hover:text-ink"
                }`}
              >
                {AGENT_META[a].short}
              </button>
            ))}
          </div>

          {/* Classification Axis 2: Global vs Project Scope */}
          <div className="pt-1 text-2xs font-semibold text-ink-faint">按作用域分类</div>
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: "全部" },
                { id: "global", label: "全局" },
                { id: "project", label: "项目局部" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`skills-filter-scope-${item.id}`}
                onClick={() => {
                  setScopeFilter(item.id);
                  if (item.id !== "project") setProjectFilter("all");
                }}
                className={`rounded-md border px-2 py-0.5 text-2xs transition-colors ${
                  scopeFilter === item.id
                    ? "border-line-strong bg-tile-active font-semibold text-ink"
                    : "border-transparent bg-elev text-ink-muted hover:text-ink"
                }`}
              >
                {item.label}
              </button>
            ))}
            {scopeFilter === "project" && projects.length > 0 && (
              <select
                data-testid="skills-filter-project-select"
                value={projectFilter === "all" ? "all" : String(projectFilter)}
                onChange={(e) =>
                  setProjectFilter(e.target.value === "all" ? "all" : Number(e.target.value))
                }
                className="ml-auto rounded border border-line bg-surface px-1.5 py-0.5 text-2xs text-ink"
              >
                <option value="all">全部项目</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* Scrollable Skill List */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 space-y-1">
          {inventoryQuery.isLoading ? (
            <div className="py-10 text-center text-xs text-ink-faint">正在扫描本机 Skills…</div>
          ) : filteredSkills.length === 0 ? (
            <div className="py-10 text-center text-xs text-ink-faint">
              当前筛选条件下没有找到 Skill
            </div>
          ) : (
            filteredSkills.map((entry) => {
              const active = selectedSkill?.skill_name === entry.skill_name;
              const projCount = new Set(
                entry.deployments
                  .filter((d) => d.scope === "project" && d.project_id !== null)
                  .map((d) => d.project_id),
              ).size;
              return (
                <button
                  key={entry.skill_name}
                  type="button"
                  data-testid={`skill-row-${entry.skill_name}`}
                  onClick={() => {
                    setSelectedSkillName(entry.skill_name);
                    setActiveDeploymentId(entry.deployments[0]?.id ?? null);
                    setConfirmDeleteDir(null);
                  }}
                  className={`flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                    active
                      ? "border-line-strong bg-tile-active text-ink"
                      : "border-transparent bg-transparent text-ink-muted hover:bg-tile-hover hover:text-ink"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs font-semibold text-ink">
                      {entry.skill_name}
                    </span>
                    {entry.disabled_count > 0 && (
                      <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.2 text-2xs text-warning">
                        含禁用
                      </span>
                    )}
                  </div>
                  {entry.description && (
                    <p className="line-clamp-2 text-2xs text-ink-faint">{entry.description}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {entry.agents.map((a) => (
                      <span
                        key={a}
                        className={`rounded border px-1.5 py-0.2 font-mono text-2xs ${AGENT_META[a].tone}`}
                      >
                        {AGENT_META[a].short}
                      </span>
                    ))}
                    {entry.scopes.includes("global") && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                        <Globe className="h-2.5 w-2.5" />
                        全局
                      </span>
                    )}
                    {projCount > 0 && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-elev px-1.5 py-0.2 text-2xs text-ink-faint">
                        <Folder className="h-2.5 w-2.5" />
                        项目
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Column: Per-Skill Deployment Map & SKILL.md Viewer/Editor */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {(error || notice) && (
          <div
            data-testid="skills-feedback-banner"
            className={`flex items-center justify-between border-b border-line px-5 py-2 text-xs ${
              error ? "bg-danger-soft text-danger" : "bg-info-soft text-info"
            }`}
          >
            <span>{error ?? notice}</span>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setNotice(null);
              }}
              className="rounded px-1.5 py-0.5 hover:bg-tile"
            >
              关闭
            </button>
          </div>
        )}

        {!selectedSkill ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <Sparkles className="h-7 w-7 text-ink-faint" />
            <div className="text-sm font-medium text-ink">选择一个 Skill 查看部署分布</div>
            <p className="max-w-sm text-xs text-ink-faint">
              左侧支持按 Agent（通用 / Claude / Codex / Antigravity）与作用域（全局 / 项目局部）双维筛选。
            </p>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 space-y-6">
            {/* Skill Header */}
            <div className="border-b border-line pb-4">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="font-mono text-base font-semibold text-ink">
                  {selectedSkill.skill_name}
                </h1>
              </div>
              {selectedSkill.description && (
                <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
                  {selectedSkill.description}
                </p>
              )}
            </div>

            {/* Section 1: Per-Skill Deployment Map */}
            <div data-testid="skill-deployment-map" className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold text-ink">部署分布（Agent × 全局 / 项目）</h2>
                <span className="text-2xs text-ink-faint">
                  点选任意部署行可在下方查看/编辑该副本的 SKILL.md
                </span>
              </div>

              <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-paper">
                {selectedSkill.deployments.map((dep) => {
                  const focused = activeDeployment?.id === dep.id;
                  const sync = syncStateBadge(dep);
                  const confirmingDelete = confirmDeleteDir === dep.skill_dir;
                  return (
                    <div
                      key={dep.id}
                      data-testid={`skill-deployment-${dep.agent}-${dep.scope}-${dep.project_id ?? "global"}`}
                      className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs transition-colors ${
                        focused ? "bg-tile-active/70" : "hover:bg-tile-hover/50"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setActiveDeploymentId(dep.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <span
                          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-2xs ${AGENT_META[dep.agent].tone}`}
                        >
                          {AGENT_META[dep.agent].short}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-elev px-1.5 py-0.5 text-2xs text-ink">
                          {dep.scope === "global" ? (
                            <>
                              <Globe className="h-3 w-3 text-ink-faint" />
                              全局
                            </>
                          ) : (
                            <>
                              <Folder className="h-3 w-3 text-ink-faint" />
                              {dep.project_name ?? "项目"}
                            </>
                          )}
                        </span>
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-2xs ${sync.cls}`}>
                          {sync.label}
                        </span>
                        {!dep.enabled && (
                          <span className="shrink-0 rounded bg-danger-soft px-1.5 py-0.5 text-2xs text-danger">
                            已禁用
                          </span>
                        )}
                        <span className="min-w-0 truncate font-mono text-2xs text-ink-faint">
                          {dep.skill_dir}
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`skill-toggle-btn-${dep.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleToggle(dep)}
                          className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-2xs transition-colors disabled:opacity-50 ${
                            dep.enabled
                              ? "border-line bg-surface text-ink-muted hover:text-ink"
                              : "border-success/40 bg-success-soft text-success hover:bg-success-soft/80"
                          }`}
                        >
                          <Power className="h-3 w-3" />
                          {dep.enabled ? "禁用" : "启用"}
                        </button>

                        {confirmingDelete ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              data-testid={`skill-confirm-delete-btn-${dep.id}`}
                              disabled={busyAction !== null}
                              onClick={() => void handleDeleteDeployment(dep)}
                              className="inline-flex h-6 items-center gap-1 rounded bg-danger px-2 text-2xs font-medium text-on-accent"
                            >
                              <Check className="h-3 w-3" />
                              确认删除
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteDir(null)}
                              className="h-6 rounded border border-line bg-surface px-2 text-2xs text-ink-muted"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            data-testid={`skill-delete-btn-${dep.id}`}
                            disabled={busyAction !== null}
                            onClick={() => setConfirmDeleteDir(dep.skill_dir)}
                            title="删除该部署副本"
                            className="inline-flex h-6 w-6 items-center justify-center rounded border border-line bg-surface text-ink-faint hover:border-danger/40 hover:text-danger disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Independent Copy Deploy Bar */}
              <div
                data-testid="skill-deploy-panel"
                className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-elev/60 px-3.5 py-2.5 text-xs"
              >
                <span className="inline-flex items-center gap-1 font-medium text-ink">
                  <Copy className="h-3.5 w-3.5 text-ink-muted" />
                  独立复制部署到：
                </span>
                <select
                  data-testid="skill-deploy-agent-select"
                  value={deployAgent}
                  onChange={(e) => setDeployAgent(e.target.value as SkillAgent)}
                  className="h-7 rounded border border-line bg-surface px-2 text-xs text-ink"
                >
                  {ALL_AGENTS.map((a) => (
                    <option key={a} value={a}>
                      {AGENT_META[a].label}
                    </option>
                  ))}
                </select>
                <select
                  data-testid="skill-deploy-scope-select"
                  value={deployScope}
                  onChange={(e) => setDeployScope(e.target.value as SkillScope)}
                  className="h-7 rounded border border-line bg-surface px-2 text-xs text-ink"
                >
                  <option value="project">项目局部</option>
                  <option value="global">全局目录</option>
                </select>
                {deployScope === "project" && (
                  <select
                    data-testid="skill-deploy-project-select"
                    value={deployProjectId === "" ? "" : String(deployProjectId)}
                    onChange={(e) =>
                      setDeployProjectId(e.target.value ? Number(e.target.value) : "")
                    }
                    className="h-7 max-w-[200px] rounded border border-line bg-surface px-2 text-xs text-ink"
                  >
                    {projects.length === 0 ? (
                      <option value="">暂无已注册项目</option>
                    ) : (
                      projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))
                    )}
                  </select>
                )}
                <label className="inline-flex items-center gap-1 text-2xs text-ink-muted">
                  <input
                    type="checkbox"
                    checked={deployOverwrite}
                    onChange={(e) => setDeployOverwrite(e.target.checked)}
                  />
                  覆盖已有
                </label>
                <button
                  type="button"
                  data-testid="skill-deploy-submit-btn"
                  disabled={busyAction !== null || (deployScope === "project" && deployProjectId === "")}
                  onClick={() => void handleDeployCopy()}
                  className="ml-auto inline-flex h-7 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-50"
                >
                  <Copy className="h-3 w-3" />
                  {busyAction === "deploy" ? "部署中…" : "复制部署"}
                </button>
              </div>
            </div>

            {/* Section 2: SKILL.md Viewer & Editor */}
            {activeDeployment && (
              <div data-testid="skill-content-panel" className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-ink">SKILL.md 内容</div>
                    <div className="truncate font-mono text-2xs text-ink-faint">
                      {activeDeployment.skill_file} · hash {activeDeployment.content_hash}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="skill-edit-toggle-btn"
                      onClick={() => {
                        if (editing) {
                          setDraftText(contentText);
                          setEditing(false);
                        } else {
                          setDraftText(contentText);
                          setEditing(true);
                        }
                      }}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-elev px-2.5 text-xs text-ink-muted hover:text-ink"
                    >
                      {editing ? <Eye className="h-3.5 w-3.5" /> : <Edit3 className="h-3.5 w-3.5" />}
                      {editing ? "取消编辑" : "编辑 SKILL.md"}
                    </button>
                    {editing && (
                      <button
                        type="button"
                        data-testid="skill-save-content-btn"
                        disabled={saving}
                        onClick={() => void handleSaveContent()}
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-50"
                      >
                        <Save className="h-3.5 w-3.5" />
                        {saving ? "保存中…" : "保存"}
                      </button>
                    )}
                  </div>
                </div>

                {contentLoading ? (
                  <div className="rounded-lg border border-line bg-paper p-6 text-center text-xs text-ink-faint">
                    正在读取 SKILL.md…
                  </div>
                ) : editing ? (
                  <textarea
                    data-testid="skill-content-editor"
                    rows={16}
                    value={draftText}
                    onChange={(e) => setDraftText(e.target.value)}
                    className="w-full rounded-lg border border-line-strong bg-paper p-3.5 font-mono text-xs leading-relaxed text-ink focus:border-accent"
                  />
                ) : (
                  <div
                    data-testid="skill-content-preview"
                    className="rounded-lg border border-line bg-paper p-4 text-xs leading-relaxed text-ink"
                  >
                    <MarkdownText>{contentText}</MarkdownText>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
