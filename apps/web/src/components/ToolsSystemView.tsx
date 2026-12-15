import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  PendingToolApproval,
  ToolApprovalDecision,
  ToolDescriptor,
  ToolInvokeResponse,
  ToolInvocationStatus,
  ToolRiskLevel,
} from "@conflux/shared";
import {
  Bell,
  FlaskConical,
  Play,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  useDecideToolApproval,
  useInvokeTool,
  useToolApprovals,
  useToolInvocations,
  useToolInventory,
  useUpdateToolPolicy,
} from "../hooks";

type ToolsSectionTab = "tools" | "approvals" | "audit";

const RISK_META: Record<ToolRiskLevel, { label: string; tone: string }> = {
  read: { label: "读取", tone: "border-info/35 bg-info-soft text-info" },
  write: { label: "写入", tone: "border-warning/40 bg-warning-soft text-warning" },
  destructive: { label: "破坏性", tone: "border-danger/40 bg-danger-soft text-danger" },
};

const STATUS_META: Record<ToolInvocationStatus, { label: string; tone: string }> = {
  pending_approval: { label: "待审批", tone: "bg-warning-soft text-warning" },
  running: { label: "运行中", tone: "bg-info-soft text-info" },
  succeeded: { label: "成功", tone: "bg-success-soft text-success" },
  failed: { label: "失败", tone: "bg-danger-soft text-danger" },
  denied: { label: "已拒绝", tone: "bg-neutral-soft text-ink-muted" },
  timed_out: { label: "超时", tone: "bg-danger-soft text-danger" },
};

const CALLER_LABEL: Record<string, string> = {
  mcp: "MCP",
  workflow: "工作流",
  ui: "控制台",
  command: "命令",
  plugin: "插件",
};

