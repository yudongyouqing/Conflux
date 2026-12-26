import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentThread,
  MicaDomainInfo,
  MicaReadResult,
  WorkspaceTerminalRunResult,
} from "@conflux/shared";
import {
  AppWindow,
  ArrowDown,
  Check,
  ChevronLeft,
  Columns2,
  Copy,
  ExternalLink,
  FileCode2,
  Folder,
  Globe,
  Link2,
  LocateFixed,
  MonitorSmartphone,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Terminal,
  Unlink2,
  X,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import {
  useDetectPreview,
  useMicaScreenStream,
  useMicaSnapshot,
  useMicaStatus,
  useWorkspaceFileContent,
  useWorkspaceFiles,
} from "../hooks";
import { GitReviewPane } from "./GitReviewPane";

export type WorkspaceToolTab = "git" | "term" | "files" | "preview";

interface WorkspaceToolPaneProps {
  thread: AgentThread;
  tool: WorkspaceToolTab;
  layout: "split" | "full";
  micaDomains?: MicaDomainInfo[];
  onCheckoutPr?: (dir: string, number: number) => void;
  onOpenThread?: (id: string) => void;
  onSendPromptToAgent: (promptText: string) => Promise<void> | void;
}

function formatMicaSnapshotPrompt(
  thread: AgentThread,
  snap: MicaReadResult,
  exitCode: number | null = null,
): string {
  return [
    `请根据以下 Mica 终端快照排查当前问题（pane #${snap.pane_id} · ${thread.workdir}${
      snap.truncated ? " · 内容过长已截断" : ""
    }）：`,
    ...(exitCode === null ? [] : [`上条命令退出异常 (exit ${exitCode})。`]),
    "```",
    snap.text.trimEnd() || "（当前屏幕为空）",
    "```",
  ].join("\n");
}

/** Newlines and control characters never belong in a shell one-liner. */
function stripShellUnsafe(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\x00-\x1f\x7f]/g, "");
}

