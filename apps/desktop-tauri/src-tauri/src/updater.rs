//! Desktop auto-updater (single-channel Stable via GitHub Releases `latest.json`).
//!
//! All updater state lives in the managed [`UpdaterState`] so the webview only
//! ever talks to the three Tauri commands through `window.confluxDesktop.updater`
//! — the strict Webview CSP never needs to reach GitHub directly (Rust owns the
//! HTTP + Ed25519 minisign verification inside `tauri-plugin-updater`).
//!
//! Windows NSIS in-place upgrades additionally require the bundled Node server
//! to be terminated before the installer replaces files: `better_sqlite3.node`
//! and the SQLite WAL files stay exclusively locked otherwise (see
//! [`install_update_with_server_shutdown`]).

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const UPDATER_STATUS_EVENT: &str = "conflux://updater-status";

/// Lifecycle of the updater as surfaced to the webview.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum UpdaterStatus {
    #[default]
    Idle,
    Checking,
    Available,
    UpToDate,
    Downloading,
    Ready,
    Installing,
    Error,
}

impl UpdaterStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            UpdaterStatus::Idle => "idle",
            UpdaterStatus::Checking => "checking",
            UpdaterStatus::Available => "available",
            UpdaterStatus::UpToDate => "up_to_date",
            UpdaterStatus::Downloading => "downloading",
            UpdaterStatus::Ready => "ready",
            UpdaterStatus::Installing => "installing",
            UpdaterStatus::Error => "error",
        }
    }
}

/// Metadata of a pending update; kept separate from the live plugin handle so
/// snapshots stay cheap, clonable, and unit-testable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingUpdateMeta {
    pub version: String,
    pub current_version: String,
    pub date: Option<String>,
    pub body: Option<String>,
}

/// Serializable status snapshot returned by `updater_get_status` and emitted
/// with every `conflux://updater-status` event. Serialized camelCase to match
/// the webview-side `UpdaterSnapshot` contract.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterSnapshot {
    pub supported: bool,
    pub current_version: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pub_date: Option<String>,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Mutable updater status; guarded by a std mutex that is only ever locked in
/// synchronous sections (never held across `.await` points).
#[derive(Debug, Default)]
pub struct UpdaterInner {
    pub status: UpdaterStatus,
    pub pending: Option<PendingUpdateMeta>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub error: Option<String>,
}

impl UpdaterInner {
    pub fn snapshot(&self, current_version: &str) -> UpdaterSnapshot {
        UpdaterSnapshot {
            supported: true,
            current_version: current_version.to_string(),
            status: self.status.as_str(),
            available_version: self.pending.as_ref().map(|p| p.version.clone()),
            release_notes: self.pending.as_ref().and_then(|p| p.body.clone()),
            pub_date: self.pending.as_ref().and_then(|p| p.date.clone()),
            downloaded_bytes: self.downloaded_bytes,
            total_bytes: self.total_bytes,
            error: self.error.clone(),
        }
    }

    pub fn begin_check(&mut self) {
        self.status = UpdaterStatus::Checking;
        self.error = None;
    }

    pub fn finish_check(&mut self, pending: Option<PendingUpdateMeta>) {
        match pending {
            Some(meta) => {
                self.pending = Some(meta);
                self.downloaded_bytes = 0;
                self.total_bytes = None;
                self.error = None;
                self.status = UpdaterStatus::Available;
            }
            None => {
                self.pending = None;
                self.status = UpdaterStatus::UpToDate;
            }
        }
    }

    pub fn fail(&mut self, message: impl Into<String>) {
        self.status = UpdaterStatus::Error;
        self.error = Some(message.into());
    }

    pub fn begin_download(&mut self) {
        self.status = UpdaterStatus::Downloading;
        self.downloaded_bytes = 0;
        self.error = None;
    }

    pub fn set_total_bytes(&mut self, total: Option<u64>) {
        self.total_bytes = total;
    }

