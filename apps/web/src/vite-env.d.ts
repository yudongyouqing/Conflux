/// <reference types="vite/client" />

/** Rust-mediated auto-updater bridge (desktop only); see src/updater.ts. */
interface ConfluxDesktopUpdaterApi {
  readonly getStatus: () => Promise<unknown>;
  readonly check: () => Promise<unknown>;
  readonly downloadAndInstall: () => Promise<unknown>;
  readonly onStatus: (handler: (snapshot: unknown) => void) => () => void;
}

interface ConfluxDesktopApi {
  readonly isElectron?: boolean;
  readonly isTauri?: boolean;
  readonly platform: string;
  readonly showWindow: () => void;
  /** Native directory picker (desktop only); resolves null when canceled. */
  readonly pickDirectory?: () => Promise<string | null>;
  /** Alias for project directory picker in Conflux v2. */
  readonly pickProjectDirectory?: () => Promise<string | null>;
  /** Sync native window theme ("dark" | "light") with the active palette. */
  readonly setNativeTheme?: (mode: string, bg?: string | null) => void;
  /** Desktop auto-updater (absent in plain browser mode). */
  readonly updater?: ConfluxDesktopUpdaterApi;
}

interface Window {
  readonly confluxDesktop?: ConfluxDesktopApi;
}
