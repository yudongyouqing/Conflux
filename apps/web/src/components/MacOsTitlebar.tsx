export function isMacDesktopShell(
  win: { confluxDesktop?: { isTauri?: boolean; isElectron?: boolean; platform?: string } } | undefined =
    typeof window !== "undefined" ? window : undefined,
): boolean {
  const bridge = win?.confluxDesktop;
  return Boolean(bridge && (bridge.isTauri || bridge.isElectron) && bridge.platform === "darwin");
}

interface MacOsTitlebarProps {
  activeTitle?: string | null;
}

/**
 * 36px draggable overlay titlebar rendered only on macOS desktop shells so the
 * native traffic-light window controls sit cleanly clear of workspace controls.
 */
export function MacOsTitlebar({ activeTitle }: MacOsTitlebarProps) {
  return (
    <header
      data-testid="macos-titlebar"
      data-tauri-drag-region
      className="cfx-titlebar-drag flex h-9 shrink-0 select-none items-center border-b border-line bg-rail pl-20 pr-3 text-xs text-ink-muted"
    >
      <span
        data-tauri-drag-region
        className="pointer-events-none truncate font-medium text-ink-muted"
      >
        Conflux{activeTitle ? ` — ${activeTitle}` : ""}
      </span>
    </header>
  );
}