    pub fn add_downloaded_bytes(&mut self, chunk: u64) {
        self.downloaded_bytes = self.downloaded_bytes.saturating_add(chunk);
    }

    pub fn finish_download(&mut self) {
        self.status = UpdaterStatus::Ready;
    }

    pub fn begin_install(&mut self) {
        self.status = UpdaterStatus::Installing;
    }
}

/// Download progress as a rounded percentage (0–100); `None` while the total
/// payload size is still unknown so the UI can show an indeterminate bar.
pub fn download_progress_percent(downloaded: u64, total: Option<u64>) -> Option<u32> {
    let total = total?;
    if total == 0 {
        return Some(0);
    }
    let pct = (downloaded as f64 / total as f64) * 100.0;
    Some(pct.clamp(0.0, 100.0).round() as u32)
}

/// Drive the final install phase: the bundled Node server MUST terminate
/// before the updater touches installed files, otherwise the Windows NSIS
/// installer fails on the exclusively locked `better_sqlite3.node` and SQLite
/// WAL files held by the running server child process.
///
/// When `install` fails after the server was stopped, `restart_server` brings
/// the local backend back so the shell is never left alive with a dead server;
/// a failed recovery appends its own diagnostic to the surfaced error instead
/// of masking the install failure.
///
/// Kept as a standalone (closure-injected) function so ordering is unit-tested
/// without spawning a real installer.
pub fn install_update_with_server_shutdown<S, D, R, F>(
    stop_server: S,
    install: D,
    restart_after_install: R,
    restart_server: F,
) -> Result<(), String>
where
    S: FnOnce(),
    D: FnOnce() -> Result<(), String>,
    R: FnOnce() -> Result<(), String>,
    F: FnOnce() -> Result<(), String>,
{
    stop_server();
    match install() {
        Ok(()) => restart_after_install(),
        Err(install_error) => match restart_server() {
            Ok(()) => Err(install_error),
            Err(respawn_error) => Err(format!(
                "{install_error}\n\n安装失败后恢复本地服务也未成功：{respawn_error}"
            )),
        },
    }
}

/// Managed updater state: guarded status metadata, the live pending-update
/// handle, the pre-install server-stop hook, and the install-failure server
/// respawn hook (both capture the `AppHandle` to reach the managed server
/// state).
pub struct UpdaterState {
    pub current_version: String,
    inner: std::sync::Mutex<UpdaterInner>,
    pending_handle: std::sync::Mutex<Option<Update>>,
    stop_server: Box<dyn Fn() + Send + Sync>,
    restart_server: Box<dyn Fn() -> Result<(), String> + Send + Sync>,
}

impl UpdaterState {
    pub fn new(
        current_version: String,
        stop_server: Box<dyn Fn() + Send + Sync>,
        restart_server: Box<dyn Fn() -> Result<(), String> + Send + Sync>,
    ) -> Self {
        Self {
            current_version,
            inner: std::sync::Mutex::new(UpdaterInner::default()),
            pending_handle: std::sync::Mutex::new(None),
            stop_server,
            restart_server,
        }
    }

    /// Lock the inner status, surviving an unrelated panic (poisoning).
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, UpdaterInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_pending_handle(&self) -> std::sync::MutexGuard<'_, Option<Update>> {
        self.pending_handle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn snapshot(&self) -> UpdaterSnapshot {
        self.lock_inner().snapshot(&self.current_version)
    }

    /// Stop the managed local Node server so installers can replace locked files.
    pub fn stop_managed_server(&self) {
        (self.stop_server)();
    }

    /// Respawn the managed local Node server after a failed install (recovery).
    pub fn restart_managed_server(&self) -> Result<(), String> {
        (self.restart_server)()
    }

    /// Store a freshly checked update (metadata + live handle) for later install.
    pub fn store_pending(&self, update: Update) {
        *self.lock_pending_handle() = Some(update);
    }

