use std::env;
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(any(target_os = "macos", test))]
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Manager, RunEvent, Theme, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

pub mod updater;

const DEFAULT_PORT: u16 = 9527;
const FALLBACK_PORTS: &[u16] = &[19527, 29527, 39527];
/// Default bind host for the desktop-launched local server. Loopback keeps
/// the unauthenticated local HTTP routes (command execution, settings reset)
/// off the LAN; intentional cross-machine access opts in via `CONFLUX_HOST=0.0.0.0`.
const DEFAULT_BIND_HOST: &str = "127.0.0.1";
const MIN_NODE_MAJOR_VERSION: u32 = 22;
/// Cold-start readiness budget for spawning the local Node server.
/// Early crashes still fail immediately via `try_wait()`, while 45s gives
/// first-time Windows Defender scans of freshly staged `node_modules` enough
/// headroom to finish cleanly instead of tripping a false 15s timeout.
pub const COLD_START_TIMEOUT_SECS: u64 = 45;
/// Total wall-clock budget (connect + request + response) for one `/healthz`
/// identity probe against a candidate port, so a foreign or hung listener can
/// never stall startup behind the port-selection scan.
const HEALTHZ_PROBE_BUDGET_MS: u64 = 750;
/// Hard cap on bytes buffered from one candidate `/healthz` response, so a
/// noisy or malicious foreign server can neither balloon the probe nor keep
/// it reading forever.
const HEALTHZ_MAX_RESPONSE_BYTES: usize = 8 * 1024;
#[cfg(any(target_os = "macos", test))]
const MACOS_TRAY_TEMPLATE_PNG: &[u8] = include_bytes!("../icons/tray-template.png");

#[derive(Debug, PartialEq, Eq)]
pub enum NavigationDecision {
    AllowLocal,
    OpenExternal(String),
    Deny,
}

/// Grace window for the local Node server to run its POSIX signal handlers
/// (close HTTP/SSE, settle agent runs, flush SQLite) before SIGKILL escalation.
#[cfg(unix)]
const GRACEFUL_STOP_BUDGET_MS: u64 = 2000;
/// Bounded readiness budget for a respawned local server (updater recovery):
/// far shorter than a cold start because caches and node_modules already
/// exist, but with headroom for antivirus scans of the just-replaced install.
const RESPAWN_READINESS_TIMEOUT_SECS: u64 = 15;

/// Launch parameters of the desktop-owned local Node server, kept so the
/// shell can respawn it when an updater install fails after stopping it.
#[derive(Debug, Clone)]
pub struct ServerLaunchSpec {
    pub node_bin: PathBuf,
    pub entry: PathBuf,
    pub web_dist: Option<PathBuf>,
    pub compile_cache_dir: Option<PathBuf>,
    pub bind_host: String,
    pub port: u16,
    pub log_path: PathBuf,
}

/// Minimal Win32 Job Object FFI (zero new crates): the spawned Node server is
/// assigned to a job with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so the kernel
/// terminates the entire tree — server plus agent CLI / prewarmed Claude /
/// extension-host grandchildren — the moment our job handle closes, including
/// when the desktop shell itself crashes or is killed.
#[cfg(windows)]
mod win32 {
    #![allow(non_snake_case, non_upper_case_globals)]

    use std::ffi::c_void;

    pub type HANDLE = *mut c_void;
    pub type BOOL = i32;

    pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    pub const JobObjectExtendedLimitInformation: u32 = 9;

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        pub PerProcessUserTimeLimit: i64,
        pub PerJobUserTimeLimit: i64,
        pub LimitFlags: u32,
        pub MinimumWorkingSetSize: usize,
        pub MaximumWorkingSetSize: usize,
        pub ActiveProcessLimit: u32,
        pub Affinity: usize,
        pub PriorityClass: u32,
        pub SchedulingClass: u32,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct IO_COUNTERS {
        pub ReadOperationCount: u64,
        pub WriteOperationCount: u64,
        pub OtherOperationCount: u64,
        pub ReadTransferCount: u64,
        pub WriteTransferCount: u64,
        pub OtherTransferCount: u64,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        pub BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
        pub IoInfo: IO_COUNTERS,
        // The four trailing SIZE_T fields are part of the ABI: the kernel
        // rejects SetInformationJobObject with ERROR_BAD_LENGTH when the
        // structure is passed without them (112 vs the required 144 bytes
        // on x64), silently disabling kill-on-close.
        pub ProcessMemoryLimit: usize,
        pub JobMemoryLimit: usize,
        pub PeakProcessMemoryUsed: usize,
        pub JobMemoryUsed: usize,
    }

    extern "system" {
        pub fn CreateJobObjectW(lpJobAttributes: *mut c_void, lpName: *const u16) -> HANDLE;
        pub fn SetInformationJobObject(
            hJob: HANDLE,
            JobObjectInformationClass: u32,
            lpJobObjectInformation: *const c_void,
            cbJobObjectInformationLength: u32,
        ) -> BOOL;
        pub fn AssignProcessToJobObject(hJob: HANDLE, hProcess: HANDLE) -> BOOL;
        pub fn CloseHandle(hObject: HANDLE) -> BOOL;
    }
}

/// Owned kill-on-close Job Object handle.
#[cfg(windows)]
struct JobHandle(win32::HANDLE);

// Win32 job handles are process-wide (never thread-affined), so moving this
// guard across threads is safe; CloseHandle from any thread triggers the
// same kernel kill-on-close semantics.
#[cfg(windows)]
unsafe impl Send for JobHandle {}

/// Report a Win32 job-FFI failure as a child-only termination degradation;
/// one place so the support-triage message stays identical across call sites.
#[cfg(windows)]
fn report_job_degradation(api: &str) {
    report_degradation(&format!(
        "{api} failed ({}); server tree termination degraded to child-only",
        std::io::Error::last_os_error()
    ));
}

#[cfg(windows)]
impl JobHandle {
    fn create() -> Option<Self> {
        let job = unsafe { win32::CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
        if job.is_null() {
            report_job_degradation("CreateJobObjectW");
            return None;
        }
        let mut info = win32::JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = win32::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            win32::SetInformationJobObject(
                job,
                win32::JobObjectExtendedLimitInformation,
                &info as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<win32::JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            report_job_degradation("SetInformationJobObject");
            unsafe { win32::CloseHandle(job) };
            return None;
        }
        Some(Self(job))
    }
}

#[cfg(windows)]
impl Drop for JobHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { win32::CloseHandle(self.0) };
            self.0 = std::ptr::null_mut();
        }
    }
}

/// Minimal POSIX signal FFI (zero new crates) for whole-process-group stops.
#[cfg(unix)]
mod unix_ffi {
    // Signal numbers are identical across the supported Unix targets (Linux
    // and macOS); value 0 is the standard liveness-only probe.
    pub const SIGTERM: i32 = 15;
    pub const SIGKILL: i32 = 9;

    extern "C" {
        pub fn kill(pid: i32, sig: i32) -> i32;
    }
}

/// A child process tracked for full-tree termination: its own process group
/// on Unix, a kill-on-close Job Object on Windows. `stop()` terminates the
/// whole tree — gracefully where the platform supports it — and `Drop` runs
/// the same path so an exiting or unwinding shell cannot leak the tree.
pub struct TrackedChild {
    child: Child,
    #[cfg(windows)]
    job: Option<JobHandle>,
}

impl TrackedChild {
    pub fn spawn(mut cmd: Command) -> std::io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Own process group: a signal to -pgid reaches the whole server
            // tree (agent CLIs and workers inherit the group).
            unsafe { cmd.process_group(0) };
        }
        let child = cmd.spawn()?;
        #[cfg(windows)]
        let job = Self::assign_kill_on_close_job(&child);
        Ok(Self {
            child,
            #[cfg(windows)]
            job,
        })
    }

    /// Put the freshly spawned child into a kill-on-close job so the entire
    /// tree dies with the shell even on a hard crash. Degrades to child-only
    /// termination if the Win32 calls fail (nested-job edge cases).
    #[cfg(windows)]
    fn assign_kill_on_close_job(child: &Child) -> Option<JobHandle> {
        use std::os::windows::io::AsRawHandle;
        let job = JobHandle::create()?;
        let assigned = unsafe { win32::AssignProcessToJobObject(job.0, child.as_raw_handle()) };
        if assigned == 0 {
            report_job_degradation("AssignProcessToJobObject");
            return None;
        }
        Some(job)
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child.try_wait()
    }

    /// Terminate the tracked process tree: graceful SIGTERM-to-group window
    /// on Unix; kernel-level whole-tree reap via the job on Windows.
    pub fn stop(&mut self) {
        #[cfg(unix)]
        self.stop_unix();
        #[cfg(windows)]
        self.stop_windows();
    }

    /// Unix: SIGTERM the process group so the Node server runs its shutdown
    /// handlers (HTTP/SSE close, agent settle), then SIGKILL whatever is left.
    /// If the direct child already exited on its own, the group may still
    /// carry stray grandchildren (a server that crashed before reaping its
    /// agent CLIs), so sweep the group before returning.
    #[cfg(unix)]
    fn stop_unix(&mut self) {
        let pid = self.child.id() as i32;
        if self.child.try_wait().ok().flatten().is_some() {
            // The pgid stays reserved while any group member lives, so this
            // can never hit an unrelated recycled pid; an empty group just
            // returns ESRCH.
            unsafe { unix_ffi::kill(-pid, unix_ffi::SIGKILL) };
            return;
        }
        // Negative pid addresses the whole process group created at spawn.
        unsafe { unix_ffi::kill(-pid, unix_ffi::SIGTERM) };
        let deadline = Instant::now() + Duration::from_millis(GRACEFUL_STOP_BUDGET_MS);
        while Instant::now() < deadline {
            if self.child.try_wait().ok().flatten().is_some() {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        unsafe { unix_ffi::kill(-pid, unix_ffi::SIGKILL) };
        let _ = self.child.wait();
    }

    /// Windows: TerminateProcess-style kills never reach Node's POSIX signal
    /// handlers, so there is no graceful signal window here — closing the
    /// kill-on-close job handle makes the kernel reap the entire tree
    /// atomically (server + grandchildren), which is what actually prevents
    /// orphaned agent CLIs and exclusively locked SQLite files.
    #[cfg(windows)]
    fn stop_windows(&mut self) {
        if let Some(job) = self.job.take() {
            drop(job);
        } else {
            // Job assignment failed at spawn: degrade to direct-child kill.
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

impl Drop for TrackedChild {
    fn drop(&mut self) {
        self.stop();
    }
}

struct ManagedServer {
    child: Mutex<Option<TrackedChild>>,
    /// Suppresses readiness-failure handling once shutdown has begun.
    quitting: AtomicBool,
    /// Set on the final app exit; the updater recovery path must never
    /// respawn the server afterwards.
    exited: AtomicBool,
    /// Cold-start launch parameters kept for the updater-failure respawn.
    /// None when the shell reuses an externally owned server (warm start).
    launch: Option<ServerLaunchSpec>,
}

impl ManagedServer {
    fn new(child: Option<TrackedChild>) -> Self {
        Self {
            child: Mutex::new(child),
            quitting: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            launch: None,
        }
    }

    /// Spawn the local Node server per the launch spec, tracked for
    /// whole-tree termination.
    fn from_launch(spec: ServerLaunchSpec) -> Result<Self, String> {
        let tracked = spawn_tracked_server(&spec)?;
        Ok(Self {
            child: Mutex::new(Some(tracked)),
            quitting: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            launch: Some(spec),
        })
    }

    /// Final app shutdown: nothing may resurrect the server afterwards.
    fn stop(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        self.exited.store(true, Ordering::SeqCst);
        if let Some(mut tracked) = self.take_child_for_shutdown() {
            tracked.stop();
        }
    }

    /// Stop the tree ahead of an updater install while remaining
    /// respawnable for the install-failure recovery path.
    fn stop_for_update(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        if let Some(mut tracked) = self.take_child_for_shutdown() {
            tracked.stop();
        }
    }

    /// Take the tracked child for termination; a poisoned mutex still yields
    /// the guard because the guarded `Option` is plain data that survives the
    /// panic that poisoned it — silently skipping the kill is strictly worse.
    fn take_child_for_shutdown(&self) -> Option<TrackedChild> {
        let mut guard = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.take()
    }

    /// Recovery hook after a failed updater install: bring the local server
    /// back so the shell is never left alive with a dead backend — verified
    /// against an actual `/healthz` response, not just a successful spawn
    /// (a half-replaced install can crash the respawned Node within
    /// milliseconds). Warm starts (external server reuse) have nothing of
    /// ours to restart.
    fn respawn_after_update_failure(&self) -> Result<(), String> {
        if self.exited.load(Ordering::SeqCst) {
            return Err("桌面正在退出，已跳过本地服务恢复".to_string());
        }
        let Some(spec) = self.launch.as_ref() else {
            return Ok(());
        };
        // Preserve the pre-install server log for post-mortem instead of
        // letting the respawn truncate it (best-effort: a missing or locked
        // old log just falls through to a fresh one).
        let _ = std::fs::rename(
            &spec.log_path,
            spec.log_path.with_extension("pre-install.log"),
        );
        let mut tracked = spawn_tracked_server(spec)?;
        if let Err(boot_err) = wait_for_server_boot(spec, &mut tracked) {
            tracked.stop();
            return Err(format!("恢复后的本地服务未能就绪：{boot_err}"));
        }
        let mut guard = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Re-check under the lock: a final `stop()` racing between the early
        // check and this insert must never leave a resurrected server behind.
        if guard.is_none() && !self.exited.load(Ordering::SeqCst) {
            *guard = Some(tracked);
            self.quitting.store(false, Ordering::SeqCst);
            return Ok(());
        }
        drop(guard);
        // A racing sibling respawn won the slot (or the app is finally
        // exiting): discard our duplicate tree without touching the live one.
        tracked.stop();
        Ok(())
    }
}

/// Poll a freshly (re)spawned local server until it answers `/healthz` with
/// the Conflux identity, fails fast when the process dies first, and reports
/// the server log tail on either failure.
fn wait_for_server_boot(spec: &ServerLaunchSpec, tracked: &mut TrackedChild) -> Result<(), String> {
    wait_for_server_boot_within(
        spec,
        tracked,
        Duration::from_secs(RESPAWN_READINESS_TIMEOUT_SECS),
    )
}

/// Test seam for [`wait_for_server_boot`]: the same loop with an injectable
/// readiness budget so the timeout path stays unit-testable without 15s of
/// wall time.
fn wait_for_server_boot_within(
    spec: &ServerLaunchSpec,
    tracked: &mut TrackedChild,
    budget: Duration,
) -> Result<(), String> {
    let log_detail = || {
        read_log_tail(&spec.log_path, 8)
            .map(|tail| format!("\n\n后端日志（{}）：\n{tail}", spec.log_path.display()))
            .unwrap_or_else(|| format!("\n\n日志文件：{}", spec.log_path.display()))
    };
    let deadline = Instant::now() + budget;
    loop {
        if probe_port_for_conflux(spec.port, HEALTHZ_PROBE_BUDGET_MS) == PortProbe::HealthyConflux {
            return Ok(());
        }
        if let Some(status) = tracked.try_wait().ok().flatten() {
            return Err(format!("后端进程提前退出（{status}）{}", log_detail()));
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "等待后端就绪（127.0.0.1:{} 通过 /healthz 校验）超时（{} 秒）{}",
                spec.port,
                budget.as_secs_f64(),
                log_detail()
            ));
        }
        thread::sleep(Duration::from_millis(100));
    }
}

impl Drop for ManagedServer {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn resolve_port(raw: Option<&str>) -> u16 {
    raw.and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_PORT)
}

/// Resolve the bind host for the local Conflux server: an explicit, non-blank
/// `CONFLUX_HOST` wins verbatim (trimmed) so intentional LAN / multi-machine
/// federation hubs can opt in with `0.0.0.0`; anything else defaults to
/// loopback so unauthenticated local routes never leak onto the network.
/// The shell itself always probes and loads the app via `127.0.0.1`, so only
/// loopback or wildcard (`0.0.0.0`) hosts are actually usable from the desktop.
pub fn resolve_bind_host(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_BIND_HOST)
        .to_string()
}

pub fn build_app_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/")
}

