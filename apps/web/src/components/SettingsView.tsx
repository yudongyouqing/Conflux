import { useEffect, useState } from "react";
import type { CliProbeEntry, Project, RuntimeSettings, TakeoverMode } from "@conflux/shared";
import { GitBranch, Globe, RefreshCw, Save, Timer } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import {
  useFederationNodes,
  useMicaStatus,
  useNetworkInfo,
  useSettings,
  useTakeoverSettings,
} from "../hooks";
import { BUILTIN_THEMES, getActiveCustomThemeName } from "../theme";
import { RuntimeGlyph } from "./brand-icons";
import { HomeProjectPicker } from "./HomeProjectPicker";

interface SettingsViewProps {
  cliProbes: CliProbeEntry[];
  onSelectTheme: (themeName: string | null) => void;
  /** Project-directory curation props — provide all three to embed the picker. */
  localHostname?: string;
  projects?: Project[];
  onOpenImportModal?: (dirPath?: string | null) => void;
  onRefreshWorkspace?: () => Promise<void> | void;
  onDoneProjects?: () => void;
}

export function SettingsView({
  cliProbes,
  onSelectTheme,
  localHostname,
  projects,
  onOpenImportModal,
  onRefreshWorkspace,
  onDoneProjects,
}: SettingsViewProps) {
  const qc = useQueryClient();
  const settingsQuery = useSettings();
  const micaStatus = useMicaStatus();
  const takeoverQuery = useTakeoverSettings();
  const networkQuery = useNetworkInfo();
  const federationQuery = useFederationNodes();
  const [takeoverMode, setTakeoverMode] = useState<TakeoverMode | null>(null);
  const [takeoverSaving, setTakeoverSaving] = useState(false);

  const effectiveTakeoverMode: TakeoverMode = takeoverMode ?? takeoverQuery.data?.takeover_mode ?? "resume_wait";

  useEffect(() => {
    if (takeoverQuery.data?.takeover_mode && takeoverMode === null) {
      setTakeoverMode(takeoverQuery.data.takeover_mode);
    }
  }, [takeoverQuery.data, takeoverMode]);

  const handleTakeoverModeChange = async (mode: TakeoverMode) => {
    setTakeoverMode(mode);
    setTakeoverSaving(true);
    setNotice(null);
    try {
      await api.saveTakeoverSettings(mode);
      void qc.invalidateQueries({ queryKey: ["takeover-settings"] });
      setNotice(mode === "resume_wait" ? "接管策略：Resume 原会话" : "接管策略：Worktree 新开会话");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setTakeoverSaving(false);
    }
  };

  const [form, setForm] = useState<RuntimeSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [activeThemeName, setActiveThemeName] = useState<string>(
    () => getActiveCustomThemeName() ?? BUILTIN_THEMES[0].name,
  );

  useEffect(() => {
    if (settingsQuery.data?.settings && !form) {
      setForm(settingsQuery.data.settings);
    }
  }, [settingsQuery.data, form]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    setNotice(null);
    try {
      const res = await api.saveSettings(form);
      setForm(res.settings);
      setNotice("配置已保存");
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      void qc.invalidateQueries({ queryKey: ["mica-status"] });
    } finally {
      setSaving(false);
    }
  };

  const handleReprobe = async () => {
    setProbing(true);
    try {
      await api.probeRuntimes(true);
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      void qc.invalidateQueries({ queryKey: ["mica-status"] });
      setNotice("已完成本机 CLI 探测");
    } finally {
      setProbing(false);
    }
  };

  const tailscale = networkQuery.data?.tailscale;
  const [serveBusy, setServeBusy] = useState(false);
  const [federationSecret, setFederationSecret] = useState<string | null>(null);
  const [peerDraft, setPeerDraft] = useState("");

  const handleTailscaleServeToggle = async (enable: boolean) => {
    setServeBusy(true);
    setNotice(null);
    try {
      const res = await api.setTailscaleServe(enable);
      setNotice(res.message);
      void qc.invalidateQueries({ queryKey: ["system-network"] });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setServeBusy(false);
    }
  };

  const handleSaveFederation = async (patch: {
    manual_peers?: string[];
    federation_secret?: string;
  }) => {
    setNotice(null);
    try {
      await api.saveFederationSettings(patch);
      void qc.invalidateQueries({ queryKey: ["federation-nodes"] });
      setNotice("联邦配置已保存");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFederationRescan = async () => {
    setNotice(null);
    try {
      await api.refreshFederationDiscovery();
      void qc.invalidateQueries({ queryKey: ["federation-nodes"] });
      setNotice("已触发同 Tailnet 节点扫描");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  };

  // Per-node connectivity probe: authenticated RTT against the peer's info
  // endpoint (a 403 means the shared secret mismatched).
  const [nodeTestState, setNodeTestState] = useState<
    Record<
      string,
      | "testing"
      | {
          ok: boolean;
          rtt_ms: number;
          secret_valid: boolean | null;
          version: string | null;
          active_threads: number | null;
          error?: string;
        }
    >
  >({});

  const handleTestNode = async (nodeId: string, baseUrl: string) => {
    setNodeTestState((prev) => ({ ...prev, [nodeId]: "testing" }));
    try {
      const res = await api.testFederationNode(baseUrl);
      setNodeTestState((prev) => ({
        ...prev,
        [nodeId]: {
          ok: res.ok,
          rtt_ms: res.rtt_ms,
          secret_valid: res.secret_valid,
          version: res.version ?? null,
          active_threads: res.active_threads ?? null,
          ...(res.error ? { error: res.error } : {}),
        },
      }));
    } catch (err) {
      setNodeTestState((prev) => ({
        ...prev,
        [nodeId]: {
          ok: false,
          rtt_ms: -1,
          secret_valid: null,
          version: null,
          active_threads: null,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  return (
    <div data-testid="settings-view" className="flex-1 overflow-y-auto bg-surface px-6 py-6">
      <div className="mx-auto max-w-2xl space-y-8">
        <div className="flex items-center justify-between border-b border-line pb-4">
          <div>
            <h1 className="text-[15px] font-semibold text-ink">系统设置</h1>
            <p className="mt-0.5 text-xs text-ink-faint">
              项目目录管理、主题色板、本机 CLI 引擎路径与自主互调防循环护栏。
            </p>
          </div>
          {notice && (
            <span className="rounded-md bg-success-soft px-2.5 py-1 text-2xs font-medium text-success">
              {notice}
            </span>
          )}
        </div>

        {/* Project directory curation (embedded Home Project Picker) */}
        {projects !== undefined && localHostname !== undefined && onRefreshWorkspace && (
          <section
            data-testid="settings-projects-section"
            className="space-y-3 border-b border-line pb-6"
          >
            <div className="text-xs font-medium text-ink">项目目录管理</div>
            <p className="text-2xs text-ink-faint">
              勾选要在侧边栏展示的本机目录、添加自定义路径，或取消勾选将其移出；确认后立即生效。
            </p>
            <div className="flex h-[480px] flex-col overflow-hidden rounded-xl border border-line bg-surface">
              <HomeProjectPicker
                localHostname={localHostname}
                projects={projects}
                onDone={() => onDoneProjects?.()}
                onOpenImportModal={(dir) => onOpenImportModal?.(dir ?? null)}
                onRefreshWorkspace={() => onRefreshWorkspace?.()}
              />
            </div>
          </section>
        )}

        {/* Tailscale & multi-node federation */}
        <section className="space-y-3 border-b border-line pb-6">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-ink">Tailscale 与多机联邦</span>
            <button
              type="button"
              data-testid="federation-rescan-btn"
              onClick={() => void handleFederationRescan()}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
            >
              <RefreshCw className="h-3 w-3" />
              扫描节点
            </button>
          </div>

          <div
            data-testid="tailscale-status-panel"
            className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Globe className="h-4 w-4 shrink-0 text-ink-muted" />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-medium text-ink">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      tailscale?.running
                        ? "bg-success"
                        : tailscale?.installed
                          ? "bg-warning"
                          : "bg-neutral"
                    }`}
                  />
                  {tailscale?.running
                    ? `已连接（${tailscale.backend_state ?? "Running"}）`
                    : tailscale?.installed
                      ? `已安装未就绪（${tailscale.backend_state ?? "未登录"}）`
                      : networkQuery.isLoading
                        ? "检测中..."
                        : "未安装"}
                </div>
                {(tailscale?.self_ip || tailscale?.magic_dns) && (
                  <div className="truncate font-mono text-2xs text-ink-faint">
                    {[tailscale?.self_ip, tailscale?.magic_dns].filter(Boolean).join(" · ")}
                    {tailscale?.https_url ? ` · ${tailscale.https_url}` : ""}
                  </div>
                )}
              </div>
            </div>
            {tailscale?.installed && (
              <button
                type="button"
                disabled={serveBusy}
                data-testid="tailscale-serve-toggle"
                onClick={() => void handleTailscaleServeToggle(!tailscale?.https_url)}
                className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-2xs font-medium transition-colors disabled:opacity-50 ${
                  tailscale?.https_url
                    ? "border-line text-ink-muted hover:bg-tile-hover"
                    : "border-accent/50 bg-accent-soft text-accent hover:bg-accent/15"
                }`}
              >
                {tailscale?.https_url ? "关闭 HTTPS" : "开启 HTTPS（tailscale serve）"}
              </button>
            )}
          </div>

          <div className="space-y-1.5 rounded-lg border border-line">
            <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-2xs text-ink-muted">
              <span>同 Tailnet / 手动添加的远程节点</span>
              <span className="font-mono text-ink-faint">
                {(federationQuery.data?.nodes ?? []).length} 台
              </span>
            </div>
            {(federationQuery.data?.nodes ?? []).map((node) => {
              const testState = nodeTestState[node.node_id];
              return (
                <div
                  key={node.node_id}
                  data-testid="federation-node-row"
                  className="flex items-center justify-between gap-2 px-3 py-1.5 text-2xs"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-ink">{node.base_url}</span>
                  <span className="shrink-0 text-ink-faint">在线 {node.thread_count}</span>
                  <span
                    className={`shrink-0 font-medium ${node.connected ? "text-success" : "text-danger"}`}
                  >
                    {node.connected ? "在线" : "断开"}
                  </span>
                  <button
                    type="button"
                    data-testid="federation-test-btn"
                    disabled={testState === "testing"}
                    onClick={() => void handleTestNode(node.node_id, node.base_url)}
                    className="shrink-0 rounded border border-line px-1.5 py-0.5 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-50"
                  >
                    {testState === "testing" ? "测试中…" : "测试"}
                  </button>
                  {testState && testState !== "testing" && (
                    <span
                      data-testid="federation-test-result"
                      className={`shrink-0 font-mono ${
                        testState.ok
                          ? "text-success"
                          : testState.secret_valid === false
                            ? "text-warning"
                            : "text-danger"
                      }`}
                      title={
                        testState.error ??
                        (testState.ok
                          ? [
                              testState.version ? `版本 ${testState.version}` : null,
                              testState.active_threads !== null
                                ? `${testState.active_threads} 可见会话`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          : undefined)
                      }
                    >
                      {testState.ok
                        ? `${testState.rtt_ms}ms${testState.version ? ` · v${testState.version.replace(/^v/, "")}` : ""}`
                        : testState.secret_valid === false
                          ? "密钥不符"
                          : "失败"}
                    </span>
                  )}
                </div>
              );
            })}
            {(federationQuery.data?.nodes ?? []).length === 0 && (
              <div className="px-3 py-2 text-2xs text-ink-faint">
                暂未发现远程 Conflux 节点；在另一台设备启动 Conflux 后会自动聚合。
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-2xs text-ink-muted">
                手动添加节点地址（http://host:port）
              </label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  data-testid="federation-peer-input"
                  value={peerDraft}
                  onChange={(e) => setPeerDraft(e.target.value)}
                  placeholder="http://100.101.102.103:9527"
                  className="w-full rounded-md border border-line bg-elev px-2.5 py-1.5 font-mono text-xs text-ink focus:border-ink-muted focus:outline-none"
                />
                <button
                  type="button"
                  data-testid="federation-peer-add-btn"
                  disabled={!peerDraft.trim()}
                  onClick={() => {
                    const next = [
                      ...new Set([...(federationQuery.data?.settings?.manual_peers ?? []), peerDraft.trim()]),
                    ];
                    setPeerDraft("");
                    void handleSaveFederation({ manual_peers: next });
                  }}
                  className="shrink-0 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
                >
                  添加
                </button>
              </div>
              {(federationQuery.data?.settings?.manual_peers ?? []).length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {federationQuery.data?.settings?.manual_peers.map((peer) => (
                    <button
                      key={peer}
                      type="button"
                      title="点击移除"
                      onClick={() => {
                        const next = (federationQuery.data?.settings?.manual_peers ?? []).filter(
                          (p) => p !== peer,
                        );
                        void handleSaveFederation({ manual_peers: next });
                      }}
                      className="rounded bg-tile px-1.5 py-0.5 font-mono text-2xs text-ink-muted hover:text-danger"
                    >
                      {peer} ×
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div>
              <label className="mb-1 block text-2xs text-ink-muted">
                联邦共享密钥（可选，多人共用 Tailnet 时启用）
              </label>
              <div className="flex gap-1.5">
                <input
                  type="password"
                  data-testid="federation-secret-input"
                  value={federationSecret ?? ""}
                  onChange={(e) => setFederationSecret(e.target.value)}
                  onBlur={() => {
                    // Leaving the field empty never wipes a stored secret.
                    if (federationSecret && federationSecret.trim()) {
                      void handleSaveFederation({ federation_secret: federationSecret.trim() });
                      setFederationSecret("");
                    }
                  }}
                  placeholder={
                    federationQuery.data?.settings?.has_secret
                      ? "已配置密钥（输入新值更换，留空保持不变）"
                      : "留空表示不校验（仅限本机 / 内网 / Tailnet 网段）"
                  }
                  className="w-full rounded-md border border-line bg-elev px-2.5 py-1.5 font-mono text-xs text-ink focus:border-ink-muted focus:outline-none"
                />
                {federationQuery.data?.settings?.has_secret && (
                  <button
                    type="button"
                    data-testid="federation-secret-clear-btn"
                    onClick={() => void handleSaveFederation({ federation_secret: "" })}
                    className="shrink-0 rounded-md border border-line px-2.5 text-2xs text-ink-muted hover:text-danger"
                  >
                    清除
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* External session takeover policy */}
        <section className="space-y-3 border-b border-line pb-6">
          <div className="text-xs font-medium text-ink">外部会话接管策略</div>
          <p className="text-2xs text-ink-faint">
            对本机探测到的 Claude / Codex / AGY 会话发送消息时的默认方式；运行中被统一锁保护的会话会在解锁后自动放行。
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              data-testid="takeover-mode-resume-wait"
              disabled={takeoverSaving}
              onClick={() => void handleTakeoverModeChange("resume_wait")}
              className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                effectiveTakeoverMode === "resume_wait"
                  ? "border-accent bg-accent-soft"
                  : "border-line bg-elev hover:bg-tile-hover"
              }`}
            >
              <Timer className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${effectiveTakeoverMode === "resume_wait" ? "text-accent" : "text-ink-faint"}`} />
              <div>
                <div className={`text-xs font-medium ${effectiveTakeoverMode === "resume_wait" ? "text-accent" : "text-ink"}`}>
                  Resume 原会话（运行中上锁等待结束）
                </div>
                <div className="mt-0.5 text-2xs text-ink-faint">
                  按原目录 + 会话 ID 续聊；目标运行中时拒绝抢占并保持锁定。
                </div>
              </div>
            </button>
            <button
              type="button"
              data-testid="takeover-mode-worktree-fork"
              disabled={takeoverSaving}
              onClick={() => void handleTakeoverModeChange("worktree_fork")}
              className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                effectiveTakeoverMode === "worktree_fork"
                  ? "border-accent bg-accent-soft"
                  : "border-line bg-elev hover:bg-tile-hover"
              }`}
            >
              <GitBranch className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${effectiveTakeoverMode === "worktree_fork" ? "text-accent" : "text-ink-faint"}`} />
              <div>
                <div className={`text-xs font-medium ${effectiveTakeoverMode === "worktree_fork" ? "text-accent" : "text-ink"}`}>
                  Worktree 新开会话
                </div>
                <div className="mt-0.5 text-2xs text-ink-faint">
                  在隔离 Git Worktree 分叉独立会话，不干扰运行中的原会话。
                </div>
              </div>
            </button>
          </div>
        </section>

        {/* Appearance */}
        <section className="space-y-3 border-b border-line pb-6">
          <div className="text-xs font-medium text-ink">界面主题</div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {BUILTIN_THEMES.map((t) => {
              const selected = activeThemeName === t.name;
              return (
                <button
                  key={t.name}
                  type="button"
                  data-testid={`theme-preset-${t.name}`}
                  onClick={() => {
                    setActiveThemeName(t.name);
                    onSelectTheme(t.name === BUILTIN_THEMES[0].name ? null : t.name);
                  }}
                  className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                    selected
                      ? "border-line-strong bg-tile-active font-semibold text-ink"
                      : "border-line bg-elev text-ink-muted hover:bg-tile-hover hover:text-ink"
                  }`}
                >
                  <span
                    className="h-3.5 w-3.5 shrink-0 rounded-full border border-line-strong"
                    style={{ background: t.colors.paper }}
                  />
                  <span className="truncate text-xs">{t.name}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Local CLIs & Guardrails */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-ink">本机 CLI 探测与路径</span>
            <button
              type="button"
              disabled={probing}
              onClick={() => void handleReprobe()}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink"
            >
              <RefreshCw className={`h-3 w-3 ${probing ? "animate-spin" : ""}`} />
              重新探测
            </button>
          </div>

          <div className="divide-y divide-line rounded-lg border border-line">
            {cliProbes.map((p) => (
              <div key={p.runtime} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <RuntimeGlyph runtime={p.runtime} size={14} className="shrink-0 text-ink-muted" />
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-ink">{p.label}</div>
                    <div className="truncate font-mono text-2xs text-ink-faint">
                      {p.resolved_path ?? (p.executable || "未配置（可选第三方 ACP CLI）")}
                    </div>
                  </div>
                </div>
                <span
                  className={`inline-flex shrink-0 items-center gap-1.5 text-2xs ${
                    p.available ? "text-success" : "text-ink-faint"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      p.available ? "bg-success" : "bg-neutral"
                    }`}
                  />
                  <span className="font-mono">{p.available ? (p.version ?? "可用") : "未配置"}</span>
                </span>
              </div>
            ))}
            <div
              data-testid="settings-mica-probe"
              className="flex items-center justify-between gap-3 px-3 py-2"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center font-mono text-2xs text-ink-muted">
                  M
                </span>
                <div className="min-w-0">
                  <div className="text-xs font-medium text-ink">Mica 终端</div>
                  <div className="truncate font-mono text-2xs text-ink-faint">
                    {micaStatus.data?.executable || form?.mica_path || "mica"}
                  </div>
                </div>
              </div>
              <span
                className={`inline-flex shrink-0 items-center gap-1.5 text-2xs ${
                  micaStatus.data?.available ? "text-success" : "text-ink-faint"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    micaStatus.data?.available ? "bg-success" : "bg-neutral"
                  }`}
                />
                <span className="font-mono">
                  {micaStatus.data?.available ? "已安装" : "未安装"}
                </span>
              </span>
            </div>
          </div>

          {form && (
            <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-3 pt-1">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {(
                  [
                    ["antigravity_path", "Antigravity (agy) 路径", "agy"],
                    ["claude_path", "Claude Code 路径", "claude"],
                    ["codex_path", "Codex 路径", "codex"],
                    ["acp_path", "自定义第三方 ACP CLI（可选，留空不启用）", "例如：opencode 或 gemini"],
                    ["mica_path", "Mica 终端 CLI 路径（可选，未安装时内嵌终端不受影响）", "mica"],
                  ] as const
                ).map(([key, label, placeholder]) => (
                  <div key={key}>
                    <label className="mb-1 block text-2xs text-ink-muted">{label}</label>
                    <input
                      type="text"
                      value={form[key]}
                      placeholder={placeholder}
                      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                      className="w-full rounded-md border border-line bg-elev px-2.5 py-1.5 font-mono text-xs text-ink focus:border-ink-muted focus:outline-none"
                    />
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-2xs text-ink-muted">
                    自主互调最大跳数（trace_id 上限）
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={form.max_autonomous_hops}
                    onChange={(e) =>
                      setForm({ ...form, max_autonomous_hops: Number(e.target.value) || 5 })
                    }
                    className="w-full rounded-md border border-line bg-elev px-2.5 py-1.5 font-mono text-xs text-ink"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-2xs text-ink-muted">
                    同对 Agent 互调冷却 (ms)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={500}
                    value={form.pair_cooldown_ms}
                    onChange={(e) =>
                      setForm({ ...form, pair_cooldown_ms: Number(e.target.value) || 0 })
                    }
                    className="w-full rounded-md border border-line bg-elev px-2.5 py-1.5 font-mono text-xs text-ink"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  {saving ? "保存中..." : "保存配置"}
                </button>
              </div>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
