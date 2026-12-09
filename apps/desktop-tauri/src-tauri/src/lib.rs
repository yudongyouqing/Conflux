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

const DEFAULT_PORT: u16 = 9527;
const FALLBACK_PORTS: &[u16] = &[19527, 29527, 39527];
const DEFAULT_BIND_HOST: &str = "0.0.0.0";
const MIN_NODE_MAJOR_VERSION: u32 = 22;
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

/// Choose the port for launching or reusing the local Conflux server.
///
/// Honors explicit `CONFLUX_PORT` verbatim; otherwise prefers `DEFAULT_PORT`
/// and automatically falls back when `DEFAULT_PORT` is neither listening nor
/// bindable (for example when Windows Hyper-V/WinNAT excludes port 9527).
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
    let explicit = explicit_raw
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0);
    if let Some(p) = explicit {
        return p;
    }

    if is_listening(DEFAULT_PORT) || is_bindable(DEFAULT_PORT) {
        return DEFAULT_PORT;
    }

    for &candidate in FALLBACK_PORTS {
        if is_listening(candidate) {
            return candidate;
        }
    }
    for &candidate in FALLBACK_PORTS {
        if is_bindable(candidate) {
            return candidate;
        }
    }

    ephemeral().unwrap_or(DEFAULT_PORT)
}

fn select_launch_port(explicit_raw: Option<&str>, bind_host: &str) -> u16 {
    select_launch_port_with(
        explicit_raw,
        |p| check_port_listening(p, 120),
        |p| can_bind_port(bind_host, p),
        || pick_ephemeral_port(bind_host),
    )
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

fn candidate_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        roots.push(normalize_host_path(res_dir));
    }
    if let Ok(exe) = env::current_exe() {
        let exe = normalize_host_path(exe);
        if let Some(parent) = exe.parent() {
            roots.push(parent.to_path_buf());
            for ancestor in parent.ancestors().take(5) {
                roots.push(ancestor.to_path_buf());
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let cwd = normalize_host_path(cwd);
        roots.push(cwd.clone());
        for ancestor in cwd.ancestors().take(4) {
            roots.push(ancestor.to_path_buf());
        }
    }
    // Compile-time monorepo root fallback for local cargo run / dev builds
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    if let Some(repo_root) = manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
    {
        roots.push(normalize_host_path(repo_root.to_path_buf()));
    }
    roots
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

fn spawn_local_node_server(
    node_bin: &Path,
    entry: &Path,
    web_dist: Option<&Path>,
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

fn wait_until_server_ready(child: &mut Child, port: u16, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if check_port_listening(port, 120) {
            return Ok(());
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("后端进程提前退出（{status}）"));
        }
        thread::sleep(Duration::from_millis(80));
    }
    Err(format!("等待后端监听 127.0.0.1:{port} 超时（{} 秒）", timeout.as_secs()))
}

pub fn build_desktop_bridge_script() -> String {
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    };

    format!(
        r#"(function () {{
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
  window.confluxDesktop = Object.freeze({{
    isTauri: true,
    isElectron: false,
    platform: "{platform}",
    showWindow: () => {{ void invoke("show_window"); }},
    pickDirectory,
    pickProjectDirectory: pickDirectory,
    setNativeTheme: (mode) => {{ void invoke("set_native_theme", {{ mode: String(mode || "dark") }}); }},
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
fn set_native_theme(app: AppHandle, mode: String) {
    if let Some(win) = app.get_webview_window("main") {
        let theme = if mode.eq_ignore_ascii_case("light") {
            Theme::Light
        } else {
            Theme::Dark
        };
        let _ = win.set_theme(Some(theme));
    }
}

pub fn run() {
    let bind_host = env::var("CONFLUX_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_BIND_HOST.to_string());
    let explicit_port = env::var("CONFLUX_PORT").ok();
    let port = select_launch_port(explicit_port.as_deref(), &bind_host);

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            pick_directory,
            show_window,
            set_native_theme
        ])
        .setup(move |app| {
            let handle = app.handle();

            // Reuse existing healthy local Conflux server if already listening;
            // otherwise launch and own the local Node server process cleanly.
            let owned_child = if check_port_listening(port, 150) {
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
                let log_path = server_startup_log_path();
                match spawn_local_node_server(
                    &node_bin,
                    &entry,
                    web_dist.as_deref(),
                    &bind_host,
                    port,
                    &log_path,
                ) {
                    Ok(mut child) => {
                        if let Err(reason) =
                            wait_until_server_ready(&mut child, port, Duration::from_secs(15))
                        {
                            let detail = read_log_tail(&log_path, 8)
                                .map(|tail| format!("\n\n后端日志（{}）：\n{tail}", log_path.display()))
                                .unwrap_or_else(|| format!("\n\n日志文件：{}", log_path.display()));
                            show_startup_error_dialog(&format!(
                                "Conflux 本地后端启动失败：{reason}\nNode: {}\n入口: {}{detail}",
                                node_bin.display(),
                                entry.display()
                            ));
                        }
                        Some(child)
                    }
                    Err(err) => {
                        show_startup_error_dialog(&err);
                        app.handle().exit(1);
                        return Ok(());
                    }
                }
            };

            app.manage(ManagedServer::new(owned_child));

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
                    tray_builder = tray_builder
                        .icon(template_icon)
                        .icon_as_template(true);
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

            // Build main dark WebView window pointing at the local Conflux server
            let url = build_app_url(port)
                .parse()
                .expect("valid local Conflux server URL");

            #[allow(unused_mut)]
            let mut win_builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Conflux")
                .inner_size(1440.0, 900.0)
                .min_inner_size(960.0, 640.0)
                .theme(Some(Theme::Dark))
                .initialization_script(&build_desktop_bridge_script())
                .on_navigation(move |nav_url| match classify_navigation(nav_url.as_str(), port) {
                    NavigationDecision::AllowLocal => true,
                    NavigationDecision::OpenExternal(target) => {
                        open_external_url(&target);
                        false
                    }
                    NavigationDecision::Deny => false,
                });

            // macOS uses an overlay titlebar paired with the web UI's 36px draggable
            // header strip so traffic lights sit cleanly clear of workspace controls.
            #[cfg(target_os = "macos")]
            {
                win_builder = win_builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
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
    fn desktop_bridge_script_exposes_conflux_desktop_contract() {
        let script = build_desktop_bridge_script();
        assert!(script.contains("window.confluxDesktop"));
        assert!(script.contains("pickProjectDirectory"));
        assert!(script.contains("setNativeTheme"));
        assert!(script.contains("isTauri: true"));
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
}
