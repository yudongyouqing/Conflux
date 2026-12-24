import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentThread, PluginCommandInfo, TranscriptSearchHit } from "@conflux/shared";
import { api } from "../api";
import { ModalShell } from "./ModalShell";
import {
  Contrast,
  Folder,
  GitBranch,
  Globe,
  Link2,
  MessageSquarePlus,
  Network,
  PanelLeft,
  PanelRight,
  Plus,
  Puzzle,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import type { MainScreen } from "./ActivityRail";
import type { WorkspaceToolTab } from "./WorkspaceToolPane";
import { RuntimeGlyph } from "./brand-icons";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  threads: AgentThread[];
  activeThreadId: string | null;
  localHostname: string;
  isSplit: boolean;
  sidebarCollapsed: boolean;
  onSelectThread: (threadId: string) => void;
  onSelectTool: (tool: WorkspaceToolTab) => void;
  onOpenSideQuestion?: () => void;
  onSelectScreen: (screen: MainScreen) => void;
  onOpenNewWorkspace: () => void;
  onOpenConnect: () => void;
  onToggleSplit: () => void;
  onToggleSidebar: () => void;
  onToggleTheme: () => void;
  /** Safe Mode Reset: unmount plugin theme CSS and restore the default theme. */
  onResetThemeSafeMode: () => void;
}

interface PaletteItem {
  id: string;
  group: "工作区与会话" | "会话内容命中" | "当前工作区工具" | "插件命令" | "快捷操作";
  title: string;
  subtitle?: string;
  keywords: string;
  badge?: string;
  shortcut?: string;
  runtime?: AgentThread["runtime"];
  icon?: typeof Search;
  onRun: () => void;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
}