    /// Take the live pending-update handle for download/install; keeps the
    /// metadata so status snapshots stay populated while it is in flight.
    pub fn take_pending_handle(&self) -> Option<Update> {
        self.lock_pending_handle().take()
    }

    pub fn restore_pending_handle(&self, update: Update) {
        *self.lock_pending_handle() = Some(update);
    }

    /// Fold a download chunk callback into the guarded status state. The plugin
    /// reports the content length with every chunk; only the first wins so a
    /// late `None` never erases a known total.
    pub fn record_download_chunk(&self, chunk_len: usize, total: Option<u64>) {
        let mut inner = self.lock_inner();
        if inner.total_bytes.is_none() {
            inner.set_total_bytes(total);
        }
        inner.add_downloaded_bytes(chunk_len as u64);
    }
}

fn emit_status(app: &AppHandle, snapshot: &UpdaterSnapshot) {
    let _ = app.emit(UPDATER_STATUS_EVENT, snapshot);
}

fn busy_status(inner: &UpdaterInner) -> bool {
    matches!(
        inner.status,
        UpdaterStatus::Checking | UpdaterStatus::Downloading | UpdaterStatus::Installing
    )
}

#[tauri::command]
pub fn updater_get_status(app: AppHandle) -> UpdaterSnapshot {
    app.state::<UpdaterState>().snapshot()
}

