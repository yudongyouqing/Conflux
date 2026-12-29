import type { DesktopShellKind } from "@conflux/shared";

export interface DesktopBridgeLike {
  readonly isDesktop?: boolean;
  readonly shellKind?: Exclude<DesktopShellKind, "web">;
  readonly isTauri?: boolean;
  readonly isElectron?: boolean;
  readonly platform?: string;
  readonly showWindow?: () => void;
  readonly pickDirectory?: () => Promise<string | null>;
  readonly pickProjectDirectory?: () => Promise<string | null>;
  readonly setNativeTheme?: (mode: string, bg?: string | null) => void;
  readonly updater?: unknown;
}

type WindowWithBridge = { confluxDesktop?: DesktopBridgeLike };

export function getDesktopBridge(win?: WindowWithBridge): DesktopBridgeLike | null {
  if (win !== undefined) {
    const bridge = win.confluxDesktop;
    return bridge && typeof bridge === "object" ? bridge : null;
  }
  const fromWin =
    typeof window !== "undefined"
      ? (window as unknown as WindowWithBridge).confluxDesktop
      : undefined;
  if (fromWin && typeof fromWin === "object") return fromWin;
  const fromGlobal =
    typeof globalThis !== "undefined"
      ? (globalThis as unknown as WindowWithBridge).confluxDesktop
      : undefined;
  return fromGlobal && typeof fromGlobal === "object" ? fromGlobal : null;
}

export function isDesktopShell(win?: WindowWithBridge): boolean {
  const bridge = getDesktopBridge(win);
  if (!bridge) return false;
  return Boolean(
    bridge.isDesktop === true ||
      bridge.shellKind === "tauri" ||
      bridge.shellKind === "go" ||
      bridge.shellKind === "electron" ||
      bridge.isTauri === true ||
      bridge.isElectron === true,
  );
}

export function getDesktopShellKind(win?: WindowWithBridge): DesktopShellKind {
  const bridge = getDesktopBridge(win);
  if (!bridge) return "web";
  if (bridge.shellKind === "tauri" || bridge.shellKind === "go" || bridge.shellKind === "electron") {
    return bridge.shellKind;
  }
  if (bridge.isTauri) return "tauri";
  if (bridge.isElectron) return "electron";
  if (bridge.isDesktop) return "go";
  return "web";
}

export function isMacDesktopHost(win?: WindowWithBridge): boolean {
  const bridge = getDesktopBridge(win);
  return Boolean(bridge && isDesktopShell(win) && bridge.platform === "darwin");
}

// Shell-agnostic drag-region attributes: new shells (e.g. Go native shell)
// observe `data-desktop-drag-region`, while Tauri also reads its native marker.
export function desktopDragRegionProps(enabled = true): Record<string, string | undefined> {
  if (!enabled) return {};
  return {
    "data-desktop-drag-region": "",
    "data-tauri-drag-region": "",
  };
}

export function hasNativeDirectoryPicker(win?: WindowWithBridge): boolean {
  const bridge = getDesktopBridge(win);
  return Boolean(bridge && (bridge.pickProjectDirectory || bridge.pickDirectory));
}

export async function pickNativeDirectory(
  win?: WindowWithBridge,
): Promise<string | null> {
  const bridge = getDesktopBridge(win);
  const picker = bridge?.pickProjectDirectory ?? bridge?.pickDirectory;
  if (!picker) return null;
  return picker();
}

export function syncNativeDesktopTheme(
  mode: "dark" | "light",
  bgHex?: string | null,
  win?: WindowWithBridge,
): void {
  getDesktopBridge(win)?.setNativeTheme?.(mode, bgHex ?? null);
}

export function showDesktopWindow(win?: WindowWithBridge): void {
  getDesktopBridge(win)?.showWindow?.();
}