/** POSIX single-quote escaping (a lone quote stays literal via the quote-backslash-quote dance). */
function posixQuoted(raw: string): string {
  const escaped = stripShellUnsafe(raw).replace(/'/g, "'\\''");
  return `'${escaped}'`;
}

/**
 * One-liner to jump onto the machine that actually owns a federated thread:
 * ssh in, cd into its workdir, and resume the exact external session there.
 * Paths with spaces / quotes / dollar signs stay literal, and control
 * characters are stripped so nothing can escape the intended command.
 */
export function buildRemoteSshCommand(thread: AgentThread): string {
  const sessionId = thread.external_session_id ?? thread.remote_thread_id ?? thread.id;
  // Generic ACP agents have no universal CLI resume flag; `agy chat --resume`
  // belongs to Antigravity only, so ACP just lands in the workdir.
  const resume =
    thread.runtime === "codex"
      ? `codex exec resume ${posixQuoted(sessionId)}`
      : thread.runtime === "claude"
        ? `claude --resume ${posixQuoted(sessionId)}`
        : thread.runtime === "antigravity"
          ? `agy chat --resume ${posixQuoted(sessionId)}`
          : null;
  const cd = `cd ${posixQuoted(thread.workdir)}`;
  return `ssh ${stripShellUnsafe(thread.host)} "${resume ? `${cd} && ${resume}` : cd}"`;
}

/** Threads federated from a remote node carry federation markers. */
export function isRemoteFederatedThread(thread: AgentThread): boolean {
  const extra = thread as AgentThread & { remote_node_id?: string | null; origin?: string | null };
  return (
    extra.remote_node_id != null ||
    extra.origin === "remote" ||
    thread.id.startsWith("remote::")
  );
}

function normalizeHostToken(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase().replace(/\.$/, "");
}

function shortHostToken(normalized: string): string {
  const dot = normalized.indexOf(".");
  return dot > 0 ? normalized.slice(0, dot) : normalized;
}

/**
 * Match a federated node's hostname against configured Mica SSH domains
 * (`ssh_mux` preferred over `ssh_raw`). Matches exact FQDN, short host label
 * (e.g. `prod-gpu-01.tail123.ts.net` -> `prod-gpu-01`), or SSH config alias.
 */
export function matchMicaSshDomainForHost(
  host: string | null | undefined,
  domains: MicaDomainInfo[] | undefined,
): MicaDomainInfo | null {
  const wanted = normalizeHostToken(host);
  if (!wanted || !domains || domains.length === 0) return null;
  const wantedShort = shortHostToken(wanted);

  const sshDomains = domains.filter(
    (d) => d.kind === "ssh_mux" || d.kind === "ssh_raw" || d.domain_id.startsWith("ssh:"),
  );
  if (sshDomains.length === 0) return null;

  const score = (d: MicaDomainInfo): number => {
    const alias = d.domain_id.startsWith("ssh:") ? normalizeHostToken(d.domain_id.slice(4)) : "";
    const hn = normalizeHostToken(d.hostname);
    const hnShort = shortHostToken(hn);
    let matchTier = 0;
    if (hn && hn === wanted) matchTier = 4;
    else if (alias && alias === wanted) matchTier = 3;
    else if (hnShort && hnShort === wantedShort) matchTier = 2;
    else if (alias && shortHostToken(alias) === wantedShort) matchTier = 1;
    if (matchTier === 0) return 0;
    return matchTier * 10 + (d.kind === "ssh_mux" ? 2 : 1);
  };

  let best: MicaDomainInfo | null = null;
  let bestScore = 0;
  for (const d of sshDomains) {
    const s = score(d);
    if (s > bestScore) {
      best = d;
      bestScore = s;
    }
  }
  return best;
}

export function WorkspaceToolPane({
  thread,
  tool,
  layout,
  micaDomains,
  onSendPromptToAgent,
  onCheckoutPr,
  onOpenThread,
}: WorkspaceToolPaneProps) {
  const qc = useQueryClient();

  // Federated threads live on another machine: connected peers proxy Git,
  // Files, and embedded terminal commands transparently through the local
  // server, while local-only Mica / system-terminal hooks stay disabled and
  // disconnected peers or Preview degrade cleanly to the SSH summary card.
  const remoteFederated = isRemoteFederatedThread(thread);
  const remoteDisconnected = Boolean(
    remoteFederated && thread.lock?.reason === "remote_disconnected",
  );
  const remoteSshCommand = useMemo(() => buildRemoteSshCommand(thread), [thread]);
  const [sshCopied, setSshCopied] = useState(false);
  const [remoteMicaBusy, setRemoteMicaBusy] = useState(false);
  const [remoteMicaNotice, setRemoteMicaNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const matchedRemoteSshDomain = useMemo(
    () => (remoteFederated ? matchMicaSshDomainForHost(thread.host, micaDomains) : null),
    [remoteFederated, thread.host, micaDomains],
  );
  const copyRemoteSsh = async () => {
    try {
      await navigator.clipboard?.writeText(remoteSshCommand);
      setSshCopied(true);
      setTimeout(() => setSshCopied(false), 1600);
    } catch {
      // Clipboard unavailable (permissions/embedded webview): the title attr
      // still exposes the full command for manual copy.
    }
  };
  const openRemoteInMicaSsh = async () => {
    if (!matchedRemoteSshDomain || remoteMicaBusy) return;
    setRemoteMicaBusy(true);
    setRemoteMicaNotice(null);
    try {
      const res = await api.openMicaDomain({
        domain_id: matchedRemoteSshDomain.domain_id,
        cwd: thread.workdir,
        mode: "tab",
        title: thread.name,
      });
      setRemoteMicaNotice({
        ok: true,
        text: `已在 Mica (${matchedRemoteSshDomain.domain_id}) 打开远端终端 pane #${res.pane.pane_id}`,
      });
    } catch (err) {
      setRemoteMicaNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRemoteMicaBusy(false);
    }
  };

  const queryableThreadId = remoteDisconnected ? null : thread.id;

  // ---- Terminal State ----
  const [termInput, setTermInput] = useState("");
  const [termBusy, setTermBusy] = useState(false);
  const [termLogs, setTermLogs] = useState<WorkspaceTerminalRunResult[]>([]);
  const [sysTermBusy, setSysTermBusy] = useState(false);
  const [sysTermNotice, setSysTermNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // ---- Mica External Terminal State ----
  const [micaView, setMicaView] = useState<"embedded" | "mica">("embedded");
  const [micaInput, setMicaInput] = useState("");
  const [micaBusy, setMicaBusy] = useState(false);
  const [micaNotice, setMicaNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [selectedMicaDomain, setSelectedMicaDomain] = useState<string>("local");
  const micaStatus = useMicaStatus(tool === "term" && !remoteFederated);
  const boundPaneId = remoteFederated ? null : (thread.mica_pane_id ?? null);
  const boundPane = micaStatus.data?.panes?.find((pane) => pane.pane_id === boundPaneId) ?? null;
  const exitCode = boundPane?.last_exit_code ?? null;
  const exitAlertKey = boundPane && exitCode !== null && exitCode !== 0
    ? `${boundPane.pane_id}:${exitCode}`
    : null;
  const [dismissedExitAlert, setDismissedExitAlert] = useState<string | null>(null);

  useEffect(() => {
    setDismissedExitAlert((dismissed) => (dismissed === exitAlertKey ? dismissed : null));
  }, [exitAlertKey]);
  const micaPeekActive = tool === "term" && !remoteFederated && micaView === "mica" && boundPaneId != null;
  const micaLiveStream = useMicaScreenStream(
    remoteFederated ? null : thread.id,
    boundPaneId,
    micaPeekActive,
    micaStatus.data?.transport,
  );
  const micaSnapshot = useMicaSnapshot(
    remoteFederated ? null : thread.id,
    micaPeekActive && !micaLiveStream.streaming,
  );
  const micaScrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const displayedMicaText = micaLiveStream.streaming
    ? micaLiveStream.text
    : (micaSnapshot.data?.text ?? "");
  const displayedMicaCols = micaLiveStream.streaming
    ? micaLiveStream.cols
    : (micaSnapshot.data?.cols ?? null);
  const displayedMicaRows = micaLiveStream.streaming
    ? micaLiveStream.rows
    : (micaSnapshot.data?.rows ?? null);
  const displayedMicaTruncated = micaLiveStream.streaming
    ? micaLiveStream.truncated
    : Boolean(micaSnapshot.data?.truncated);

  useEffect(() => {
    if (!micaPeekActive) {
      stickToBottomRef.current = true;
      setShowScrollBottom(false);
      return;
    }
    const el = micaScrollRef.current;
    if (!el) return;
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [micaPeekActive, displayedMicaText, micaLiveStream.screenRev]);

  // ---- File Explorer State ----
  const [currentDir, setCurrentDir] = useState("");
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const filesTree = useWorkspaceFiles(tool === "files" ? queryableThreadId : null, currentDir);
  const fileContent = useWorkspaceFileContent(tool === "files" ? queryableThreadId : null, selectedFilePath);

  // ---- Live Preview State ----
  const previewDetect = useDetectPreview(tool === "preview" ? queryableThreadId : null);
  const [previewInput, setPreviewInput] = useState(thread.preview_url || "");
  const [previewUrl, setPreviewUrl] = useState(thread.preview_url || "");
  const [previewNonce, setPreviewNonce] = useState(0);

  // Switching threads resets every tool's local state; a mere preview_url
  // change on the SAME thread only syncs the preview inputs — the user's Git
  // selection, terminal log and diff notes must survive a URL update.
  useEffect(() => {
    setCurrentDir("");
    setSelectedFilePath(null);
    setTermLogs([]);
    setSysTermNotice(null);
    setMicaView("embedded");
    setMicaInput("");
    setMicaNotice(null);
    setSelectedMicaDomain("local");
    setRemoteMicaNotice(null);
  }, [thread.id]);

  useEffect(() => {
    const saved = thread.preview_url || "";
    setPreviewInput(saved);
    setPreviewUrl(saved);
  }, [thread.id, thread.preview_url]);

  useEffect(() => {
    if (tool !== "preview" || previewUrl) return;
    const first = previewDetect.data?.saved_url || previewDetect.data?.detected?.[0]?.url || "";
    if (first) {
      setPreviewInput(first);
      setPreviewUrl(first);
    }
  }, [tool, previewUrl, previewDetect.data]);

  // ---- Remote federation degradation (disconnected or local-only Preview) ----
  if (remoteDisconnected || (remoteFederated && tool === "preview")) {
    return (
      <div
        data-testid="remote-federated-tool-pane"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-rail px-6 py-8 text-center font-sans"
      >
        <div className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-paper text-ink-muted">
          <MonitorSmartphone className="h-5 w-5" />
        </div>
        <div className="space-y-1">
          <div className="text-sm font-semibold text-ink">
            {remoteDisconnected ? "远程节点已断线" : "该会话位于远程节点"}
          </div>
          <div className="text-xs text-ink-muted">
            {remoteDisconnected
              ? "恢复连接后可继续查看远程 Git、文件树与终端；当前可通过 SSH 访问来源主机。"
              : "远程主机的本地预览端口暂不支持直接内嵌，可通过 SSH 端口转发访问。"}
          </div>
        </div>
        <div className="w-full max-w-md space-y-1.5 rounded-lg border border-line bg-paper px-3 py-2.5 text-left text-2xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-faint">来源主机</span>
            <span className="truncate font-mono text-ink">{thread.host}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="shrink-0 text-ink-faint">工作目录</span>
            <span className="truncate font-mono text-ink" title={thread.workdir}>
              {thread.workdir}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-ink-faint">会话</span>
            <span className="truncate font-mono text-ink">
              {thread.runtime} · {thread.external_session_id ?? thread.remote_thread_id ?? thread.id}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {matchedRemoteSshDomain && (
            <button
              type="button"
              data-testid="remote-mica-ssh-open-btn"
              disabled={remoteMicaBusy}
              onClick={() => void openRemoteInMicaSsh()}
              title={`${matchedRemoteSshDomain.domain_id} · ${
                matchedRemoteSshDomain.kind === "ssh_mux" ? "mica-mux 无损重连" : "raw ssh 零安装回退"
              }`}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
            >
              <AppWindow className="h-3.5 w-3.5" />
              <span>
                {remoteMicaBusy
                  ? "正在打开 Mica SSH…"
                  : `在 Mica SSH 终端中打开 (${matchedRemoteSshDomain.domain_id})`}
              </span>
            </button>
          )}
          <button
            type="button"
            data-testid="remote-ssh-copy-btn"
            onClick={() => void copyRemoteSsh()}
            title={remoteSshCommand}
            className={
              matchedRemoteSshDomain
                ? "inline-flex h-8 items-center gap-1.5 rounded-md border border-line bg-elev px-3 text-xs font-medium text-ink hover:bg-tile-hover"
                : "inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-on-accent hover:bg-accent-deep"
            }
          >
            {sshCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{sshCopied ? "已复制 SSH 命令" : "复制 SSH 命令"}</span>
          </button>
        </div>
        {matchedRemoteSshDomain && (
          <div data-testid="remote-mica-ssh-meta" className="font-mono text-2xs text-ink-faint">
            {matchedRemoteSshDomain.kind === "ssh_mux" ? "ssh+mica-mux · 无损重连" : "raw ssh · 零安装回退"}
            {matchedRemoteSshDomain.rtt_ms != null ? ` · RTT ${matchedRemoteSshDomain.rtt_ms}ms` : ""}
          </div>
        )}
        {remoteMicaNotice && (
          <div
            data-testid="remote-mica-ssh-notice"
            className={`max-w-md rounded-md px-3 py-1.5 text-2xs ${
              remoteMicaNotice.ok ? "bg-success-soft text-success" : "bg-danger-soft text-danger"
            }`}
          >
            {remoteMicaNotice.text}
          </div>
        )}
        <div className="max-w-md break-all font-mono text-2xs text-ink-faint">{remoteSshCommand}</div>
      </div>
    );
  }

  // ==================== 1. WORKSPACE GIT REVIEW ====================
  if (tool === "git") {
    return (
      <GitReviewPane
        thread={thread}
        layout={layout}
        onCheckoutPr={onCheckoutPr}
        onOpenThread={onOpenThread}
        onSendPromptToAgent={onSendPromptToAgent}
      />
    );
  }

  // ==================== 2. TERMINAL (embedded shell + Mica bridge) ====================
  if (tool === "term") {
    const runCommand = async (rawCmd: string) => {
      const cmd = rawCmd.trim();
      if (!cmd || termBusy) return;
      setTermBusy(true);
      setTermInput("");
      try {
        const res = await api.execTerminalCommand(thread.id, cmd);
        setTermLogs((prev) => [...prev, res]);
      } catch (err) {
        setTermLogs((prev) => [
          ...prev,
          {
            ok: false,
            command: cmd,
            cwd: thread.workdir,
            stdout: "",
            stderr: err instanceof Error ? err.message : String(err),
            exit_code: 1,
            duration_ms: 0,
          },
        ]);
      } finally {
        setTermBusy(false);
      }
    };

    const handleOpenSystemTerminal = async () => {
      if (sysTermBusy) return;
      setSysTermBusy(true);
      setSysTermNotice(null);
      try {
        const res = await api.openSystemTerminal(thread.id);
        setSysTermNotice({
          ok: true,
          text: res.message || `已在系统终端 (${res.terminal}) 中打开`,
        });
      } catch (err) {
        setSysTermNotice({
          ok: false,
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setSysTermBusy(false);
      }
    };

    const micaAvailable = micaStatus.data?.available === true;
    const micaRunning = micaStatus.data?.running === true;
    const availableDomains = micaStatus.data?.domains ?? [];
    const remoteDomains = availableDomains.filter((d) => d.domain_id !== "local");
    const boundDomainInfo = boundPane?.domain_id
      ? availableDomains.find((d) => d.domain_id === boundPane.domain_id) ?? null
      : null;
    const boundDomainState = boundPane?.domain_state ?? boundDomainInfo?.state ?? null;
    const boundDomainDisconnected =
      Boolean(boundPane?.domain_id && boundPane.domain_id !== "local") &&
      (boundDomainState === "disconnected" || boundDomainState === "reconnecting");
    const attachablePanes = (micaStatus.data?.panes ?? []).filter(
      (p) => p.pane_id !== boundPaneId,
    );

    const micaErrMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

    const invalidateMica = () => {
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
      void qc.invalidateQueries({ queryKey: ["thread-detail", thread.id] });
      void qc.invalidateQueries({ queryKey: ["mica-status"] });
      void qc.invalidateQueries({ queryKey: ["mica-domains"] });
    };

    const handleMicaOpen = async (mode: "tab" | "split" = "tab") => {
      setMicaBusy(true);
      setMicaNotice(null);
      try {
        const domainArg =
          selectedMicaDomain && selectedMicaDomain !== "local"
            ? { domain_id: selectedMicaDomain }
            : {};
        const res = await api.openInMica(
          thread.id,
          mode === "split"
            ? { mode: "split", direction: "right", ...domainArg }
            : { mode: "tab", ...domainArg },
        );
        setMicaNotice({
          ok: true,
          text: res.reused
            ? `已聚焦已绑定的 Mica #${res.pane.pane_id}`
            : mode === "split"
              ? `已在右侧分屏打开 pane #${res.pane.pane_id}`
              : `已在 Mica 打开 pane #${res.pane.pane_id}`,
        });
        invalidateMica();
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
      } finally {
        setMicaBusy(false);
      }
    };

    const handleReconnectDomain = async (domainId: string) => {
      setMicaBusy(true);
      setMicaNotice(null);
      try {
        const res = await api.reconnectMicaDomain(domainId);
        setMicaNotice({
          ok: true,
          text: `已重连 ${res.domain.domain_id}（${res.domain.state}）`,
        });
        invalidateMica();
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
        invalidateMica();
      } finally {
        setMicaBusy(false);
      }
    };

    const handleMicaAttach = async (paneId: number) => {
      setMicaBusy(true);
      setMicaNotice(null);
      try {
        await api.attachMicaPane(thread.id, paneId);
        setMicaNotice({ ok: true, text: `已绑定 Mica #${paneId}` });
        invalidateMica();
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
      } finally {
        setMicaBusy(false);
      }
    };

    const handleMicaUnbind = async () => {
      setMicaBusy(true);
      setMicaNotice(null);
      try {
        await api.unbindMica(thread.id);
        setMicaView("embedded");
        setMicaNotice({ ok: true, text: "已解除 Mica 绑定（终端窗口保持打开）" });
        invalidateMica();
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
      } finally {
        setMicaBusy(false);
      }
    };

    const handleMicaFocus = async () => {
      setMicaBusy(true);
      setMicaNotice(null);
      try {
        await api.focusMica(thread.id, { attach_gui: true });
        invalidateMica();
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
        invalidateMica();
      } finally {
        setMicaBusy(false);
      }
    };

    const handleMicaSignal = async () => {
      if (boundPaneId == null || micaBusy) return;
      setMicaBusy(true);
      setMicaNotice(null);
      try {
        await api.signalMica(thread.id, "SIGINT");
        setMicaNotice({ ok: true, text: "已向 Mica 终端发送 Ctrl+C (SIGINT)" });
        if (!micaLiveStream.streaming) {
          window.setTimeout(() => void micaSnapshot.refetch(), 300);
        }
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
        invalidateMica();
      } finally {
        setMicaBusy(false);
      }
    };

    const handleSendSnapshotToAgent = async (failureCode: number | null = null) => {
      if (boundPaneId == null || micaBusy) return;
      setMicaBusy(true);
      setMicaNotice(null);
      try {
        const liveSnap: MicaReadResult | undefined =
          failureCode === null && micaLiveStream.streaming && micaLiveStream.paneId === boundPaneId
            ? {
                pane_id: boundPaneId,
                cols: micaLiveStream.cols ?? 100,
                rows: micaLiveStream.rows ?? 30,
                text: micaLiveStream.text,
                truncated: micaLiveStream.truncated,
              }
            : undefined;
        const snap =
          liveSnap ??
          (failureCode === null ? micaSnapshot.data : undefined) ??
          (await api.readMicaSnapshot(thread.id, { scrollback: true, lines: 200 }));
        if (snap.pane_id !== boundPaneId) {
          throw new Error("Mica 绑定已变化，请刷新后重试");
        }
        await onSendPromptToAgent(formatMicaSnapshotPrompt(thread, snap, failureCode));
        setMicaNotice({ ok: true, text: "已把 Mica 终端快照发给当前 Agent" });
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
      } finally {
        setMicaBusy(false);
      }
    };

    const sendMicaCommand = async (raw: string) => {
      if (!raw.trim() || micaBusy || boundPaneId == null) return;
      setMicaBusy(true);
      setMicaInput("");
      setMicaNotice(null);
      try {
        // Literal mode keeps Windows paths intact (C:\repo\test); the server
        // appends Enter as a separate escaped \r keystroke.
        await api.sendMicaText(thread.id, { text: raw, submit: true, literal: true });
        if (!micaLiveStream.streaming) {
          // Give the terminal a beat to render before pulling a fresh snapshot.
          window.setTimeout(() => void micaSnapshot.refetch(), 400);
        }
      } catch (err) {
        setMicaNotice({ ok: false, text: micaErrMsg(err) });
        invalidateMica();
      } finally {
        setMicaBusy(false);
      }
    };

    return (
      <div
        data-testid="workspace-terminal-pane"
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-rail font-mono text-xs text-ink"
      >
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-line bg-paper px-3 py-1.5">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-ink-faint" aria-hidden="true" />
          {layout !== "split" && (
            <span className="truncate text-2xs text-ink-faint">{thread.workdir}</span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {["git status -sb", "git log -n 5 --oneline", "gh pr checks"].map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={termBusy}
                onClick={() => void runCommand(preset)}
                className="rounded border border-line bg-elev px-2 py-0.5 text-2xs text-ink-muted hover:text-ink"
              >
                {preset}
              </button>
            ))}
            {!remoteFederated && (
              <button
                type="button"
                disabled={sysTermBusy}
                data-testid="open-system-terminal-btn"
                title={`在系统默认终端中打开 ${thread.workdir}`}
                onClick={() => void handleOpenSystemTerminal()}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line bg-elev px-2 font-sans text-2xs font-medium text-ink transition-colors hover:bg-tile-hover disabled:opacity-40"
              >
                <ExternalLink className="h-3 w-3 text-ink-muted" />
                <span>{sysTermBusy ? "正在打开…" : "打开系统终端"}</span>
              </button>
            )}
          </div>
        </div>

        {sysTermNotice && (
          <div
            data-testid="system-terminal-notice"
            className={`flex items-center justify-between gap-2 border-b border-line px-3 py-1 font-sans text-2xs ${
              sysTermNotice.ok ? "bg-success-soft text-success" : "bg-danger-soft text-danger"
            }`}
          >
            <span role="status" className="truncate">
              {sysTermNotice.text}
            </span>
            <button
              type="button"
              aria-label="关闭系统终端提示"
              onClick={() => setSysTermNotice(null)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-tile-hover"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </button>
          </div>
        )}

        {/* Remote node SSH strip: keeps Mica SSH launch & SSH copy one-click on remote Terminal */}
        {remoteFederated && (
          <div
            data-testid="remote-federated-tool-pane"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-paper px-3 py-1.5 font-sans text-2xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded bg-info-soft px-1.5 py-0.5 font-medium text-info">
                <MonitorSmartphone className="h-3 w-3" />
                <span>远程节点 · {thread.host}</span>
              </span>
              {matchedRemoteSshDomain && (
                <span data-testid="remote-mica-ssh-meta" className="truncate font-mono text-ink-faint">
                  {matchedRemoteSshDomain.kind === "ssh_mux" ? "ssh+mica-mux" : "raw ssh"}
                  {matchedRemoteSshDomain.rtt_ms != null ? ` · RTT ${matchedRemoteSshDomain.rtt_ms}ms` : ""}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {matchedRemoteSshDomain && (
                <button
                  type="button"
                  data-testid="remote-mica-ssh-open-btn"
                  disabled={remoteMicaBusy}
                  onClick={() => void openRemoteInMicaSsh()}
                  className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
                >
                  <AppWindow className="h-3 w-3" />
                  <span>
                    {remoteMicaBusy
                      ? "正在打开…"
                      : `Mica SSH (${matchedRemoteSshDomain.domain_id})`}
                  </span>
                </button>
              )}
              <button
                type="button"
                data-testid="remote-ssh-copy-btn"
                onClick={() => void copyRemoteSsh()}
                title={remoteSshCommand}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-line bg-elev px-2 text-2xs font-medium text-ink hover:bg-tile-hover"
              >
                {sshCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                <span>{sshCopied ? "已复制 SSH" : "复制 SSH 命令"}</span>
              </button>
            </div>
            {remoteMicaNotice && (
              <div
                data-testid="remote-mica-ssh-notice"
                className={`w-full rounded px-2 py-1 text-2xs ${
                  remoteMicaNotice.ok ? "bg-success-soft text-success" : "bg-danger-soft text-danger"
                }`}
              >
                {remoteMicaNotice.text}
              </div>
            )}
          </div>
        )}

        {/* Mica bridge strip: shown only when a Mica pane is bound or Mica is actually detected */}
        {!remoteFederated && (boundPaneId != null || micaAvailable) && (
          <div className="flex items-center gap-1.5 overflow-x-auto border-b border-line bg-paper px-3 py-1.5 font-sans">
            {boundPaneId != null ? (
            <>
              <span
                data-testid="mica-pane-capsule"
                title={boundPane?.cwd ?? undefined}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-line bg-elev px-2 py-0.5 text-2xs text-ink"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    boundPane?.prompt_state === "running"
                      ? "bg-success"
                      : boundPane?.prompt_state === "idle"
                        ? "bg-info"
                        : "bg-neutral"
                  }`}
                />
                <span className="font-mono">Mica #{boundPaneId}</span>
                {!boundPane && <span className="text-ink-faint">离线</span>}
                {boundPane && boundPane.gui_attached === false && (
                  <span data-testid="mica-detached-tag" className="text-info">
                    后台保活
                  </span>
                )}
              </span>
              {boundPane?.domain_id && boundPane.domain_id !== "local" && (
                <span
                  data-testid="mica-domain-capsule"
                  title={boundPane.host_mapped_cwd ?? boundPane.cwd ?? boundPane.domain_id}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-elev px-2 py-0.5 font-mono text-2xs text-ink-muted"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      boundDomainState === "disconnected"
                        ? "bg-danger"
                        : boundDomainState === "reconnecting"
                          ? "bg-warning animate-pulse"
                          : "bg-success"
                    }`}
                  />
                  <span>{boundPane.domain_id}</span>
                  <span className="text-ink-faint">
                    {boundPane.domain_kind === "ssh_raw" ? "raw" : "mux"}
                  </span>
                </span>
              )}
              {boundPane?.progress && boundPane.progress.state !== "none" && (
                <span
                  data-testid="mica-progress-badge"
                  className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-mono text-2xs ${
                    boundPane.progress.state === "error"
                      ? "bg-danger-soft text-danger"
                      : "bg-info-soft text-info"
                  }`}
                >
                  {boundPane.progress.value != null
                    ? `${boundPane.progress.value}%`
                    : boundPane.progress.state === "error"
                      ? "进度异常"
                      : "运行中"}
                </span>
              )}
              <button
                type="button"
                disabled={micaBusy}
                data-testid="mica-focus-btn"
                title={
                  boundPane?.gui_attached === false
                    ? "拉起原生 Mica 窗口并聚焦此会话"
                    : "聚焦到原生 Mica 终端窗口"
                }
                onClick={() => void handleMicaFocus()}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-line bg-elev px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-40"
              >
                <LocateFixed className="h-3 w-3" />
                <span>{boundPane?.gui_attached === false ? "唤起 Mica" : "聚焦"}</span>
              </button>
              <button
                type="button"
                disabled={micaBusy}
                data-testid="mica-read-btn"
                onClick={() => {
                  // Jump to the snapshot surface too — refreshing while staying
                  // on the embedded shell view would look like a no-op.
                  setMicaView("mica");
                  void micaSnapshot.refetch();
                }}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-line bg-elev px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-40"
              >
                <RefreshCw className={`h-3 w-3 ${micaSnapshot.isFetching ? "animate-spin" : ""}`} />
                <span>刷新快照</span>
              </button>
              <button
                type="button"
                disabled={micaBusy}
                data-testid="mica-send-snapshot-btn"
                onClick={() => void handleSendSnapshotToAgent()}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3" />
                <span>快照发给 Agent</span>
              </button>
              <button
                type="button"
                disabled={micaBusy}
                data-testid="mica-unbind-btn"
                onClick={() => void handleMicaUnbind()}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-line bg-elev px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-danger disabled:opacity-40"
              >
                <Unlink2 className="h-3 w-3" />
                <span>解绑</span>
              </button>
              <div className="ml-auto flex shrink-0 items-center gap-0.5 rounded-md bg-elev p-0.5">
                <button
                  type="button"
                  data-testid="mica-mode-embedded"
                  onClick={() => setMicaView("embedded")}
                  className={`h-5 rounded px-2 text-2xs transition-colors ${
                    micaView === "embedded"
                      ? "bg-tile-active font-semibold text-ink"
                      : "text-ink-muted hover:text-ink"
                  }`}
                >
                  内嵌 Shell
                </button>
                <button
                  type="button"
                  data-testid="mica-mode-mica"
                  onClick={() => setMicaView("mica")}
                  className={`h-5 rounded px-2 text-2xs transition-colors ${
                    micaView === "mica"
                      ? "bg-tile-active font-semibold text-ink"
                      : "text-ink-muted hover:text-ink"
                  }`}
                >
                  {micaStatus.data?.transport === "mux_v2" ? "Mica 实时" : "Mica 快照"}
                </button>
              </div>
            </>
          ) : micaAvailable ? (
            <>
              {remoteDomains.length > 0 && (
                <select
                  data-testid="mica-domain-select"
                  value={selectedMicaDomain}
                  disabled={micaBusy}
                  onChange={(e) => setSelectedMicaDomain(e.target.value)}
                  className="h-6 max-w-[190px] cursor-pointer truncate rounded-md border border-line bg-elev px-2 font-mono text-2xs text-ink focus-visible:ring-2 focus-visible:ring-ink/30"
                >
                  <option value="local">本机 (local)</option>
                  {remoteDomains.map((d) => (
                    <option key={d.domain_id} value={d.domain_id}>
                      {d.domain_id} ({d.kind === "ssh_raw" ? "raw ssh" : "mux"})
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                disabled={micaBusy}
                data-testid="mica-open-btn"
                onClick={() => void handleMicaOpen("tab")}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-accent px-2.5 text-2xs font-semibold text-on-accent hover:bg-accent-deep disabled:opacity-40"
              >
                <AppWindow className="h-3 w-3" />
                <span>在 Mica 中打开</span>
              </button>
              <button
                type="button"
                disabled={micaBusy}
                data-testid="mica-split-btn"
                onClick={() => void handleMicaOpen("split")}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-line bg-elev px-2 text-2xs text-ink-muted hover:bg-tile-hover hover:text-ink disabled:opacity-40"
              >
                <Columns2 className="h-3 w-3" />
                <span>右侧分屏</span>
              </button>
              {attachablePanes.length > 0 && (
                <div className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line bg-elev pl-2 pr-0.5 text-2xs text-ink-muted">
                  <Link2 className="h-3 w-3" />
                  <select
                    data-testid="mica-attach-select"
                    defaultValue=""
                    disabled={micaBusy}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v) void handleMicaAttach(Number(v));
                      e.target.value = "";
                    }}
                    className="h-5 max-w-[220px] cursor-pointer truncate rounded bg-transparent font-mono text-2xs text-ink focus-visible:ring-2 focus-visible:ring-ink/30"
                  >
                    <option value="">绑定已有 Pane…</option>
                    {attachablePanes.map((p) => (
                      <option key={p.pane_id} value={p.pane_id}>
                        #{p.pane_id} · {p.title || "terminal"} · {p.cwd ?? ""}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {!micaRunning && (
                <span className="shrink-0 text-2xs text-ink-faint">
                  Mica 未运行，「打开」时会自动启动
                </span>
              )}
            </>
          ) : null}
          </div>
        )}

        {boundDomainDisconnected && boundPane?.domain_id && (
          <div
            data-testid="mica-domain-disconnect-banner"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-warning-soft px-3 py-1 font-sans text-2xs text-warning"
          >
            <span role="status">
              远程 Domain ({boundPane.domain_id})
              {boundDomainState === "reconnecting" ? "正在自动重连…" : "已断线，输入已保护性锁定"}
            </span>
            <button
              type="button"
              data-testid="mica-domain-reconnect-btn"
              disabled={micaBusy}
              onClick={() => void handleReconnectDomain(boundPane.domain_id!)}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-line bg-elev px-2 font-semibold text-ink hover:bg-tile-hover disabled:opacity-40"
            >
              <RefreshCw className="h-3 w-3" />
              <span>重连 Domain</span>
            </button>
          </div>
        )}

        {exitAlertKey !== null && exitAlertKey !== dismissedExitAlert && (
          <div
            data-testid="mica-exit-alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-line bg-danger-soft px-3 py-1 font-sans text-2xs text-danger"
          >
            <span role="status">上条命令退出异常 (exit {exitCode})</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="mica-troubleshoot-btn"
                disabled={micaBusy}
                onClick={() => void handleSendSnapshotToAgent(exitCode)}
                className="h-6 rounded-md px-2 font-semibold hover:bg-tile-hover disabled:opacity-40"
              >
                一键让 Agent 排查
              </button>
              <button
                type="button"
                aria-label="关闭退出异常提示"
                onClick={() => setDismissedExitAlert(exitAlertKey)}
                className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-tile-hover"
              >
                <X className="h-4 w-4" strokeWidth={1.5} />
              </button>
            </div>
          </div>
        )}

        {micaNotice && (
          <div
            data-testid="mica-notice-banner"
            className={`border-b border-line px-3 py-1 font-sans text-2xs ${
              micaNotice.ok ? "bg-success-soft text-success" : "bg-danger-soft text-danger"
            }`}
          >
            {micaNotice.text}
          </div>
        )}

        {micaView === "mica" && boundPaneId != null ? (
          <div data-testid="mica-snapshot-view" className="relative flex min-h-0 flex-1 flex-col">
            <div className="flex items-center justify-between gap-2 border-b border-line bg-elev px-3 py-1 font-sans text-2xs text-ink-faint">
              <span className="inline-flex items-center gap-1.5">
                {micaLiveStream.streaming ? (
                  <span
                    data-testid="mica-live-indicator"
                    className="inline-flex items-center gap-1 font-semibold text-success"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-success animate-pulse" />
                    <span>实时流</span>
                  </span>
                ) : (
                  <span data-testid="mica-live-indicator">快照</span>
                )}
                <span>
                  · pane #{boundPaneId}
                  {displayedMicaTruncated ? " · 已截断" : ""}
                </span>
              </span>
              {displayedMicaCols != null && displayedMicaRows != null && (
                <span className="font-mono">
                  {displayedMicaCols}×{displayedMicaRows}
                </span>
              )}
            </div>
            <div
              ref={micaScrollRef}
              onScroll={() => {
                const el = micaScrollRef.current;
                if (!el) return;
                const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
                stickToBottomRef.current = atBottom;
                setShowScrollBottom(!atBottom);
              }}
              className="flex-1 overflow-auto p-3.5 leading-relaxed"
            >
              {!micaLiveStream.streaming && micaSnapshot.isLoading ? (
                <div className="text-2xs text-ink-faint">读取快照中…</div>
              ) : !micaLiveStream.streaming && micaSnapshot.isError ? (
                <div className="text-2xs text-danger">
                  {micaErrMsg(micaSnapshot.error)}
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-words text-ink">
                  {displayedMicaText.trimEnd() || "（当前屏幕为空）"}
                </pre>
              )}
            </div>
            {showScrollBottom && (
              <button
                type="button"
                data-testid="mica-scroll-bottom-btn"
                aria-label="跳到最新"
                onClick={() => {
                  stickToBottomRef.current = true;
                  setShowScrollBottom(false);
                  if (micaScrollRef.current) {
                    micaScrollRef.current.scrollTop = micaScrollRef.current.scrollHeight;
                  }
                }}
                className="cfx-glass-overlay absolute bottom-12 right-4 inline-flex h-7 w-7 items-center justify-center rounded-full border border-line-strong/80 text-ink-muted shadow-raised transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
            )}
            <div className="flex items-center gap-2 border-t border-line bg-paper px-3.5 py-2">
              <span className="text-success">❯</span>
              <input
                type="text"
                data-testid="mica-input"
                value={micaInput}
                disabled={micaBusy}
                onChange={(e) => setMicaInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void sendMicaCommand(micaInput);
                }}
                placeholder={micaBusy ? "发送中…" : "输入命令回车发送到 Mica…"}
                className="flex-1 bg-transparent font-mono text-xs text-ink placeholder:text-ink-faint focus:outline-none"
              />
              <button
                type="button"
                data-testid="mica-signal-btn"
                title="向 Mica 终端发送 Ctrl+C (SIGINT)"
                disabled={micaBusy}
                onClick={() => void handleMicaSignal()}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-line bg-elev px-2 font-sans text-2xs text-ink-muted hover:bg-tile-hover hover:text-danger disabled:opacity-40"
              >
                <Square className="h-2.5 w-2.5" />
                <span>Ctrl+C</span>
              </button>
              <button
                type="button"
                disabled={micaBusy || !micaInput.trim()}
                onClick={() => void sendMicaCommand(micaInput)}
                className="inline-flex h-6 items-center gap-1 rounded bg-accent px-2 text-2xs font-semibold text-on-accent disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5 leading-relaxed">
              {termLogs.length === 0 && (
                <div className="text-2xs text-ink-faint">
                  [Conflux Shell · {thread.workdir}] 输入命令回车执行（例如 git status / npm test）
                </div>
              )}
              {termLogs.map((entry, i) => (
                <div key={i} className="space-y-1">
                  <div
                    className={`flex items-center justify-between gap-2 ${entry.ok ? "text-success" : "text-danger"}`}
                  >
                    <span>$ {entry.command}</span>
                    <span className="text-2xs text-ink-faint">
                      {entry.timed_out
                        ? "超时终止"
                        : `exit ${entry.exit_code ?? "—"}`}{" "}
                      · {entry.duration_ms}ms
                    </span>
                  </div>
                  {entry.stdout && (
                    <pre className="whitespace-pre-wrap break-words text-ink">{entry.stdout}</pre>
                  )}
                  {entry.stderr && (
                    <pre className="whitespace-pre-wrap break-words text-danger">{entry.stderr}</pre>
                  )}
                </div>
              ))}
            </div>

            <div className="flex items-center gap-2 border-t border-line bg-paper px-3.5 py-2">
              <span className="text-success">❯</span>
              <input
                type="text"
                data-testid="workspace-terminal-input"
                value={termInput}
                disabled={termBusy}
                onChange={(e) => setTermInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void runCommand(termInput);
                }}
                placeholder={termBusy ? "命令执行中…" : "输入命令回车执行…"}
                className="flex-1 bg-transparent font-mono text-xs text-ink placeholder:text-ink-faint focus:outline-none"
              />
              <button
                type="button"
                disabled={termBusy || !termInput.trim()}
                onClick={() => void runCommand(termInput)}
                className="inline-flex h-6 items-center gap-1 rounded bg-accent px-2 text-2xs font-semibold text-on-accent disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ==================== 3. FILE EXPLORER ====================
  if (tool === "files") {
    const entries = filesTree.data?.entries ?? [];
    const parentDir = currentDir.includes("/")
      ? currentDir.slice(0, currentDir.lastIndexOf("/"))
      : "";

    return (
      <div
        data-testid="workspace-files-pane"
        className="flex min-h-0 flex-1 overflow-hidden bg-surface"
      >
        <div
          className={`shrink-0 overflow-y-auto overscroll-contain border-r border-line bg-paper p-2 font-mono text-2xs ${
            layout === "split" ? "w-[180px]" : "w-[236px]"
          }`}
        >
          <div className="mb-1.5 flex items-center justify-between gap-1 px-1 text-ink-faint">
            <span className="truncate">{currentDir || "/"}</span>
            {currentDir && (
              <button
                type="button"
                onClick={() => setCurrentDir(parentDir)}
                className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-ink-muted hover:bg-tile-hover hover:text-ink"
              >
                <ChevronLeft className="h-3 w-3" />
                <span>上级</span>
              </button>
            )}
          </div>

          <div className="space-y-0.5">
            {entries.map((ent) => (
              <button
                key={ent.path}
                type="button"
                data-testid={`fs-entry-${ent.name}`}
                onClick={() => {
                  if (ent.kind === "dir") setCurrentDir(ent.path);
                  else setSelectedFilePath(ent.path);
                }}
                className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left transition-colors ${
                  selectedFilePath === ent.path
                    ? "bg-tile-active text-ink"
                    : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                }`}
              >
                {ent.kind === "dir" ? (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                ) : (
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                )}
                <span className="truncate">{ent.name}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-rail">
          {selectedFilePath ? (
            <>
              <div className="flex items-center justify-between gap-2 border-b border-line bg-paper px-3 py-1.5 font-mono text-2xs">
                <span className="truncate text-ink">{selectedFilePath}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {fileContent.data?.truncated && !fileContent.data.binary && (
                    <span
                      data-testid="file-truncated-badge"
                      className="rounded bg-warning-soft px-1.5 py-0.5 font-sans text-warning"
                    >
                      已截断，仅显示前 256 KB
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void onSendPromptToAgent(`请查看并说明 @${selectedFilePath} 的关键实现。`)}
                    className="rounded bg-accent px-2 py-0.5 font-sans text-2xs font-semibold text-on-accent hover:bg-accent-deep"
                  >
                    引用到对话
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-auto p-3.5 font-mono text-2xs leading-relaxed text-ink">
                {fileContent.isLoading ? (
                  <div className="text-ink-faint">读取中…</div>
                ) : fileContent.data?.binary ? (
                  <div className="text-ink-faint">二进制文件，暂不支持文本预览</div>
                ) : (
                  <pre className="whitespace-pre">{fileContent.data?.content ?? ""}</pre>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-xs text-ink-faint">
              点击左侧文件查看代码内容
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==================== 4. LIVE WEB PREVIEW ====================
  const detected = previewDetect.data?.detected ?? [];

  const applyPreviewUrl = async (nextUrl: string) => {
    const cleaned = nextUrl.trim();
    setPreviewInput(cleaned);
    setPreviewUrl(cleaned);
    setPreviewNonce((n) => n + 1);
    try {
      await api.savePreviewUrl(thread.id, cleaned || null);
      void qc.invalidateQueries({ queryKey: ["workspace-tree"] });
    } catch {
      // non-fatal
    }
  };

  return (
    <div
      data-testid="workspace-preview-pane"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface"
    >
      <div className="flex items-center gap-1.5 border-b border-line bg-paper px-3 py-1.5">
        <Globe className="h-3.5 w-3.5 shrink-0 text-success" />
        <input
          type="text"
          data-testid="workspace-preview-url-input"
          value={previewInput}
          onChange={(e) => setPreviewInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void applyPreviewUrl(previewInput);
          }}
          placeholder="输入本地服务地址（如 http://localhost:5173）回车加载"
          className="h-7 min-w-0 flex-1 rounded-[5px] border border-line bg-surface px-2.5 font-mono text-2xs text-ink focus:border-ink-muted focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void applyPreviewUrl(previewInput)}
          title="加载 / 刷新"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line-strong bg-elev text-ink hover:bg-tile-hover"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
        {previewUrl && (
          <>
            <a
              href={previewUrl}
              target="_blank"
              rel="noreferrer"
              title="在新标签页打开"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line-strong bg-elev text-ink hover:bg-tile-hover"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
            <button
              type="button"
              onClick={() => void applyPreviewUrl("")}
              title="清除预览"
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-elev text-ink-muted hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>

      {detected.length > 0 && (
        <div className="flex items-center gap-1.5 border-b border-line bg-elev px-3 py-1 text-2xs text-ink-faint">
          <span>探测到本机端口：</span>
          {detected.map((d) => (
            <button
              key={d.port}
              type="button"
              onClick={() => void applyPreviewUrl(d.url)}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono transition-colors ${
                previewUrl === d.url
                  ? "bg-success-soft text-success"
                  : "bg-surface text-ink-muted hover:text-ink"
              }`}
            >
              {previewUrl === d.url && <Check className="h-3 w-3" />}
              <span>:{d.port}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-1 flex-col bg-rail">
        {previewUrl ? (
          <iframe
            key={`${previewUrl}-${previewNonce}`}
            src={previewUrl}
            title="Live Preview"
            className="h-full w-full flex-1 border-0 bg-surface"
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <Globe className="h-7 w-7 text-ink-faint" />
            <div className="text-xs font-medium text-ink">实时 Web 预览</div>
            <p className="max-w-sm text-2xs leading-relaxed text-ink-faint">
              需要一直运行的命令（如 <span className="font-mono text-ink">npm run dev</span>）请在系统终端或
              Mica 终端启动，内嵌终端只跑短命令；服务起来后在上方输入{" "}
              <span className="font-mono text-ink">http://localhost:5173</span> 即可实时预览。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
