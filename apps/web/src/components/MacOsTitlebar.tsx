import type { ReactNode } from "react";
import { desktopDragRegionProps, isMacDesktopHost, type DesktopBridgeLike } from "../desktop-bridge";

export function isMacDesktopShell(
  win: { confluxDesktop?: DesktopBridgeLike } | undefined =
    typeof window !== "undefined" ? window : undefined,
): boolean {
  return isMacDesktopHost(win);
}

interface MacOsTitlebarProps {
  activeTitle?: string | null;
  children?: ReactNode;
}

// 40px draggable overlay titlebar rendered only on macOS desktop shells so the
// traffic lights stay clear of top-level chrome across any native host.
export function MacOsTitlebar({ activeTitle, children }: MacOsTitlebarProps) {
  const dragProps = desktopDragRegionProps(true);
  return (
    <header
      data-testid="macos-titlebar"
      {...dragProps}
      className="cfx-titlebar-drag flex h-10 shrink-0 select-none items-center justify-between gap-2 border-b border-line/60 bg-surface/95 pl-20 pr-3.5 text-xs text-ink-muted backdrop-blur-md"
    >
      {children ?? (
        <span
          {...dragProps}
          className="pointer-events-none truncate font-medium text-ink-muted"
        >
          Conflux{activeTitle ? ` — ${activeTitle}` : ""}
        </span>
      )}
    </header>
  );
}