function shortDir(workdir: string): string {
  const cleaned = workdir.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

export function CommandPalette({
  open,
  onClose,
  threads,
  activeThreadId,
  localHostname,
  isSplit,
  sidebarCollapsed,
  onSelectThread,
  onSelectTool,
  onOpenSideQuestion,
  onSelectScreen,
  onOpenNewWorkspace,
  onOpenConnect,
  onToggleSplit,
  onToggleSidebar,
  onToggleTheme,
  onResetThemeSafeMode,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [ftsHits, setFtsHits] = useState<TranscriptSearchHit[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const mac = useMemo(() => isMacPlatform(), []);
  const modKey = mac ? "⌘" : "Ctrl+";
  // Plugin commands load with a plain fetch while the palette is open (the
  // palette intentionally stays react-query-free: several tests render it
  // without a QueryClientProvider and idle traffic stays zero).
  const [pluginCommands, setPluginCommands] = useState<PluginCommandInfo[]>([]);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void api
      .listPluginCommands()
      .then((res) => {
        if (!cancelled) setPluginCommands(res.commands ?? []);
      })
      .catch(() => {
        if (!cancelled) setPluginCommands([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!commandNotice) return;
    const timer = window.setTimeout(() => setCommandNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [commandNotice]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setFtsHits([]);
    setSelectedIndex(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [open]);

  // Cross-session SQLite FTS5 content search when query >= 2 chars. Each run
  // owns an AbortController so a superseded keystroke (or closing the palette)
  // tears down its in-flight HTTP request instead of only ignoring the result.
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || trimmed.length < 2) {
      setFtsHits([]);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api
        .searchTranscripts(trimmed, { limit: 8, signal: controller.signal })
        .then((res) => {
          if (!cancelled) setFtsHits(res.hits ?? []);
        })
        .catch((err: unknown) => {
          // Aborts are expected on supersede/close; real failures get a hint.
          if (err instanceof DOMException && err.name === "AbortError") return;
          if (!cancelled) {
            setFtsHits([]);
            setCommandNotice(`搜索失败：${err instanceof Error ? err.message : String(err)}`);
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, query]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    for (const t of threads) {
      const host = t.host || localHostname;
      const dir = shortDir(t.workdir);
      const isActive = t.id === activeThreadId;
      items.push({
        id: `thread-${t.id}`,
        group: "工作区与会话",
        title: t.name,
        subtitle: `${host} · ${dir}${t.worktree_branch ? ` (${t.worktree_branch})` : ""}`,
        keywords: `${t.name} ${host} ${t.workdir} ${t.runtime} ${t.worktree_branch ?? ""} ${t.id}`,
        badge: isActive ? "当前" : t.kind === "external" ? "外部" : undefined,
        runtime: t.runtime,
        onRun: () => {
          onSelectThread(t.id);
          onClose();
        },
      });
    }

    if (activeThreadId) {
      const toolEntries: Array<{ id: WorkspaceToolTab; title: string; subtitle: string; icon: typeof GitBranch }> = [
        { id: "git", title: "打开 Git & PR", subtitle: "变更、行内 Diff 批注、Checks 与 Review", icon: GitBranch },
        { id: "term", title: "打开嵌入式终端", subtitle: "在当前工作区目录运行命令", icon: Terminal },
        { id: "files", title: "打开文件浏览器", subtitle: "浏览与查看工作区源码文件", icon: Folder },
        { id: "preview", title: "打开本地预览", subtitle: "自动检测并预览本机开发服务", icon: Globe },
      ];
      for (const tool of toolEntries) {
        items.push({
          id: `tool-${tool.id}`,
          group: "当前工作区工具",
          title: tool.title,
          subtitle: tool.subtitle,
          keywords: `${tool.title} ${tool.subtitle} ${tool.id}`,
          icon: tool.icon,
          onRun: () => {
            onSelectTool(tool.id);
            onClose();
          },
        });
      }
      if (onOpenSideQuestion) {
        items.push({
          id: "tool-btw",
          group: "当前工作区工具",
          title: "打开 Side Question (/btw)",
          subtitle: "不打断当前对话的只读旁路提问",
          keywords: "btw side question 旁路 提问 只读",
          shortcut: `${modKey}E`,
          icon: MessageSquarePlus,
          onRun: () => {
            onOpenSideQuestion();
            onClose();
          },
        });
      }
    }

    // Commands contributed by enabled executable plugins.
    for (const command of pluginCommands) {
      items.push({
        id: `plugin-command-${command.plugin_id}-${command.name}`,
        group: "插件命令",
        title: command.title || command.name,
        subtitle: `${command.plugin_name} · /${command.name}${
          command.argument_hint ? ` ${command.argument_hint}` : ""
        }`,
        keywords: `${command.name} ${command.title} ${command.description ?? ""} ${command.plugin_id} ${command.plugin_name} plugin 插件 命令`,
        badge: "插件",
        icon: Zap,
        onRun: () => {
          void api
            .runPluginCommand(command.plugin_id, command.name, { args: "" })
            .then((res) => {
              setCommandNotice(
                res.ok ? (res.message ?? "插件命令已执行") : (res.message ?? "插件命令执行失败"),
              );
            })
            .catch((err: unknown) => {
              setCommandNotice(err instanceof Error ? err.message : String(err));
            });
        },
      });
    }

    items.push(
      {
        id: "action-new-workspace",
        group: "快捷操作",
        title: "新建工作区",
        subtitle: "直连目录、Worktree 新分支或检出 PR",
        keywords: "new workspace 新建 工作区 worktree pr",
        icon: Plus,
        onRun: () => {
          onOpenNewWorkspace();
          onClose();
        },
      },
      {
        id: "action-graph",
        group: "快捷操作",
        title: "MCP 实时通话图谱",
        subtitle: "查看跨主机 Agent 实时互调连线与审计",
        keywords: "graph mesh mcp 图谱 拓扑 互调",
        icon: Network,
        onRun: () => {
          onSelectScreen("graph");
          onClose();
        },
      },
      {
        id: "action-connect",
        group: "快捷操作",
        title: "接入本机 / 远程 Agent",
        subtitle: "复制 MCP 端点与原目录 Hook 唤醒命令",
        keywords: "connect remote mcp hook 接入 远程 mac",
        icon: Link2,
        onRun: () => {
          onOpenConnect();
          onClose();
        },
      },
      {
        id: "action-split",
        group: "快捷操作",
        title: isSplit ? "收起右侧面板" : "打开右侧面板",
        subtitle: "切换右侧概览与工具面板",
        keywords: "split side overview panel 概览 分屏 面板",
        shortcut: `${modKey}⇧B`,
        icon: PanelRight,
        onRun: () => {
          onToggleSplit();
          onClose();
        },
      },
      {
        id: "action-sidebar",
        group: "快捷操作",
        title: sidebarCollapsed ? "展开左侧工作区栏" : "收起左侧工作区栏",
        subtitle: "释放主工作区宽度",
        keywords: "sidebar 侧边栏 折叠 展开",
        shortcut: `${modKey}B`,
        icon: PanelLeft,
        onRun: () => {
          onToggleSidebar();
          onClose();
        },
      },
      {
        id: "action-theme",
        group: "快捷操作",
        title: "切换明 / 暗色主题",
        subtitle: "在暗色与浅色主题之间切换",
        keywords: "theme dark light 主题 暗色 亮色",
        icon: Contrast,
        onRun: () => {
          onToggleTheme();
          onClose();
        },
      },
      {
        id: "action-skills",
        group: "快捷操作",
        title: "本机 Skills 管理",
        subtitle: "按 Agent × 全局/项目分类查看、部署、开关与编辑 Skills",
        keywords: "skills skill 技能 管理 部署 分类",
        icon: Sparkles,
        onRun: () => {
          onSelectScreen("skills");
          onClose();
        },
      },
      {
        id: "action-plugins",
        group: "快捷操作",
        title: "打开插件管理",
        subtitle: "发现、启用/禁用插件并在线创建、编辑 UI 主题",
        keywords: "plugins plugin 插件 主题 theme 管理",
        icon: Puzzle,
        onRun: () => {
          onSelectScreen("plugins");
          onClose();
        },
      },
      {
        id: "action-theme-safe-mode",
        group: "快捷操作",
        title: "重置默认主题（安全模式）",
        subtitle: "立即卸载插件主题 CSS 并恢复内置默认主题",
        keywords: "safe mode reset theme safe 恢复 默认 主题 安全模式 重置",
        icon: ShieldAlert,
        onRun: () => {
          onResetThemeSafeMode();
          onClose();
        },
      },
      {
        id: "action-settings",
        group: "快捷操作",
        title: "打开系统设置",
        subtitle: "主题、CLI 路径探测与防循环护栏",
        keywords: "settings 设置 护栏 cli",
        icon: Settings,
        onRun: () => {
          onSelectScreen("settings");
          onClose();
        },
      },
    );

    return items;
  }, [
    threads,
    activeThreadId,
    localHostname,
    isSplit,
    sidebarCollapsed,
    modKey,
    pluginCommands,
    onSelectThread,
    onSelectTool,
    onOpenSideQuestion,
    onSelectScreen,
    onOpenNewWorkspace,
    onOpenConnect,
    onToggleSplit,
    onToggleSidebar,
    onToggleTheme,
    onResetThemeSafeMode,
    onClose,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    const tokens = q.split(/\s+/).filter(Boolean);
    const localMatches = allItems.filter((item) => {
      const hay = `${item.title} ${item.subtitle ?? ""} ${item.keywords}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
    const ftsItems: PaletteItem[] = ftsHits.map((hit, idx) => ({
      id: `fts-${hit.thread_id}-${hit.raw_offset}-${idx}`,
      group: "会话内容命中",
      title: hit.thread_name,
      subtitle: hit.snippet,
      keywords: hit.snippet,
      badge: hit.role === "user" ? "用户" : hit.role === "tool" ? "工具" : "回复",
      runtime: hit.runtime,
      onRun: () => {
        onSelectThread(hit.thread_id);
        onClose();
      },
    }));
    return [...localMatches, ...ftsItems];
  }, [allItems, ftsHits, query, onSelectThread, onClose]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((idx) => (filtered.length === 0 ? 0 : (idx + 1) % filtered.length));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((idx) =>
          filtered.length === 0 ? 0 : (idx - 1 + filtered.length) % filtered.length,
        );
        return;
      }
      if (e.key === "Enter" && !e.isComposing) {
        const picked = filtered[selectedIndex];
        if (picked) {
          e.preventDefault();
          picked.onRun();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, filtered, selectedIndex, onClose]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>("[data-selected='true']");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, selectedIndex]);

  // Group filtered items preserving order
  const groups: Array<{ name: PaletteItem["group"]; items: Array<{ item: PaletteItem; flatIdx: number }> }> = [];
  filtered.forEach((item, flatIdx) => {
    let g = groups.find((entry) => entry.name === item.group);
    if (!g) {
      g = { name: item.group, items: [] };
      groups.push(g);
    }
    g.items.push({ item, flatIdx });
  });

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      align="top"
      testId="command-palette"
      ariaLabel="命令面板"
      panelClassName="flex max-h-[70vh] w-full max-w-[540px] flex-col overflow-hidden rounded-xl"
    >
        {/* Search Input */}
        <div className="flex items-center gap-2.5 border-b border-line px-3.5 py-2.5 focus-within:border-line-strong focus-within:ring-1 focus-within:ring-ink/25">
          <Search className="h-4 w-4 shrink-0 text-ink-faint" />
          <input
            ref={inputRef}
            type="text"
            data-testid="command-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="跳转工作区、切换工具或执行命令…"
            className="min-w-0 flex-1 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
          />
          <kbd className="rounded border border-line bg-elev px-1.5 py-0.5 font-mono text-2xs text-ink-faint">
            Esc
          </kbd>
        </div>

        {/* Results */}
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5">
          {groups.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-ink-faint">
              没有匹配「{query}」的工作区或命令
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.name} className="mb-1.5 last:mb-0">
                <div className="px-3.5 py-1 text-2xs font-semibold text-ink-faint">
                  {group.name}
                </div>
                {group.items.map(({ item, flatIdx }) => {
                  const selected = flatIdx === selectedIndex;
                  const Icon = item.icon;
                  return (
                    <div
                      key={item.id}
                      data-testid={`palette-item-${item.id}`}
                      data-selected={selected ? "true" : "false"}
                      onMouseEnter={() => setSelectedIndex(flatIdx)}
                      onClick={() => item.onRun()}
                      className={`mx-1.5 flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 transition-colors ${
                        selected ? "bg-tile-active text-ink" : "text-ink-muted hover:bg-tile-hover"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-muted">
                          {item.runtime ? (
                            <RuntimeGlyph runtime={item.runtime} size={14} />
                          ) : Icon ? (
                            <Icon className="h-3.5 w-3.5" />
                          ) : null}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-ink">
                              {item.title}
                            </span>
                            {item.badge && (
                              <span className="rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                                {item.badge}
                              </span>
                            )}
                          </div>
                          {item.subtitle && (
                            <div className="truncate font-mono text-2xs text-ink-faint">
                              {item.subtitle}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {item.shortcut && (
                          <kbd className="rounded border border-line bg-elev px-1.5 py-0.5 font-mono text-2xs text-ink-faint">
                            {item.shortcut}
                          </kbd>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>

        {/* Footer Hints */}
        <div className="flex items-center justify-between border-t border-line bg-paper/70 px-3.5 py-1.5 text-2xs text-ink-faint">
          <div className="flex min-w-0 items-center gap-3">
            {commandNotice ? (
              <span data-testid="palette-plugin-command-notice" className="truncate text-info">
                {commandNotice}
              </span>
            ) : (
              <>
                <span>↑↓ 选择</span>
                <span>↵ 执行</span>
                <span>Esc 关闭</span>
              </>
            )}
          </div>
          <span className="font-mono">{modKey}K</span>
        </div>
    </ModalShell>
  );
}
