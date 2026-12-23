use std::env;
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
#[cfg(any(target_os = "macos", test))]
const MACOS_TRAY_TEMPLATE_PNG: &[u8] = include_bytes!("../icons/tray-template.png");

#[derive(Debug, PartialEq, Eq)]
pub enum NavigationDecision {
    AllowLocal,
    OpenExternal(String),
    Deny,
}

struct ManagedServer {
    child: Mutex<Option<Child>>,
    quitting: AtomicBool,
}

impl ManagedServer {
    fn new(child: Option<Child>) -> Self {
        Self {
            child: Mutex::new(child),
            quitting: AtomicBool::new(false),
        }
    }

    fn stop(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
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

/// Choose the port for launching or reusing the local Conflux server and
/// report whether a healthy server is already listening on it.
///
/// Honors explicit `CONFLUX_PORT` verbatim; otherwise prefers `DEFAULT_PORT`
/// and automatically falls back when `DEFAULT_PORT` is neither listening nor
/// bindable (for example when Windows Hyper-V/WinNAT excludes port 9527).
pub fn select_launch_port_status_with<L, B, E>(
    explicit_raw: Option<&str>,
    is_listening: L,
    is_bindable: B,
    ephemeral: E,
) -> (u16, bool)
where
    L: Fn(u16) -> bool,
    B: Fn(u16) -> bool,
    E: Fn() -> Option<u16>,
{
    let explicit = explicit_raw
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0);
    if let Some(p) = explicit {
        return (p, is_listening(p));
    }

    if is_listening(DEFAULT_PORT) {
        return (DEFAULT_PORT, true);
    }
    if is_bindable(DEFAULT_PORT) {
        return (DEFAULT_PORT, false);
    }

    for &candidate in FALLBACK_PORTS {
        if is_listening(candidate) {
            return (candidate, true);
        }
    }
    for &candidate in FALLBACK_PORTS {
        if is_bindable(candidate) {
            return (candidate, false);
        }
    }

    (ephemeral().unwrap_or(DEFAULT_PORT), false)
}

/// Choose the port for launching or reusing the local Conflux server.
pub fn select_launch_port_with<L, B, E>(
    explicit_raw: Option<&str>,
    is_listening: L,
    is_bindable: B,
    ephemeral: E,
) -> u16
where
    L: Fn(u16) -> bool,
    B: Fn(u16) -> bool,
    E: Fn() -> Option<u16>,
{
    select_launch_port_status_with(explicit_raw, is_listening, is_bindable, ephemeral).0
}

/// Resolve the launch port plus whether a server already listens on it, so
/// `setup()` can reuse the probe result instead of checking the port twice.
fn select_launch_port_status(explicit_raw: Option<&str>, bind_host: &str) -> (u16, bool) {
    select_launch_port_status_with(
        explicit_raw,
        |p| check_port_listening(p, 25),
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

fn spawn_local_node_server(
    node_bin: &Path,
    entry: &Path,
    web_dist: Option<&Path>,
    compile_cache_dir: Option<&Path>,
    bind_host: &str,
    port: u16,
    log_path: &Path,
) -> Result<Child, String> {
    let mut cmd = Command::new(node_bin);
    cmd.arg(entry)
        .arg("serve")
        .arg("--host")
        .arg(bind_host)
        .arg("--port")
        .arg(port.to_string())
        .stdin(Stdio::null());

    // Mark desktop-launched servers so non-essential Swagger UI assets are skipped
    // on startup unless the user opts in via CONFLUX_ENABLE_DOCS=1.
    cmd.env("CONFLUX_DESKTOP", "1");

    // Enable Node 22 native V8 compile cache unless explicitly overridden so
    // repeat launches skip parsing/compiling the server bundle.
    if env::var_os("NODE_COMPILE_CACHE").is_none() {
        if let Some(cache_dir) = compile_cache_dir {
            let _ = std::fs::create_dir_all(cache_dir);
            cmd.env("NODE_COMPILE_CACHE", cache_dir);
        }
    }

    // Redirect stdout/stderr to a log file instead of inheriting potentially
    // invalid GUI handles on Windows Explorer launches, and preserve real
    // startup diagnostics when the server fails to boot.
    if let Ok(log_file) = std::fs::File::create(log_path) {
        let stderr_stdio = log_file
            .try_clone()
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        cmd.stdout(Stdio::from(log_file)).stderr(stderr_stdio);
    } else {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }

    if let Some(dist) = web_dist {
        cmd.env("CONFLUX_WEB_DIST", dist);
    }

    if let Some(parent) = entry.parent().and_then(|p| p.parent()) {
        cmd.current_dir(parent);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn()
        .map_err(|e| format!("无法启动 Node.js 服务（{}）：{e}", node_bin.display()))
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
    let (port, already_listening) = select_launch_port_status(explicit_port.as_deref(), &bind_host);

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
                match spawn_local_node_server(
                    &node_bin,
                    &entry,
                    web_dist.as_deref(),
                    compile_cache_dir.as_deref(),
                    &bind_host,
                    port,
                    &log_path,
                ) {
                    Ok(child) => {
                        app.manage(ManagedServer::new(Some(child)));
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
            // otherwise fail on locked better_sqlite3.node / SQLite WAL files).
            let updater_app_handle = handle.clone();
            app.manage(updater::UpdaterState::new(
                app.package_info().version.to_string(),
                Box::new(move || {
                    if let Some(srv) = updater_app_handle.try_state::<ManagedServer>() {
                        srv.stop();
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
            // boot page for the real app the moment the port answers.
            if let Some((node_bin, entry, log_path)) = cold_start {
                let app_handle = handle.clone();
                let target_url = build_app_url(port);
                std::thread::spawn(move || {
                    let deadline = Instant::now() + Duration::from_secs(COLD_START_TIMEOUT_SECS);
                    let failure = loop {
                        if check_port_listening(port, 25) {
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
                                "等待后端监听 127.0.0.1:{port} 超时（{COLD_START_TIMEOUT_SECS} 秒）"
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
        // Explicit override always wins.
        assert_eq!(
            select_launch_port_with(Some("28888"), |_| false, |_| false, || Some(40000)),
            28888
        );
        // Reuse default port when already listening.
        assert_eq!(
            select_launch_port_with(None, |p| p == 9527, |_| false, || Some(40000)),
            9527
        );
        // Use default port when bindable.
        assert_eq!(
            select_launch_port_with(None, |_| false, |p| p == 9527, || Some(40000)),
            9527
        );
        // When default port is excluded/unusable, reuse a listening fallback before binding a new one.
        assert_eq!(
            select_launch_port_with(None, |p| p == 29527, |p| p == 19527, || Some(40000)),
            29527
        );
        // When default port is excluded/unusable and none are listening, pick the first bindable fallback.
        assert_eq!(
            select_launch_port_with(None, |_| false, |p| p == 19527 || p == 29527, || Some(40000)),
            19527
        );
        // When all fixed fallbacks are unavailable, fall back to OS ephemeral port.
        assert_eq!(
            select_launch_port_with(None, |_| false, |_| false, || Some(45678)),
            45678
        );
    }

    #[test]
    fn selects_launch_port_status_reporting_reuse_vs_cold_bind() {
        // Explicit override reports the live listening state verbatim.
        assert_eq!(
            select_launch_port_status_with(Some("28888"), |p| p == 28888, |_| false, || Some(40000)),
            (28888, true)
        );
        assert_eq!(
            select_launch_port_status_with(Some("28888"), |_| false, |p| p == 28888, || Some(40000)),
            (28888, false)
        );
        // Reuse the default port when a server is already listening.
        assert_eq!(
            select_launch_port_status_with(None, |p| p == 9527, |_| false, || Some(40000)),
            (9527, true)
        );
        // Cold-bind the default port when it is free.
        assert_eq!(
            select_launch_port_status_with(None, |_| false, |p| p == 9527, || Some(40000)),
            (9527, false)
        );
        // Prefer a listening fallback over a bindable one, then ephemeral.
        assert_eq!(
            select_launch_port_status_with(None, |p| p == 29527, |p| p == 19527, || Some(40000)),
            (29527, true)
        );
        assert_eq!(
            select_launch_port_status_with(None, |_| false, |p| p == 19527 || p == 29527, || Some(40000)),
            (19527, false)
        );
        assert_eq!(
            select_launch_port_status_with(None, |_| false, |_| false, || Some(45678)),
            (45678, false)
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

    #[test]
    fn detects_listening_and_closed_local_ports() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        assert!(check_port_listening(port, 200));
        drop(listener);
        assert!(!check_port_listening(port, 120));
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
}