#[tauri::command]
pub async fn updater_check(app: AppHandle) -> Result<UpdaterSnapshot, String> {
    let state = app.state::<UpdaterState>();

    {
        let mut inner = state.lock_inner();
        if busy_status(&inner) {
            // A check/download/install cycle is already in flight; never clobber it.
            return Ok(inner.snapshot(&state.current_version));
        }
        inner.begin_check();
    }
    emit_status(&app, &state.snapshot());

    let checked = match app.updater() {
        Ok(updater) => updater.check().await.map_err(|e| e.to_string()),
        Err(err) => Err(err.to_string()),
    };

    let snapshot = {
        let mut inner = state.lock_inner();
        match checked {
            Ok(Some(update)) => {
                inner.finish_check(Some(pending_meta(&update)));
                drop(inner);
                state.store_pending(update);
            }
            Ok(None) => {
                *state.lock_pending_handle() = None;
                inner.finish_check(None);
                drop(inner);
            }
            Err(message) => {
                inner.fail(message);
                drop(inner);
            }
        }
        state.snapshot()
    };
    emit_status(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub async fn updater_download_and_install(app: AppHandle) -> Result<UpdaterSnapshot, String> {
    let state = app.state::<UpdaterState>();

    {
        let mut inner = state.lock_inner();
        if busy_status(&inner) {
            return Ok(inner.snapshot(&state.current_version));
        }
        if inner.pending.is_none() {
            return Err("当前没有待安装的更新，请先检查更新".to_string());
        }
        inner.begin_download();
    }
    let Some(update) = state.take_pending_handle() else {
        return Ok(state.snapshot());
    };
    emit_status(&app, &state.snapshot());

    // Download + minisign verification; stream progress into the managed state
    // and out to the webview as conflux://updater-status events.
    let progress_app = app.clone();
    let download_result = update
        .download(
            move |chunk_len, content_length| {
                let progress_state = progress_app.state::<UpdaterState>();
                progress_state.record_download_chunk(chunk_len, content_length);
                let snapshot = progress_state.snapshot();
                emit_status(&progress_app, &snapshot);
            },
            || {},
        )
        .await
        .map_err(|e| format_updater_error(&e));

    let bytes = match download_result {
        Ok(bytes) => bytes,
        Err(message) => {
            // Restore the handle + metadata so the user can retry without re-checking.
            state.restore_pending_handle(update);
            let snapshot = {
                let mut inner = state.lock_inner();
                inner.fail(message);
                inner.snapshot(&state.current_version)
            };
            emit_status(&app, &snapshot);
            return Ok(snapshot);
        }
    };

    {
        let mut inner = state.lock_inner();
        inner.finish_download();
    }
    emit_status(&app, &state.snapshot());

    {
        let mut inner = state.lock_inner();
        inner.begin_install();
    }
    emit_status(&app, &state.snapshot());

    let install_result = install_update_with_server_shutdown(
        || state.stop_managed_server(),
        || update.install(&bytes).map_err(|e| format_updater_error(&e)),
        || app.restart(),
        || state.restart_managed_server(),
    );

    // The app exits inside install (Windows NSIS relaunches the installer) or
    // restart (macOS/Linux); reaching this point means the install failed and
    // the recovery hook already tried to bring the local server back —
    // surface the error (plus any recovery diagnostic) so the UI can retry.
    state.restore_pending_handle(update);
    let snapshot = {
        let mut inner = state.lock_inner();
        inner.fail(install_result.unwrap_err());
        inner.snapshot(&state.current_version)
    };
    emit_status(&app, &snapshot);
    Ok(snapshot)
}

fn pending_meta(update: &Update) -> PendingUpdateMeta {
    PendingUpdateMeta {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        date: update.date.map(|d| d.to_string()),
        body: update.body.clone(),
    }
}

fn format_updater_error(err: &tauri_plugin_updater::Error) -> String {
    let text = err.to_string();
    if text.trim().is_empty() {
        format!("{err:?}")
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_serializes_the_full_status_contract() {
        let mut inner = UpdaterInner::default();
        inner.finish_check(Some(PendingUpdateMeta {
            version: "0.6.0".to_string(),
            current_version: "0.5.0".to_string(),
            date: Some("2026-01-02T03:04:05Z".to_string()),
            body: Some("修复与改进".to_string()),
        }));
        inner.set_total_bytes(Some(1_048_576));
        inner.add_downloaded_bytes(262_144);

        let json = serde_json::to_value(inner.snapshot("0.5.0")).unwrap();
        assert_eq!(json["supported"], serde_json::json!(true));
        assert_eq!(json["currentVersion"], serde_json::json!("0.5.0"));
        assert_eq!(json["status"], serde_json::json!("available"));
        assert_eq!(json["availableVersion"], serde_json::json!("0.6.0"));
        assert_eq!(json["releaseNotes"], serde_json::json!("修复与改进"));
        assert_eq!(json["pubDate"], serde_json::json!("2026-01-02T03:04:05Z"));
        assert_eq!(json["downloadedBytes"], serde_json::json!(262_144));
        assert_eq!(json["totalBytes"], serde_json::json!(1_048_576));
        assert!(json.get("error").is_none());
    }

    #[test]
    fn snapshot_omits_optional_fields_when_empty() {
        let json = serde_json::to_value(UpdaterInner::default().snapshot("0.5.0")).unwrap();
        assert_eq!(json["status"], serde_json::json!("idle"));
        for key in [
            "availableVersion",
            "releaseNotes",
            "pubDate",
            "totalBytes",
            "error",
        ] {
            assert!(json.get(key).is_none(), "{key} must be omitted");
        }
    }

    #[test]
    fn progress_percent_covers_totals_unknown_zero_and_overflow() {
        assert_eq!(download_progress_percent(50, Some(200)), Some(25));
        assert_eq!(download_progress_percent(1, Some(3)), Some(33));
        assert_eq!(download_progress_percent(0, Some(0)), Some(0));
        assert_eq!(download_progress_percent(999, Some(0)), Some(0));
        // Unknown total stays indeterminate instead of inventing a percentage.
        assert_eq!(download_progress_percent(999, None), None);
        // Never exceed 100 even if the server misreports the content length.
        assert_eq!(download_progress_percent(300, Some(200)), Some(100));
    }

    #[test]
    fn state_transitions_follow_the_updater_lifecycle() {
        let mut inner = UpdaterInner::default();
        assert_eq!(inner.status, UpdaterStatus::Idle);

        inner.begin_check();
        assert_eq!(inner.status, UpdaterStatus::Checking);

        inner.finish_check(Some(PendingUpdateMeta {
            version: "0.6.0".to_string(),
            current_version: "0.5.0".to_string(),
            date: None,
            body: None,
        }));
        assert_eq!(inner.status, UpdaterStatus::Available);
        assert_eq!(inner.pending.as_ref().unwrap().version, "0.6.0");

        inner.begin_download();
        inner.set_total_bytes(Some(100));
        inner.add_downloaded_bytes(40);
        assert_eq!(inner.status, UpdaterStatus::Downloading);
        assert_eq!(inner.downloaded_bytes, 40);
        inner.add_downloaded_bytes(u64::MAX);
        assert_eq!(inner.downloaded_bytes, u64::MAX, "chunk sum saturates");

        inner.finish_download();
        assert_eq!(inner.status, UpdaterStatus::Ready);

        inner.begin_install();
        assert_eq!(inner.status, UpdaterStatus::Installing);

        inner.fail("下载校验失败");
        assert_eq!(inner.status, UpdaterStatus::Error);
        assert_eq!(inner.error.as_deref(), Some("下载校验失败"));

        // A fresh check clears the error and can land on up-to-date.
        inner.begin_check();
        assert_eq!(inner.error, None);
        inner.finish_check(None);
        assert_eq!(inner.status, UpdaterStatus::UpToDate);
        assert!(inner.pending.is_none());
    }

    #[test]
    fn install_sequence_stops_the_server_before_touching_files() {
        let order = std::sync::Mutex::new(Vec::new());
        let result = install_update_with_server_shutdown(
            || order.lock().unwrap().push("stop-server"),
            || {
                order.lock().unwrap().push("install");
                Ok(())
            },
            || {
                order.lock().unwrap().push("restart-app");
                Ok(())
            },
            || {
                order.lock().unwrap().push("restart-server");
                Ok(())
            },
        );
        assert!(result.is_ok());
        // A successful install restarts the app and never invokes recovery.
        assert_eq!(
            *order.lock().unwrap(),
            vec!["stop-server", "install", "restart-app"]
        );
    }

    #[test]
    fn install_failure_invokes_the_server_recovery_hook_and_reports_the_install_error() {
        let order = std::sync::Mutex::new(Vec::new());
        let result = install_update_with_server_shutdown(
            || order.lock().unwrap().push("stop-server"),
            || {
                order.lock().unwrap().push("install");
                Err("installer exited with 0x2".to_string())
            },
            || {
                order.lock().unwrap().push("restart-app");
                Ok(())
            },
            || {
                order.lock().unwrap().push("restart-server");
                Ok(())
            },
        );
        // Successful recovery still surfaces the original install failure.
        assert_eq!(result.unwrap_err(), "installer exited with 0x2");
        assert_eq!(
            *order.lock().unwrap(),
            vec!["stop-server", "install", "restart-server"]
        );
    }

    #[test]
    fn install_failure_with_failed_recovery_surfaces_both_errors_cleanly() {
        let result = install_update_with_server_shutdown(
            || {},
            || Err("installer exited with 0x2".to_string()),
            || Ok(()),
            || Err("无法启动 Node.js 服务（node）：spawn 失败".to_string()),
        );
        let err = result.unwrap_err();
        assert!(err.contains("installer exited with 0x2"));
        assert!(err.contains("无法启动 Node.js 服务（node）：spawn 失败"));
        // Both diagnostics appear in order, install error first.
        let install_at = err.find("installer exited").expect("install error present");
        let respawn_at = err
            .find("无法启动 Node.js 服务")
            .expect("recovery error present");
        assert!(install_at < respawn_at);
    }
}