/// Raw TCP liveness probe used to poll the readiness of a server we spawned
/// ourselves. Identity verification (is the listener actually Conflux?) lives
/// in [`probe_port_for_conflux`].
pub fn check_port_listening(port: u16, timeout_ms: u64) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms)).is_ok()
}

pub fn can_bind_port(bind_host: &str, port: u16) -> bool {
    TcpListener::bind((bind_host, port)).is_ok()
}

pub fn pick_ephemeral_port(bind_host: &str) -> Option<u16> {
    TcpListener::bind((bind_host, 0))
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|addr| addr.port())
}

/// What a candidate port probe found behind its TCP listener.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortProbe {
    /// A Conflux server answered `GET /healthz` with the exact health contract.
    HealthyConflux,
    /// Something accepts TCP connections but is not a healthy Conflux server
    /// (foreign app, wrong status/body, or a hung listener that timed out).
    ForeignListener,
    /// Nothing is listening on the port.
    Closed,
}

/// Probe one candidate port over loopback and classify its listener by
/// Conflux identity, not just TCP liveness: send `GET /healthz` with
/// `Connection: close` and verify the response against the Conflux health
/// contract. Strictly bounded by `budget_ms` wall-clock time (connect gets a
/// third, the response read gets the rest via deadline-adjusted socket
/// timeouts) and by [`HEALTHZ_MAX_RESPONSE_BYTES`], so a noisy or frozen
/// foreign server can neither stall nor balloon the probe. IPv4 loopback
/// only, matching `build_app_url` and the WebView origin — servers bound
/// solely to `::1` are invisible to the desktop shell (pre-existing scope).
pub fn probe_port_for_conflux(port: u16, budget_ms: u64) -> PortProbe {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let deadline = Instant::now() + Duration::from_millis(budget_ms);
    let remaining = || deadline.saturating_duration_since(Instant::now());
    let connect_timeout = Duration::from_millis((budget_ms / 3).max(50));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, connect_timeout) else {
        return PortProbe::Closed;
    };

    let request = format!(
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\nUser-Agent: conflux-tauri/healthz\r\n\r\n"
    );
    // Every rejection is logged so a skipped or errored port selection stays
    // reconstructable from the shell's stderr after the fact.
    let note_foreign = |reason: &str| {
        eprintln!("[conflux-tauri] /healthz probe on 127.0.0.1:{port}: rejected ({reason})");
        PortProbe::ForeignListener
    };
    let write_budget = remaining();
    if write_budget.is_zero() || stream.set_write_timeout(Some(write_budget)).is_err() {
        return note_foreign("budget exhausted before request write");
    }
    if stream.write_all(request.as_bytes()).is_err() {
        return note_foreign("request write failed");
    }

    let mut raw = Vec::with_capacity(512);
    let mut chunk = [0u8; 512];
    loop {
        match parse_http_response(&raw, false) {
            ParsedResponse::Complete { status, body } => {
                return classify_healthz_response(port, status, &body);
            }
            ParsedResponse::Invalid => return note_foreign("malformed response framing"),
            ParsedResponse::Incomplete => {}
        }
        let read_budget = remaining();
        // A zero-duration socket timeout is an error on some platforms, and a
        // WouldBlock/TimedOut read here means the overall budget is exhausted
        // (the read timeout is always the remaining budget) — a hung listener.
        if read_budget.is_zero() || stream.set_read_timeout(Some(read_budget)).is_err() {
            return note_foreign(&format!("no complete response within {budget_ms}ms"));
        }
        match stream.read(&mut chunk) {
            Ok(0) => {
                // Connection closed: close-delimited bodies (no framing
                // header) end here, everything else had to complete above.
                return match parse_http_response(&raw, true) {
                    ParsedResponse::Complete { status, body } => {
                        classify_healthz_response(port, status, &body)
                    }
                    _ => note_foreign("connection closed before a complete response"),
                };
            }
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                if raw.len() > HEALTHZ_MAX_RESPONSE_BYTES {
                    return note_foreign(&format!(
                        "response exceeded {HEALTHZ_MAX_RESPONSE_BYTES} bytes"
                    ));
                }
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return note_foreign(&format!("read failed: {:?}", e.kind())),
        }
    }
}

fn classify_healthz_response(port: u16, status: u16, body: &str) -> PortProbe {
    if status == 200 && is_conflux_health_payload(body) {
        return PortProbe::HealthyConflux;
    }
    eprintln!(
        "[conflux-tauri] /healthz probe on 127.0.0.1:{port}: rejected (status {status}, non-Conflux health payload)"
    );
    PortProbe::ForeignListener
}

/// Minimal bounded HTTP/1.x response parser for the `/healthz` identity
/// probe: case-insensitive status/header tokens, CRLF or LF header line
/// endings, and content-length, chunked (strict CRLF framing), or
/// connection-close body framing. Anything malformed maps to `Invalid`; a
/// response still missing bytes maps to `Incomplete` so the caller keeps
/// reading.
#[derive(Debug, PartialEq, Eq)]
enum ParsedResponse {
    Incomplete,
    Complete { status: u16, body: String },
    Invalid,
}

fn parse_http_response(raw: &[u8], at_eof: bool) -> ParsedResponse {
    let header_end = if let Some(i) = find_subslice(raw, b"\r\n\r\n") {
        i + 4
    } else if let Some(i) = find_subslice(raw, b"\n\n") {
        i + 2
    } else if raw.len() > HEALTHZ_MAX_RESPONSE_BYTES {
        return ParsedResponse::Invalid;
    } else {
        return ParsedResponse::Incomplete;
    };

    let header_text = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = header_text.split('\n').map(|line| line.trim_end_matches('\r'));
    let mut status_parts = lines.next().unwrap_or_default().split_ascii_whitespace();
    let version = status_parts.next().unwrap_or_default();
    if !version.eq_ignore_ascii_case("HTTP/1.0") && !version.eq_ignore_ascii_case("HTTP/1.1") {
        return ParsedResponse::Invalid;
    }
    let Some(status) = status_parts
        .next()
        .and_then(|code| code.parse::<u16>().ok())
    else {
        return ParsedResponse::Invalid;
    };

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return ParsedResponse::Invalid;
        };
        match name.trim().to_ascii_lowercase().as_str() {
            "content-length" => match value.trim().parse::<usize>() {
                Ok(len) => content_length = Some(len),
                Err(_) => return ParsedResponse::Invalid,
            },
            "transfer-encoding" => {
                if value.to_ascii_lowercase().contains("chunked") {
                    chunked = true;
                }
            }
            _ => {}
        }
    }

    let body_bytes = &raw[header_end..];
    if chunked {
        return decode_chunked(body_bytes, status);
    }
    if let Some(len) = content_length {
        if len > HEALTHZ_MAX_RESPONSE_BYTES {
            return ParsedResponse::Invalid;
        }
        if body_bytes.len() < len {
            return if at_eof {
                ParsedResponse::Invalid
            } else {
                ParsedResponse::Incomplete
            };
        }
        return ParsedResponse::Complete {
            status,
            body: String::from_utf8_lossy(&body_bytes[..len]).into_owned(),
        };
    }
    // No framing header: the body is delimited by the connection close.
    if at_eof {
        ParsedResponse::Complete {
            status,
            body: String::from_utf8_lossy(body_bytes).into_owned(),
        }
    } else {
        ParsedResponse::Incomplete
    }
}

/// Decode a chunked transfer body (strict CRLF framing) into the caller's
/// parse result: malformed framing is `Invalid`, and a response still missing
/// its terminating zero chunk is `Incomplete`.
fn decode_chunked(mut raw: &[u8], status: u16) -> ParsedResponse {
    let mut body = Vec::new();
    loop {
        // The next chunk-size line (or trailer terminator) has not fully
        // arrived yet — keep reading instead of rejecting.
        let Some(sep) = find_subslice(raw, b"\r\n") else {
            return ParsedResponse::Incomplete;
        };
        let size_line = String::from_utf8_lossy(&raw[..sep]);
        let Some(size) = size_line
            .trim()
            .split(';')
            .next()
            .and_then(|token| usize::from_str_radix(token.trim(), 16).ok())
        else {
            return ParsedResponse::Invalid;
        };
        raw = &raw[sep + 2..];
        if size == 0 {
            // Consume optional trailer lines up to the terminating empty line.
            loop {
                let Some(end) = find_subslice(raw, b"\r\n") else {
                    return ParsedResponse::Incomplete;
                };
                if end == 0 {
                    return ParsedResponse::Complete {
                        status,
                        body: String::from_utf8_lossy(&body).into_owned(),
                    };
                }
                raw = &raw[end + 2..];
            }
        }
        // A hostile near-`usize::MAX` chunk size must never overflow the
        // running-body arithmetic (debug builds would panic here).
        let Some(total) = size.checked_add(body.len()) else {
            return ParsedResponse::Invalid;
        };
        if total > HEALTHZ_MAX_RESPONSE_BYTES {
            return ParsedResponse::Invalid;
        }
        if raw.len() < size + 2 {
            return ParsedResponse::Incomplete;
        }
        if &raw[size..size + 2] != b"\r\n" {
            return ParsedResponse::Invalid;
        }
        body.extend_from_slice(&raw[..size]);
        raw = &raw[size + 2..];
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Verify a `/healthz` body against the Conflux health contract:
/// `{"ok":true,"schema":"v2",...}` where an optional `service` marker must
/// read `"conflux"` when present. Conflux servers predating the marker still
/// verify through the `schema` signature; foreign `{"ok":true}` endpoints do
/// not. The `schema` value is matched exactly, so a future contract bump
/// must update this probe in lockstep with the server.
fn is_conflux_health_payload(body: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    let Some(fields) = value.as_object() else {
        return false;
    };
    if fields.get("ok") != Some(&serde_json::Value::Bool(true)) {
        return false;
    }
    if fields.get("schema").and_then(serde_json::Value::as_str) != Some("v2") {
        return false;
    }
    match fields.get("service").and_then(serde_json::Value::as_str) {
        None | Some("conflux") => true,
        Some(_) => false,
    }
}

/// Choose the port for launching or reusing the local Conflux server and
/// report whether a `/healthz`-verified Conflux server is already listening
/// on it.
///
/// Honors explicit `CONFLUX_PORT` verbatim: a verified Conflux listener is
/// reused, a free port is cold-bound, and a foreign or hung listener is a
/// hard error (never silently attached to the WebView). Without an explicit
/// port, prefers `DEFAULT_PORT` and then `FALLBACK_PORTS`, skipping ports
/// held by listeners that fail the identity probe (busy: not reusable, not
/// bindable), and finally falls back to an OS ephemeral port when no fixed
/// port is usable (for example when Windows Hyper-V/WinNAT excludes port 9527).
pub fn select_launch_port_status_with<P, B, E>(
    explicit_raw: Option<&str>,
    probe: P,
    is_bindable: B,
    ephemeral: E,
) -> Result<(u16, bool), String>
where
    P: Fn(u16) -> PortProbe,
    B: Fn(u16) -> bool,
    E: Fn() -> Option<u16>,
{
    let explicit = explicit_raw
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0);
    if let Some(p) = explicit {
        return match probe(p) {
            PortProbe::HealthyConflux => Ok((p, true)),
            PortProbe::Closed => Ok((p, false)),
            PortProbe::ForeignListener => Err(format!(
                "CONFLUX_PORT={p} 指定的端口已有监听，但未在限定时间内通过 /healthz 校验（可能是其他程序，也可能是暂时无响应的进程）。\n\n请确认占用该端口的程序后将其关闭，或修改 CONFLUX_PORT 后重新启动。"
            )),
        };
    }

    match probe(DEFAULT_PORT) {
        PortProbe::HealthyConflux => return Ok((DEFAULT_PORT, true)),
        // A foreign/hung listener keeps the port busy: not reusable, not
        // bindable — advance to the fallback ports instead of attaching to it.
        PortProbe::ForeignListener => {}
        PortProbe::Closed => {
            if is_bindable(DEFAULT_PORT) {
                return Ok((DEFAULT_PORT, false));
            }
        }
    }

    let fallback_probes: Vec<(u16, PortProbe)> = FALLBACK_PORTS
        .iter()
        .map(|&candidate| (candidate, probe(candidate)))
        .collect();
    if let Some(&(candidate, _)) = fallback_probes
        .iter()
        .find(|(_, status)| *status == PortProbe::HealthyConflux)
    {
        return Ok((candidate, true));
    }
    for (candidate, status) in fallback_probes {
        if status == PortProbe::ForeignListener {
            continue;
        }
        if is_bindable(candidate) {
            return Ok((candidate, false));
        }
    }

    Ok((ephemeral().unwrap_or(DEFAULT_PORT), false))
}

/// Choose the port for launching or reusing the local Conflux server.
pub fn select_launch_port_with<P, B, E>(
    explicit_raw: Option<&str>,
    probe: P,
    is_bindable: B,
    ephemeral: E,
) -> Result<u16, String>
where
    P: Fn(u16) -> PortProbe,
    B: Fn(u16) -> bool,
    E: Fn() -> Option<u16>,
{
    Ok(select_launch_port_status_with(explicit_raw, probe, is_bindable, ephemeral)?.0)
}

/// Resolve the launch port plus whether a `/healthz`-verified Conflux server
/// already listens on it, so `setup()` can reuse the probe result instead of
/// checking the port twice.
fn select_launch_port_status(
    explicit_raw: Option<&str>,
    bind_host: &str,
) -> Result<(u16, bool), String> {
    select_launch_port_status_with(
        explicit_raw,
        |p| probe_port_for_conflux(p, HEALTHZ_PROBE_BUDGET_MS),
        |p| can_bind_port(bind_host, p),
        || pick_ephemeral_port(bind_host),
    )
}

/// Native window backdrop color matching the web UI's startup palette, so the
/// very first frame is already themed instead of flashing the WebView2
/// default white before any CSS loads.
pub fn window_background_color_for_theme(light: bool) -> tauri::window::Color {
    if light {
        // #eceef2 — light app background
        tauri::window::Color(236, 238, 242, 255)
    } else {
        // #09090b — dark app background / rail tone
        tauri::window::Color(9, 9, 11, 255)
    }
}

/// Strict `#rrggbb` normalization for persisted startup theme colors.
fn normalize_hex_color(raw: &str) -> Option<String> {
    let hex = raw.trim().strip_prefix('#')?;
    if hex.len() != 6 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("#{}", hex.to_ascii_lowercase()))
}

