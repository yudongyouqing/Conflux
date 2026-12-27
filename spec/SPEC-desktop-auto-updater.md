# Spec: Tauri v2 Desktop Auto-Updater (`desktop-auto-updater`) — V1

- **Tracked Issue**: #483
- **Channel**: Single-channel Stable (`https://github.com/yudongyouqing/Conflux/releases/latest/download/latest.json`)
- **Status**: Approved for Implementation

## Objective

Add native, cryptographically verified, single-channel auto-updates to the Conflux Tauri v2 desktop application using `tauri-plugin-updater` + `tauri-plugin-process`, with:
1. Embedded Ed25519 Minisign public key verification and `latest.json` hosted on GitHub Releases.
2. Safe pre-install shutdown of Conflux's bundled Node `ManagedServer` so Windows NSIS in-place upgrades never fail on locked `better_sqlite3.node` or SQLite WAL files.
3. Rust-mediated `window.confluxDesktop.updater` bridge (preserving Conflux's strict Webview CSP and degrading cleanly in pure browser mode).
4. Polished Settings «软件更新» UI + non-intrusive update indicator (silent background check on launch, manual check, release notes, skip version, download progress bar, install & restart).
5. CI/CD `release.yml` integration (`createUpdaterArtifacts: true`, `TAURI_SIGNING_PRIVATE_KEY`, deterministic `scripts/generate-updater-manifest.mjs` generating `latest.json` in the `publish` job) with unit tests.

## Tech Stack

- Rust / Tauri v2: `apps/desktop-tauri/src-tauri/Cargo.toml`, `tauri.conf.json`, `tauri.bundle.conf.json`, `capabilities/default.json`, `src/lib.rs` (plus dedicated `src/updater.rs` module if cleaner)
- Web UI: `apps/web/src/updater.ts` (client controller, localStorage prefs for `autoCheck` and `skippedVersion`, Tauri bridge wrapper, non-Tauri browser fallback), `apps/web/src/components/SettingsView.tsx` («软件更新» section), `apps/web/src/App.tsx` (delayed silent startup check + non-intrusive update badge/banner)
- Release pipeline & scripts: `scripts/generate-updater-manifest.mjs`, `scripts/generate-updater-manifest.test.mjs`, `.github/workflows/release.yml`, `scripts/release-config.test.cjs`

## Commands

- Build all: `npm run build`
- Desktop Rust tests: `npm run test:desktop`
- Server tests: `npm test -w apps/server`
- Web tests: `npm test -w apps/web`
- Manifest & release config tests: `node --test scripts/generate-updater-manifest.test.mjs scripts/release-config.test.cjs`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Interface Contracts

### 1. Tauri Configuration (`apps/desktop-tauri/src-tauri/`)

- `tauri.conf.json`:
  - `plugins.updater.pubkey`:
    `"dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDcyRDcyQkI2ODlDN0ZFNEMKUldSTS9zZUp0aXZYY3BKb25pMnVpbGwxK05JU2xBeGREc0dBTmh3R2k1NlZFN1FrU3c4c2J0QzMK"`
  - `plugins.updater.endpoints`:
    `["https://github.com/yudongyouqing/Conflux/releases/latest/download/latest.json"]`
  - `plugins.updater.windows.installMode`: `"passive"`
- `tauri.bundle.conf.json`:
  - Set `"createUpdaterArtifacts": true` under `"bundle"` so release packaging generates `.sig` signatures and updater archives (NSIS `.exe` + `.sig`, macOS `.app.tar.gz` + `.sig`, Linux `.AppImage` + `.sig`), while dev builds without signing key stay unaffected.
- `Cargo.toml`:
  - Add `tauri-plugin-updater = "2"` and `tauri-plugin-process = "2"`.
- `capabilities/default.json`:
  - Grant only `allow-conflux-commands` for the local-server origin — the webview never imports `@tauri-apps/plugin-process` / `@tauri-apps/plugin-updater` (all updater calls go through the Rust-mediated `window.confluxDesktop.updater` bridge), so `"updater:default"` and `"process:default"` must stay ungranted to remote origins.

### 2. Rust Updater Module & `window.confluxDesktop.updater` Bridge (`apps/desktop-tauri/src-tauri/src/`)

- Register `tauri_plugin_updater::Builder::new().build()` and `tauri_plugin_process::init()` in `tauri::Builder`.
- Keep all updater state in a managed Rust struct (e.g. `UpdaterState`) storing the latest checked `PendingUpdate` (`version`, `current_version`, `date`, `body`, and the `tauri_plugin_updater::Update` handle) plus status (`idle` | `checking` | `available` | `up_to_date` | `downloading` | `ready` | `installing` | `error`).
- Expose Tauri commands (and wire them onto `window.confluxDesktop.updater` inside the existing initialization script in `lib.rs`!):
  - `updater_get_status()` → returns current `UpdaterSnapshot` (`supported: true`, `currentVersion`, `status`, `availableVersion`, `releaseNotes`, `pubDate`, `downloadedBytes`, `totalBytes`, `error`).
  - `updater_check()` → runs `app.updater()?.check().await`, updates `UpdaterState`, emits `conflux://updater-status` event, and returns `UpdaterSnapshot`.
  - `updater_download_and_install()` → downloads the pending update while emitting `conflux://updater-status` progress events (`Started`, `Progress`, `Finished`), verifies signature (handled by `tauri-plugin-updater`), then **before calling install/relaunch**:
    1. Calls `ManagedServer.stop()` to cleanly terminate the bundled Node server child process (releasing SQLite WAL & `better_sqlite3.node` locks on Windows!).
    2. Calls `update.install(bytes)` (or `download_and_install`) and `app.restart()` (on Windows NSIS `passive` mode, Tauri exits and runs the NSIS installer automatically).
- Unit-testable pure Rust helpers in `src/updater.rs` (status transitions, progress percentage calculation, version comparison / payload serialization, pre-install server-stop sequencing).

### 3. Frontend Updater Controller & UX (`apps/web/src/`)

- `apps/web/src/updater.ts`:
  - Detects `window.confluxDesktop?.updater` (`isDesktopUpdaterAvailable()`).
  - Persists preferences in `localStorage`:
    - `conflux.updater.autoCheck` (default `true`)
    - `conflux.updater.skippedVersion` (`string | null`)
  - Exposes clean API (`getUpdaterStatus`, `checkForUpdates`, `downloadAndInstallUpdate`, `subscribeUpdaterStatus`, `skipUpdateVersion`, `setAutoCheckEnabled`).
  - In pure browser mode (no `window.confluxDesktop.updater`), returns `{ supported: false, currentVersion, status: "unsupported", releasesUrl: "https://github.com/yudongyouqing/Conflux/releases" }` cleanly without throwing.
- `apps/web/src/components/SettingsView.tsx`:
  - Add a **「软件更新」** section showing:
    - Current app version badge & status pill
    - **启动时自动检查更新** toggle
    - **立即检查更新** button (disabled while checking/downloading)
    - When `status === "available"`: new version, release date, collapsible/scrollable Release Notes, **下载并安装更新** button, and **跳过此版本** button
    - When `status === "downloading"` / `"installing"`: determinate/indeterminate progress bar with byte counts / percentage
    - When `status === "error"`: clear error message with retry button and fallback link to GitHub Releases
    - In browser mode: clean note explaining auto-update is available in the Conflux desktop app, with a link to GitHub Releases.
- `apps/web/src/App.tsx`:
  - On desktop mount, if `autoCheck` is enabled, schedule a non-blocking background `checkForUpdates()` after a short delay (e.g. 5 seconds) so startup is never slowed down.
  - When an update is available and `availableVersion !== skippedVersion`, show a subtle, dismissible update badge/pill (clicking jumps to Settings → 软件更新).

### 4. CI/CD Release Workflow & `latest.json` Generator

- `scripts/generate-updater-manifest.mjs`:
  - Deterministic Node.js CLI script (zero external deps) taking `--version <semver>`, `--repo <owner/name>`, `--tag <vX.Y.Z>`, `--dir <artifactsDir>`, `--out <latest.json>`, optional `--notes <text>`.
  - Recursively scans `<artifactsDir>` for updater artifacts + matching `.sig` files and maps them to Tauri v2 `latest.json` platform keys:
    - Windows NSIS: `*.exe` + `*.exe.sig` → `windows-x86_64` (prefer NSIS `.exe` over `.msi` if both exist)
    - macOS: `*.app.tar.gz` + `*.app.tar.gz.sig` → `darwin-aarch64` / `darwin-x86_64` (detected from filename arch or fallback `darwin-aarch64` on `macos-latest` ARM64 runners)
    - Linux: `*.AppImage` + `*.AppImage.sig` → `linux-x86_64`
  - Emits valid Tauri v2 `latest.json`: `{ version, notes, pub_date, platforms: { ... } }`.
  - Fails fast with a clear error if `--require-platforms` is set and expected signatures are missing, or skips gracefully if no `.sig` files exist when `--allow-empty` is passed.
- `.github/workflows/release.yml`:
  - Pass `TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}` into the Tauri build step.
  - Include `*.sig` files in `upload-artifact` paths (`nsis/*.exe.sig`, `macos/*.tar.gz.sig`, `appimage/*.AppImage.sig`).
  - In `publish` job, run `node scripts/generate-updater-manifest.mjs` before `gh release create` so `latest.json` and all `.sig` files are published alongside installers.
- Update `scripts/release-config.test.cjs` to assert updater config (`createUpdaterArtifacts`, `pubkey`, `endpoints`), `TAURI_SIGNING_PRIVATE_KEY`, `.sig` artifact upload, and `generate-updater-manifest.mjs` in `release.yml`.

## Testing Strategy

- **Rust tests (`apps/desktop-tauri/src-tauri/src/updater.rs` via `npm run test:desktop`)**:
  - Status snapshot serialization, progress calculation, state transitions, and pre-install server-stop hook invocation.
- **Manifest script tests (`scripts/generate-updater-manifest.test.mjs`)**:
  - Scans isolated temp artifact directory with Windows `.exe`/`.exe.sig`, macOS `.app.tar.gz`/`.app.tar.gz.sig`, Linux `.AppImage`/`.AppImage.sig` → verifies valid `latest.json` URLs, trimmed signatures, NSIS preference over MSI, and missing-signature handling.
- **Web UI tests (`apps/web/test/updater-ui.test.ts`)**:
  - Tests `updater.ts` preferences (`autoCheck`, `skippedVersion`), non-Tauri browser fallback, and `SettingsView` «软件更新» UI (check, available + release notes, skip version, download progress, error retry).

## Boundaries

- **Always**: Keep Webview CSP strict (do NOT add `https://github.com` to `connect-src` in `tauri.conf.json` — Rust handles all updater HTTP); always call `ManagedServer.stop()` before installing an update; pass `npm run test:desktop`, `npm run build`, `npm test -w apps/server`, `npm test -w apps/web`, `node --test scripts/generate-updater-manifest.test.mjs scripts/release-config.test.cjs`, `npm run lint`, `npm run check:tokens`, `npm run check:invariants`, `npm run check:secrets`.
- **Never**: Commit any private signing key; mention issue numbers (like `#483`) in source code comments; touch real user `~/.tauri` or `~/.muiltchat` in tests.
