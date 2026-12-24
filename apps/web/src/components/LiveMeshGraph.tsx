import { useMemo, useRef, useState } from "react";
import {
  WEB_CONSOLE_ID,
  type Graph,
  type GraphNode,
  type IncomingCallMode,
  type Message,
} from "@conflux/shared";
import {
  ArrowLeftRight,
  AtSign,
  Check,
  ChevronDown,
  Folder,
  MessageSquare,
  Network,
  PhoneOff,
  Send,
  X,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useSettings } from "../hooks";
import { incomingModeClass, incomingModeLabel } from "./call-mode";
import { RuntimeBadge, RuntimeGlyph, runtimeDisplayLabel } from "./brand-icons";

export { incomingModeClass, incomingModeLabel };

interface LiveMeshGraphProps {
  graph: Graph;
  activeCalls: Message[];
  allCalls: Message[];
  localHostname: string;
  onEnterWorkspace: (threadId: string) => void;
}

const NODE_W = 246;
const NODE_H = 114;
const HOST_PAD_X = 16;
const DIR_PAD_X = 12;
const DIR_HEADER_H = 26;
const HOST_HEADER_H = 34;

type GraphViewMode = "graph" | "board";
type BoardFilter = "all" | "awaiting_approval" | "active" | "replied";

function nextIncomingMode(current: IncomingCallMode): IncomingCallMode {
  if (current === "auto") return "ask";
  if (current === "ask") return "dnd";
  return "auto";
}

function isCallActive(status: Message["status"]): boolean {
  return status === "pending" || status === "seen" || status === "awaiting_approval";
}

interface PositionedHost {
  host: string;
  isRemote: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  dirs: Array<{
    dirPath: string;
    x: number;
    y: number;
    w: number;
    h: number;
    nodes: Array<{ node: GraphNode; x: number; y: number }>;
  }>;
}

interface DirectedEdgeBundle {
  key: string;
  from: string;
  to: string;
  calls: Message[];
  latest: Message;
  awaitingCall: Message | null;
  hasActive: boolean;
}