/// Parse a strict `#rrggbb` hex string into an opaque native window color.
pub fn parse_hex_color(hex: &str) -> Option<tauri::window::Color> {
    let normalized = normalize_hex_color(hex)?;
    let r = u8::from_str_radix(&normalized[1..3], 16).ok()?;
    let g = u8::from_str_radix(&normalized[3..5], 16).ok()?;
    let b = u8::from_str_radix(&normalized[5..7], 16).ok()?;
    Some(tauri::window::Color(r, g, b, 255))
}

/// Persisted Frame-0 appearance (light/dark `mode` + paper `bg`) so the native
/// window and webview already match the user's active theme on first paint.
#[derive(Debug, Clone, PartialEq, Eq)]
struct StartupTheme {
    mode: String,
    bg: String,
}

impl StartupTheme {
    fn fallback(is_light: bool) -> Self {
        Self {
            mode: if is_light { "light" } else { "dark" }.to_string(),
            bg: if is_light { "#eceef2" } else { "#09090b" }.to_string(),
        }
    }

    fn dark_default() -> Self {
        Self::fallback(false)
    }

    fn is_light(&self) -> bool {
        self.mode.trim().eq_ignore_ascii_case("light")
    }

    fn native_theme(&self) -> Theme {
        if self.is_light() {
            Theme::Light
        } else {
            Theme::Dark
        }
    }

    fn color(&self) -> tauri::window::Color {
        parse_hex_color(&self.bg)
            .unwrap_or_else(|| window_background_color_for_theme(self.is_light()))
    }
}

#[derive(serde::Deserialize)]
struct StartupThemeFile {
    mode: String,
    #[serde(default)]
    bg: Option<String>,
}

fn parse_startup_theme(content: &str) -> Option<StartupTheme> {
    let parsed: StartupThemeFile = serde_json::from_str(content).ok()?;
    let mode = parsed.mode.trim().to_ascii_lowercase();
    if mode != "dark" && mode != "light" {
        return None;
    }
    let is_light = mode == "light";
    let bg = parsed
        .bg
        .as_deref()
        .and_then(normalize_hex_color)
        .unwrap_or_else(|| StartupTheme::fallback(is_light).bg);
    Some(StartupTheme { mode, bg })
}

/// Where the startup theme preference lives inside the app config dir.
pub fn startup_theme_preference_path(config_dir: &Path) -> PathBuf {
    config_dir.join("startup-theme.json")
}

/// Load the persisted startup theme as `(native Theme, window Color, mode, bg)`
/// for the webview builder; any missing/invalid file falls back to dark.
fn load_startup_theme(path: &Path) -> (Theme, tauri::window::Color, String, String) {
    let theme = std::fs::read_to_string(path)
        .ok()
        .and_then(|content| parse_startup_theme(&content))
        .unwrap_or_else(StartupTheme::dark_default);
    (theme.native_theme(), theme.color(), theme.mode, theme.bg)
}

/// Persist the sanitized startup theme; I/O errors are ignored gracefully.
fn save_startup_theme(path: &Path, mode: &str, bg: Option<&str>) {
    let is_light = mode.trim().eq_ignore_ascii_case("light");
    let mode = if is_light { "light" } else { "dark" };
    let bg = bg
        .and_then(normalize_hex_color)
        .unwrap_or_else(|| StartupTheme::fallback(is_light).bg);
    let json = serde_json::json!({ "mode": mode, "bg": bg });
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, json.to_string());
}

/// Classify WebView navigation targets: only the local Conflux origin stays inside
/// the WebView; safe external http(s)/mailto links hand off to the OS handler, and
/// dangerous or credential-bearing URLs are denied.
pub fn classify_navigation(raw_url: &str, allowed_port: u16) -> NavigationDecision {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return NavigationDecision::Deny;
    }

    let Ok(parsed) = Url::parse(trimmed) else {
        return NavigationDecision::Deny;
    };

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return NavigationDecision::Deny;
    }

    // The embedded zero-network boot page is the only allowed page on the
    // WebView's own asset origin; every other embedded-origin path is denied.
    if is_embedded_boot_page(&parsed) {
        return NavigationDecision::AllowLocal;
    }
    if is_tauri_asset_origin(&parsed) {
        return NavigationDecision::Deny;
    }

    match parsed.scheme() {
        "http" => {
            let is_local_host = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"));
            if is_local_host && parsed.port_or_known_default() == Some(allowed_port) {
                NavigationDecision::AllowLocal
            } else {
                NavigationDecision::OpenExternal(parsed.to_string())
            }
        }
        "https" | "mailto" => NavigationDecision::OpenExternal(parsed.to_string()),
        _ => NavigationDecision::Deny,
    }
}

/// The WebView's own embedded asset origin used by `frontendDist`: custom
/// protocol (`tauri://localhost`) on macOS/Linux and `http(s)://tauri.localhost`
/// when served through the WebView2 local HTTP bridge on Windows.
fn is_tauri_asset_origin(parsed: &Url) -> bool {
    match parsed.scheme() {
        "http" | "https" => parsed.host_str() == Some("tauri.localhost"),
        "tauri" => parsed.host_str() == Some("localhost"),
        _ => false,
    }
}

/// The dark boot page shown while the local server boots in parallel on cold
/// launches; it is embedded by Tauri and never touches the network.
fn is_embedded_boot_page(parsed: &Url) -> bool {
    is_tauri_asset_origin(parsed) && parsed.port().is_none() && parsed.path() == "/boot.html"
}

