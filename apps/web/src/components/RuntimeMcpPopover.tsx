import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { RuntimeMcpServerState, RuntimeMcpServerStatus } from "@conflux/shared";
import { Loader2, Plug, RefreshCw } from "lucide-react";
import { api } from "../api";
import { useThreadRuntimeMcp } from "../hooks";
import { AnchoredPopover } from "./AnchoredPopover";

const STATE_LABELS: Record<RuntimeMcpServerState, string> = {
  connected: "已连接",
  failed: "连接失败",
  "needs-auth": "需要授权",
  pending: "连接中",
  disabled: "已停用",
};

type DotTone = "success" | "warning" | "danger" | "muted";

const DOT_CLASSES: Record<DotTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  muted: "bg-ink/20",
};

/** One server's badge: status is written out, the dot only repeats it. */
export function mcpServerBadge(status: RuntimeMcpServerState): { label: string; dot: DotTone } {
  switch (status) {
    case "connected":
      return { label: STATE_LABELS.connected, dot: "success" };
    case "failed":
      return { label: STATE_LABELS.failed, dot: "danger" };
    case "needs-auth":
      return { label: STATE_LABELS["needs-auth"], dot: "warning" };
    case "pending":
      return { label: STATE_LABELS.pending, dot: "warning" };
    default:
      return { label: STATE_LABELS.disabled, dot: "muted" };
  }
}

export interface McpOverallHealth {
  /** Servers that are up right now (disabled ones are neither up nor broken). */
  connected: number;
  /** Servers the user may need to act on (failed, pending, or waiting for auth). */
  attention: number;
  level: "ok" | "warning" | "danger" | "empty";
}

/** Roll-up for the pill's dot: green when everything is up, red on a failure, amber otherwise. */
export function mcpOverallHealth(servers: RuntimeMcpServerStatus[]): McpOverallHealth {
  let connected = 0;
  let attention = 0;
  let failed = 0;
  for (const server of servers) {
    if (server.status === "connected") connected += 1;
    else if (server.status === "disabled") continue;
    else {
      attention += 1;
      if (server.status === "failed") failed += 1;
    }
  }
  return {
    connected,
    attention,
    level:
      attention === 0
        ? connected > 0
          ? "ok"
          : "empty"
        : failed > 0
          ? "danger"
          : "warning",
  };
}

const HEALTH_DOT: Record<McpOverallHealth["level"], DotTone> = {
  ok: "success",
  danger: "danger",
  warning: "warning",
  empty: "muted",
};

interface RuntimeMcpPopoverProps {
  threadId: string;
  /** Only live managed sessions expose runtime MCP status. */
  enabled: boolean;
}

/**
 * Composer pill with the live session's MCP health and a frosted-glass panel to
 * reconnect servers, enable/disable them, and reload skills without a restart.
 */
