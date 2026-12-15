/**
 * Web-side updater controller: wraps the Rust-mediated
 * `window.confluxDesktop.updater` bridge (Tauri desktop only), persists the
 * user's update preferences in localStorage, and degrades cleanly in a plain
 * browser by reporting `supported: false` with a GitHub Releases fallback —
 * without ever throwing.
 */

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "available"
  | "up_to_date"
  | "downloading"
  | "ready"
  | "installing"
  | "error"
  | "unsupported";

export interface UpdaterSnapshot {
  supported: boolean;
  currentVersion: string | null;
  status: UpdaterStatus;
  availableVersion: string | null;
  releaseNotes: string | null;
  pubDate: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  error: string | null;
  /** Present only in the browser fallback snapshot. */
  releasesUrl?: string;
}

interface DesktopUpdaterBridge {
  getStatus: () => Promise<unknown>;
  check: () => Promise<unknown>;
  downloadAndInstall: () => Promise<unknown>;
  onStatus: (handler: (snapshot: unknown) => void) => () => void;
}

export const UPDATER_RELEASES_URL = "https://github.com/yudongyouqing/Conflux/releases";

const AUTO_CHECK_STORAGE_KEY = "conflux.updater.autoCheck";
const SKIPPED_VERSION_STORAGE_KEY = "conflux.updater.skippedVersion";

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // ignore storage quota / privacy-mode failures
  }
}

function desktopUpdaterBridge(): DesktopUpdaterBridge | null {
  const bridge = (window as Window).confluxDesktop?.updater as
    | DesktopUpdaterBridge
    | undefined;
  if (bridge && typeof bridge.check === "function") return bridge;
  return null;
}

/** True only inside the Tauri desktop shell with the updater bridge injected. */
export function isDesktopUpdaterAvailable(): boolean {
  return typeof window !== "undefined" && desktopUpdaterBridge() !== null;
}

function browserFallbackSnapshot(): UpdaterSnapshot {
  return {
    supported: false,
    currentVersion: null,
    status: "unsupported",
    availableVersion: null,
    releaseNotes: null,
    pubDate: null,
    downloadedBytes: 0,
    totalBytes: null,
    error: null,
    releasesUrl: UPDATER_RELEASES_URL,
  };
}

function errorSnapshot(message: string): UpdaterSnapshot {
  return {
    supported: isDesktopUpdaterAvailable(),
    currentVersion: null,
    status: "error",
    availableVersion: null,
    releaseNotes: null,
    pubDate: null,
    downloadedBytes: 0,
    totalBytes: null,
    error: message,
  };
}

function coerceSnapshot(raw: unknown): UpdaterSnapshot {
  const source = (raw ?? {}) as Partial<UpdaterSnapshot> & Record<string, unknown>;
  const status = typeof source.status === "string" ? source.status : "idle";
  const asNumber = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  const asString = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  return {
    supported: source.supported !== false,
    currentVersion: asString(source.currentVersion),
    status: (["idle", "checking", "available", "up_to_date", "downloading", "ready", "installing", "error"].includes(status)
      ? status
      : "idle") as UpdaterStatus,
    availableVersion: asString(source.availableVersion),
    releaseNotes: asString(source.releaseNotes),
    pubDate: asString(source.pubDate),
    downloadedBytes: asNumber(source.downloadedBytes),
    totalBytes: typeof source.totalBytes === "number" && source.totalBytes > 0 ? source.totalBytes : null,
    error: asString(source.error),
  };
}

/** Whether the silent on-launch update check is enabled (default: enabled). */
export function getAutoCheckEnabled(): boolean {
  return readStorage(AUTO_CHECK_STORAGE_KEY) !== "false";
}

export function setAutoCheckEnabled(enabled: boolean): void {
  writeStorage(AUTO_CHECK_STORAGE_KEY, enabled ? "true" : "false");
}

/** The release version the user asked not to be reminded about again. */
export function getSkippedVersion(): string | null {
  const raw = readStorage(SKIPPED_VERSION_STORAGE_KEY);
  return raw && raw.length > 0 ? raw : null;
}

export function skipUpdateVersion(version: string | null): void {
  writeStorage(SKIPPED_VERSION_STORAGE_KEY, version && version.length > 0 ? version : null);
}

/** Read the current updater status; browser mode resolves the fallback snapshot. */
export async function getUpdaterStatus(): Promise<UpdaterSnapshot> {
  const bridge = desktopUpdaterBridge();
  if (!bridge) return browserFallbackSnapshot();
  try {
    return coerceSnapshot(await bridge.getStatus());
  } catch (err) {
    return errorSnapshot(err instanceof Error ? err.message : String(err));
  }
}

/** Check GitHub Releases for a newer version (Rust performs the HTTP + signature work). */
export async function checkForUpdates(): Promise<UpdaterSnapshot> {
  const bridge = desktopUpdaterBridge();
  if (!bridge) return browserFallbackSnapshot();
  try {
    return coerceSnapshot(await bridge.check());
  } catch (err) {
    return errorSnapshot(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Download + install the pending update. The desktop shell terminates the
 * bundled Node server before installing and relaunches itself afterwards.
 */
export async function downloadAndInstallUpdate(): Promise<UpdaterSnapshot> {
  const bridge = desktopUpdaterBridge();
  if (!bridge) return browserFallbackSnapshot();
  try {
    return coerceSnapshot(await bridge.downloadAndInstall());
  } catch (err) {
    return errorSnapshot(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Subscribe to `conflux://updater-status` progress events; returns an
 * unsubscribe function. In browser mode this is a safe no-op.
 */
export function subscribeUpdaterStatus(handler: (snapshot: UpdaterSnapshot) => void): () => void {
  const bridge = desktopUpdaterBridge();
  if (!bridge || typeof bridge.onStatus !== "function") return () => {};
  try {
    return bridge.onStatus((raw) => {
      try {
        handler(coerceSnapshot(raw));
      } catch {
        // listener errors must never break the update flow
      }
    });
  } catch {
    return () => {};
  }
}