function formatDuration(ms: number | null): string {
  if (ms == null) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

/** Small switch styled like the Plugins Manager toggles. */
function ToolSwitch({
  testId,
  checked,
  disabled,
  label,
  onToggle,
}: {
  testId: string;
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:opacity-50 ${
        checked ? "bg-accent" : "bg-line-strong"
      }`}
    >
      <span
        className={`block h-4 w-4 rounded-full transition-transform ${
          checked ? "translate-x-4 bg-on-accent" : "translate-x-0 bg-surface"
        }`}
      />
    </button>
  );
}

export interface ToolsSystemViewProps {
  /** Jump straight to the approvals inbox (e.g. from the top bar indicator). */
  initialTab?: ToolsSectionTab;
}

export function ToolsSystemView({ initialTab = "tools" }: ToolsSystemViewProps = {}) {
  const qc = useQueryClient();
  const inventoryQuery = useToolInventory(true);
  const approvalsQuery = useToolApprovals(true);
  const [tab, setTab] = useState<ToolsSectionTab>(initialTab);
  const [busyTool, setBusyTool] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const tools = useMemo(() => inventoryQuery.data?.tools ?? [], [inventoryQuery.data]);
  const approvals = useMemo(() => approvalsQuery.data?.approvals ?? [], [approvalsQuery.data]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // -- Policy toggles ----------------------------------------------------------

  const updatePolicy = useUpdateToolPolicy();
  const togglePolicy = async (
    tool: ToolDescriptor,
    key: "enabled" | "expose_to_mcp" | "always_trusted",
  ) => {
    setBusyTool(`policy:${tool.name}`);
    setError(null);
    setNotice(null);
    try {
      await updatePolicy.mutateAsync({ name: tool.name, body: { [key]: !tool[key] } });
      const label =
        key === "enabled" ? "启用状态" : key === "expose_to_mcp" ? "MCP 暴露" : "信任级别";
      setNotice(`已更新 ${tool.name} 的${label}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTool(null);
    }
  };

  // -- Quick test runner ---------------------------------------------------------

  const [testOpenTool, setTestOpenTool] = useState<string | null>(null);
  const [testInput, setTestInput] = useState("{}");
  const [testThreadId, setTestThreadId] = useState("");
  const [testResult, setTestResult] = useState<ToolInvokeResponse | null>(null);
  const invokeTool = useInvokeTool();

  const runTest = async (tool: ToolDescriptor) => {
    setError(null);
    setTestResult(null);
    let parsed: Record<string, unknown>;
    try {
      parsed = testInput.trim() ? (JSON.parse(testInput) as Record<string, unknown>) : {};
    } catch (err) {
      setError(`输入不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    setBusyTool(`test:${tool.name}`);
    try {
      const res = await invokeTool.mutateAsync({
        name: tool.name,
        input: parsed,
        threadId: testThreadId.trim() ? testThreadId.trim() : null,
      });
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTool(null);
    }
  };

  // -- Approval inbox (3-tier decisions) ----------------------------------------

  const decideApproval = useDecideToolApproval();
  const decide = async (approval: PendingToolApproval, decision: ToolApprovalDecision) => {
    setBusyTool(`approval:${approval.invocation_id}`);
    setError(null);
    try {
      await decideApproval.mutateAsync({ id: approval.invocation_id, decision });
      setNotice(decision === "deny" ? "已拒绝该工具调用" : `已放行 ${approval.tool_name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTool(null);
    }
  };

  // -- Audit log --------------------------------------------------------------------

  const [auditLimit] = useState(50);
  const invocationsQuery = useToolInvocations({ limit: auditLimit }, tab === "audit");
  const invocations = useMemo(
    () => invocationsQuery.data?.invocations ?? [],
    [invocationsQuery.data],
  );

  const refresh = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["tools-inventory"] }),
      qc.invalidateQueries({ queryKey: ["tool-approvals"] }),
      ...(tab === "audit" ? [qc.invalidateQueries({ queryKey: ["tool-invocations"] })] : []),
    ]);
  };

  const subTabs: Array<{ id: ToolsSectionTab; label: string; count?: number }> = [
    { id: "tools", label: "工具", count: tools.length },
    { id: "approvals", label: "待审批", count: approvals.length },
    { id: "audit", label: "审计日志" },
  ];

  return (
    <div
      data-testid="tools-system-view"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface text-ink"
    >
      {/* Header: section title + sub-tabs + refresh */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-paper px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Wrench className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
          <span className="shrink-0 text-xs font-semibold text-ink">工具系统</span>
          <span className="mx-1 h-4 w-px shrink-0 bg-line-strong" />
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
            {subTabs.map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`tools-subtab-${item.id}`}
                onClick={() => setTab(item.id)}
                className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-2xs transition-colors ${
                  tab === item.id
                    ? "border-line-strong bg-surface font-semibold text-ink"
                    : "border-transparent text-ink-faint hover:bg-tile-hover hover:text-ink"
                }`}
              >
                <span>{item.label}</span>
                {item.count !== undefined && item.count > 0 && (
                  <span
                    className={`rounded-full px-1.5 font-mono tabular-nums ${
                      item.id === "approvals" ? "bg-warning-soft text-warning" : "bg-elev text-ink-faint"
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          data-testid="tools-refresh-btn"
          onClick={() => void refresh()}
          title="刷新工具系统数据"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-tile-hover hover:text-ink"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${
              inventoryQuery.isFetching || approvalsQuery.isFetching ? "animate-spin" : ""
            }`}
          />
        </button>
      </div>

      {(error || notice) && (
        <div
          data-testid="tools-feedback-banner"
          className={`flex items-center justify-between border-b border-line px-4 py-1.5 text-xs ${
            error ? "bg-danger-soft text-danger" : "bg-info-soft text-info"
          }`}
        >
          <span className="truncate">{error ?? notice}</span>
          <button
            type="button"
            onClick={() => {
              setError(null);
              setNotice(null);
            }}
            className="shrink-0 rounded px-1.5 py-0.5 hover:bg-tile"
          >
            关闭
          </button>
        </div>
      )}

      {/* ---- Sub-tab: registered tools ---- */}
      {tab === "tools" && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
          {inventoryQuery.isLoading ? (
            <div className="py-10 text-center text-xs text-ink-faint">正在加载工具注册表…</div>
          ) : tools.length === 0 ? (
            <div className="py-10 text-center text-xs text-ink-faint">当前没有注册的工具</div>
          ) : (
            <div className="space-y-2.5">
              {tools.map((tool) => {
                const risk = RISK_META[tool.risk_level];
                const testOpen = testOpenTool === tool.name;
                return (
                  <div
                    key={tool.name}
                    data-testid={`tool-row-${tool.name}`}
                    className="rounded-xl border border-line bg-paper p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-ink">{tool.title}</span>
                          <span
                            data-testid={`tool-risk-${tool.name}`}
                            className={`rounded border px-1.5 py-0.2 font-mono text-2xs ${risk.tone}`}
                          >
                            {risk.label}
                          </span>
                          <span className="rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                            {tool.source === "builtin"
                              ? "内置"
                              : tool.source === "plugin"
                                ? "插件"
                                : "外部 MCP"}
                          </span>
                          {!tool.enabled && (
                            <span className="rounded bg-danger-soft px-1.5 py-0.2 text-2xs text-danger">
                              已禁用
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-2xs text-ink-faint">
                          {tool.name}
                          {tool.expose_to_mcp ? (
                            <>
                              {" · "}
                              <span data-testid={`tool-mcp-name-${tool.name}`}>{tool.mcp_name}</span>
                            </>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                        <label className="flex items-center gap-1 text-2xs text-ink-muted">
                          启用
                          <ToolSwitch
                            testId={`tool-toggle-enabled-${tool.name}`}
                            checked={tool.enabled}
                            disabled={busyTool !== null}
                            label={`启用或禁用 ${tool.name}`}
                            onToggle={() => void togglePolicy(tool, "enabled")}
                          />
                        </label>
                        <label className="flex items-center gap-1 text-2xs text-ink-muted">
                          MCP
                          <ToolSwitch
                            testId={`tool-toggle-mcp-${tool.name}`}
                            checked={tool.expose_to_mcp}
                            disabled={busyTool !== null || !tool.enabled}
                            label={`暴露 ${tool.name} 到 MCP`}
                            onToggle={() => void togglePolicy(tool, "expose_to_mcp")}
                          />
                        </label>
                        <label className="flex items-center gap-1 text-2xs text-ink-muted">
                          始终信任
                          <ToolSwitch
                            testId={`tool-toggle-trust-${tool.name}`}
                            checked={tool.always_trusted}
                            disabled={busyTool !== null}
                            label={`始终信任 ${tool.name}`}
                            onToggle={() => void togglePolicy(tool, "always_trusted")}
                          />
                        </label>
                      </div>
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">{tool.description}</p>

                    {tool.always_trusted && (
                      <div className="mt-1.5 inline-flex items-center gap-1 rounded bg-success-soft px-1.5 py-0.5 text-2xs text-success">
                        <ShieldCheck className="h-2.5 w-2.5" />
                        已标记始终信任（不再询问审批）
                      </div>
                    )}

                    {/* Quick test runner */}
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2">
                      <button
                        type="button"
                        data-testid={`tool-test-open-${tool.name}`}
                        disabled={!tool.enabled}
                        onClick={() => {
                          setTestOpenTool(testOpen ? null : tool.name);
                          setTestResult(null);
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded border border-line bg-elev px-2 text-2xs text-ink-muted transition-colors hover:text-ink disabled:opacity-50"
                      >
                        <FlaskConical className="h-3 w-3" />
                        {testOpen ? "收起测试" : "快速测试"}
                      </button>
                      <span className="font-mono text-2xs text-ink-faint">
                        {tool.risk_level === "read" ? "读取级：直接执行" : "写入级：需要三级审批"}
                      </span>
                    </div>

                    {testOpen && (
                      <div data-testid={`tool-test-panel-${tool.name}`} className="mt-2 space-y-1.5">
                        <input
                          type="text"
                          data-testid={`tool-test-thread-${tool.name}`}
                          value={testThreadId}
                          onChange={(e) => setTestThreadId(e.target.value)}
                          placeholder="会话 thread_id（工作区工具必填）"
                          className="h-7 w-full rounded-md border border-line-strong bg-elev px-2 font-mono text-2xs text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                        />
                        <textarea
                          data-testid={`tool-test-input-${tool.name}`}
                          rows={3}
                          value={testInput}
                          onChange={(e) => setTestInput(e.target.value)}
                          placeholder='输入 JSON，例如 { "path": "README.md" }'
                          className="w-full rounded-md border border-line-strong bg-elev p-2 font-mono text-2xs leading-relaxed text-ink placeholder:text-ink-faint focus:border-ink-muted focus:outline-none"
                        />
                        <button
                          type="button"
                          data-testid={`tool-test-run-${tool.name}`}
                          disabled={busyTool === `test:${tool.name}`}
                          onClick={() => void runTest(tool)}
                          className="cfx-tactile-primary inline-flex h-7 items-center gap-1 rounded-md bg-accent px-3 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                        >
                          <Play className="h-3 w-3" />
                          {busyTool === `test:${tool.name}` ? "运行中…" : "运行工具"}
                        </button>
                        {testResult && (
                          <div
                            data-testid={`tool-test-result-${tool.name}`}
                            className={`rounded-md border p-2 text-2xs leading-relaxed ${
                              testResult.status === "succeeded"
                                ? "border-success/30 bg-success-soft/60"
                                : testResult.status === "pending_approval"
                                  ? "border-warning/30 bg-warning-soft/60"
                                  : "border-danger/30 bg-danger-soft/60"
                            }`}
                          >
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`rounded px-1.5 py-0.2 font-mono ${
                                  STATUS_META[testResult.status].tone
                                }`}
                              >
                                {STATUS_META[testResult.status].label}
                              </span>
                              <span className="font-mono text-ink-faint">
                                #{testResult.invocation_id} · {formatDuration(testResult.duration_ms)}
                              </span>
                            </div>
                            {testResult.status === "pending_approval" ? (
                              <p className="mt-1 text-ink-muted">
                                已提交审批等待（{testResult.approval?.title ?? tool.title}），请在「待审批」页处理。
                              </p>
                            ) : (
                              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-ink-muted">
                                {typeof testResult.output === "string"
                                  ? testResult.output
                                  : JSON.stringify(testResult.output ?? null, null, 2)}
                                {testResult.error_message
                                  ? `\n[${testResult.error_code}] ${testResult.error_message}`
                                  : ""}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ---- Sub-tab: pending approvals (3-tier decisions) ---- */}
      {tab === "approvals" && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
          {approvals.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <Bell className="h-6 w-6 text-ink-faint" />
              <div className="text-sm font-medium text-ink">当前没有待审批的工具调用</div>
              <p className="max-w-sm text-xs text-ink-faint">
                write / destructive 级工具被调用时会出现在这里，可选择仅本次、本会话、始终信任放行或拒绝。
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {approvals.map((approval) => {
                const risk = approval.risk_level ? RISK_META[approval.risk_level] : null;
                return (
                  <div
                    key={approval.invocation_id}
                    data-testid={`tool-approval-row-${approval.invocation_id}`}
                    className="rounded-xl border border-warning/35 bg-warning-soft/40 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-ink">{approval.title}</span>
                        {risk ? (
                          <span
                            data-testid={`tool-approval-risk-${approval.invocation_id}`}
                            className={`rounded border px-1.5 py-0.2 font-mono text-2xs ${risk.tone}`}
                          >
                            {risk.label}
                          </span>
                        ) : null}
                        <span className="rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                          {CALLER_LABEL[approval.caller_kind] ?? approval.caller_kind}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-2xs text-ink-faint">
                        #{approval.invocation_id} · {new Date(approval.created_at).toLocaleString()}
                      </span>
                    </div>
                    <div className="mt-1 truncate font-mono text-2xs text-ink-faint">
                      {approval.tool_name}
                      {approval.thread_name
                        ? ` · ${approval.thread_name}`
                        : approval.thread_id
                          ? ` · ${approval.thread_id}`
                          : ""}
                    </div>
                    <div className="mt-1.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-all rounded-md bg-elev px-2 py-1.5 font-mono text-2xs text-ink-muted">
                      {approval.input_summary ?? "（无输入摘要）"}
                    </div>

                    {/* 3-tier decision buttons */}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`tool-approval-allow-once-${approval.invocation_id}`}
                        disabled={busyTool !== null}
                        onClick={() => void decide(approval, "allow_once")}
                        className="cfx-tactile-primary inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-50"
                      >
                        <Play className="h-2.5 w-2.5" />
                        仅本次允许
                      </button>
                      <button
                        type="button"
                        data-testid={`tool-approval-allow-session-${approval.invocation_id}`}
                        disabled={busyTool !== null}
                        onClick={() => void decide(approval, "allow_session")}
                        className="cfx-tactile-primary inline-flex h-6 items-center gap-1 rounded-md border border-accent/50 bg-accent-soft px-2.5 text-2xs font-medium text-accent hover:bg-accent/15 disabled:opacity-50"
                      >
                        <Terminal className="h-2.5 w-2.5" />
                        本会话允许
                      </button>
                      <button
                        type="button"
                        data-testid={`tool-approval-allow-always-${approval.invocation_id}`}
                        disabled={busyTool !== null}
                        onClick={() => void decide(approval, "allow_always")}
                        className="cfx-tactile-primary inline-flex h-6 items-center gap-1 rounded-md border border-success/40 bg-success-soft px-2.5 text-2xs font-medium text-success hover:bg-success-soft/80 disabled:opacity-50"
                      >
                        <ShieldCheck className="h-2.5 w-2.5" />
                        始终信任
                      </button>
                      <button
                        type="button"
                        data-testid={`tool-approval-deny-${approval.invocation_id}`}
                        disabled={busyTool !== null}
                        onClick={() => void decide(approval, "deny")}
                        className="cfx-tactile-primary inline-flex h-6 items-center gap-1 rounded-md bg-danger px-2.5 text-2xs font-semibold text-on-accent hover:bg-danger/90 disabled:opacity-50"
                      >
                        <Bell className="h-2.5 w-2.5" />
                        拒绝
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ---- Sub-tab: audit log ---- */}
      {tab === "audit" && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
          {invocationsQuery.isLoading ? (
            <div className="py-10 text-center text-xs text-ink-faint">正在加载审计日志…</div>
          ) : invocations.length === 0 ? (
            <div className="py-10 text-center text-xs text-ink-faint">还没有工具调用记录</div>
          ) : (
            <div data-testid="tools-audit-list" className="space-y-1.5">
              {invocations.map((row) => {
                const status = STATUS_META[row.status];
                return (
                  <div
                    key={row.id}
                    data-testid={`audit-row-${row.id}`}
                    className="rounded-lg border border-line bg-paper px-3 py-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span
                          data-testid={`audit-status-${row.id}`}
                          className={`rounded px-1.5 py-0.2 font-mono text-2xs ${status.tone}`}
                        >
                          {status.label}
                        </span>
                        <span className="truncate font-mono text-2xs text-ink">{row.tool_name}</span>
                        <span className="rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                          {CALLER_LABEL[row.caller_kind] ?? row.caller_kind}
                        </span>
                        {row.decision ? (
                          <span className="rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                            {row.decision}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono text-2xs text-ink-faint">
                        <span>{formatDuration(row.duration_ms)}</span>
                        <span>{new Date(row.created_at).toLocaleTimeString()}</span>
                      </div>
                    </div>
                    {(row.error_message || row.output_summary) && (
                      <div className="mt-1 max-h-20 overflow-y-auto whitespace-pre-wrap break-all rounded bg-tile px-2 py-1 font-mono text-2xs text-ink-muted">
                        {row.error_message
                          ? `[${row.error_code}] ${row.error_message}`
                          : row.output_summary}
                      </div>
                    )}
                  </div>
                );
              })}
              {invocationsQuery.data?.more ? (
                <div className="py-2 text-center text-2xs text-ink-faint">
                  更早的记录已被截断（仅显示最近 {auditLimit} 条）
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}