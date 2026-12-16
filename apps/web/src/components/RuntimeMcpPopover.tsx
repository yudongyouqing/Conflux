import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  RuntimeId,
  RuntimeMcpPermissionMode,
  RuntimeMcpServerConfig,
  RuntimeMcpServerState,
  RuntimeMcpServerStatus,
} from "@conflux/shared";
import { Loader2, Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../api";
import { useThreadRuntimeMcp } from "../hooks";
import {
  getThreadEphemeralState,
  updateThreadEphemeralState,
} from "../thread-ephemeral-store";
import { AnchoredPopover } from "./AnchoredPopover";

const HOVER_OPEN_DELAY_MS = 150;
const HOVER_CLOSE_DELAY_MS = 100;

const STATE_LABELS: Record<RuntimeMcpServerState, string> = {
  connected: "已连接",
  configured: "已配置",
  failed: "连接失败",
  "needs-auth": "需要授权",
  pending: "连接中",
  disabled: "已停用",
};

const SCOPE_LABELS: Record<string, string> = {
  user: "全局",
  project: "项目",
  local: "本地",
};

/** Permission-mode options for one server (Claude only). */
const PERMISSION_MODE_OPTIONS: Array<{ value: RuntimeMcpPermissionMode; label: string }> = [
  { value: null, label: "继承" },
  { value: "default", label: "默认询问" },
  { value: "auto", label: "自动分类" },
];

type DotTone = "success" | "accent" | "warning" | "danger" | "muted";

const DOT_CLASSES: Record<DotTone, string> = {
  success: "bg-success",
  accent: "bg-accent",
  warning: "bg-warning",
  danger: "bg-danger",
  muted: "bg-ink/20",
};

/** One server's badge: status is written out, the dot only repeats it. */
export function mcpServerBadge(status: RuntimeMcpServerState): { label: string; dot: DotTone } {
  switch (status) {
    case "connected":
      return { label: STATE_LABELS.connected, dot: "success" };
    case "configured":
      return { label: STATE_LABELS.configured, dot: "accent" };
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
  /** Locally configured (not yet live-connected) active servers. */
  configured: number;
  /** Servers the user may need to act on (failed, pending, or waiting for auth). */
  attention: number;
  level: "ok" | "configured" | "warning" | "danger" | "empty";
}

/** Roll-up for the pill's dot: green when live-connected, accent when locally configured, red/amber on issues. */
export function mcpOverallHealth(servers: RuntimeMcpServerStatus[]): McpOverallHealth {
  let connected = 0;
  let configured = 0;
  let attention = 0;
  let failed = 0;
  for (const server of servers) {
    if (server.status === "connected") connected += 1;
    else if (server.status === "configured") configured += 1;
    else if (server.status === "disabled") continue;
    else {
      attention += 1;
      if (server.status === "failed") failed += 1;
    }
  }
  return {
    connected,
    configured,
    attention,
    level:
      attention === 0
        ? connected > 0
          ? "ok"
          : configured > 0
            ? "configured"
            : "empty"
        : failed > 0
          ? "danger"
          : "warning",
  };
}

const HEALTH_DOT: Record<McpOverallHealth["level"], DotTone> = {
  ok: "success",
  configured: "accent",
  danger: "danger",
  warning: "warning",
  empty: "muted",
};

interface RuntimeMcpPopoverProps {
  threadId: string;
  /** Interactive sessions expose the MCP surface (defaults to live-only when `live` is omitted). */
  enabled: boolean;
  /** Whether the runtime process is currently live (defaults to `enabled`). */
  live?: boolean;
  /** Whether a stopped managed thread can be woken directly from this popover. */
  canActivate?: boolean;
  /** Wake/resume callback for stopped managed sessions. */
  onActivate?: () => Promise<void>;
  /** Runtime of the thread: Claude gains dynamic servers + permission modes, Codex gains reload/OAuth. */
  runtime?: RuntimeId | null;
}

/** One pending dynamic-server row of the "添加 MCP" form. */
interface DraftServer {
  name: string;
  type: "stdio" | "http" | "sse";
  command: string;
  url: string;
}

const EMPTY_DRAFT: DraftServer = { name: "", type: "stdio", command: "", url: "" };

/**
 * Composer pill with the live session's MCP health and a frosted-glass panel to
 * reconnect/reload servers, enable/disable them, manage dynamic servers and
 * per-server permission overrides (Claude), and start OAuth logins.
 */
export function RuntimeMcpPopover({
  threadId,
  enabled,
  live,
  canActivate = false,
  onActivate,
  runtime,
}: RuntimeMcpPopoverProps) {
  const isLive = live ?? enabled;
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  // Query both live runtime status and local CLI MCP configs so offline threads
  // show real configured servers immediately without a "disconnected" wall.
  const mcpQuery = useThreadRuntimeMcp(threadId, enabled, open);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const scheduleHoverOpen = useCallback(
    (next: boolean) => {
      if (pinned) return;
      clearHoverTimer();
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setOpen(next);
      }, next ? HOVER_OPEN_DELAY_MS : HOVER_CLOSE_DELAY_MS);
    },
    [pinned, clearHoverTimer],
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [draft, setDraft] = useState<DraftServer>(EMPTY_DRAFT);
  // Names this panel added dynamically: only they can be removed again —
  // servers from settings files or plugins are managed by their owners.
  // Seeded from (and written back to) the per-thread ephemeral store so a
  // thread switch never forgets them or wipes them on the next apply.
  const [dynamicServers, setDynamicServers] = useState<Record<string, RuntimeMcpServerConfig>>(
    () => ({ ...(getThreadEphemeralState(threadId).dynamicMcpServers ?? {}) }),
  );
  const [permissionModes, setPermissionModes] = useState<Record<string, RuntimeMcpPermissionMode>>(
    () => ({ ...(getThreadEphemeralState(threadId).mcpPermissionModes ?? {}) }),
  );
  useEffect(() => {
    const stored = getThreadEphemeralState(threadId);
    setDynamicServers({ ...(stored.dynamicMcpServers ?? {}) });
    setPermissionModes({ ...(stored.mcpPermissionModes ?? {}) });
  }, [threadId]);
  const [inspectServer, setInspectServer] = useState<string | null>(null);
  const [resourceUri, setResourceUri] = useState("");
  const [resourceOutput, setResourceOutput] = useState<string | null>(null);
  const [toolName, setToolName] = useState("");
  const [toolArgs, setToolArgs] = useState("{}");
  const [toolOutput, setToolOutput] = useState<string | null>(null);

  const isClaude = runtime === "claude";
  const isCodex = runtime === "codex";
  const close = useCallback(() => {
    clearHoverTimer();
    setPinned(false);
    setOpen(false);
  }, [clearHoverTimer]);

  const servers = mcpQuery.data?.servers ?? [];
  const isLocalSnapshot = !isLive || mcpQuery.data?.source === "local";
  const supported = (mcpQuery.data?.supported ?? false) || servers.length > 0;
  const health = mcpOverallHealth(servers);
  const statusError = mcpQuery.data?.error ?? null;
  // "Could not read the status" is its own state: not healthy, not "no servers".
  const dotTone = statusError ? "muted" : HEALTH_DOT[health.level];

  const refresh = () => void qc.invalidateQueries({ queryKey: ["thread-mcp-servers", threadId] });

  const run = async (
    key: string,
    action: () => Promise<unknown>,
    successMessage: string,
  ): Promise<boolean> => {
    if (busyKey !== null) return false;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(successMessage);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusyKey(null);
      refresh();
    }
  };

  /** Replace the session's dynamic server set with the panel's current one. */
  const applyDynamicServers = async (
    next: Record<string, RuntimeMcpServerConfig>,
    successMessage: string,
  ): Promise<boolean> => {
    return run(
      "set-servers",
      async () => {
        const res = await api.setThreadMcpServers(threadId, next);
        if (!res.supported) throw new Error("当前会话不支持动态设置 MCP 服务器");
        if (res.error) throw new Error(res.error);
        setDynamicServers(next);
        updateThreadEphemeralState(threadId, { dynamicMcpServers: next });
        const failed = Object.entries(res.errors);
        if (failed.length > 0) {
          setError(failed.map(([name, msg]) => `${name}: ${msg}`).join("；"));
        }
        return res;
      },
      successMessage,
    );
  };

  const submitDraft = () => {
    const name = draft.name.trim();
    if (!name) {
      setError("请输入服务器名称");
      return;
    }
    const config: RuntimeMcpServerConfig =
      draft.type === "stdio"
        ? (() => {
            const [command, ...args] = draft.command.trim().split(/\s+/).filter(Boolean);
            return { type: "stdio", command, args };
          })()
        : { type: draft.type, url: draft.url.trim() };
    if (config.type === "stdio" && !config.command) {
      setError("请输入启动命令，例如 npx -y @modelcontextprotocol/server-filesystem");
      return;
    }
    if (config.type !== "stdio" && !config.url?.trim()) {
      setError("请输入服务器 URL");
      return;
    }
    void applyDynamicServers(
      { ...dynamicServers, [name]: config },
      `已添加 ${name}`,
    ).then((ok) => {
      if (ok) {
        setDraft(EMPTY_DRAFT);
        setShowAddForm(false);
      }
    });
  };

  if (!enabled) return null;
  // Live: only once the runtime actually answered with a supported MCP surface.
  // Offline: with locally configured servers, or as the wake-up entry point;
  // a dead "0 MCP" icon that vanishes on wake is worse than no pill at all.
  if (isLive ? !mcpQuery.data || !supported : servers.length === 0 && !canActivate) return null;

  const activeLocalCount = servers.filter((s) => s.status !== "disabled").length;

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
        onMouseEnter={() => scheduleHoverOpen(true)}
        onMouseLeave={() => scheduleHoverOpen(false)}
        onClick={() => {
          clearHoverTimer();
          setOpen((prev) => {
            const next = pinned ? !prev : true;
            setPinned(next);
            return next;
          });
        }}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            clearHoverTimer();
            setPinned(true);
            setOpen(true);
          }
        }}
        className={`relative inline-flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
          open ? "bg-tile-active text-ink" : "text-ink-muted hover:bg-tile-hover hover:text-ink"
        }`}
      >
        <Plug className="h-3.5 w-3.5" />
        <span
          data-testid="runtime-mcp-dot"
          className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${DOT_CLASSES[dotTone]}`}
        />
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
        <div
          onMouseEnter={() => clearHoverTimer()}
          onMouseLeave={() => scheduleHoverOpen(false)}
        >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold text-ink">MCP 服务器</div>
            <div className="mt-0.5 text-2xs text-ink-muted">
              {statusError
                ? "暂时无法读取状态"
                : servers.length === 0
                  ? "未检测到 MCP 服务器"
                  : isLocalSnapshot
                    ? `本机已配置 ${activeLocalCount} / ${servers.length} 个`
                    : `${health.connected} / ${servers.length} 已连接${
                        health.attention > 0 ? `，${health.attention} 个需要处理` : ""
                      }`}
            </div>
          </div>
          {!isLive && canActivate && onActivate ? (
            <button
              type="button"
              data-testid="mcp-activate-btn"
              disabled={activating}
              onClick={() => {
                setActivating(true);
                setError(null);
                void onActivate()
                  .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                  .finally(() => setActivating(false));
              }}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-accent px-2.5 text-2xs font-medium text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-45"
            >
              {activating ? "连接中…" : "连接会话"}
            </button>
          ) : (isClaude || isCodex) ? (
            <button
              type="button"
              data-testid="mcp-reload-skills-btn"
              disabled={!isLive || busyKey !== null}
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
          ) : null}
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
                    {isLive && isClaude && (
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
                    )}
                  </div>
                  <div className="mt-1 flex items-center gap-2 pl-3.5">
                    <span className="min-w-0 flex-1 truncate text-2xs text-ink-faint">
                      {[
                        server.tools && server.tools.length > 0 ? `${server.tools.length} 个工具` : null,
                        server.scope ? (SCOPE_LABELS[server.scope] ?? server.scope) : null,
                        server.source ? server.source : null,
                        server.server_version ? `v${server.server_version}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "本机配置"}
                    </span>
                    {server.status === "needs-auth" && isLive && isCodex && (
                      <button
                        type="button"
                        data-testid={`mcp-oauth-${server.name}`}
                        disabled={busyKey !== null}
                        onClick={() =>
                          void run(
                            server.name,
                            async () => {
                              const res = await api.mcpServerOauthLogin(threadId, server.name);
                              if (!res.supported) throw new Error("当前会话不支持 MCP OAuth 登录");
                              if (res.authorization_url) {
                                try {
                                  const parsed = new URL(res.authorization_url);
                                  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
                                    window.open(parsed.href, "_blank", "noopener,noreferrer");
                                  }
                                } catch {
                                  // ignore unsafe/malformed OAuth URL
                                }
                              }
                              return res;
                            },
                            "已发起 OAuth 登录（请在浏览器完成授权）",
                          )
                        }
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-warning/60 px-2 text-2xs font-medium text-warning transition-colors hover:bg-warning-soft disabled:opacity-45"
                      >
                        {rowBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plug className="h-3 w-3" />}
                        OAuth 登录
                      </button>
                    )}
                    {server.status === "connected" && isLive && (
                      <button
                        type="button"
                        data-testid={`mcp-inspect-${server.name}`}
                        onClick={() => {
                          if (inspectServer === server.name) {
                            setInspectServer(null);
                          } else {
                            setInspectServer(server.name);
                            setResourceUri("");
                            setResourceOutput(null);
                            const firstTool = server.tools?.[0];
                            setToolName(
                              typeof firstTool === "string"
                                ? firstTool
                                : ((firstTool as { name?: string } | undefined)?.name ?? ""),
                            );
                            setToolArgs("{}");
                            setToolOutput(null);
                          }
                        }}
                        className="inline-flex h-6 shrink-0 items-center rounded-full border border-line-strong px-2 text-2xs font-medium text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                      >
                        {inspectServer === server.name ? "收起" : isCodex ? "工具/资源" : "读资源"}
                      </button>
                    )}
                    {isLive && server.status !== "disabled" && (
                      <button
                        type="button"
                        data-testid={`mcp-reconnect-${server.name}`}
                        disabled={busyKey !== null}
                        onClick={() =>
                          void run(
                            server.name,
                            () => api.reconnectThreadMcpServer(threadId, server.name),
                            isCodex ? `已重载 MCP 配置` : `${server.name} 已重连`,
                          )
                        }
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-45"
                      >
                        {rowBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                        {isCodex ? "重载配置" : "重连"}
                      </button>
                    )}
                    {isClaude && dynamicServers[server.name] && (
                      <button
                        type="button"
                        data-testid={`mcp-remove-${server.name}`}
                        disabled={busyKey !== null}
                        aria-label={`移除 ${server.name}`}
                        onClick={() => {
                          const next = { ...dynamicServers };
                          delete next[server.name];
                          void applyDynamicServers(next, `已移除 ${server.name}`);
                        }}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-danger transition-colors hover:bg-danger-soft disabled:opacity-45"
                      >
                        {rowBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                        移除
                      </button>
                    )}
                  </div>
                  {isLive && isClaude && server.status !== "disabled" && (
                    <div className="mt-1 flex items-center gap-1.5 pl-3.5" data-testid={`mcp-permission-${server.name}`}>
                      <span className="shrink-0 text-2xs text-ink-faint">权限</span>
                      <div className="inline-flex overflow-hidden rounded-full border border-line-strong">
                        {PERMISSION_MODE_OPTIONS.map((opt) => {
                          const active = (permissionModes[server.name] ?? null) === opt.value;
                          return (
                            <button
                              key={opt.label}
                              type="button"
                              data-testid={`mcp-permission-${server.name}-${opt.label}`}
                              disabled={busyKey !== null}
                              onClick={() =>
                                void run(
                                  `perm-${server.name}`,
                                async () => {
                                  const res = await api.setThreadMcpPermissionMode(
                                    threadId,
                                    server.name,
                                    opt.value,
                                  );
                                  if (!res.supported) throw new Error("当前会话不支持按服务器设置权限模式");
                                  setPermissionModes((prev) => {
                                    const next = { ...prev, [server.name]: opt.value };
                                    updateThreadEphemeralState(threadId, {
                                      mcpPermissionModes: next,
                                    });
                                    return next;
                                  });
                                  return res;
                                },
                                `${server.name} 权限已设为${opt.label}`,
                                )
                              }
                              className={`px-1.5 py-0.5 text-2xs transition-colors ${
                                active ? "bg-tile-active font-medium text-ink" : "text-ink-faint hover:text-ink"
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {server.error && (
                    <div
                      data-testid={`mcp-error-${server.name}`}
                      className="mt-1 ml-3.5 line-clamp-2 whitespace-pre-wrap break-all font-mono text-2xs text-danger"
                      title={server.error}
                    >
                      {server.error}
                    </div>
                  )}
                  {inspectServer === server.name && server.status === "connected" && isLive && (
                    <div
                      data-testid={`mcp-inspector-${server.name}`}
                      className="mt-2 ml-3.5 space-y-2 rounded-lg border border-line bg-surface p-2 text-2xs"
                    >
                      <div className="space-y-1">
                        <div className="font-medium text-ink-muted">读取 MCP 资源 (URI)</div>
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            data-testid={`mcp-resource-uri-${server.name}`}
                            value={resourceUri}
                            onChange={(e) => setResourceUri(e.target.value)}
                            placeholder="resource://..."
                            className="h-6 min-w-0 flex-1 rounded border border-line bg-elev px-1.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                          />
                          <button
                            type="button"
                            data-testid={`mcp-resource-read-${server.name}`}
                            disabled={busyKey !== null || !resourceUri.trim()}
                            onClick={() =>
                              void run(
                                `res-${server.name}`,
                                async () => {
                                  const res = await api.readThreadMcpResource(
                                    threadId,
                                    server.name,
                                    resourceUri.trim(),
                                  );
                                  if (!res.supported) throw new Error("当前会话不支持读取 MCP 资源");
                                  if (res.error) throw new Error(res.error);
                                  const text = res.contents
                                    .map((c) => c.text ?? (c.blob ? `[binary ${c.blob.length} chars]` : c.uri))
                                    .join("\n");
                                  setResourceOutput(text || "(空内容)");
                                  return res;
                                },
                                "已读取资源",
                              )
                            }
                            className="h-6 shrink-0 rounded border border-line-strong bg-paper px-2 text-2xs text-ink hover:bg-tile-hover disabled:opacity-45"
                          >
                            读取
                          </button>
                        </div>
                        {resourceOutput !== null && (
                          <pre
                            data-testid={`mcp-resource-output-${server.name}`}
                            className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-elev p-1.5 font-mono text-2xs text-ink-muted"
                          >
                            {resourceOutput}
                          </pre>
                        )}
                      </div>

                      {isCodex && (
                        <div className="space-y-1 border-t border-line pt-2">
                          <div className="font-medium text-ink-muted">直接调用 MCP 工具</div>
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              data-testid={`mcp-tool-name-${server.name}`}
                              value={toolName}
                              onChange={(e) => setToolName(e.target.value)}
                              placeholder="工具名称…"
                              className="h-6 min-w-0 flex-1 rounded border border-line bg-elev px-1.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                            />
                            <button
                              type="button"
                              data-testid={`mcp-tool-call-${server.name}`}
                              disabled={busyKey !== null || !toolName.trim()}
                              onClick={() =>
                                void run(
                                  `call-${server.name}`,
                                  async () => {
                                    let parsedArgs: unknown = {};
                                    if (toolArgs.trim()) {
                                      try {
                                        parsedArgs = JSON.parse(toolArgs);
                                      } catch {
                                        throw new Error("参数必须为合法 JSON");
                                      }
                                    }
                                    const res = await api.callThreadMcpTool(
                                      threadId,
                                      server.name,
                                      toolName.trim(),
                                      parsedArgs,
                                    );
                                    if (!res.supported) throw new Error("当前会话不支持直接调用 MCP 工具");
                                    if (res.error) throw new Error(res.error);
                                    setToolOutput(
                                      JSON.stringify(res.structured_content ?? res.content ?? res, null, 2),
                                    );
                                    return res;
                                  },
                                  `已调用 ${toolName.trim()}`,
                                )
                              }
                              className="h-6 shrink-0 rounded bg-accent px-2 text-2xs font-medium text-on-accent hover:bg-accent-deep disabled:opacity-45"
                            >
                              调用
                            </button>
                          </div>
                          <input
                            type="text"
                            data-testid={`mcp-tool-args-${server.name}`}
                            value={toolArgs}
                            onChange={(e) => setToolArgs(e.target.value)}
                            placeholder='JSON 参数，如 {"query":"test"}'
                            className="h-6 w-full rounded border border-line bg-elev px-1.5 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                          />
                          {toolOutput !== null && (
                            <pre
                              data-testid={`mcp-tool-output-${server.name}`}
                              className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-elev p-1.5 font-mono text-2xs text-ink-muted"
                            >
                              {toolOutput}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {isLive && isClaude && (
          <div className="mt-2.5 border-t border-line/60 pt-2">
            {showAddForm ? (
              <div className="space-y-1.5" data-testid="mcp-add-form">
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    data-testid="mcp-add-name"
                    value={draft.name}
                    onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                    placeholder="名称（如 filesystem）"
                    className="h-7 min-w-0 flex-1 rounded-md border border-line-strong bg-elev px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                  />
                  <div className="inline-flex overflow-hidden rounded-full border border-line-strong">
                    {(["stdio", "http", "sse"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        data-testid={`mcp-add-type-${t}`}
                        onClick={() => setDraft((d) => ({ ...d, type: t }))}
                        className={`px-2 py-0.5 text-2xs transition-colors ${
                          draft.type === t ? "bg-tile-active font-medium text-ink" : "text-ink-faint hover:text-ink"
                        }`}
                      >
                        {t === "stdio" ? "命令" : t.toUpperCase()}
                      </button>
                    ))}
                  </div>
                </div>
                {draft.type === "stdio" ? (
                  <input
                    type="text"
                    data-testid="mcp-add-command"
                    value={draft.command}
                    onChange={(e) => setDraft((d) => ({ ...d, command: e.target.value }))}
                    placeholder="启动命令，如 npx -y @modelcontextprotocol/server-filesystem /tmp"
                    className="h-7 w-full rounded-md border border-line-strong bg-elev px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                  />
                ) : (
                  <input
                    type="text"
                    data-testid="mcp-add-url"
                    value={draft.url}
                    onChange={(e) => setDraft((d) => ({ ...d, url: e.target.value }))}
                    placeholder="https://example.com/mcp"
                    className="h-7 w-full rounded-md border border-line-strong bg-elev px-2 font-mono text-2xs text-ink focus:border-ink focus:outline-none"
                  />
                )}
                <div className="flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    data-testid="mcp-add-cancel"
                    onClick={() => {
                      setShowAddForm(false);
                      setDraft(EMPTY_DRAFT);
                    }}
                    className="h-6 rounded-full px-2 text-2xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="mcp-add-submit"
                    disabled={busyKey !== null}
                    onClick={() => submitDraft()}
                    className="inline-flex h-6 items-center gap-1 rounded-full bg-accent px-2.5 text-2xs font-medium text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-45"
                  >
                    {busyKey === "set-servers" ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                    添加
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="mcp-add-btn"
                onClick={() => setShowAddForm(true)}
                className="inline-flex h-6 items-center gap-1 rounded-full border border-line-strong px-2 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
              >
                <Plus className="h-3 w-3" />
                添加 MCP
              </button>
            )}
          </div>
        )}
        </div>
      </AnchoredPopover>
    </>
  );
}