export function LiveMeshGraph({
  graph,
  activeCalls,
  allCalls,
  localHostname,
  onEnterWorkspace,
}: LiveMeshGraphProps) {
  const qc = useQueryClient();
  const [viewMode, setViewMode] = useState<GraphViewMode>("graph");
  const [boardFilter, setBoardFilter] = useState<BoardFilter>("all");
  const [selectedCallId, setSelectedCallId] = useState<number | null>(null);
  const [expandedContextIds, setExpandedContextIds] = useState<Record<number, boolean>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  // Call actions (approve / hangup / mode switch) report failures here instead
  // of dying as unhandled rejections — e.g. 409 races handled in another tab.
  const [actionError, setActionError] = useState<string | null>(null);
  // Configured guardrail cap for the hop counter in the drawer header.
  const settingsQuery = useSettings();
  const maxAutonomousHops = settingsQuery.data?.settings?.max_autonomous_hops ?? null;

  // Drawer direct follow-up composer state
  const [drawerReversed, setDrawerReversed] = useState(false);
  const [drawerDraft, setDrawerDraft] = useState("");
  const [drawerSending, setDrawerSending] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  // Bottom quick-@ dispatch bar state
  const [dispatchFrom, setDispatchFrom] = useState<string>(WEB_CONSOLE_ID);
  const [dispatchTo, setDispatchTo] = useState<string>("");
  const [dispatchPrompt, setDispatchPrompt] = useState("");
  const [dispatchSending, setDispatchSending] = useState(false);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const dispatchInputRef = useRef<HTMLInputElement | null>(null);

  // Rule 1: strictly show live active nodes; offline/stopped/disconnected nodes stay hidden.
  const liveNodes = useMemo(
    () =>
      graph.nodes.filter(
        (n) => n.kind !== "console" && n.live !== false && n.state !== "stopped",
      ),
    [graph.nodes],
  );

  const nodeById = useMemo(
    () => new Map(liveNodes.map((n) => [n.id, n])),
    [liveNodes],
  );

  // Organize live nodes strictly as Host -> Directory -> Session with deterministic coordinates.
  const layout = useMemo(() => {
    const localLabel = localHostname || "localhost";
    const isLocalHostLabel = (h: string | null | undefined) =>
      !h?.trim() ||
      h.trim().toLowerCase() === "localhost" ||
      h.trim().toLowerCase() === localLabel.toLowerCase();
    const byHost = new Map<
      string,
      { display: string; isRemote: boolean; dirs: Map<string, GraphNode[]> }
    >();
    for (const node of liveNodes) {
      const key = node.remote_node_id
        ? `node:${node.remote_node_id}`
        : isLocalHostLabel(node.host)
          ? "local"
          : `host:${(node.host || "unknown").trim().toLowerCase()}`;
      let entry = byHost.get(key);
      if (!entry) {
        entry = {
          display: key === "local" ? localLabel : node.host || "unknown host",
          isRemote: key !== "local",
          dirs: new Map(),
        };
        byHost.set(key, entry);
      }
      const dir = node.workdir || "workspace";
      const list = entry.dirs.get(dir) ?? [];
      list.push(node);
      entry.dirs.set(dir, list);
    }

    const hostKeys = Array.from(byHost.keys()).sort(
      (a, b) => Number(byHost.get(a)!.isRemote) - Number(byHost.get(b)!.isRemote),
    );

    const hosts: PositionedHost[] = [];
    const nodePos = new Map<string, { x: number; y: number }>();

    const hostColW = NODE_W + HOST_PAD_X * 2 + DIR_PAD_X * 2;
    const hostGapX = 152;
    let cursorX = 24;
    let maxCanvasH = 540;

    for (const h of hostKeys) {
      const { display, isRemote, dirs: dirsMap } = byHost.get(h)!;
      const dirsOut: PositionedHost["dirs"] = [];
      let cursorY = 24 + HOST_HEADER_H;

      for (const [dirPath, nodesInDir] of dirsMap.entries()) {
        const dirX = cursorX + HOST_PAD_X;
        const dirY = cursorY;
        const dirW = hostColW - HOST_PAD_X * 2;
        const placedNodes: Array<{ node: GraphNode; x: number; y: number }> = [];
        let nodeY = dirY + DIR_HEADER_H + 8;

        for (const node of nodesInDir) {
          const nx = dirX + DIR_PAD_X;
          placedNodes.push({ node, x: nx, y: nodeY });
          nodePos.set(node.id, { x: nx, y: nodeY });
          nodeY += NODE_H + 14;
        }

        const dirH = Math.max(nodeY - dirY + 2, 148);
        dirsOut.push({ dirPath, x: dirX, y: dirY, w: dirW, h: dirH, nodes: placedNodes });
        cursorY += dirH + 14;
      }

      const hostH = Math.max(cursorY - 24 + 8, 220);
      hosts.push({
        host: display,
        isRemote,
        x: cursorX,
        y: 24,
        w: hostColW,
        h: hostH,
        dirs: dirsOut,
      });
      maxCanvasH = Math.max(maxCanvasH, hostH + 48);
      cursorX += hostColW + hostGapX;
    }

    const canvasW = Math.max(cursorX + 40, 760);
    return { hosts, nodePos, canvasW, canvasH: maxCanvasH };
  }, [liveNodes, localHostname]);

  // Group visible live-node calls by directed pair so each active pair draws one crisp edge.
  const edgeBundles = useMemo<DirectedEdgeBundle[]>(() => {
    const allowedEdgePairs = new Set(graph.edges.map((e) => `${e.from}->${e.to}`));
    const candidates = allCalls.filter((c) => {
      if (!layout.nodePos.has(c.from_session) || !layout.nodePos.has(c.to_session)) return false;
      if (isCallActive(c.status)) return true;
      if (allowedEdgePairs.size > 0) {
        return allowedEdgePairs.has(`${c.from_session}->${c.to_session}`);
      }
      return true;
    });
    const byPair = new Map<string, Message[]>();
    for (const c of candidates) {
      const key = `${c.from_session}->${c.to_session}`;
      const list = byPair.get(key) ?? [];
      list.push(c);
      byPair.set(key, list);
    }
    const bundles: DirectedEdgeBundle[] = [];
    for (const [key, calls] of byPair.entries()) {
      const sorted = [...calls].sort((a, b) => a.id - b.id);
      const latest = sorted[sorted.length - 1];
      const awaitingCall = [...sorted].reverse().find((c) => c.status === "awaiting_approval") ?? null;
      bundles.push({
        key,
        from: latest.from_session,
        to: latest.to_session,
        calls: sorted,
        latest,
        awaitingCall,
        hasActive: sorted.some((c) => isCallActive(c.status)),
      });
    }
    return bundles;
  }, [allCalls, graph.edges, layout.nodePos]);

  // Board view: chronological stream of calls touching any currently live node.
  const boardCalls = useMemo(() => {
    const liveOnly = allCalls.filter(
      (c) => nodeById.has(c.from_session) || nodeById.has(c.to_session),
    );
    if (boardFilter === "awaiting_approval") {
      return liveOnly.filter((c) => c.status === "awaiting_approval");
    }
    if (boardFilter === "active") {
      return liveOnly.filter((c) => isCallActive(c.status));
    }
    if (boardFilter === "replied") {
      return liveOnly.filter((c) => c.status === "replied");
    }
    return liveOnly;
  }, [allCalls, boardFilter, nodeById]);

  const selectedCall = useMemo(() => {
    if (selectedCallId === null) return null;
    return allCalls.find((c) => c.id === selectedCallId) ?? null;
  }, [allCalls, selectedCallId]);

  // Full bidirectional A <-> B data stream for the opened edge drawer.
  const selectedEdgeStream = useMemo(() => {
    if (!selectedCall) return [];
    const a = selectedCall.from_session;
    const b = selectedCall.to_session;
    return allCalls
      .filter(
        (c) =>
          (c.from_session === a && c.to_session === b) ||
          (c.from_session === b && c.to_session === a),
      )
      .sort((x, y) => x.id - y.id);
  }, [allCalls, selectedCall]);

  const effectiveDispatchTo = useMemo(() => {
    if (dispatchTo && nodeById.has(dispatchTo) && dispatchTo !== dispatchFrom) {
      return dispatchTo;
    }
    return liveNodes.find((n) => n.id !== dispatchFrom)?.id ?? liveNodes[0]?.id ?? "";
  }, [dispatchFrom, dispatchTo, liveNodes, nodeById]);

  const invalidateMesh = () => {
    void qc.invalidateQueries({ queryKey: ["mesh-calls"] });
    void qc.invalidateQueries({ queryKey: ["graph"] });
    void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
  };

  const handleCycleCallMode = async (node: GraphNode) => {
    const next = nextIncomingMode(node.incoming_call_mode ?? "auto");
    setActionError(null);
    try {
      await api.setIncomingCallMode(node.id, next);
      invalidateMesh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApproveCall = async (callId: number) => {
    setBusyId(callId);
    setActionError(null);
    try {
      await api.approveMeshCall(callId);
      invalidateMesh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleHangupCall = async (callId: number) => {
    setBusyId(callId);
    setActionError(null);
    try {
      await api.hangupMeshCall(callId);
      invalidateMesh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleQuickCallNode = (targetId: string) => {
    setDispatchTo(targetId);
    if (dispatchFrom === targetId) {
      setDispatchFrom(WEB_CONSOLE_ID);
    }
    setDispatchError(null);
    dispatchInputRef.current?.focus();
  };

  const handleQuickDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = dispatchPrompt.trim();
    if (!q || !effectiveDispatchTo || dispatchSending) return;
    setDispatchSending(true);
    setDispatchError(null);
    try {
      const res = await api.createMeshCall({
        from_thread: dispatchFrom,
        to_thread: effectiveDispatchTo,
        question: q,
      });
      setDispatchPrompt("");
      invalidateMesh();
      if (res.message?.id) {
        setSelectedCallId(res.message.id);
        setDrawerReversed(false);
      }
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : String(err));
    } finally {
      setDispatchSending(false);
    }
  };

  const handleDrawerFollowup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCall || drawerSending) return;
    const q = drawerDraft.trim();
    if (!q) return;
    const fromId = drawerReversed ? selectedCall.to_session : selectedCall.from_session;
    const toId = drawerReversed ? selectedCall.from_session : selectedCall.to_session;
    if (!toId || toId === WEB_CONSOLE_ID) return;
    setDrawerSending(true);
    setDrawerError(null);
    try {
      const res = await api.createMeshCall({
        from_thread: fromId,
        to_thread: toId,
        question: q,
      });
      setDrawerDraft("");
      invalidateMesh();
      if (res.message?.id) {
        setSelectedCallId(res.message.id);
      }
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrawerSending(false);
    }
  };

  const displayName = (id: string, fallback?: string | null) => {
    if (id === WEB_CONSOLE_ID) return "控制台";
    return nodeById.get(id)?.name || fallback || id.slice(0, 8);
  };

  const dirBasename = (dirPath: string) => {
    const parts = dirPath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || dirPath;
  };

  const callStatusLabel = (status: string) => {
    if (status === "awaiting_approval") return "待放行";
    if (status === "replied") return "已回复";
    if (status === "cancelled") return "已挂断";
    return "处理中";
  };

  const awaitingCount = activeCalls.filter((c) => c.status === "awaiting_approval").length;

  return (
    <section
      data-testid="live-mesh-graph"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface"
    >
      {/* Top Bar: Status + Graph / Board Toggle */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line bg-paper px-4">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
          <h1 className="m-0 whitespace-nowrap text-[13px] font-semibold text-ink">
            {viewMode === "board" ? "协作消息流" : "实时会话图谱"}
          </h1>
          <span className="rounded bg-success-soft px-1.5 py-0.5 font-mono text-2xs tabular-nums text-success">
            {liveNodes.length} 在线
          </span>
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-2xs tabular-nums ${
              activeCalls.length > 0 ? "bg-info-soft text-info" : "bg-tile text-ink-faint"
            }`}
          >
            {activeCalls.length} 活跃流
          </span>
          {awaitingCount > 0 && (
            <span className="rounded bg-warning-soft px-1.5 py-0.5 font-mono text-2xs tabular-nums text-warning">
              {awaitingCount} 待放行
            </span>
          )}
        </div>

        <div
          role="tablist"
          aria-label="图谱与消息流视图切换"
          className="inline-flex shrink-0 items-center rounded-lg border border-line bg-elev p-0.5 text-2xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "graph"}
            data-testid="mesh-view-graph-btn"
            onClick={() => setViewMode("graph")}
            className={`inline-flex h-6 items-center gap-1 rounded-md px-2.5 font-medium transition-colors ${
              viewMode === "graph"
                ? "bg-surface text-ink shadow-card"
                : "text-ink-muted hover:text-ink"
            }`}
          >
            <Network className="h-3 w-3" />
            <span>图谱</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "board"}
            data-testid="mesh-view-board-btn"
            onClick={() => setViewMode("board")}
            className={`inline-flex h-6 items-center gap-1 rounded-md px-2.5 font-medium transition-colors ${
              viewMode === "board"
                ? "bg-surface text-ink shadow-card"
                : "text-ink-muted hover:text-ink"
            }`}
          >
            <MessageSquare className="h-3 w-3" />
            <span>消息流</span>
          </button>
        </div>
      </header>

      {/* Transient call-action failure feedback (approve / hangup / mode switch) */}
      {actionError && (
        <div
          role="alert"
          data-testid="mesh-action-error"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-danger-soft px-4 py-1.5 text-2xs text-danger"
        >
          <span className="min-w-0 break-words">{actionError}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setActionError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-danger/10"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Main Area: Graph Canvas OR Chronological Swarm Board */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {viewMode === "graph" ? (
            <div className="cfx-dot-grid relative flex-1 overflow-auto overscroll-contain">
              {liveNodes.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
                  <div className="text-sm font-semibold text-ink">暂无在线会话</div>
                  <p className="max-w-sm text-xs text-ink-faint">
                    启动本机会话或连接 Tailscale 远程节点后，活跃会话与 `@` 数据流会实时呈现在这里。
                  </p>
                </div>
              ) : (
                <div
                  className="relative"
                  style={{ width: layout.canvasW, height: layout.canvasH }}
                >
                  {/* Host & Directory Zones */}
                  {layout.hosts.map((h) => (
                    <div key={h.host}>
                      <div
                        className={`pointer-events-none absolute rounded-xl border border-dashed p-2.5 ${
                          h.isRemote
                            ? "border-info/40 bg-surface/45"
                            : "border-line-strong bg-surface/45"
                        }`}
                        style={{ left: h.x, top: h.y, width: h.w, height: h.h }}
                      >
                        <div
                          className={`flex items-center gap-1.5 text-2xs font-semibold ${
                            h.isRemote ? "text-info" : "text-ink-muted"
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              h.isRemote ? "bg-info" : "bg-success"
                            }`}
                          />
                          <span>
                            {h.host} · {h.isRemote ? "远程 Tailscale/LAN" : "本机"}
                          </span>
                        </div>
                      </div>

                      {h.dirs.map((d) => (
                        <div
                          key={`${h.host}:${d.dirPath}`}
                          className="pointer-events-none absolute rounded-lg bg-rail/55 px-2.5 py-1.5"
                          style={{ left: d.x, top: d.y, width: d.w, height: d.h }}
                        >
                          <div
                            title={d.dirPath}
                            className="pointer-events-auto flex items-center gap-1.5 truncate text-2xs font-medium text-ink-muted"
                          >
                            <Folder className="h-3 w-3 shrink-0 text-ink-faint" />
                            <span className="truncate">{dirBasename(d.dirPath)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ))}

                  {/* Flowing Call Edges SVG (clickable stroke hit area) */}
                  <svg
                    className="pointer-events-none absolute inset-0 z-[4]"
                    width={layout.canvasW}
                    height={layout.canvasH}
                  >
                    <defs>
                      <marker
                        id="mesh-arr-green"
                        markerWidth="7"
                        markerHeight="7"
                        refX="6"
                        refY="3.5"
                        orient="auto"
                      >
                        <path d="M0,0 L7,3.5 L0,7 Z" fill="rgb(var(--tk-success))" />
                      </marker>
                      <marker
                        id="mesh-arr-info"
                        markerWidth="7"
                        markerHeight="7"
                        refX="6"
                        refY="3.5"
                        orient="auto"
                      >
                        <path d="M0,0 L7,3.5 L0,7 Z" fill="rgb(var(--tk-info))" />
                      </marker>
                      <marker
                        id="mesh-arr-amber"
                        markerWidth="7"
                        markerHeight="7"
                        refX="6"
                        refY="3.5"
                        orient="auto"
                      >
                        <path d="M0,0 L7,3.5 L0,7 Z" fill="rgb(var(--tk-warning))" />
                      </marker>
                    </defs>

                    {edgeBundles.map((bundle, idx) => {
                      const pFrom = layout.nodePos.get(bundle.from)!;
                      const pTo = layout.nodePos.get(bundle.to)!;
                      const goingRight = pTo.x >= pFrom.x;
                      const x1 = goingRight ? pFrom.x + NODE_W : pFrom.x;
                      const y1 = pFrom.y + NODE_H * 0.45 + (idx % 3) * 8;
                      const x2 = goingRight ? pTo.x : pTo.x + NODE_W;
                      const y2 = pTo.y + NODE_H * 0.55 + (idx % 3) * 8;
                      const dx = Math.max(Math.abs(x2 - x1) * 0.45, 56);
                      const d = `M ${x1} ${y1} C ${x1 + (goingRight ? dx : -dx)} ${y1}, ${
                        x2 + (goingRight ? -dx : dx)
                      } ${y2}, ${x2} ${y2}`;
                      const isWaiting = bundle.awaitingCall !== null;
                      const strokeVar = isWaiting
                        ? "rgb(var(--tk-warning))"
                        : bundle.hasActive
                          ? "rgb(var(--tk-info))"
                          : "rgb(var(--tk-success))";
                      const marker = isWaiting
                        ? "url(#mesh-arr-amber)"
                        : bundle.hasActive
                          ? "url(#mesh-arr-info)"
                          : "url(#mesh-arr-green)";
                      const focusId = bundle.awaitingCall?.id ?? bundle.latest.id;
                      const isSelected = selectedCall?.id === focusId;
                      return (
                        <g key={bundle.key}>
                          <path
                            d={d}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={16}
                            style={{ pointerEvents: "stroke" }}
                            className="cursor-pointer"
                            onClick={() => {
                              setSelectedCallId(focusId);
                              setDrawerReversed(false);
                            }}
                          />
                          <path
                            d={d}
                            fill="none"
                            stroke={strokeVar}
                            strokeOpacity={isSelected ? 0.34 : 0.18}
                            strokeWidth={isSelected ? 7 : 5}
                          />
                          <path
                            d={d}
                            fill="none"
                            stroke={strokeVar}
                            strokeWidth={isSelected ? 2.5 : 2}
                            className={bundle.hasActive ? "cfx-edge-flow" : ""}
                            markerEnd={marker}
                          />
                        </g>
                      );
                    })}
                  </svg>

                  {/* Edge Midpoint Pills */}
                  {edgeBundles.map((bundle, idx) => {
                    const pFrom = layout.nodePos.get(bundle.from)!;
                    const pTo = layout.nodePos.get(bundle.to)!;
                    const goingRight = pTo.x >= pFrom.x;
                    const x1 = goingRight ? pFrom.x + NODE_W : pFrom.x;
                    const x2 = goingRight ? pTo.x : pTo.x + NODE_W;
                    const mx = (x1 + x2) / 2;
                    const my = (pFrom.y + pTo.y) / 2 + NODE_H * 0.5 + (idx % 3) * 24 - 16;
                    const displayCall = bundle.awaitingCall ?? bundle.latest;
                    const isWaiting = bundle.awaitingCall !== null;
                    return (
                      <div
                        key={`pill-${bundle.key}`}
                        data-testid={`mesh-edge-pill-${displayCall.id}`}
                        role="button"
                        tabIndex={0}
                        aria-label={`查看协作数据流：${displayCall.question.slice(0, 32)}`}
                        onClick={() => {
                          setSelectedCallId(displayCall.id);
                          setDrawerReversed(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedCallId(displayCall.id);
                            setDrawerReversed(false);
                          }
                        }}
                        style={{ left: mx, top: my }}
                        className={`absolute z-10 inline-flex min-h-6 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border bg-surface px-2.5 py-1 text-2xs shadow-raised transition-colors hover:border-ink ${
                          isWaiting
                            ? "border-warning"
                            : bundle.hasActive
                              ? "border-info"
                              : "border-success"
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            isWaiting
                              ? "bg-warning animate-pulse"
                              : bundle.hasActive
                                ? "bg-info animate-pulse"
                                : "bg-success"
                          }`}
                        />
                        <span className="max-w-[140px] truncate text-ink">
                          {displayCall.question.slice(0, 18)}
                        </span>
                        {bundle.calls.length > 1 && (
                          <span className="rounded bg-tile px-1 font-mono text-2xs text-ink-faint">
                            ×{bundle.calls.length}
                          </span>
                        )}
                        {isWaiting && (
                          <button
                            type="button"
                            disabled={busyId === displayCall.id}
                            data-testid={`edge-approve-call-${displayCall.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleApproveCall(displayCall.id);
                            }}
                            className="rounded-full bg-accent px-2 py-0.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                          >
                            放行
                          </button>
                        )}
                      </div>
                    );
                  })}

                  {/* Live Session Nodes (Single-click enters real workbench) */}
                  {layout.hosts.flatMap((h) =>
                    h.dirs.flatMap((d) =>
                      d.nodes.map(({ node, x, y }) => {
                        const isRemote =
                          Boolean(node.remote_node_id) ||
                          (node.host || localHostname).toLowerCase() !==
                            (localHostname || "localhost").toLowerCase();
                        const mode = node.incoming_call_mode ?? "auto";
                        const nodeTag = isRemote
                          ? node.kind === "managed"
                            ? "远程托管"
                            : "远程 Hook"
                          : node.origin === "delegated"
                            ? "委派 Worker"
                            : node.kind === "external"
                              ? "外部 Hook"
                              : "本机托管";
                        return (
                          <div
                            key={node.id}
                            data-testid={`mesh-node-${node.id}`}
                            role="button"
                            tabIndex={0}
                            title={`单击进入「${node.name}」正式会话`}
                            onClick={() => onEnterWorkspace(node.id)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onEnterWorkspace(node.id);
                              }
                            }}
                            style={{ left: x, top: y, width: NODE_W }}
                            className="group absolute z-[8] cursor-pointer rounded-[10px] border border-line-strong bg-surface p-2.5 shadow-raised transition-[transform,border-color,box-shadow] duration-150 ease-out hover:-translate-y-0.5 hover:border-ink"
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <strong className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-ink">
                                <span className="relative inline-flex shrink-0">
                                  <RuntimeBadge runtime={node.runtime} size="sm" />
                                  <span
                                    className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-1 ring-surface ${
                                      node.state === "waiting_approval"
                                        ? "bg-warning animate-pulse"
                                        : node.state === "running"
                                          ? "bg-info animate-pulse"
                                          : "bg-success"
                                    }`}
                                  />
                                </span>
                                <span className="truncate">{node.name}</span>
                              </strong>
                              <span
                                className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-2xs ${
                                  isRemote
                                    ? "bg-info-soft text-info"
                                    : node.kind === "external"
                                      ? "bg-elev text-ink-muted"
                                      : "bg-elev text-ink-faint"
                                }`}
                              >
                                {nodeTag}
                              </span>
                            </div>

                            <div className="mt-1 flex items-center gap-1.5 truncate pl-6 font-mono text-2xs text-ink-faint">
                              <span className="shrink-0">{runtimeDisplayLabel(node.runtime)}</span>
                              {node.origin === "delegated" && (
                                <span
                                  data-testid={`mesh-delegated-badge-${node.id}`}
                                  className="shrink-0 rounded bg-info-soft px-1 py-0.5 text-2xs text-info"
                                >
                                  委派
                                </span>
                              )}
                              {node.worktree_branch && (
                                <span className="truncate">{node.worktree_branch}</span>
                              )}
                            </div>

                            <div className="mt-2 flex items-center justify-between gap-1.5 border-t border-line pt-2">
                              <button
                                type="button"
                                data-testid={`node-call-mode-${node.id}`}
                                title="点击切换来电策略（仅控制他人来电，不影响外呼）"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleCycleCallMode(node);
                                }}
                                className={`h-6 rounded-full border px-2 text-2xs font-medium transition-colors ${incomingModeClass(mode)}`}
                              >
                                {incomingModeLabel(mode)}
                              </button>

                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  data-testid={`node-quick-call-${node.id}`}
                                  title={`@ 呼叫 ${node.name}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleQuickCallNode(node.id);
                                  }}
                                  className="inline-flex h-6 items-center gap-0.5 rounded-md bg-tile px-1.5 text-2xs font-medium text-ink-muted transition-colors hover:bg-info-soft hover:text-info"
                                >
                                  <AtSign className="h-3 w-3" />
                                  <span>呼叫</span>
                                </button>
                                <button
                                  type="button"
                                  data-testid={`node-enter-${node.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onEnterWorkspace(node.id);
                                  }}
                                  className="h-6 rounded-md bg-tile px-2 text-2xs font-medium text-ink-muted transition-colors group-hover:bg-accent group-hover:text-on-accent hover:bg-accent-deep hover:text-on-accent"
                                >
                                  进入 →
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      }),
                    ),
                  )}
                </div>
              )}
            </div>
          ) : (
            /* Chronological Swarm Board View (AGY Swarm Message Board style) */
            <div
              data-testid="mesh-board-view"
              className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface"
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-2 text-2xs">
                <div className="flex items-center gap-1">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "awaiting_approval", label: "待放行" },
                      { id: "active", label: "进行中" },
                      { id: "replied", label: "已回复" },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`board-filter-${item.id}`}
                      onClick={() => setBoardFilter(item.id)}
                      className={`h-6 rounded-md px-2.5 font-medium transition-colors ${
                        boardFilter === item.id
                          ? "bg-tile-active text-ink"
                          : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <span className="font-mono text-ink-faint">{boardCalls.length} 条记录</span>
              </div>

              <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-3">
                {boardCalls.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center text-xs text-ink-faint">
                    <div>暂无匹配的跨会话协作消息</div>
                    <div>在下方选择在线节点发一条指令，即可建立数据流。</div>
                  </div>
                ) : (
                  <div className="mx-auto max-w-[820px] divide-y divide-line">
                    {boardCalls.map((call) => {
                      const fromNode = nodeById.get(call.from_session);
                      const toNode = nodeById.get(call.to_session);
                      const isWaiting = call.status === "awaiting_approval";
                      const isActive = isCallActive(call.status);
                      return (
                        <div
                          key={call.id}
                          data-testid={`board-call-${call.id}`}
                          role="button"
                          tabIndex={0}
                          aria-label={`查看 ${displayName(call.from_session, call.from_name)} 给 ${displayName(call.to_session, call.to_name)} 的消息：${call.question.slice(0, 40)}`}
                          onClick={() => {
                            setSelectedCallId(call.id);
                            setDrawerReversed(false);
                          }}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setSelectedCallId(call.id);
                              setDrawerReversed(false);
                            }
                          }}
                          className="cursor-pointer space-y-2 rounded-lg px-2.5 py-3.5 transition-colors hover:bg-tile/35"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {fromNode && (
                                <RuntimeGlyph
                                  runtime={fromNode.runtime}
                                  size={13}
                                  className="shrink-0 text-ink-muted"
                                />
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (fromNode) onEnterWorkspace(fromNode.id);
                                }}
                                className={`inline-flex min-h-6 items-center font-semibold text-ink ${fromNode ? "hover:underline" : "cursor-default"}`}
                              >
                                {displayName(call.from_session, call.from_name)}
                              </button>
                              <span className="text-ink-faint">→</span>
                              {toNode && (
                                <RuntimeGlyph
                                  runtime={toNode.runtime}
                                  size={13}
                                  className="shrink-0 text-ink-muted"
                                />
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (toNode) onEnterWorkspace(toNode.id);
                                }}
                                className={`inline-flex min-h-6 items-center font-semibold text-accent ${toNode ? "hover:underline" : "cursor-default"}`}
                              >
                                @{displayName(call.to_session, call.to_name)}
                              </button>
                              {(call.remote_node_id || toNode?.remote_node_id) && (
                                <span className="rounded bg-info-soft px-1.5 py-0.2 font-mono text-info">
                                  远程 · {call.to_host || toNode?.host}
                                </span>
                              )}
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              <span
                                className={`font-mono ${
                                  isWaiting
                                    ? "text-warning"
                                    : call.status === "replied"
                                      ? "text-success"
                                      : call.status === "cancelled"
                                        ? "text-danger"
                                        : "text-info"
                                }`}
                              >
                                {isWaiting
                                  ? "待放行"
                                  : call.status === "replied"
                                    ? "已回复"
                                    : call.status === "cancelled"
                                      ? "已挂断"
                                      : "处理中"}
                              </span>
                              {isWaiting && (
                                <button
                                  type="button"
                                  disabled={busyId === call.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleApproveCall(call.id);
                                  }}
                                  className="rounded-md bg-accent px-2 py-0.5 font-semibold text-on-accent hover:bg-accent-deep"
                                >
                                  放行
                                </button>
                              )}
                              {isActive && (
                                <button
                                  type="button"
                                  disabled={busyId === call.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleHangupCall(call.id);
                                  }}
                                  className="rounded-md bg-danger-soft px-2 py-0.5 text-danger hover:bg-danger/20"
                                >
                                  挂断
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="whitespace-pre-wrap text-xs leading-relaxed text-ink">
                            {call.question}
                          </div>

                          {call.reply && (
                            <div className="border-l-2 border-success/60 pl-3 text-xs leading-relaxed text-ink-muted">
                              {call.reply}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Bottom Compact @Online-Node Quick-Dispatch Bar */}
          {liveNodes.length > 0 && (
            <form
              data-testid="mesh-quick-dispatch"
              onSubmit={(e) => void handleQuickDispatch(e)}
              className="shrink-0 border-t border-line bg-paper px-4 py-2.5"
            >
              {dispatchError && (
                <div className="mb-1.5 flex items-center justify-between rounded-md bg-danger-soft px-2.5 py-1 text-2xs text-danger">
                  <span>{dispatchError}</span>
                  <button
                    type="button"
                    onClick={() => setDispatchError(null)}
                    className="rounded p-0.5 hover:bg-danger/10"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex items-center">
                  <select
                    aria-label="发起方"
                    data-testid="mesh-dispatch-from"
                    value={dispatchFrom}
                    onChange={(e) => setDispatchFrom(e.target.value)}
                    className="h-8 max-w-[160px] appearance-none rounded-lg border border-line bg-elev pl-2.5 pr-7 text-xs text-ink transition-colors hover:border-line-strong focus-visible:ring-2 focus-visible:ring-ink/30"
                  >
                    <option value={WEB_CONSOLE_ID}>控制台</option>
                    {liveNodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    aria-hidden="true"
                    className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-ink-faint"
                  />
                </div>
                <span className="text-xs text-ink-faint">→ @</span>
                <div className="relative flex items-center">
                  <select
                    aria-label="目标在线节点"
                    data-testid="mesh-dispatch-target"
                    value={effectiveDispatchTo}
                    onChange={(e) => setDispatchTo(e.target.value)}
                    className="h-8 max-w-[200px] appearance-none rounded-lg border border-line bg-elev pl-2.5 pr-7 text-xs font-medium text-ink transition-colors hover:border-line-strong focus-visible:ring-2 focus-visible:ring-ink/30"
                  >
                    {liveNodes
                      .filter((n) => n.id !== dispatchFrom)
                      .map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                          {n.remote_node_id ? ` (远程 · ${n.host})` : ""}
                        </option>
                      ))}
                  </select>
                  <ChevronDown
                    aria-hidden="true"
                    className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-ink-faint"
                  />
                </div>
                <input
                  ref={dispatchInputRef}
                  type="text"
                  aria-label="协作指令输入"
                  data-testid="mesh-dispatch-input"
                  value={dispatchPrompt}
                  onChange={(e) => setDispatchPrompt(e.target.value)}
                  placeholder={
                    viewMode === "board"
                      ? "向选中节点发送协作指令…"
                      : "输入指令，直接向选中在线节点发送…"
                  }
                  className="h-8 min-w-[200px] flex-1 rounded-lg border border-line bg-surface px-3 text-xs text-ink placeholder:text-ink-faint focus:border-line-strong focus-visible:ring-2 focus-visible:ring-ink/30"
                />
                <button
                  type="submit"
                  disabled={!dispatchPrompt.trim() || !effectiveDispatchTo || dispatchSending}
                  data-testid="mesh-dispatch-send"
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>{viewMode === "board" ? "发送" : "发送指令"}</span>
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Smooth Sliding Right Edge Data-Stream Drawer (Full A <-> B history + follow-up) */}
        <aside
          data-testid="mesh-audit-drawer"
          data-open={selectedCall ? "true" : "false"}
          className="cfx-audit-drawer border-l border-line bg-paper"
        >
          {selectedCall && (
            <div className="cfx-audit-drawer-inner flex flex-col">
              <div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold text-ink">
                    {displayName(selectedCall.from_session, selectedCall.from_name)} ↔{" "}
                    {displayName(selectedCall.to_session, selectedCall.to_name)}
                  </div>
                  <div
                    data-testid="mesh-drawer-meta"
                    className="mt-0.5 text-2xs tabular-nums text-ink-faint"
                    title={`${selectedCall.trace_id || `call_${selectedCall.id}`} · hop ${
                      selectedCall.hop_count
                    }${maxAutonomousHops !== null ? `/${maxAutonomousHops}` : ""}`}
                  >
                    共 {selectedEdgeStream.length} 条协作记录
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {selectedCall.status !== "replied" && selectedCall.status !== "cancelled" && (
                    <button
                      type="button"
                      disabled={busyId === selectedCall.id}
                      data-testid="audit-hangup-btn"
                      onClick={() => void handleHangupCall(selectedCall.id)}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-danger/40 bg-danger-soft px-2 text-2xs font-semibold text-danger"
                    >
                      <PhoneOff className="h-3 w-3" />
                      <span>挂断</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="关闭数据流抽屉"
                    onClick={() => setSelectedCallId(null)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-muted hover:bg-tile-hover hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5 text-xs leading-relaxed">
                {selectedEdgeStream.map((item) => {
                  const ctxOpen = expandedContextIds[item.id] ?? true;
                  const isFocused = item.id === selectedCall.id;
                  return (
                    <div
                      key={item.id}
                      data-testid={`edge-stream-item-${item.id}`}
                      className={`space-y-2 rounded-lg border p-3 ${
                        isFocused ? "border-line-strong bg-elev" : "border-line bg-surface"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-2xs text-ink-faint">
                        <div className="min-w-0 truncate">
                          <strong className="text-ink">
                            {displayName(item.from_session, item.from_name)}
                          </strong>{" "}
                          →{" "}
                          <span className="text-ink-muted">
                            {displayName(item.to_session, item.to_name)}
                          </span>
                        </div>
                        <span className="shrink-0 text-2xs">{callStatusLabel(item.status)}</span>
                      </div>

                      {item.status === "awaiting_approval" && (
                        <div className="flex items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning-soft px-2.5 py-1.5 text-warning">
                          <span className="text-2xs font-medium">等待放行</span>
                          <button
                            type="button"
                            disabled={busyId === item.id}
                            data-testid={isFocused ? "audit-approve-btn" : `audit-approve-btn-${item.id}`}
                            onClick={() => void handleApproveCall(item.id)}
                            className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent"
                          >
                            <Check className="h-3 w-3" />
                            <span>放行来电</span>
                          </button>
                        </div>
                      )}

                      <div className="whitespace-pre-wrap text-ink">{item.question}</div>

                      {item.context && (
                        <div
                          data-open={ctxOpen ? "true" : "false"}
                          className="cfx-acc-group overflow-hidden rounded-md border border-line"
                        >
                          <div className="cfx-acc-head">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedContextIds((prev) => ({
                                  ...prev,
                                  [item.id]: !ctxOpen,
                                }))
                              }
                              className="flex w-full items-center justify-between bg-surface px-2.5 py-1.5 font-mono text-2xs text-ink-muted hover:text-ink"
                            >
                              <span>附带上下文 / Diff</span>
                              <ChevronDown className="cfx-acc-chevron h-3 w-3" />
                            </button>
                          </div>
                          <div className="cfx-acc-body">
                            <div className="cfx-acc-inner">
                              <pre className="overflow-x-auto bg-rail p-2 font-mono text-2xs text-ink-muted">
                                {item.context}
                              </pre>
                            </div>
                          </div>
                        </div>
                      )}

                      {item.reply && (
                        <div className="border-l-2 border-success/65 pl-2.5 py-0.5">
                          <div className="mb-1 flex items-center justify-between text-2xs text-ink-faint">
                            <strong className="text-success">
                              {displayName(item.to_session, item.to_name)}
                            </strong>
                            <span>回复</span>
                          </div>
                          <div className="whitespace-pre-wrap text-ink">{item.reply}</div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Direct follow-up on this A <-> B edge */}
              <form
                onSubmit={(e) => void handleDrawerFollowup(e)}
                className="space-y-2 border-t border-line p-3"
              >
                {drawerError && (
                  <div className="flex items-center justify-between gap-2 rounded-md bg-danger-soft px-2 py-1 text-2xs text-danger">
                    <span className="min-w-0 break-words">{drawerError}</span>
                    <button
                      type="button"
                      onClick={() => setDrawerError(null)}
                      className="shrink-0 rounded p-0.5 hover:bg-danger/10"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}
                <div className="flex items-center justify-between text-2xs text-ink-faint">
                  <span className="truncate">
                    续发：
                    <strong className="text-ink">
                      {displayName(
                        drawerReversed ? selectedCall.to_session : selectedCall.from_session,
                        drawerReversed ? selectedCall.to_name : selectedCall.from_name,
                      )}
                    </strong>{" "}
                    →{" "}
                    <strong className="text-accent">
                      @
                      {displayName(
                        drawerReversed ? selectedCall.from_session : selectedCall.to_session,
                        drawerReversed ? selectedCall.from_name : selectedCall.to_name,
                      )}
                    </strong>
                  </span>
                  {selectedCall.from_session !== WEB_CONSOLE_ID && (
                    <button
                      type="button"
                      data-testid="edge-drawer-swap-dir"
                      onClick={() => setDrawerReversed((v) => !v)}
                      className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-ink-muted hover:bg-tile-hover hover:text-ink"
                    >
                      <ArrowLeftRight className="h-3 w-3" />
                      <span>换向</span>
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    aria-label="沿当前边继续追问"
                    data-testid="edge-drawer-followup-input"
                    value={drawerDraft}
                    onChange={(e) => setDrawerDraft(e.target.value)}
                    placeholder="沿当前边继续追问…"
                    className="h-7 min-w-0 flex-1 rounded-md border border-line bg-surface px-2.5 text-xs text-ink placeholder:text-ink-faint focus:border-line-strong focus-visible:ring-2 focus-visible:ring-ink/30"
                  />
                  <button
                    type="submit"
                    disabled={!drawerDraft.trim() || drawerSending}
                    data-testid="edge-drawer-followup-send"
                    className="inline-flex h-7 shrink-0 items-center justify-center rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
                  >
                    发送
                  </button>
                </div>

                <div className="flex gap-2 pt-1">
                  {selectedCall.from_session !== WEB_CONSOLE_ID && (
                    <button
                      type="button"
                      onClick={() => onEnterWorkspace(selectedCall.from_session)}
                      className="h-7 flex-1 truncate rounded-md border border-line-strong bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-hover"
                    >
                      进入 {displayName(selectedCall.from_session, selectedCall.from_name)} →
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onEnterWorkspace(selectedCall.to_session)}
                    className="h-7 flex-1 truncate rounded-md bg-tile px-2 text-2xs font-semibold text-ink hover:bg-tile-hover"
                  >
                    进入 {displayName(selectedCall.to_session, selectedCall.to_name)} →
                  </button>
                </div>
              </form>
            </div>
          )}
        </aside>
      </div>
    </section>
  );
}