export function RuntimeMcpPopover({ threadId, enabled }: RuntimeMcpPopoverProps) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  // While the panel is open its status refreshes itself: connections can drop
  // or come back without Conflux being told.
  const mcpQuery = useThreadRuntimeMcp(threadId, enabled, open);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const close = useCallback(() => setOpen(false), []);

  const servers = mcpQuery.data?.servers ?? [];
  const supported = (mcpQuery.data?.supported ?? false) || servers.length > 0;
  const health = mcpOverallHealth(servers);
  const statusError = mcpQuery.data?.error ?? null;
  // "Could not read the status" is its own state: not healthy, not "no servers".
  const dotTone = statusError ? "muted" : HEALTH_DOT[health.level];

  const refresh = () => void qc.invalidateQueries({ queryKey: ["thread-mcp-servers", threadId] });

  const run = async (key: string, action: () => Promise<unknown>, successMessage: string) => {
    if (busyKey !== null) return;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(successMessage);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
      refresh();
    }
  };

  if (!enabled || !mcpQuery.data || !supported) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="runtime-mcp-pill"
        data-health={health.level}
        aria-label="MCP 服务器"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={
          statusError
            ? "MCP 服务器：暂时无法读取状态"
            : servers.length === 0
              ? "MCP 服务器：无"
              : `MCP 服务器：${health.connected}/${servers.length} 已连接${
                  health.attention > 0 ? `，${health.attention} 个需要处理` : ""
                }`
        }
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors ${
          open ? "bg-tile-active text-ink" : "bg-surface/80 text-ink-muted hover:bg-tile-hover hover:text-ink"
        }`}
      >
        <Plug className="h-3.5 w-3.5" />
        <span
          data-testid="runtime-mcp-dot"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASSES[dotTone]}`}
        />
        <span>MCP</span>
      </button>

      <AnchoredPopover
        open={open}
        onClose={close}
        anchorRef={triggerRef}
        ariaLabel="MCP 服务器"
        testId="runtime-mcp-popover"
        align="right"
        width={320}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold text-ink">MCP 服务器</div>
            <div className="mt-0.5 text-2xs text-ink-muted">
              {statusError
                ? "暂时无法读取状态"
                : servers.length === 0
                  ? "该会话没有 MCP 服务器"
                  : `${health.connected} / ${servers.length} 已连接${
                      health.attention > 0 ? `，${health.attention} 个需要处理` : ""
                    }`}
            </div>
          </div>
          <button
            type="button"
            data-testid="mcp-reload-skills-btn"
            disabled={busyKey !== null}
            onClick={() =>
              void run(
                "skills",
                () => api.reloadThreadSkills(threadId).then((res) => {
                  if (!res.supported) throw new Error("当前会话不支持热重载 Skills");
                  void qc.invalidateQueries({ queryKey: ["thread-commands", threadId] });
                  return res;
                }),
                "Skills 已重载",
              )
            }
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-line-strong bg-paper px-2.5 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-45"
          >
            {busyKey === "skills" ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="h-3 w-3" />
            )}
            重载 Skills
          </button>
        </div>

        {statusError && (
          <div
            role="alert"
            data-testid="runtime-mcp-status-error"
            className="mt-2 flex items-start justify-between gap-2 rounded-lg bg-warning-soft px-2.5 py-1.5 text-2xs text-warning"
          >
            <span className="min-w-0 flex-1 break-all">无法读取 MCP 状态：{statusError}</span>
            <button
              type="button"
              data-testid="mcp-retry-btn"
              disabled={busyKey !== null || mcpQuery.isFetching}
              onClick={refresh}
              className="shrink-0 rounded-full px-2 font-medium text-ink underline-offset-2 transition-colors hover:text-ink-muted disabled:opacity-45"
            >
              重试
            </button>
          </div>
        )}
        {error && (
          <div role="alert" className="mt-2 rounded-lg bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
            {error}
          </div>
        )}
        {notice && !error && (
          <div className="mt-2 rounded-lg bg-success-soft px-2.5 py-1.5 text-2xs text-success">{notice}</div>
        )}

        {servers.length > 0 && (
          <ul className="mt-2.5 space-y-1" data-testid="runtime-mcp-server-list">
            {servers.map((server) => {
              const badge = mcpServerBadge(server.status);
              const enabledOn = server.status !== "disabled";
              const rowBusy = busyKey === server.name;
              return (
                <li
                  key={server.name}
                  data-testid={`runtime-mcp-server-${server.name}`}
                  className="rounded-xl px-2.5 py-2 transition-colors hover:bg-tile"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASSES[badge.dot]}`}
                    />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink" title={server.name}>
                      {server.name}
                    </span>
                    <span className="shrink-0 text-2xs text-ink-muted">{badge.label}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={enabledOn}
                      aria-label={`${enabledOn ? "停用" : "启用"} ${server.name}`}
                      data-testid={`mcp-toggle-${server.name}`}
                      disabled={rowBusy}
                      onClick={() =>
                        void run(
                          server.name,
                          () => api.toggleThreadMcpServer(threadId, server.name, !enabledOn),
                          `${server.name} 已${enabledOn ? "停用" : "启用"}`,
                        )
                      }
                      className={`relative h-4 w-7 shrink-0 rounded-full transition-colors disabled:opacity-45 ${
                        enabledOn ? "bg-accent" : "bg-tile-active"
                      }`}
                    >
                      <span
                        className={`absolute left-0.5 top-0.5 h-3 w-3 rounded-full transition-transform ${
                          enabledOn ? "translate-x-3 bg-on-accent" : "translate-x-0 bg-ink"
                        }`}
                      />
                    </button>
                  </div>
                  <div className="mt-1 flex items-center gap-2 pl-3.5">
                    <span className="min-w-0 flex-1 truncate text-2xs text-ink-faint">
                      {[
                        server.tools && server.tools.length > 0 ? `${server.tools.length} 个工具` : null,
                        server.source ? `来源 ${server.source}` : null,
                        server.server_version ? `v${server.server_version}` : null,
                      ]
                        .filter(Boolean)
                        .join("，") || "无工具信息"}
                    </span>
                    {server.status !== "disabled" && (
                      <button
                        type="button"
                        data-testid={`mcp-reconnect-${server.name}`}
                        disabled={busyKey !== null}
                        onClick={() =>
                          void run(
                            server.name,
                            () => api.reconnectThreadMcpServer(threadId, server.name),
                            `${server.name} 已重连`,
                          )
                        }
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-45"
                      >
                        {rowBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                        重连
                      </button>
                    )}
                  </div>
                  {server.error && (
                    <div
                      data-testid={`mcp-error-${server.name}`}
                      className="mt-1 ml-3.5 line-clamp-2 whitespace-pre-wrap break-all font-mono text-2xs text-danger"
                      title={server.error}
                    >
                      {server.error}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </AnchoredPopover>
    </>
  );
}