fn open_external_url(url: &str) {
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

pub fn resolve_server_entry_from_roots(roots: &[PathBuf]) -> Option<PathBuf> {
    let candidates = [
        "apps/server/dist/index.js",
        "server/dist/index.js",
        "resources/server/dist/index.js",
    ];
    for root in roots {
        for rel in &candidates {
            let candidate = root.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn resolve_web_dist_from_roots(roots: &[PathBuf]) -> Option<PathBuf> {
    let candidates = [
        "apps/web/dist",
        "web/dist",
        "resources/web/dist",
    ];
    for root in roots {
        for rel in &candidates {
            let candidate = root.join(rel);
            if candidate.join("index.html").is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Strip Windows extended-length verbatim path prefixes (`\\?\` / `\\?\UNC\`)
/// so child processes like Node.js receive standard paths (Node.js fails
/// `realpathSync` with `EISDIR` when passed `\\?\C:\...` as an entry script).
pub fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        return stripped.to_string();
    }
    raw.to_string()
}

fn normalize_host_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        return PathBuf::from(strip_windows_verbatim_prefix(&path.to_string_lossy()));
    }
    #[cfg(not(target_os = "windows"))]
    {
        path
    }
}

/// Build the ordered list of candidate root directories searched when locating
/// the local Node server entry and built Web UI dist.
///
/// In debug/dev builds (`npm run dev:desktop` / `cargo run`), prefer the
/// monorepo workspace root (`apps/server/dist` & `apps/web/dist`) ahead of
/// `src-tauri/resources/`, because `dev:desktop` rebuilds workspace packages
/// without re-running `stage:server` and would otherwise load stale staged
/// resources left behind by an earlier `build:desktop` / `refresh:desktop`.
/// In release/packaged builds, keep `resource_dir()` and the executable's
/// directory first so installed bundles remain self-contained.
pub fn build_candidate_roots(
    resource_dir: Option<PathBuf>,
    exe_path: Option<PathBuf>,
    cwd: Option<PathBuf>,
    repo_root: Option<PathBuf>,
    prefer_workspace_first: bool,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        let normalized = normalize_host_path(p);
        if !roots.contains(&normalized) {
            roots.push(normalized);
        }
    };

    if prefer_workspace_first {
        if let Some(root) = repo_root.clone() {
            push_unique(root);
        }
        if let Some(dir) = cwd.clone() {
            let dir = normalize_host_path(dir);
            push_unique(dir.clone());
            for ancestor in dir.ancestors().take(4) {
                push_unique(ancestor.to_path_buf());
            }
        }
    }

    if let Some(res_dir) = resource_dir {
        push_unique(res_dir);
    }
    if let Some(exe) = exe_path {
        let exe = normalize_host_path(exe);
        if let Some(parent) = exe.parent() {
            push_unique(parent.to_path_buf());
            for ancestor in parent.ancestors().take(6) {
                push_unique(ancestor.to_path_buf());
            }
        }
    }

    if !prefer_workspace_first {
        if let Some(dir) = cwd {
            let dir = normalize_host_path(dir);
            push_unique(dir.clone());
            for ancestor in dir.ancestors().take(4) {
                push_unique(ancestor.to_path_buf());
            }
        }
        if let Some(root) = repo_root {
            push_unique(root);
        }
    }

    roots
}

fn candidate_roots(app: &AppHandle) -> Vec<PathBuf> {
    let resource_dir = app.path().resource_dir().ok();
    let exe_path = env::current_exe().ok();
    let cwd = env::current_dir().ok();
    // Compile-time monorepo root for local cargo run / dev builds and fallback.
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf());
    build_candidate_roots(
        resource_dir,
        exe_path,
        cwd,
        repo_root,
        cfg!(debug_assertions),
    )
}

fn discover_server_entry(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(explicit) = env::var("CONFLUX_SERVER_ENTRY") {
        let p = normalize_host_path(PathBuf::from(explicit.trim()));
        if p.is_file() {
            return Some(p);
        }
    }
    resolve_server_entry_from_roots(&candidate_roots(app)).map(normalize_host_path)
}

fn discover_web_dist(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(explicit) = env::var("CONFLUX_WEB_DIST") {
        let p = normalize_host_path(PathBuf::from(explicit.trim()));
        if p.join("index.html").is_file() {
            return Some(p);
        }
    }
    // When CONFLUX_SERVER_ENTRY points to an explicit workspace/worktree build,
    // prefer the sibling web dist from that same workspace before falling back
    // to candidate_roots (which starts at current_exe() and may point to another
    // checkout when sharing CARGO_TARGET_DIR).
    if let Ok(server_entry) = env::var("CONFLUX_SERVER_ENTRY") {
        let entry_path = normalize_host_path(PathBuf::from(server_entry.trim()));
        let mut entry_roots = Vec::new();
        for ancestor in entry_path.ancestors().skip(1).take(5) {
            entry_roots.push(ancestor.to_path_buf());
        }
        if let Some(found) = resolve_web_dist_from_roots(&entry_roots) {
            return Some(normalize_host_path(found));
        }
    }
    resolve_web_dist_from_roots(&candidate_roots(app)).map(normalize_host_path)
}

/// Parse a Node.js `--version` string (e.g. `"v22.23.4\n"`) into its major version.
pub fn parse_node_major_version(raw: &str) -> Option<u32> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    trimmed.split('.').next()?.parse::<u32>().ok()
}

fn probe_node_version(bin: &Path) -> Option<(u32, String)> {
    let mut cmd = Command::new(bin);
    cmd.arg("-v")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let major = parse_node_major_version(&text)?;
    Some((major, text))
}

#[derive(Debug, PartialEq, Eq)]
pub enum NodeResolution {
    Found { path: PathBuf, version: Option<String> },
    TooOld { path: PathBuf, version: String },
    Missing,
}

fn collect_node_candidates(
    explicit: Option<&str>,
    path_env: Option<&str>,
    extra_candidates: &[PathBuf],
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !p.is_file() {
            return;
        }
        if !out.iter().any(|existing: &PathBuf| existing == &p) {
            out.push(p);
        }
    };

    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        push_unique(PathBuf::from(raw));
    }

    let bin_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };

    if let Some(raw_path) = path_env {
        for dir in env::split_paths(raw_path) {
            push_unique(dir.join(bin_name));
        }
    }

    for candidate in extra_candidates {
        push_unique(candidate.clone());
    }

    out
}

/// Locate a usable Node.js binary: checks explicit override, PATH entries, and
/// OS-standard install paths so GUI launches (such as macOS Finder `.app` launches
/// with minimal PATH) still find Homebrew/nvm/fnm/Volta/Node installations.
pub fn resolve_node_executable_from_candidates(
    explicit: Option<&str>,
    path_env: Option<&str>,
    extra_candidates: &[PathBuf],
) -> Option<PathBuf> {
    collect_node_candidates(explicit, path_env, extra_candidates)
        .into_iter()
        .next()
}

/// Locate a Node.js >= 22 binary across explicit override, PATH, and standard
/// install directories, skipping older Node installations when a compatible one
/// is available.
pub fn resolve_node_executable_with_version<F>(
    explicit: Option<&str>,
    path_env: Option<&str>,
    extra_candidates: &[PathBuf],
    probe: F,
) -> NodeResolution
where
    F: Fn(&Path) -> Option<(u32, String)>,
{
    let candidates = collect_node_candidates(explicit, path_env, extra_candidates);
    let mut best_old: Option<(u32, PathBuf, String)> = None;
    let mut unprobed_fallback: Option<PathBuf> = None;

    for candidate in candidates {
        match probe(&candidate) {
            Some((major, version)) if major >= MIN_NODE_MAJOR_VERSION => {
                return NodeResolution::Found {
                    path: candidate,
                    version: Some(version),
                };
            }
            Some((major, version)) => {
                if best_old.as_ref().map(|(m, _, _)| major > *m).unwrap_or(true) {
                    best_old = Some((major, candidate, version));
                }
            }
            None => {
                if unprobed_fallback.is_none() {
                    unprobed_fallback = Some(candidate);
                }
            }
        }
    }

    if let Some((_, path, version)) = best_old {
        return NodeResolution::TooOld { path, version };
    }
    if let Some(path) = unprobed_fallback {
        return NodeResolution::Found {
            path,
            version: None,
        };
    }
    NodeResolution::Missing
}

fn default_node_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(target_os = "macos")]
    {
        out.push(PathBuf::from("/opt/homebrew/bin/node"));
        out.push(PathBuf::from("/usr/local/bin/node"));
        if let Ok(home) = env::var("HOME") {
            let home_path = PathBuf::from(home);
            out.push(home_path.join(".volta/bin/node"));
            out.push(home_path.join(".fnm/current/bin/node"));
            if let Ok(entries) = std::fs::read_dir(home_path.join(".nvm/versions/node")) {
                let mut versions: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("bin/node"))
                    .filter(|p| p.is_file())
                    .collect();
                versions.sort();
                versions.reverse();
                out.extend(versions);
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(nvm_symlink) = env::var("NVM_SYMLINK") {
            if !nvm_symlink.trim().is_empty() {
                out.push(PathBuf::from(nvm_symlink.trim()).join("node.exe"));
            }
        }
        out.push(PathBuf::from(r"C:\nvm4w\nodejs\node.exe"));
        out.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
        if let Ok(nvm_home) = env::var("NVM_HOME") {
            if let Ok(entries) = std::fs::read_dir(nvm_home.trim()) {
                let mut versions: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("node.exe"))
                    .filter(|p| p.is_file())
                    .collect();
                versions.sort();
                versions.reverse();
                out.extend(versions);
            }
        }
        if let Ok(appdata) = env::var("APPDATA") {
            let fnm_dir = PathBuf::from(appdata).join("fnm").join("node-versions");
            if let Ok(entries) = std::fs::read_dir(fnm_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("installation").join("node.exe"))
                    .filter(|p| p.is_file())
                    .collect();
                versions.sort();
                versions.reverse();
                out.extend(versions);
            }
        }
        if let Ok(local_appdata) = env::var("LOCALAPPDATA") {
            out.push(PathBuf::from(local_appdata).join("Volta").join("bin").join("node.exe"));
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        out.push(PathBuf::from("/usr/local/bin/node"));
        out.push(PathBuf::from("/usr/bin/node"));
    }
    out
}

fn resolve_node_executable() -> NodeResolution {
    let explicit = env::var("CONFLUX_NODE_BIN").ok();
    let path_env = env::var("PATH").ok();
    let extras = default_node_candidates();
    resolve_node_executable_with_version(
        explicit.as_deref(),
        path_env.as_deref(),
        &extras,
        probe_node_version,
    )
}

fn show_startup_error_dialog(message: &str) {
    eprintln!("[conflux-tauri] {message}");
    let _ = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title("Conflux 启动失败")
        .set_description(message)
        .set_buttons(rfd::MessageButtons::Ok)
        .show();
}

fn server_startup_log_path() -> PathBuf {
    if let Ok(home) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        let dir = PathBuf::from(home).join(".muiltchat");
        if std::fs::create_dir_all(&dir).is_ok() {
            return dir.join("desktop-server.log");
        }
    }
    env::temp_dir().join("conflux-desktop-server.log")
}

/// Append a shell-side diagnostic line to `desktop-shell.log` next to the
/// server log. Release builds have no stderr (`windows_subsystem = "windows"`
/// on Windows, GUI launches elsewhere), so degradation paths (job-object
/// fallback, spawn failures) need a persistent trail for support.
#[cfg(windows)]
fn append_shell_log(line: &str) {
    let path = server_startup_log_path().with_file_name("desktop-shell.log");
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    else {
        return;
    };
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = writeln!(file, "[{ts}] {line}");
}

/// Report a degradation both on stderr (dev builds) and in the persistent
/// shell log (release builds), so a silently degraded tree-termination mode
/// stays diagnosable after the fact. Windows-only callers today (job-object
/// fallbacks); gate it so Unix builds stay free of dead-code warnings.
#[cfg(windows)]
fn report_degradation(line: &str) {
    eprintln!("[conflux-tauri] {line}");
    append_shell_log(line);
}

fn read_log_tail(log_path: &Path, max_lines: usize) -> Option<String> {
    let content = std::fs::read_to_string(log_path).ok()?;
    let lines: Vec<&str> = content
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    let start = lines.len().saturating_sub(max_lines);
    Some(lines[start..].join("\n"))
}

/// Persistent V8 bytecode compile cache directory for Node.js >= 22 (`NODE_COMPILE_CACHE`).
pub fn node_compile_cache_dir(base_dir: &Path) -> PathBuf {
    base_dir.join("node-compile-cache")
}

/// Assemble the Node server command from the launch spec (args, env, log
/// redirection, cwd, and the Windows no-window flag).
fn build_server_command(spec: &ServerLaunchSpec) -> Command {
    let mut cmd = Command::new(&spec.node_bin);
    cmd.arg(&spec.entry)
        .arg("serve")
        .arg("--host")
        .arg(&spec.bind_host)
        .arg("--port")
        .arg(spec.port.to_string())
        .stdin(Stdio::null());

    // Mark desktop-launched servers so non-essential Swagger UI assets are skipped
    // on startup unless the user opts in via CONFLUX_ENABLE_DOCS=1.
    cmd.env("CONFLUX_DESKTOP", "1");

    // Enable Node 22 native V8 compile cache unless explicitly overridden so
    // repeat launches skip parsing/compiling the server bundle.
    if env::var_os("NODE_COMPILE_CACHE").is_none() {
        if let Some(cache_dir) = &spec.compile_cache_dir {
            let _ = std::fs::create_dir_all(cache_dir);
            cmd.env("NODE_COMPILE_CACHE", cache_dir);
        }
    }

    // Redirect stdout/stderr to a log file instead of inheriting potentially
    // invalid GUI handles on Windows Explorer launches, and preserve real
    // startup diagnostics when the server fails to boot.
    if let Ok(log_file) = std::fs::File::create(&spec.log_path) {
        let stderr_stdio = log_file
            .try_clone()
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        cmd.stdout(Stdio::from(log_file)).stderr(stderr_stdio);
    } else {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }

    if let Some(dist) = &spec.web_dist {
        cmd.env("CONFLUX_WEB_DIST", dist);
    }

    if let Some(parent) = spec.entry.parent().and_then(|p| p.parent()) {
        cmd.current_dir(parent);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

/// Spawn the local Node server tracked for whole-tree termination.
fn spawn_tracked_server(spec: &ServerLaunchSpec) -> Result<TrackedChild, String> {
    TrackedChild::spawn(build_server_command(spec))
        .map_err(|e| format!("无法启动 Node.js 服务（{}）：{e}", spec.node_bin.display()))
}

/// Bridge script with the default dark startup appearance.
pub fn build_desktop_bridge_script() -> String {
    build_desktop_bridge_script_inner("dark", "#09090b")
}

/// Bridge script carrying the persisted startup theme: applies data-theme,
/// `--boot-bg` and the html background at document-start (before first paint,
/// boot page included) and exposes the themed `setNativeTheme(mode, bg)`
/// bridge. Inputs are sanitized so only `dark`/`light` and strict `#rrggbb`
/// ever reach the injected JavaScript.
pub fn build_desktop_bridge_script_with_theme(mode: &str, bg_hex: &str) -> String {
    let mode = if mode.trim().eq_ignore_ascii_case("light") {
        "light"
    } else {
        "dark"
    };
    let bg = normalize_hex_color(bg_hex).unwrap_or_else(|| "#09090b".to_string());
    build_desktop_bridge_script_inner(mode, &bg)
}

fn build_desktop_bridge_script_inner(mode: &str, bg_hex: &str) -> String {
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    };

    format!(
        r#"(function () {{
  window.__CONFLUX_BOOT_THEME__ = {{ mode: "{mode}", bg: "{bg_hex}" }};
  const apply = () => {{
    try {{
      const root = document.documentElement;
      if (!root) return false;
      root.dataset.theme = "{mode}";
      root.style.setProperty("--boot-bg", "{bg_hex}");
      root.style.backgroundColor = "{bg_hex}";
      return true;
    }} catch {{
      return true;
    }}
  }};
  if (!apply()) document.addEventListener("DOMContentLoaded", apply, {{ once: true }});
}})();
(function () {{
  if (window.confluxDesktop) return;
  const invoke = (cmd, args) => window.__TAURI__?.core?.invoke(cmd, args);
  const pickDirectory = async () => {{
    try {{
      const picked = await invoke("pick_directory");
      return typeof picked === "string" ? picked : null;
    }} catch {{
      return null;
    }}
  }};
  // Rust-mediated updater bridge: all update HTTP + signature verification
  // happens natively, so the strict Webview CSP never needs GitHub origins.
  const updaterBridge = {{
    getStatus: () => invoke("updater_get_status"),
    check: () => invoke("updater_check"),
    downloadAndInstall: () => invoke("updater_download_and_install"),
    onStatus: (handler) => {{
      if (typeof handler !== "function") return () => {{}};
      let unlisten = null;
      void Promise.resolve(
        window.__TAURI__?.event?.listen("conflux://updater-status", (e) => {{
          try {{ handler(e && e.payload ? e.payload : e); }} catch {{}}
        }}),
      )
        .then((fn) => {{ if (typeof fn === "function") unlisten = fn; }})
        .catch(() => {{}});
      return () => {{ try {{ if (unlisten) unlisten(); }} catch {{}} }};
    }},
  }};
  window.confluxDesktop = Object.freeze({{
    isTauri: true,
    isElectron: false,
    platform: "{platform}",
    showWindow: () => {{ void invoke("show_window"); }},
    pickDirectory,
    pickProjectDirectory: pickDirectory,
    setNativeTheme: (mode, bg) => {{ void invoke("set_native_theme", {{ mode: String(mode || "dark"), bg: typeof bg === "string" ? bg : null }}); }},
    updater: updaterBridge,
  }});
}})();"#
    )
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn pick_directory() -> Option<String> {
    rfd::FileDialog::new()
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn show_window(app: AppHandle) {
    focus_main_window(&app);
}

#[tauri::command]
fn set_native_theme(app: AppHandle, mode: String, bg: Option<String>) {
    let is_light = mode.eq_ignore_ascii_case("light");
    let theme = if is_light {
        Theme::Light
    } else {
        Theme::Dark
    };
    let color = bg
        .as_deref()
        .and_then(parse_hex_color)
        .unwrap_or_else(|| window_background_color_for_theme(is_light));
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_theme(Some(theme));
        let _ = win.set_background_color(Some(color));
    }
    // Persist the appearance so the next launch paints Frame-0 in this theme.
    if let Ok(config_dir) = app.path().app_config_dir() {
        save_startup_theme(&startup_theme_preference_path(&config_dir), &mode, bg.as_deref());
    }
}

pub fn run() {
    let bind_host = resolve_bind_host(env::var("CONFLUX_HOST").ok().as_deref());
    let explicit_port = env::var("CONFLUX_PORT").ok();
    let (port, already_listening) =
        match select_launch_port_status(explicit_port.as_deref(), &bind_host) {
            Ok(selection) => selection,
            Err(message) => {
                // Explicit CONFLUX_PORT held by a foreign/hung listener: fail
                // loudly (nonzero exit, like every other startup failure)
                // instead of silently attaching the WebView to it.
                show_startup_error_dialog(&message);
                std::process::exit(1);
            }
        };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            pick_directory,
            show_window,
            set_native_theme,
            updater::updater_get_status,
            updater::updater_check,
            updater::updater_download_and_install
        ])
        .setup(move |app| {
            let handle = app.handle();

            // Reuse an existing healthy local Conflux server when already
            // listening; on cold launch spawn and own the local Node server
            // immediately — the boot page + readiness thread below overlap the
            // server boot with window creation instead of blocking setup().
            let cold_start: Option<(PathBuf, PathBuf, PathBuf)> = if already_listening {
                app.manage(ManagedServer::new(None));
                None
            } else {
                let Some(entry) = discover_server_entry(handle) else {
                    show_startup_error_dialog(
                        "未找到 Conflux 后端入口文件（server/dist/index.js）。\n\n开发环境下请先运行 npm run build，打包版本请重新安装完整安装包。",
                    );
                    app.handle().exit(1);
                    return Ok(());
                };
                let node_bin = match resolve_node_executable() {
                    NodeResolution::Found { path, .. } => path,
                    NodeResolution::TooOld { path, version } => {
                        show_startup_error_dialog(&format!(
                            "当前检测到的 Node.js 版本过低：{version}（{}）。\n\nConflux 需要 Node.js >= {MIN_NODE_MAJOR_VERSION}。请升级 Node.js 或通过 CONFLUX_NODE_BIN 指定 Node >= {MIN_NODE_MAJOR_VERSION} 可执行文件路径。",
                            path.display()
                        ));
                        app.handle().exit(1);
                        return Ok(());
                    }
                    NodeResolution::Missing => {
                        show_startup_error_dialog(&format!(
                            "未检测到可用的 Node.js 运行时（要求 Node.js >= {MIN_NODE_MAJOR_VERSION}）。\n\n请先从 https://nodejs.org 安装 Node.js（或通过 CONFLUX_NODE_BIN 指定可执行路径）后重新启动 Conflux。"
                        ));
                        app.handle().exit(1);
                        return Ok(());
                    }
                };
                let web_dist = discover_web_dist(handle);
                let compile_cache_dir = app
                    .path()
                    .app_local_data_dir()
                    .or_else(|_| app.path().app_cache_dir())
                    .ok()
                    .map(|base| node_compile_cache_dir(&normalize_host_path(base)));
                let log_path = server_startup_log_path();
                let spec = ServerLaunchSpec {
                    node_bin: node_bin.clone(),
                    entry: entry.clone(),
                    web_dist: web_dist.clone(),
                    compile_cache_dir: compile_cache_dir.clone(),
                    bind_host: bind_host.clone(),
                    port,
                    log_path: log_path.clone(),
                };
                match ManagedServer::from_launch(spec) {
                    Ok(server) => {
                        app.manage(server);
                        Some((node_bin, entry, log_path))
                    }
                    Err(err) => {
                        show_startup_error_dialog(&err);
                        app.handle().exit(1);
                        return Ok(());
                    }
                }
            };

            // Desktop auto-updater: managed status + the pre-install hook that
            // terminates the bundled Node server (Windows NSIS upgrades would
            // otherwise fail on locked better_sqlite3.node / SQLite WAL files),
            // plus the install-failure recovery hook that respawns it so the
            // shell is never left alive with a dead backend.
            let updater_app_handle = handle.clone();
            let updater_recovery_handle = handle.clone();
            app.manage(updater::UpdaterState::new(
                app.package_info().version.to_string(),
                Box::new(move || {
                    if let Some(srv) = updater_app_handle.try_state::<ManagedServer>() {
                        srv.stop_for_update();
                    }
                }),
                Box::new(move || {
                    match updater_recovery_handle.try_state::<ManagedServer>() {
                        Some(srv) => srv.respawn_after_update_failure(),
                        None => Err("桌面服务状态不可用，无法恢复本地服务".to_string()),
                    }
                }),
            ));

            // Native system tray with Show / Quit actions
            let show_item = MenuItem::with_id(app, "show", "显示 Conflux", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 Conflux", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("Conflux · Personal Agent Mesh")
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => focus_main_window(app_handle),
                    "quit" => {
                        if let Some(srv) = app_handle.try_state::<ManagedServer>() {
                            srv.stop();
                        }
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main_window(tray.app_handle());
                    }
                });

            #[cfg(target_os = "macos")]
            {
                if let Ok(template_icon) = Image::from_bytes(MACOS_TRAY_TEMPLATE_PNG) {
                    tray_builder = tray_builder.icon_templated(template_icon);
                } else if let Some(icon) = app.default_window_icon().cloned() {
                    tray_builder = tray_builder.icon(icon);
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                if let Some(icon) = app.default_window_icon().cloned() {
                    tray_builder = tray_builder.icon(icon);
                }
            }
            let _ = tray_builder.build(app)?;

            // Frame-0 theme: reuse the persisted appearance so the window and
            // boot page already match the user's active light/dark/custom
            // palette before any web CSS loads; fall back to a temp dir (never
            // panic) when the app config dir is unavailable.
            let config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| env::temp_dir());
            let (initial_theme, initial_bg, theme_mode, theme_bg) =
                load_startup_theme(&startup_theme_preference_path(&config_dir));

            // Build main WebView window: warm starts point straight at the
            // local Conflux server; cold starts show the embedded zero-network
            // boot page (already themed) while the server boots in parallel.
            let initial_url = if already_listening {
                WebviewUrl::External(
                    build_app_url(port)
                        .parse()
                        .expect("valid local Conflux server URL"),
                )
            } else {
                WebviewUrl::App("boot.html".into())
            };

            #[allow(unused_mut)]
            let mut win_builder = WebviewWindowBuilder::new(app, "main", initial_url)
                .title("Conflux")
                .inner_size(1440.0, 900.0)
                .min_inner_size(960.0, 640.0)
                .theme(Some(initial_theme))
                .background_color(initial_bg)
                .initialization_script(&build_desktop_bridge_script_with_theme(
                    &theme_mode,
                    &theme_bg,
                ))
                .on_navigation(move |nav_url| match classify_navigation(nav_url.as_str(), port) {
                    NavigationDecision::AllowLocal => true,
                    NavigationDecision::OpenExternal(target) => {
                        open_external_url(&target);
                        false
                    }
                    NavigationDecision::Deny => false,
                });

            // macOS uses an overlay titlebar paired with the web UI's 40px (`h-10`)
            // draggable header strip. In tao, `title_bar_frame_height = close_h (~16pt) + y`,
            // so `y = 24.0` produces a 40pt native titlebar container that vertically
            // centers the traffic lights on the exact 20px midline of `MacOsTitlebar`,
            // while `x = 14.0` clears `pl-20` (80px) with 14px breathing room.
            #[cfg(target_os = "macos")]
            {
                win_builder = win_builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(14.0_f64, 24.0_f64));
            }

            let win = win_builder.build()?;

            let app_handle = handle.clone();
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let quitting = app_handle
                        .try_state::<ManagedServer>()
                        .map(|s| s.quitting.load(Ordering::SeqCst))
                        .unwrap_or(false);
                    if !quitting && env::var("CONFLUX_QUIT_ON_LAST_WINDOW_CLOSED").as_deref() != Ok("1") {
                        api.prevent_close();
                        if let Some(w) = app_handle.get_webview_window("main") {
                            let _ = w.hide();
                        }
                    }
                }
            });

            // Cold launch: poll server readiness off the UI thread and swap the
            // boot page for the real app the moment the port answers /healthz
            // as Conflux — the identity check keeps a foreign process that
            // grabbed the selected port from being mistaken for our booting
            // child (the child then fails on EADDRINUSE and surfaces its own
            // startup error instead).
            if let Some((node_bin, entry, log_path)) = cold_start {
                let app_handle = handle.clone();
                let target_url = build_app_url(port);
                std::thread::spawn(move || {
                    let deadline = Instant::now() + Duration::from_secs(COLD_START_TIMEOUT_SECS);
                    let failure = loop {
                        if check_port_listening(port, 25)
                            && probe_port_for_conflux(port, HEALTHZ_PROBE_BUDGET_MS)
                                == PortProbe::HealthyConflux
                        {
                            if let Some(win) = app_handle.get_webview_window("main") {
                                if let Ok(url) = target_url.parse::<Url>() {
                                    let _ = win.navigate(url);
                                }
                            }
                            return;
                        }
                        if let Some(srv) = app_handle.try_state::<ManagedServer>() {
                            if srv.quitting.load(Ordering::SeqCst) {
                                return;
                            }
                            if let Some(reason) = srv
                                .child
                                .lock()
                                .ok()
                                .and_then(|mut guard| guard.as_mut().map(|c| c.try_wait()))
                                .and_then(|waited| waited.ok().flatten())
                                .map(|status| format!("后端进程提前退出（{status}）"))
                            {
                                break reason;
                            }
                        }
                        if Instant::now() >= deadline {
                            break format!(
                                "等待后端就绪（127.0.0.1:{port} 通过 /healthz 校验）超时（{COLD_START_TIMEOUT_SECS} 秒）"
                            );
                        }
                        thread::sleep(Duration::from_millis(20));
                    };

                    let quitting = app_handle
                        .try_state::<ManagedServer>()
                        .map(|s| s.quitting.load(Ordering::SeqCst))
                        .unwrap_or(false);
                    if quitting {
                        return;
                    }
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.hide();
                    }
                    let detail = read_log_tail(&log_path, 8)
                        .map(|tail| format!("\n\n后端日志（{}）：\n{tail}", log_path.display()))
                        .unwrap_or_else(|| format!("\n\n日志文件：{}", log_path.display()));
                    show_startup_error_dialog(&format!(
                        "Conflux 本地后端启动失败：{failure}\nNode: {}\n入口: {}{detail}",
                        node_bin.display(),
                        entry.display()
                    ));
                    app_handle.exit(1);
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Conflux Tauri shell");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(srv) = app_handle.try_state::<ManagedServer>() {
                srv.stop();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Arc;

    #[test]
    fn resolves_default_and_custom_ports() {
        assert_eq!(resolve_port(None), 9527);
        assert_eq!(
            node_compile_cache_dir(Path::new("/tmp/conflux-local")),
            PathBuf::from("/tmp/conflux-local/node-compile-cache")
        );
        assert!(
            COLD_START_TIMEOUT_SECS >= 45,
            "cold-start timeout must leave headroom for first-launch Windows Defender scans"
        );
        assert_eq!(resolve_port(Some("")), 9527);
        assert_eq!(resolve_port(Some("0")), 9527);
        assert_eq!(resolve_port(Some("invalid")), 9527);
        assert_eq!(resolve_port(Some("19527")), 19527);
        assert_eq!(build_app_url(9527), "http://127.0.0.1:9527/");
    }

    #[test]
    fn selects_fallback_port_when_default_port_is_excluded_or_unusable() {
        // Explicit override always wins, whether reused or cold-bound.
        assert_eq!(
            select_launch_port_with(
                Some("28888"),
                |p| if p == 28888 { PortProbe::HealthyConflux } else { PortProbe::Closed },
                |_| false,
                || Some(40000)
            ),
            Ok(28888)
        );
        assert_eq!(
            select_launch_port_with(Some("28888"), |_| PortProbe::Closed, |_| false, || Some(40000)),
            Ok(28888)
        );
        // Reuse default port when a verified Conflux server is listening.
        assert_eq!(
            select_launch_port_with(
                None,
                |p| if p == 9527 { PortProbe::HealthyConflux } else { PortProbe::Closed },
                |_| false,
                || Some(40000)
            ),
            Ok(9527)
        );
        // Use default port when bindable.
        assert_eq!(
            select_launch_port_with(None, |_| PortProbe::Closed, |p| p == 9527, || Some(40000)),
            Ok(9527)
        );
        // When the default port is held by a foreign/hung listener, skip it
        // (busy: not reusable, not bindable) and reuse a verified fallback.
        assert_eq!(
            select_launch_port_with(
                None,
                |p| {
                    if p == 9527 {
                        PortProbe::ForeignListener
                    } else if p == 29527 {
                        PortProbe::HealthyConflux
                    } else {
                        PortProbe::Closed
                    }
                },
                |p| p == 19527,
                || Some(40000)
            ),
            Ok(29527)
        );
        // When default port is excluded/unusable and none are listening, pick the first bindable fallback.
        assert_eq!(
            select_launch_port_with(None, |_| PortProbe::Closed, |p| p == 19527 || p == 29527, || Some(40000)),
            Ok(19527)
        );
        // Foreign listeners on every fixed candidate are skipped, never bound.
        assert_eq!(
            select_launch_port_with(None, |_| PortProbe::ForeignListener, |_| true, || Some(45678)),
            Ok(45678)
        );
        // When all fixed fallbacks are unavailable, fall back to OS ephemeral port.
        assert_eq!(
            select_launch_port_with(None, |_| PortProbe::Closed, |_| false, || Some(45678)),
            Ok(45678)
        );
    }

    #[test]
    fn selects_launch_port_status_reporting_reuse_vs_cold_bind() {
        // Explicit override reports the live listening state verbatim.
        assert_eq!(
            select_launch_port_status_with(
                Some("28888"),
                |p| if p == 28888 { PortProbe::HealthyConflux } else { PortProbe::Closed },
                |_| false,
                || Some(40000)
            ),
            Ok((28888, true))
        );
        assert_eq!(
            select_launch_port_status_with(Some("28888"), |_| PortProbe::Closed, |p| p == 28888, || Some(40000)),
            Ok((28888, false))
        );
        // An explicit port held by a foreign/hung listener is a hard error.
        let err = select_launch_port_status_with(
            Some("28888"),
            |_| PortProbe::ForeignListener,
            |_| false,
            || Some(40000),
        )
        .unwrap_err();
        assert!(
            err.contains("CONFLUX_PORT") && err.contains("28888"),
            "error must name the port and env var: {err}"
        );
        // Reuse the default port when a verified Conflux server is listening.
        assert_eq!(
            select_launch_port_status_with(
                None,
                |p| if p == 9527 { PortProbe::HealthyConflux } else { PortProbe::Closed },
                |_| false,
                || Some(40000)
            ),
            Ok((9527, true))
        );
        // Cold-bind the default port when it is free.
        assert_eq!(
            select_launch_port_status_with(None, |_| PortProbe::Closed, |p| p == 9527, || Some(40000)),
            Ok((9527, false))
        );
        // Prefer a listening fallback over a bindable one, then ephemeral.
        assert_eq!(
            select_launch_port_status_with(
                None,
                |p| if p == 29527 { PortProbe::HealthyConflux } else { PortProbe::Closed },
                |p| p == 19527,
                || Some(40000)
            ),
            Ok((29527, true))
        );
        assert_eq!(
            select_launch_port_status_with(None, |_| PortProbe::Closed, |p| p == 19527 || p == 29527, || Some(40000)),
            Ok((19527, false))
        );
        assert_eq!(
            select_launch_port_status_with(None, |_| PortProbe::Closed, |_| false, || Some(45678)),
            Ok((45678, false))
        );
    }

    #[test]
    fn allows_only_the_embedded_boot_page_on_the_tauri_asset_origin() {
        assert_eq!(
            classify_navigation("http://tauri.localhost/boot.html", 9527),
            NavigationDecision::AllowLocal
        );
        assert_eq!(
            classify_navigation("https://tauri.localhost/boot.html", 9527),
            NavigationDecision::AllowLocal
        );
        assert_eq!(
            classify_navigation("tauri://localhost/boot.html", 9527),
            NavigationDecision::AllowLocal
        );
        assert_eq!(
            classify_navigation("http://tauri.localhost/other.html", 9527),
            NavigationDecision::Deny
        );
        assert_eq!(
            classify_navigation("tauri://localhost/index.html", 9527),
            NavigationDecision::Deny
        );
    }

    #[test]
    fn computes_native_window_background_colors_per_theme() {
        assert_eq!(
            window_background_color_for_theme(false),
            tauri::window::Color(9, 9, 11, 255)
        );
        assert_eq!(
            window_background_color_for_theme(true),
            tauri::window::Color(236, 238, 242, 255)
        );
    }

    #[test]
    fn parses_strict_hex_colors_into_opaque_window_colors() {
        assert_eq!(
            parse_hex_color("#eef4f8"),
            Some(tauri::window::Color(238, 244, 248, 255))
        );
        assert_eq!(
            parse_hex_color("#09090b"),
            Some(tauri::window::Color(9, 9, 11, 255))
        );
        assert_eq!(
            parse_hex_color("#EEF4F8"),
            Some(tauri::window::Color(238, 244, 248, 255))
        );
        assert_eq!(parse_hex_color("09090b"), None);
        assert_eq!(parse_hex_color("#9090"), None);
        assert_eq!(parse_hex_color("#zzzzzz"), None);
        assert_eq!(parse_hex_color(""), None);
    }

    #[test]
    fn persists_and_reloads_startup_theme_preference() {
        let dir = env::temp_dir().join(format!("conflux-tauri-startup-theme-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = startup_theme_preference_path(&dir);
        assert_eq!(path, dir.join("startup-theme.json"));

        // Light custom paper roundtrips verbatim.
        save_startup_theme(&path, "light", Some("#eef4f8"));
        let (theme, color, mode, bg) = load_startup_theme(&path);
        assert_eq!(theme, Theme::Light);
        assert_eq!(color, tauri::window::Color(238, 244, 248, 255));
        assert_eq!(mode, "light");
        assert_eq!(bg, "#eef4f8");

        // Invalid bg for light mode is sanitized to the light fallback.
        save_startup_theme(&path, "light", Some("not-hex"));
        let (theme, color, mode, bg) = load_startup_theme(&path);
        assert_eq!(theme, Theme::Light);
        assert_eq!(color, tauri::window::Color(236, 238, 242, 255));
        assert_eq!(mode, "light");
        assert_eq!(bg, "#eceef2");

        // Raw invalid bg on disk also falls back to the light default.
        fs::write(&path, "{\"mode\":\"light\",\"bg\":\"#xyz123\"}").unwrap();
        let (theme, color, _, bg) = load_startup_theme(&path);
        assert_eq!(theme, Theme::Light);
        assert_eq!(color, tauri::window::Color(236, 238, 242, 255));
        assert_eq!(bg, "#eceef2");

        // Missing file falls back to the dark default.
        let _ = fs::remove_file(&path);
        let (theme, color, mode, bg) = load_startup_theme(&path);
        assert_eq!(theme, Theme::Dark);
        assert_eq!(color, tauri::window::Color(9, 9, 11, 255));
        assert_eq!(mode, "dark");
        assert_eq!(bg, "#09090b");

        // Corrupt file falls back to the dark default as well.
        fs::write(&path, "not json").unwrap();
        let (theme, _, mode, _) = load_startup_theme(&path);
        assert_eq!(theme, Theme::Dark);
        assert_eq!(mode, "dark");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn themed_bridge_script_carries_sanitized_startup_theme() {
        let script = build_desktop_bridge_script_with_theme("light", "#eef4f8");
        assert!(script.contains("window.__CONFLUX_BOOT_THEME__ = { mode: \"light\", bg: \"#eef4f8\" };"));
        assert!(script.contains("root.dataset.theme = \"light\";"));
        assert!(script.contains("root.style.setProperty(\"--boot-bg\", \"#eef4f8\");"));
        assert!(script.contains("bg: typeof bg === \"string\" ? bg : null"));

        // Bogus mode/bg are sanitized to the dark defaults before injection.
        let script = build_desktop_bridge_script_with_theme("bogus", "not-hex");
        assert!(script.contains("window.__CONFLUX_BOOT_THEME__ = { mode: \"dark\", bg: \"#09090b\" };"));
        assert!(script.contains("root.dataset.theme = \"dark\";"));
    }

    #[test]
    fn desktop_bridge_script_exposes_conflux_desktop_contract() {
        let script = build_desktop_bridge_script();
        assert!(script.contains("window.confluxDesktop"));
        assert!(script.contains("pickProjectDirectory"));
        assert!(script.contains("setNativeTheme"));
        assert!(script.contains("isTauri: true"));
        // Rust-mediated updater bridge (no direct webview HTTP to GitHub).
        assert!(script.contains("invoke(\"updater_get_status\")"));
        assert!(script.contains("invoke(\"updater_check\")"));
        assert!(script.contains("invoke(\"updater_download_and_install\")"));
        assert!(script.contains("conflux://updater-status"));
    }

    #[test]
    fn classifies_local_external_and_dangerous_navigation_targets() {
        assert_eq!(
            classify_navigation("http://127.0.0.1:9527/workspace", 9527),
            NavigationDecision::AllowLocal
        );
        assert_eq!(
            classify_navigation("http://localhost:9527/", 9527),
            NavigationDecision::AllowLocal
        );
        assert_eq!(
            classify_navigation("https://github.com/yudongyouqing/Conflux/pull/1", 9527),
            NavigationDecision::OpenExternal(
                "https://github.com/yudongyouqing/Conflux/pull/1".to_string()
            )
        );
        assert_eq!(
            classify_navigation("http://127.0.0.1:3000/preview", 9527),
            NavigationDecision::OpenExternal("http://127.0.0.1:3000/preview".to_string())
        );
        assert_eq!(
            classify_navigation("mailto:team@example.com", 9527),
            NavigationDecision::OpenExternal("mailto:team@example.com".to_string())
        );
        assert_eq!(
            classify_navigation("file:///etc/passwd", 9527),
            NavigationDecision::Deny
        );
        assert_eq!(
            classify_navigation("javascript:alert(1)", 9527),
            NavigationDecision::Deny
        );
        assert_eq!(
            classify_navigation("https://user:pass@example.com/", 9527),
            NavigationDecision::Deny
        );
        assert_eq!(
            classify_navigation("https://example.com/\r\nmalicious", 9527),
            NavigationDecision::Deny
        );
        assert_eq!(classify_navigation("not a url", 9527), NavigationDecision::Deny);
    }

    /// Wait briefly for a freshly dropped ephemeral test listener to stop
    /// accepting connections. On Linux, parallel `cargo test` threads using
    /// `Command::process_group(0)` run `fork()` + `execve()`, so a sibling
    /// forked child can briefly hold an inherited `O_CLOEXEC` duplicate of the
    /// listening fd until `execve()` closes it. Polling within a short budget
    /// absorbs that fork window while still failing deterministically if
    /// `check_port_listening` itself regresses.
    fn wait_until_port_closed(port: u16, budget: Duration) {
        let deadline = Instant::now() + budget;
        while check_port_listening(port, 40) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn detects_listening_and_closed_local_ports() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        assert!(check_port_listening(port, 200));
        drop(listener);
        wait_until_port_closed(port, Duration::from_millis(500));
        assert!(!check_port_listening(port, 120));
    }

    /// Bind an ephemeral loopback listener served by `respond`, one thread per
    /// connection, and return the bound port. The accept loop keeps serving
    /// for the rest of the test process so repeated probes stay deterministic.
    fn spawn_mock_listener<F>(respond: F) -> u16
    where
        F: Fn(TcpStream) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock listener");
        let port = listener.local_addr().unwrap().port();
        let respond = Arc::new(respond);
        thread::spawn(move || {
            for stream in listener.incoming() {
                match stream {
                    Ok(stream) => {
                        let respond = Arc::clone(&respond);
                        thread::spawn(move || respond(stream));
                    }
                    Err(_) => break,
                }
            }
        });
        port
    }

    /// Drain the probe's request, reply with a canned HTTP response, close.
    fn respond_http(mut stream: TcpStream, response: String) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut sink = [0u8; 512];
        let _ = stream.read(&mut sink);
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }

    /// Drain the probe's request, write `head`, then spew filler far past the
    /// 8KB probe cap to simulate a noisy foreign server.
    fn respond_noise(mut stream: TcpStream, head: &str) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut sink = [0u8; 512];
        let _ = stream.read(&mut sink);
        let _ = stream.write_all(head.as_bytes());
        let block = [b'A'; 4096];
        for _ in 0..64 {
            if stream.write_all(&block).is_err() {
                break;
            }
        }
        let _ = stream.flush();
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }

    fn http_response(status_line: &str, headers: &[(&str, &str)], body: &str) -> String {
        let mut head = format!("{status_line}\r\n");
        for (name, value) in headers {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        format!("{head}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
    }

    const NEW_HEALTH_BODY: &str =
        r#"{"ok":true,"service":"conflux","version":"0.5.3","schema":"v2"}"#;
    const LEGACY_HEALTH_BODY: &str = r#"{"ok":true,"version":"0.5.3","schema":"v2"}"#;

    #[test]
    fn probes_verify_conflux_healthz_identity_on_real_listeners() {
        // Current Conflux health contract (with the service marker) → reuse.
        let healthy_port = spawn_mock_listener(|stream| {
            respond_http(
                stream,
                http_response("HTTP/1.1 200 OK", &[("Content-Type", "application/json")], NEW_HEALTH_BODY),
            );
        });
        assert_eq!(
            probe_port_for_conflux(healthy_port, 2000),
            PortProbe::HealthyConflux
        );

        // A Conflux server predating the service marker still verifies via
        // the schema signature (backward compatibility for running dev servers).
        let legacy_port = spawn_mock_listener(|stream| {
            respond_http(stream, http_response("HTTP/1.1 200 OK", &[], LEGACY_HEALTH_BODY));
        });
        assert_eq!(
            probe_port_for_conflux(legacy_port, 2000),
            PortProbe::HealthyConflux
        );

        // Chunked health responses verify as well.
        let chunked_port = spawn_mock_listener(|stream| {
            respond_http(
                stream,
                format!(
                    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                    NEW_HEALTH_BODY.len(),
                    NEW_HEALTH_BODY
                ),
            );
        });
        assert_eq!(
            probe_port_for_conflux(chunked_port, 2000),
            PortProbe::HealthyConflux
        );

        // Foreign 404 JSON → not Conflux.
        let not_found_port = spawn_mock_listener(|stream| {
            respond_http(
                stream,
                http_response("HTTP/1.1 404 Not Found", &[("Content-Type", "application/json")], r#"{"error":"Not Found"}"#),
            );
        });
        assert_eq!(
            probe_port_for_conflux(not_found_port, 2000),
            PortProbe::ForeignListener
        );

        // Foreign 200 {"ok":true} without the schema signature → not Conflux.
        let plain_ok_port = spawn_mock_listener(|stream| {
            respond_http(stream, http_response("HTTP/1.1 200 OK", &[], r#"{"ok":true}"#));
        });
        assert_eq!(
            probe_port_for_conflux(plain_ok_port, 2000),
            PortProbe::ForeignListener
        );

        // Foreign 200 HTML → not Conflux.
        let html_port = spawn_mock_listener(|stream| {
            respond_http(
                stream,
                http_response("HTTP/1.1 200 OK", &[("Content-Type", "text/html")], "<html>dev server</html>"),
            );
        });
        assert_eq!(
            probe_port_for_conflux(html_port, 2000),
            PortProbe::ForeignListener
        );

        // A spoofed service marker on an otherwise-valid body → not Conflux.
        let spoofed_port = spawn_mock_listener(|stream| {
            respond_http(
                stream,
                http_response("HTTP/1.1 200 OK", &[], r#"{"ok":true,"service":"other","schema":"v2"}"#),
            );
        });
        assert_eq!(
            probe_port_for_conflux(spoofed_port, 2000),
            PortProbe::ForeignListener
        );

        // A momentarily slow but healthy Conflux still verifies within budget
        // (single-shot semantics: the wall-clock budget is the cutoff).
        let slow_port = spawn_mock_listener(|stream| {
            thread::sleep(Duration::from_millis(250));
            respond_http(stream, http_response("HTTP/1.1 200 OK", &[], NEW_HEALTH_BODY));
        });
        assert_eq!(
            probe_port_for_conflux(slow_port, 2000),
            PortProbe::HealthyConflux
        );

        // Nothing listening → closed.
        let closed = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let closed_port = closed.local_addr().unwrap().port();
        drop(closed);
        wait_until_port_closed(closed_port, Duration::from_millis(500));
        assert_eq!(probe_port_for_conflux(closed_port, 2000), PortProbe::Closed);
    }

    #[test]
    fn probes_time_out_cleanly_on_hung_listeners_within_budget() {
        // Accept the connection but never send a byte — a frozen event loop.
        let hung_port = spawn_mock_listener(|stream| {
            thread::sleep(Duration::from_secs(10));
            drop(stream);
        });
        let started = Instant::now();
        assert_eq!(
            probe_port_for_conflux(hung_port, 400),
            PortProbe::ForeignListener
        );
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(1500),
            "hung-listener probe must stay bounded, took {elapsed:?}"
        );

        // A hung listener on a default/fallback port is skipped, never reused:
        // selection advances to the next bindable fallback for a cold start.
        assert_eq!(
            select_launch_port_status_with(
                None,
                |p| if p == 9527 { probe_port_for_conflux(hung_port, 400) } else { PortProbe::Closed },
                |p| p == 19527,
                || Some(40000),
            ),
            Ok((19527, false))
        );
    }

    #[test]
    fn probes_cap_noisy_oversized_responses_without_panicking_or_hanging() {
        // A foreign server that keeps spewing bytes past the 8KB cap must be
        // rejected promptly, without unbounded buffering, panic, or hang.
        let noisy_port = spawn_mock_listener(|stream| {
            respond_noise(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1048576\r\n\r\n",
            );
        });
        let started = Instant::now();
        assert_eq!(
            probe_port_for_conflux(noisy_port, 2000),
            PortProbe::ForeignListener
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "noisy-listener probe must stay bounded"
        );

        // Close-delimited noise (no Content-Length) must hit the raw read cap
        // and be rejected just as promptly.
        let spew_port = spawn_mock_listener(|stream| {
            respond_noise(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n");
        });
        let started = Instant::now();
        assert_eq!(
            probe_port_for_conflux(spew_port, 2000),
            PortProbe::ForeignListener
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "close-delimited noise must stay bounded"
        );
    }

    #[test]
    fn explicit_conflux_port_reuses_verified_conflux_and_errors_on_foreign_listeners() {
        // Explicit CONFLUX_PORT pointing at a verified Conflux listener reuses it.
        let healthy_port = spawn_mock_listener(|stream| {
            respond_http(stream, http_response("HTTP/1.1 200 OK", &[], NEW_HEALTH_BODY));
        });
        assert_eq!(
            select_launch_port_status_with(
                Some(&healthy_port.to_string()),
                |p| probe_port_for_conflux(p, 2000),
                |_| false,
                || None,
            ),
            Ok((healthy_port, true))
        );

        // Explicit CONFLUX_PORT held by a foreign listener is a clear error,
        // never a silent attach to the foreign server.
        let foreign_port = spawn_mock_listener(|stream| {
            respond_http(
                stream,
                http_response("HTTP/1.1 200 OK", &[("Content-Type", "text/html")], "<html>foreign</html>"),
            );
        });
        let err = select_launch_port_status_with(
            Some(&foreign_port.to_string()),
            |p| probe_port_for_conflux(p, 2000),
            |_| false,
            || None,
        )
        .unwrap_err();
        assert!(
            err.contains(&foreign_port.to_string()),
            "error must name the occupied port: {err}"
        );
    }

    #[test]
    fn parses_bounded_http_response_framing_edge_cases() {
        let body = NEW_HEALTH_BODY;
        let full = http_response(
            "HTTP/1.1 200 OK",
            &[("Content-Type", "application/json")],
            body,
        );

        // Complete content-length response.
        assert_eq!(
            parse_http_response(full.as_bytes(), false),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );

        // Truncated body stays incomplete until EOF, then becomes invalid.
        let truncated = &full[..full.len() - 5];
        assert_eq!(
            parse_http_response(truncated.as_bytes(), false),
            ParsedResponse::Incomplete
        );
        assert_eq!(
            parse_http_response(truncated.as_bytes(), true),
            ParsedResponse::Invalid
        );

        // LF-only line endings and uppercase header names still parse.
        let lf_only = format!("HTTP/1.1 200 OK\nCONTENT-LENGTH: {}\n\n{body}", body.len());
        assert_eq!(
            parse_http_response(lf_only.as_bytes(), false),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );

        // Close-delimited bodies complete only at EOF.
        let close_delimited = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{body}");
        assert_eq!(
            parse_http_response(close_delimited.as_bytes(), false),
            ParsedResponse::Incomplete
        );
        assert_eq!(
            parse_http_response(close_delimited.as_bytes(), true),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );

        // Oversized declared bodies are rejected outright.
        let huge = format!("HTTP/1.1 200 OK\r\nContent-Length: 9999999\r\n\r\n{body}");
        assert_eq!(
            parse_http_response(huge.as_bytes(), false),
            ParsedResponse::Invalid
        );

        // Malformed status lines are invalid.
        assert_eq!(
            parse_http_response(b"NOT-HTTP 200 OK\r\nContent-Length: 2\r\n\r\n{}", false),
            ParsedResponse::Invalid
        );
        assert_eq!(
            parse_http_response(b"HTTP/1.1 ok\r\n\r\n", false),
            ParsedResponse::Invalid
        );

        // HTTP/1.0 status lines parse like 1.1.
        let http10 = format!("HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        assert_eq!(
            parse_http_response(http10.as_bytes(), false),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );

        // A header line without a colon is invalid.
        assert_eq!(
            parse_http_response(b"HTTP/1.1 200 OK\r\nBadHeader\r\n\r\n", false),
            ParsedResponse::Invalid
        );

        // Duplicate Content-Length: the last one wins.
        let dup_cl = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: 999\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        assert_eq!(
            parse_http_response(dup_cl.as_bytes(), false),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );

        // Trailing bytes after the declared body are ignored.
        let extra = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}GARBAGE",
            body.len()
        );
        assert_eq!(
            parse_http_response(extra.as_bytes(), false),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );

        // Missing header terminator stays incomplete.
        assert_eq!(
            parse_http_response(b"HTTP/1.1 200 OK\r\nContent-Length: 2", false),
            ParsedResponse::Incomplete
        );
    }

    #[test]
    fn rejects_non_ok_statuses_even_with_conflux_shaped_bodies() {
        // Only 200 + the exact payload counts: a proxy-style 204/301 carrying
        // a Conflux-shaped body must never be treated as a reusable server.
        assert_eq!(
            classify_healthz_response(19527, 204, NEW_HEALTH_BODY),
            PortProbe::ForeignListener
        );
        assert_eq!(
            classify_healthz_response(19527, 301, NEW_HEALTH_BODY),
            PortProbe::ForeignListener
        );
        assert_eq!(
            classify_healthz_response(19527, 200, NEW_HEALTH_BODY),
            PortProbe::HealthyConflux
        );
        assert_eq!(
            classify_healthz_response(19527, 200, ""),
            PortProbe::ForeignListener
        );
    }

    #[test]
    fn decodes_chunked_healthz_bodies() {
        let body = NEW_HEALTH_BODY;
        let chunked = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
            body.len()
        );
        assert_eq!(
            parse_http_response(chunked.as_bytes(), false),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );

        // Missing final chunk stays incomplete; malformed sizes are invalid.
        let partial = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n",
            body.len()
        );
        assert_eq!(
            parse_http_response(partial.as_bytes(), false),
            ParsedResponse::Incomplete
        );

        // Chunk extensions and trailer lines decode cleanly.
        let with_trailers = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x};name=val\r\n{body}\r\n0\r\nX-Foo: bar\r\n\r\n",
            body.len()
        );
        assert_eq!(
            parse_http_response(with_trailers.as_bytes(), false),
            ParsedResponse::Complete { status: 200, body: body.to_string() }
        );
        assert_eq!(
            parse_http_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n", false),
            ParsedResponse::Invalid
        );

        // A hostile near-`usize::MAX` chunk size after a valid chunk must be
        // rejected as invalid, never overflow the running-body arithmetic.
        let hostile = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nX\r\n{:x}\r\n",
            usize::MAX
        );
        assert_eq!(
            parse_http_response(hostile.as_bytes(), false),
            ParsedResponse::Invalid
        );
    }

    #[test]
    fn verifies_conflux_health_payload_contract() {
        assert!(is_conflux_health_payload(
            r#"{"ok":true,"service":"conflux","version":"0.5.3","schema":"v2"}"#
        ));
        // Field order is irrelevant; legacy servers without `service` verify.
        assert!(is_conflux_health_payload(r#"{"schema":"v2","ok":true,"version":"0.5.3"}"#));
        assert!(!is_conflux_health_payload(r#"{"ok":true}"#));
        assert!(!is_conflux_health_payload(r#"{"ok":true,"schema":"v2","service":"other"}"#));
        assert!(!is_conflux_health_payload(r#"{"ok":"true","schema":"v2"}"#));
        assert!(!is_conflux_health_payload(r#"{"ok":true,"schema":"v3"}"#));
        assert!(!is_conflux_health_payload(r#"{"ok":false,"schema":"v2"}"#));
        assert!(!is_conflux_health_payload("<html>ok</html>"));
        assert!(!is_conflux_health_payload("ok"));
        assert!(!is_conflux_health_payload(r#"[1,2,3]"#));
    }

    #[test]
    fn resolves_bind_host_defaulting_to_loopback_with_explicit_lan_opt_in() {
        // Desktop binds loopback by default so unauthenticated local routes
        // (command execution, settings reset) stay off the LAN.
        assert_eq!(DEFAULT_BIND_HOST, "127.0.0.1");
        assert_eq!(resolve_bind_host(None), "127.0.0.1");
        assert_eq!(resolve_bind_host(Some("")), "127.0.0.1");
        assert_eq!(resolve_bind_host(Some("  \t ")), "127.0.0.1");
        // Explicit opt-in wins verbatim after trimming; the shell itself always
        // reaches the server via 127.0.0.1, so 0.0.0.0 is the working LAN opt-in.
        assert_eq!(resolve_bind_host(Some("0.0.0.0")), "0.0.0.0");
        assert_eq!(resolve_bind_host(Some(" ::1 ")), "::1");
        assert_eq!(resolve_bind_host(Some(" 192.168.1.23 ")), "192.168.1.23");
    }

    #[test]
    fn webview_url_and_readiness_probe_stay_on_loopback_even_when_bound_to_all_interfaces() {
        // With the LAN opt-in (0.0.0.0) the WebView URL, readiness probe, and
        // navigation allowlist must still target loopback only — never 0.0.0.0.
        let listener = TcpListener::bind(("0.0.0.0", 0)).expect("bind all interfaces");
        let port = listener.local_addr().unwrap().port();
        assert_eq!(build_app_url(port), format!("http://127.0.0.1:{port}/"));
        assert!(
            check_port_listening(port, 200),
            "readiness probe must reach a 0.0.0.0-bound server via 127.0.0.1"
        );
        assert_eq!(
            classify_navigation(&format!("http://0.0.0.0:{port}/"), port),
            NavigationDecision::OpenExternal(format!("http://0.0.0.0:{port}/"))
        );
    }

    #[test]
    fn finds_server_entry_and_web_dist_in_candidate_roots() {
        let base = env::temp_dir().join(format!("conflux-tauri-test-{}", std::process::id()));
        let entry = base.join("apps").join("server").join("dist").join("index.js");
        let web_index = base.join("web").join("dist").join("index.html");
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::create_dir_all(web_index.parent().unwrap()).unwrap();
        fs::write(&entry, "// entry").unwrap();
        fs::write(&web_index, "<!doctype html>").unwrap();

        assert_eq!(
            resolve_server_entry_from_roots(&[base.clone()]).as_deref(),
            Some(entry.as_path())
        );
        assert_eq!(
            resolve_web_dist_from_roots(&[base.clone()]).as_deref(),
            Some(web_index.parent().unwrap())
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn dev_builds_prefer_workspace_dist_over_stale_staged_resources_while_release_prefers_resources() {
        let base = env::temp_dir().join(format!(
            "conflux-tauri-dev-vs-release-roots-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);

        // Fresh monorepo workspace build outputs.
        let ws_server = base.join("apps").join("server").join("dist").join("index.js");
        let ws_web_index = base.join("apps").join("web").join("dist").join("index.html");
        fs::create_dir_all(ws_server.parent().unwrap()).unwrap();
        fs::create_dir_all(ws_web_index.parent().unwrap()).unwrap();
        fs::write(&ws_server, "// workspace server").unwrap();
        fs::write(&ws_web_index, "<!doctype html><!-- workspace -->").unwrap();

        // Stale staged resources left in src-tauri/resources from an earlier build:desktop.
        let src_tauri = base.join("apps").join("desktop-tauri").join("src-tauri");
        let staged_server = src_tauri
            .join("resources")
            .join("server")
            .join("dist")
            .join("index.js");
        let staged_web_index = src_tauri
            .join("resources")
            .join("web")
            .join("dist")
            .join("index.html");
        fs::create_dir_all(staged_server.parent().unwrap()).unwrap();
        fs::create_dir_all(staged_web_index.parent().unwrap()).unwrap();
        fs::write(&staged_server, "// stale staged server").unwrap();
        fs::write(&staged_web_index, "<!doctype html><!-- stale -->").unwrap();

        let debug_exe = src_tauri.join("target").join("debug").join("conflux-tauri.exe");

        // Debug (`npm run dev:desktop`): must choose fresh workspace dist over stale src-tauri/resources.
        let dev_roots = build_candidate_roots(
            Some(src_tauri.join("target").join("debug")),
            Some(debug_exe),
            Some(src_tauri.clone()),
            Some(base.clone()),
            true,
        );
        assert_eq!(
            resolve_server_entry_from_roots(&dev_roots).as_deref(),
            Some(ws_server.as_path())
        );
        assert_eq!(
            resolve_web_dist_from_roots(&dev_roots).as_deref(),
            Some(ws_web_index.parent().unwrap())
        );

        // Release / installed bundle: must prefer its own bundled resources ahead of any workspace checkout.
        let installed_dir = base.join("installed");
        let bundled_res = installed_dir.join("resources");
        let bundled_server = bundled_res.join("server").join("dist").join("index.js");
        let bundled_web_index = bundled_res.join("web").join("dist").join("index.html");
        fs::create_dir_all(bundled_server.parent().unwrap()).unwrap();
        fs::create_dir_all(bundled_web_index.parent().unwrap()).unwrap();
        fs::write(&bundled_server, "// bundled server").unwrap();
        fs::write(&bundled_web_index, "<!doctype html><!-- bundled -->").unwrap();

        let release_roots = build_candidate_roots(
            Some(bundled_res.clone()),
            Some(installed_dir.join("conflux-tauri.exe")),
            Some(installed_dir),
            Some(base.clone()),
            false,
        );
        assert_eq!(
            resolve_server_entry_from_roots(&release_roots).as_deref(),
            Some(bundled_server.as_path())
        );
        assert_eq!(
            resolve_web_dist_from_roots(&release_roots).as_deref(),
            Some(bundled_web_index.parent().unwrap())
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_node_executable_from_explicit_path_and_fallback_candidates() {
        let base = env::temp_dir().join(format!("conflux-tauri-node-{}", std::process::id()));
        let explicit_node = base.join("custom-node");
        let fallback_node = base.join("homebrew-node");
        fs::create_dir_all(&base).unwrap();
        fs::write(&explicit_node, "stub").unwrap();
        fs::write(&fallback_node, "stub").unwrap();

        assert_eq!(
            resolve_node_executable_from_candidates(
                explicit_node.to_str(),
                None,
                std::slice::from_ref(&fallback_node)
            ),
            Some(explicit_node.clone())
        );
        assert_eq!(
            resolve_node_executable_from_candidates(
                Some("/nonexistent/node"),
                Some(""),
                std::slice::from_ref(&fallback_node)
            ),
            Some(fallback_node.clone())
        );
        assert_eq!(
            resolve_node_executable_from_candidates(None, Some(""), &[]),
            None
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn embedded_macos_tray_template_icon_decodes_cleanly() {
        let img = Image::from_bytes(MACOS_TRAY_TEMPLATE_PNG).expect("valid PNG tray template");
        assert_eq!(img.width(), 44);
        assert_eq!(img.height(), 44);
    }

    #[test]
    fn strips_windows_verbatim_path_prefixes_for_node_entrypoints() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\Users\alice\Programs\Conflux\resources\server\dist\index.js"),
            r"C:\Users\alice\Programs\Conflux\resources\server\dist\index.js"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\Conflux\index.js"),
            r"\\server\share\Conflux\index.js"
        );
        assert_eq!(
            strip_windows_verbatim_prefix("/Applications/Conflux.app/Contents/Resources/server/dist/index.js"),
            "/Applications/Conflux.app/Contents/Resources/server/dist/index.js"
        );
    }

    #[test]
    fn parses_node_major_versions_and_skips_too_old_candidates() {
        assert_eq!(parse_node_major_version("v22.23.4\n"), Some(22));
        assert_eq!(parse_node_major_version("20.11.1"), Some(20));
        assert_eq!(parse_node_major_version("not-a-version"), None);

        let base = env::temp_dir().join(format!("conflux-tauri-node-ver-{}", std::process::id()));
        let old_node = base.join("node-20");
        let new_node = base.join("node-22");
        fs::create_dir_all(&base).unwrap();
        fs::write(&old_node, "stub").unwrap();
        fs::write(&new_node, "stub").unwrap();

        let res = resolve_node_executable_with_version(
            None,
            None,
            &[old_node.clone(), new_node.clone()],
            |p| {
                if p == old_node {
                    Some((20, "v20.11.0".to_string()))
                } else {
                    Some((22, "v22.23.4".to_string()))
                }
            },
        );
        assert_eq!(
            res,
            NodeResolution::Found {
                path: new_node.clone(),
                version: Some("v22.23.4".to_string()),
            }
        );

        let too_old = resolve_node_executable_with_version(
            None,
            None,
            std::slice::from_ref(&old_node),
            |_| Some((20, "v20.11.0".to_string())),
        );
        assert_eq!(
            too_old,
            NodeResolution::TooOld {
                path: old_node.clone(),
                version: "v20.11.0".to_string(),
            }
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn remote_local_server_acl_allows_all_custom_conflux_commands() {
        let caps_raw = include_str!("../capabilities/default.json");
        let caps: serde_json::Value = serde_json::from_str(caps_raw).unwrap();
        let remote_urls = caps["remote"]["urls"]
            .as_array()
            .expect("remote.urls must be configured");
        assert!(remote_urls.iter().any(|u| u.as_str() == Some("http://127.0.0.1:*")));
        assert!(remote_urls.iter().any(|u| u.as_str() == Some("http://localhost:*")));
        let perms = caps["permissions"]
            .as_array()
            .expect("permissions must be configured");
        assert!(perms.iter().any(|p| p.as_str() == Some("allow-conflux-commands")));
        // The webview only ever talks to the Rust-mediated confluxDesktop
        // commands (zero @tauri-apps/plugin-process/plugin-updater imports in
        // apps/web/src), so neither plugin's default permission may be granted
        // to remote origins.
        assert!(
            !perms.iter().any(|p| p.as_str() == Some("process:default")),
            "process:default is unused by apps/web and must not be granted to remote origins"
        );
        assert!(
            !perms.iter().any(|p| p.as_str() == Some("updater:default")),
            "updater:default is unused by apps/web and must not be granted to remote origins"
        );

        let perm_raw = include_str!("../permissions/conflux-commands.json");
        let perm_doc: serde_json::Value = serde_json::from_str(perm_raw).unwrap();
        let allowed = perm_doc["permission"]
            .as_array()
            .and_then(|arr| {
                arr.iter()
                    .find(|p| p["identifier"].as_str() == Some("allow-conflux-commands"))
            })
            .and_then(|p| p["commands"]["allow"].as_array())
            .expect("allow-conflux-commands allow list");
        for cmd in [
            "pick_directory",
            "show_window",
            "set_native_theme",
            "updater_get_status",
            "updater_check",
            "updater_download_and_install",
        ] {
            assert!(
                allowed.iter().any(|c| c.as_str() == Some(cmd)),
                "allow-conflux-commands must allow {cmd}"
            );
        }
    }

    /// Node script that spawns a long-lived grandchild reporting its pid via a
    /// file, then stays alive itself. The grandchild keeps the default
    /// process group on Unix (no setsid), so group signals reach it; on
    /// Windows job membership is inherited regardless of process groups.
    const NODE_TREE_PARENT_SCRIPT: &str = r#"
const { spawn } = require("child_process");
const fs = require("fs");
const pidFile = process.argv[1];
spawn(
  process.execPath,
  ["-e", "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(function () {}, 1000);", pidFile],
  { stdio: "ignore" },
);
setInterval(function () {}, 1000);
"#;

    /// Test-only Win32 process liveness probe (synchronizable handle + the
    /// classic signaled/timeout wait), mirroring how the job tests observe
    /// grandchildren that the Rust side never spawned directly.
    #[cfg(windows)]
    mod test_win_ffi {
        #![allow(non_snake_case)]

        use std::ffi::c_void;

        const SYNCHRONIZE: u32 = 0x0010_0000;
        const WAIT_TIMEOUT: u32 = 258;

        extern "system" {
            fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: i32, dwProcessId: u32) -> *mut c_void;
            fn WaitForSingleObject(hHandle: *mut c_void, dwMilliseconds: u32) -> u32;
            fn CloseHandle(hObject: *mut c_void) -> i32;
        }

        pub fn process_alive(pid: u32) -> bool {
            let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
            if handle.is_null() {
                return false;
            }
            let wait = unsafe { WaitForSingleObject(handle, 0) };
            unsafe { CloseHandle(handle) };
            // WAIT_OBJECT_0 (0) = terminated; WAIT_FAILED = not observable.
            wait == WAIT_TIMEOUT
        }
    }

    fn process_alive(pid: u32) -> bool {
        #[cfg(unix)]
        {
            // Signal 0 is the standard existence probe (EPERM still means alive).
            unsafe { unix_ffi::kill(pid as i32, 0) == 0 }
        }
        #[cfg(windows)]
        {
            test_win_ffi::process_alive(pid)
        }
    }

    fn wait_for_pid_file(path: &Path, timeout_secs: u64) -> u32 {
        let deadline = Instant::now() + Duration::from_secs(timeout_secs);
        while Instant::now() < deadline {
            if let Ok(text) = fs::read_to_string(path) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    return pid;
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
        panic!("grandchild pid file never appeared at {}", path.display());
    }

    fn wait_for_process_exit(pid: u32, timeout_secs: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(timeout_secs);
        while Instant::now() < deadline {
            if !process_alive(pid) {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        !process_alive(pid)
    }

    fn spawn_node_tree_parent(pid_file: &Path) -> TrackedChild {
        let mut cmd = Command::new("node");
        cmd.arg("-e")
            .arg(NODE_TREE_PARENT_SCRIPT)
            .arg(pid_file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        TrackedChild::spawn(cmd).expect("spawn node parent with grandchild")
    }

    fn temp_test_dir(tag: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("conflux-tauri-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    /// Build a launch spec whose "server" is a fake node script — the port is
    /// either a mock /healthz listener (ready path) or a closed port
    /// (`closed_ephemeral_port`).
    fn fake_server_launch_spec(dir: &Path, entry_js: &str, port: u16) -> ServerLaunchSpec {
        let entry = dir
            .join("apps")
            .join("server")
            .join("dist")
            .join("index.cjs");
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::write(&entry, entry_js).unwrap();
        ServerLaunchSpec {
            node_bin: PathBuf::from("node"),
            entry,
            web_dist: None,
            compile_cache_dir: None,
            bind_host: "127.0.0.1".to_string(),
            port,
            log_path: dir.join("server.log"),
        }
    }

    /// An ephemeral port that had a listener and now has none: probes on it
    /// stay `Closed` for the readiness watcher's lifetime.
    fn closed_ephemeral_port() -> u16 {
        let closed = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        wait_until_port_closed(port, Duration::from_millis(500));
        port
    }

    fn managed_server_pid(server: &ManagedServer) -> u32 {
        server
            .child
            .lock()
            .unwrap()
            .as_ref()
            .map(TrackedChild::id)
            .expect("managed server owns a tracked child")
    }

    /// The kernel rejects a short JOBOBJECT_EXTENDED_LIMIT_INFORMATION with
    /// ERROR_BAD_LENGTH, which would silently disable kill-on-close — the
    /// exact regression this size guard pins (x64 ABI: 144 bytes).
    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn win32_job_limit_struct_matches_the_kernel_abi_size() {
        assert_eq!(
            std::mem::size_of::<win32::JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(),
            144
        );
        assert_eq!(
            std::mem::size_of::<win32::JOBOBJECT_BASIC_LIMIT_INFORMATION>(),
            64
        );
        assert_eq!(std::mem::size_of::<win32::IO_COUNTERS>(), 48);
    }

    #[test]
    fn stopping_a_tracked_child_kills_the_grandchild_process_tree() {
        let dir = temp_test_dir("stop-tree");
        let pid_file = dir.join("grandchild.pid");

        let mut tracked = spawn_node_tree_parent(&pid_file);
        let grandchild_pid = wait_for_pid_file(&pid_file, 10);
        assert!(process_alive(grandchild_pid));

        tracked.stop();
        assert!(
            wait_for_process_exit(grandchild_pid, 10),
            "grandchild must die with the tracked child (job object on Windows, process group on Unix)"
        );
        // Stopping again after the tree is gone stays a no-op.
        tracked.stop();

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dropping_a_tracked_child_still_terminates_the_tree() {
        let dir = temp_test_dir("drop-tree");
        let pid_file = dir.join("grandchild.pid");

        let tracked = spawn_node_tree_parent(&pid_file);
        let grandchild_pid = wait_for_pid_file(&pid_file, 10);
        // Drop (the crash/unwind path) must run the same whole-tree stop as
        // an explicit stop(): the shell dying can never leak the server tree.
        drop(tracked);
        assert!(
            wait_for_process_exit(grandchild_pid, 10),
            "grandchild must die when the tracked child is dropped"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn stop_sweeps_stray_grandchildren_when_the_direct_child_already_died() {
        let dir = temp_test_dir("sweep-stray");
        let pid_file = dir.join("grandchild.pid");

        let mut tracked = spawn_node_tree_parent(&pid_file);
        let grandchild_pid = wait_for_pid_file(&pid_file, 10);
        // Kill ONLY the direct child: the server "crashed", stranding the
        // grandchild (an agent CLI) in the tracked process group.
        tracked.child.kill().expect("kill direct child only");
        let _ = tracked.child.wait();
        assert!(
            process_alive(grandchild_pid),
            "grandchild must survive the parent-only kill"
        );
        // stop() must sweep the whole leftover group with SIGKILL.
        tracked.stop();
        assert!(
            wait_for_process_exit(grandchild_pid, 10),
            "stray grandchild must be swept from the dead child's group"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn stop_escalates_to_sigkill_when_the_child_ignores_sigterm() {
        let mut cmd = Command::new("node");
        cmd.arg("-e")
            .arg("process.on('SIGTERM', function () {}); setInterval(function () {}, 1000);")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut tracked = TrackedChild::spawn(cmd).expect("spawn stubborn node");
        let pid = tracked.id();

        let started = Instant::now();
        tracked.stop();
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "SIGTERM-ignoring child must still be terminated within the graceful budget + escalation"
        );
        assert!(
            wait_for_process_exit(pid, 10),
            "SIGKILL escalation must terminate the SIGTERM-ignoring child"
        );
    }

    #[test]
    fn managed_server_respawns_after_update_failure_and_refuses_after_final_stop() {
        let dir = temp_test_dir("respawn");
        // Recovery verifies a real /healthz response, so stand in a Conflux-
        // shaped listener for the respawned fake server.
        let health_port = spawn_mock_listener(|stream| {
            respond_http(
                stream,
                http_response("HTTP/1.1 200 OK", &[], NEW_HEALTH_BODY),
            );
        });
        let spec = fake_server_launch_spec(&dir, "setInterval(function () {}, 1000);\n", health_port);

        let server = ManagedServer::from_launch(spec).expect("spawn fake local server");
        let first_pid = managed_server_pid(&server);
        assert!(process_alive(first_pid));

        // Updater pre-install stop: tree dead, but still respawnable.
        server.stop_for_update();
        assert!(
            wait_for_process_exit(first_pid, 10),
            "update stop must terminate the managed server tree"
        );
        assert!(server.child.lock().unwrap().is_none());

        // Install failed → recovery respawns a fresh tracked tree and
        // verifies its readiness against /healthz before reporting success.
        server
            .respawn_after_update_failure()
            .expect("respawn after failed install");
        // The pre-install log survives for post-mortem instead of being
        // truncated by the respawn's fresh log file.
        assert!(
            dir.join("server.pre-install.log").exists(),
            "respawn must preserve the pre-install server log"
        );
        let second_pid = managed_server_pid(&server);
        assert_ne!(first_pid, second_pid);
        assert!(process_alive(second_pid));

        // Final app exit: the tree dies and recovery must never resurrect it.
        server.stop();
        assert!(
            wait_for_process_exit(second_pid, 10),
            "final stop must terminate the respawned server tree"
        );
        let err = server
            .respawn_after_update_failure()
            .expect_err("final stop forbids respawn");
        assert!(
            err.contains("退出"),
            "refusal must stay user-readable: {err}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn respawn_recovery_fails_loudly_when_the_server_dies_immediately() {
        let dir = temp_test_dir("respawn-dead");
        // A half-replaced install can crash the respawned Node at once: the
        // recovery hook must surface that as an error instead of reporting a
        // resurrection that never happened. No listener stands in for the
        // server here, so readiness can only come from the (dying) process.
        let spec = fake_server_launch_spec(&dir, "process.exit(3);\n", closed_ephemeral_port());

        let server = ManagedServer::from_launch(spec).expect("spawn fake local server");
        let first_pid = managed_server_pid(&server);
        server.stop_for_update();
        assert!(wait_for_process_exit(first_pid, 10));

        let err = server
            .respawn_after_update_failure()
            .expect_err("immediately-dying respawn must fail recovery");
        assert!(
            err.contains("未能就绪") && err.contains("提前退出"),
            "failure must name the readiness failure and early exit: {err}"
        );
        assert!(
            server.child.lock().unwrap().is_none(),
            "dead respawn must not be tracked"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn server_boot_watch_times_out_with_a_clear_error_when_never_becoming_ready() {
        let dir = temp_test_dir("boot-timeout");
        // Alive but never listening: the "half-replaced install that hangs
        // instead of crashing" case — only the deadline can end the wait.
        let spec = fake_server_launch_spec(
            &dir,
            "setInterval(function () {}, 1000);\n",
            closed_ephemeral_port(),
        );

        let mut tracked = spawn_tracked_server(&spec).expect("spawn silent fake server");
        let err = wait_for_server_boot_within(&spec, &mut tracked, Duration::from_millis(300))
            .expect_err("silent server must trip the readiness deadline");
        assert!(err.contains("超时"), "timeout error must be named: {err}");
        assert!(
            err.contains(&spec.port.to_string()),
            "timeout error must name the probed port: {err}"
        );
        tracked.stop();

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn warm_start_managed_server_recovery_is_a_no_op() {
        // Reusing an externally owned server: the recovery hook has nothing
        // of ours to restart and must succeed without spawning anything.
        let server = ManagedServer::new(None);
        server
            .respawn_after_update_failure()
            .expect("no managed server → nothing to restart");
        assert!(server.child.lock().unwrap().is_none());
    }
}
