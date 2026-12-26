import type { ReactNode } from "react";

export function isMacDesktopShell(
  win: { confluxDesktop?: { isTauri?: boolean; isElectron?: boolean; platform?: string } } | undefined =
    typeof window !== "undefined" ? window : undefined,
): boolean {
  const bridge = win?.confluxDesktop;
  return Boolean(bridge && (bridge.isTauri || bridge.isElectron) && bridge.platform === "darwin");
}

interface MacOsTitlebarProps {
  activeTitle?: string | null;
  children?: ReactNode;
}

// 40px draggable overlay titlebar rendered only on macOS desktop shells so the
export function MacOsTitlebar({ activeTitle, children }: MacOsTitlebarProps) {
  return (
    <header
      data-testid="macos-titlebar"
      data-tauri-drag-region
      className="cfx-titlebar-drag flex h-10 shrink-0 select-none items-center justify-between gap-2 border-b border-line/60 bg-surface/95 pl-20 pr-3.5 text-xs text-ink-muted backdrop-blur-md"
    >
      {children ?? (
        <span
          data-tauri-drag-region
          className="pointer-events-none truncate font-medium text-ink-muted"
        >
          Conflux{activeTitle ? ` — ${activeTitle}` : ""}
        </span>
      )}
    </header>
  );
}
