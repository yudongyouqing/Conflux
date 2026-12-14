import { memo } from "react";
import {
  Link2,
  Network,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Puzzle,
  Search,
  Settings,
  Sparkles,
} from "lucide-react";
import { ConfluxLogo } from "./brand-icons";

export type MainScreen = "workspace" | "graph" | "skills" | "plugins" | "settings";

interface ActivityRailProps {
  screen: MainScreen;
  activeCallCount: number;
  sidebarCollapsed: boolean;
  onSelectScreen: (screen: MainScreen) => void;
  onOpenCommandPalette?: () => void;
  /** Legacy call-history launcher kept optional for older embedders; the rail no longer renders it. */
  onOpenHistory?: () => void;
  onOpenConnect: () => void;
  /** Theme switching moved into Settings -> 外观; prop kept optional for backwards compatibility. */
  onToggleTheme?: () => void;
  onToggleSidebar: () => void;
}

export const ActivityRail = memo(function ActivityRail({
  screen,
  activeCallCount,
  sidebarCollapsed,
  onSelectScreen,
  onOpenCommandPalette,
  onOpenConnect,
  onToggleSidebar,
}: ActivityRailProps) {
  const btnCls = (active: boolean) =>
    `relative flex h-8 w-8 items-center justify-center rounded-md transition-colors ${
      active
        ? "cfx-tactile bg-tile-active text-ink before:absolute before:-left-[7px] before:top-[7px] before:bottom-[7px] before:w-[2.5px] before:rounded-full before:bg-ink"
        : "text-ink-faint hover:bg-tile-hover hover:text-ink"
    }`;

  const onWorkspace = screen === "workspace";
  const workspaceTitle = onWorkspace
    ? sidebarCollapsed
      ? "展开工作区侧边栏 (⌘B)"
      : "收起工作区侧边栏 (⌘B)"
    : "返回工作区";

  const handleWorkspaceClick = () => {
    if (onWorkspace) {
      onToggleSidebar();
    } else {
      onSelectScreen("workspace");
    }
  };

  return (
    <nav
      data-testid="activity-rail"
      aria-label="主功能导航"
      className="flex w-12 shrink-0 select-none flex-col items-center gap-2 border-r border-line bg-rail py-3"
    >
      <button
        type="button"
        title="Conflux · 返回工作区"
        data-testid="rail-brand-logo"
        onClick={() => onSelectScreen("workspace")}
        className="mb-1 flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-on-accent hover:bg-accent-deep transition-colors"
      >
        <ConfluxLogo size={18} />
      </button>

      {/* Merged Workspace + Sidebar Toggle with contextual icon cross-fade */}
      <button
        type="button"
        data-testid="rail-workspace-btn"
        title={workspaceTitle}
        aria-label={workspaceTitle}
        aria-expanded={onWorkspace ? !sidebarCollapsed : undefined}
        onClick={handleWorkspaceClick}
        className={btnCls(onWorkspace)}
      >
        <span className="relative flex h-4 w-4 items-center justify-center">
          <PanelLeftClose
            className="cfx-icon-swap absolute h-4 w-4"
            data-visible={onWorkspace && !sidebarCollapsed ? "true" : "false"}
            aria-hidden="true"
          />
          <PanelLeftOpen
            className="cfx-icon-swap absolute h-4 w-4"
            data-visible={onWorkspace && sidebarCollapsed ? "true" : "false"}
            aria-hidden="true"
          />
          <PanelLeft
            className="cfx-icon-swap absolute h-4 w-4"
            data-visible={!onWorkspace ? "true" : "false"}
            aria-hidden="true"
          />
        </span>
      </button>

      <button
        type="button"
        data-testid="rail-graph-btn"
        title="MCP 实时通话图谱"
        aria-label="MCP 实时通话图谱"
        onClick={() => onSelectScreen("graph")}
        className={btnCls(screen === "graph")}
      >
        <Network className="h-4 w-4" />
        {activeCallCount > 0 && (
          <span
            data-testid="rail-active-calls-badge"
            className="absolute right-0 top-0 flex h-4 min-w-4 items-center justify-center rounded-full bg-success px-1 font-mono text-2xs font-bold leading-none text-on-accent"
          >
            {activeCallCount}
          </span>
        )}
      </button>

      <button
        type="button"
        data-testid="rail-skills-btn"
        title="本机 Skills 管理"
        aria-label="本机 Skills 管理"
        onClick={() => onSelectScreen("skills")}
        className={btnCls(screen === "skills")}
      >
        <Sparkles className="h-4 w-4" />
      </button>

      <button
        type="button"
        data-testid="rail-plugins-btn"
        title="插件与主题管理"
        aria-label="插件与主题管理"
        onClick={() => onSelectScreen("plugins")}
        className={btnCls(screen === "plugins")}
      >
        <Puzzle className="h-4 w-4" />
      </button>

      {onOpenCommandPalette && (
        <button
          type="button"
          data-testid="rail-command-palette-btn"
          title="快速跳转与命令 (⌘K / Ctrl+K)"
          aria-label="快速跳转与命令"
          onClick={onOpenCommandPalette}
          className={btnCls(false)}
        >
          <Search className="h-4 w-4" />
        </button>
      )}

      <div className="flex-1" />

      <button
        type="button"
        data-testid="rail-connect-btn"
        title="接入本机 / 远程 Agent (MCP + 原目录唤醒)"
        aria-label="接入远程 Agent"
        onClick={onOpenConnect}
        className={btnCls(false)}
      >
        <Link2 className="h-4 w-4" />
      </button>

      <button
        type="button"
        data-testid="rail-settings-btn"
        title="系统设置"
        aria-label="系统设置"
        onClick={() => onSelectScreen("settings")}
        className={btnCls(screen === "settings")}
      >
        <Settings className="h-4 w-4" />
      </button>
    </nav>
  );
});
