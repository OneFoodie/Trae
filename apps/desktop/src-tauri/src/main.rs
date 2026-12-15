#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use serde::Serialize;
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;

const DEFAULT_PORT: u16 = 8787;
const LOCALHOST: &str = "127.0.0.1";
const SERVER_ENTRY: &str = "apps/desktop/server/server.ts";

struct BridgeInner {
    child: Option<Child>,
    stopped: bool,
}

struct BridgeManager {
    inner: Arc<Mutex<BridgeInner>>,
}

impl BridgeManager {
    fn start(resource_dir: Option<PathBuf>) -> Self {
        let inner = Arc::new(Mutex::new(BridgeInner {
            child: None,
            stopped: false,
        }));
        let shared = Arc::clone(&inner);
        // 探测与启动放到后台线程，避免阻塞窗口首帧。
        thread::spawn(move || startup_bridge(shared, resource_dir));
        Self { inner }
    }

    fn stop(&self) {
        let child = match self.inner.lock() {
            Ok(mut guard) => {
                guard.stopped = true;
                guard.child.take()
            }
            Err(_) => None,
        };
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
            log_line("已停止桥接服务");
        }
    }
}

impl Drop for BridgeManager {
    fn drop(&mut self) {
        self.stop();
    }
}

fn bridge_port() -> u16 {
    env::var("LOOM_UI_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(DEFAULT_PORT)
}

fn is_bridge_ready(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    if stream
        .write_all(b"GET /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 32];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 200"),
        _ => false,
    }
}

/// 去掉 Windows 扩展长度前缀（\\?\），避免 Node 解析入口路径时把盘符当作根而报 EISDIR。
fn strip_verbatim_path(path: PathBuf) -> PathBuf {
    if let Some(text) = path.to_str() {
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            let trimmed = rest.strip_prefix("UNC\\").map(|unc| format!(r"\\{unc}"));
            return PathBuf::from(trimmed.unwrap_or_else(|| rest.to_string()));
        }
    }
    path
}

fn find_project_root(start: &Path) -> Option<PathBuf> {
    for dir in start.ancestors() {
        if dir.join(SERVER_ENTRY).is_file() && dir.join("package.json").is_file() {
            return Some(dir.to_path_buf());
        }
    }
    None
}

fn resolve_project_root() -> Option<PathBuf> {
    if let Some(explicit) = env::var_os("LOOM_PROJECT_ROOT").map(PathBuf::from) {
        if explicit.join(SERVER_ENTRY).is_file() {
            return Some(explicit);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            if let Some(root) = find_project_root(dir) {
                return Some(root);
            }
        }
    }
    env::current_dir().ok().and_then(|dir| find_project_root(&dir))
}

fn bridge_log_path() -> Option<PathBuf> {
    let home = env::var_os("LOOM_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("USERPROFILE").map(PathBuf::from))
        .or_else(|| env::var_os("HOME").map(PathBuf::from))?;
    Some(home.join(".loom").join("logs").join("ui-bridge.log"))
}

fn open_bridge_log() -> Option<File> {
    let path = bridge_log_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).ok()?;
    }
    OpenOptions::new().create(true).append(true).open(path).ok()
}

fn log_line(message: &str) {
    let line = format!("[loom-bridge] {message}\n");
    if let Some(mut file) = open_bridge_log() {
        let _ = file.write_all(line.as_bytes());
    }
    let _ = io::stderr().write_all(line.as_bytes());
}

fn bundle_dir_candidates(resource_dir: Option<&Path>, exe_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(explicit) = env::var_os("LOOM_BRIDGE_BUNDLE_DIR").map(PathBuf::from) {
        candidates.push(explicit);
    }
    if let Some(resource) = resource_dir {
        candidates.push(resource.join("bridge"));
        candidates.push(resource.join("resources").join("bridge"));
    }
    if let Some(exe_dir) = exe_dir {
        candidates.push(exe_dir.join("bridge"));
        candidates.push(exe_dir.join("resources").join("bridge"));
        if let Some(parent) = exe_dir.parent() {
            candidates.push(parent.join("resources").join("bridge"));
            candidates.push(parent.join("bridge"));
        }
    }
    candidates
}

fn find_bundle_dir_from(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Option<PathBuf> {
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    bundle_dir_candidates(resource_dir, exe_dir)
        .into_iter()
        .find(|dir| dir.join("server.mjs").is_file() && dir.join(node_name).is_file())
}

fn find_bundle_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    find_bundle_dir_from(resource_dir, exe_dir.as_deref())
}

fn spawn_bridge(port: u16, resource_dir: Option<&Path>) -> io::Result<Child> {
    let mut bundled_workspace: Option<PathBuf> = None;
    let mut cmd;
    if let Some(bundle_dir) = find_bundle_dir(resource_dir) {
        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        let node = env::var_os("LOOM_NODE_BIN")
            .unwrap_or_else(|| bundle_dir.join(node_name).into_os_string());
        cmd = Command::new(node);
        cmd.current_dir(&bundle_dir);
        cmd.arg(bundle_dir.join("server.mjs"));
        let workspace = bundle_dir.join("workspace");
        if workspace.is_dir() {
            bundled_workspace = Some(workspace);
        }
        log_line(&format!("使用内置桥接资源: {}", bundle_dir.display()));
    } else {
        let root = resolve_project_root().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "未找到项目根目录或内置桥接资源（可设置 LOOM_PROJECT_ROOT）",
            )
        })?;
        let node = env::var_os("LOOM_NODE_BIN").unwrap_or_else(|| OsString::from("node"));
        cmd = Command::new(node);
        cmd.current_dir(&root)
            .args(["--import", "tsx", SERVER_ENTRY]);
    }
    cmd.env("LOOM_UI_PORT", port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if env::var_os("LOOM_UI_REPO").is_none() {
        if let Some(workspace) = bundled_workspace {
            cmd.env("LOOM_UI_REPO", workspace);
        }
    }
    if let Some(file) = open_bridge_log() {
        if let Ok(stdout) = file.try_clone() {
            cmd.stdout(Stdio::from(stdout));
        }
        if let Ok(stderr) = file.try_clone() {
            cmd.stderr(Stdio::from(stderr));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()
}

fn next_window_label(app: &tauri::AppHandle) -> String {
    for index in 1..=9999 {
        let label = format!("window-{index}");
        if app.get_webview_window(&label).is_none() {
            return label;
        }
    }
    format!("window-{}", std::process::id())
}

fn open_new_window(app: &tauri::AppHandle) {
    let label = next_window_label(app);
    match tauri::WebviewWindowBuilder::new(
        app,
        &label,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("Loom · Coding Agent")
    .inner_size(1400.0, 900.0)
    .min_inner_size(1024.0, 640.0)
    .build()
    {
        Ok(window) => {
            let _ = window.set_focus();
            log_line(&format!("二次启动：已打开新窗口 {label}"));
        }
        Err(err) => log_line(&format!("打开新窗口失败: {err}")),
    }
}

fn is_stopped(inner: &Arc<Mutex<BridgeInner>>) -> bool {
    inner.lock().map(|guard| guard.stopped).unwrap_or(true)
}

fn startup_bridge(inner: Arc<Mutex<BridgeInner>>, resource_dir: Option<PathBuf>) {
    let port = bridge_port();
    if is_bridge_ready(port) {
        log_line(&format!("复用已运行的桥接服务 {LOCALHOST}:{port}"));
        return;
    }
    if is_stopped(&inner) {
        return;
    }
    match spawn_bridge(port, resource_dir.as_deref()) {
        Ok(mut child) => {
            let pid = child.id();
            let mut guard = match inner.lock() {
                Ok(guard) => guard,
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
            };
            if guard.stopped {
                drop(guard);
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
            guard.child = Some(child);
            drop(guard);
            log_line(&format!("已启动桥接服务 pid={pid} port={port}"));
            wait_until_ready(inner, port);
        }
        Err(err) => log_line(&format!("启动失败: {err}")),
    }
}

fn wait_until_ready(inner: Arc<Mutex<BridgeInner>>, port: u16) {
    for _ in 0..120 {
        if is_bridge_ready(port) {
            log_line(&format!("桥接服务就绪 http://{LOCALHOST}:{port}"));
            return;
        }
        let guard = match inner.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        if guard.stopped {
            return;
        }
        let mut guard = guard;
        match guard.child.as_mut() {
            Some(child) => match child.try_wait() {
                Ok(Some(status)) => {
                    log_line(&format!("桥接进程提前退出: {status}"));
                    guard.child = None;
                    return;
                }
                Ok(None) => {}
                Err(err) => log_line(&format!("检查桥接进程失败: {err}")),
            },
            None => return,
        }
        drop(guard);
        thread::sleep(Duration::from_millis(250));
    }
    log_line("等待桥接服务就绪超时（请查看桥接日志）");
}

#[derive(Debug, Clone, PartialEq)]
struct UpdaterConfig {
    pubkey: String,
    endpoint: String,
}

#[derive(Debug, Clone, Serialize)]
struct UpdaterStatus {
    enabled: bool,
    reason: Option<String>,
    #[serde(rename = "currentVersion")]
    current_version: String,
    endpoint: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct UpdateCheckInfo {
    available: bool,
    #[serde(rename = "currentVersion")]
    current_version: String,
    version: Option<String>,
    notes: Option<String>,
    date: Option<String>,
}

fn updater_disabled_env() -> bool {
    matches!(
        env::var("LOOM_UPDATER_DISABLED").ok().as_deref().map(str::trim),
        Some("1" | "true" | "yes" | "on")
    )
}

fn env_or_builtin(name: &str, builtin: Option<&'static str>) -> Option<String> {
    if let Ok(value) = env::var(name) {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    builtin
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn resolve_updater_config_from(
    disabled: bool,
    pubkey: Option<String>,
    endpoint: Option<String>,
    allow_insecure_transport: bool,
) -> Result<UpdaterConfig, String> {
    if disabled {
        return Err("自动更新已通过配置禁用".to_string());
    }
    let pubkey = pubkey.map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let endpoint = endpoint
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let (pubkey, endpoint) = match (pubkey, endpoint) {
        (None, None) => {
            return Err(
                "当前构建未配置更新签名公钥与更新源（未签名构建已禁用自动更新）".to_string(),
            )
        }
        (None, Some(_)) => {
            return Err("未配置更新签名公钥（未签名构建已禁用自动更新）".to_string())
        }
        (Some(_), None) => return Err("未配置更新源地址".to_string()),
        (Some(pubkey), Some(endpoint)) => (pubkey, endpoint),
    };
    let url = url::Url::parse(&endpoint).map_err(|err| format!("更新源地址无效: {err}"))?;
    if url.scheme() != "https" && !allow_insecure_transport {
        return Err("更新源必须使用 https".to_string());
    }
    if url.host_str().is_none() {
        return Err("更新源地址缺少主机名".to_string());
    }
    Ok(UpdaterConfig { pubkey, endpoint })
}

fn resolve_updater_config() -> Result<UpdaterConfig, String> {
    resolve_updater_config_from(
        updater_disabled_env(),
        env_or_builtin("LOOM_UPDATER_PUBKEY", option_env!("LOOM_UPDATER_PUBKEY_BUILTIN")),
        env_or_builtin(
            "LOOM_UPDATER_ENDPOINT",
            option_env!("LOOM_UPDATER_ENDPOINT_BUILTIN"),
        ),
        cfg!(debug_assertions),
    )
}

fn build_updater(
    app: &tauri::AppHandle,
    config: &UpdaterConfig,
) -> Result<tauri_plugin_updater::Updater, String> {
    let endpoint =
        url::Url::parse(&config.endpoint).map_err(|err| format!("更新源地址无效: {err}"))?;
    app.updater_builder()
        .pubkey(config.pubkey.clone())
        .endpoints(vec![endpoint])
        .map_err(|err| format!("更新源配置无效: {err}"))?
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| format!("初始化更新器失败: {err}"))
}

async fn fetch_update(
    app: &tauri::AppHandle,
    config: &UpdaterConfig,
) -> Result<UpdateCheckInfo, String> {
    let updater = build_updater(app, config)?;
    let current = app.package_info().version.to_string();
    match updater
        .check()
        .await
        .map_err(|err| format!("检查更新失败: {err}"))?
    {
        Some(update) => Ok(UpdateCheckInfo {
            available: true,
            current_version: update.current_version,
            version: Some(update.version),
            notes: update.body,
            date: update.date.map(|value| value.to_string()),
        }),
        None => Ok(UpdateCheckInfo {
            available: false,
            current_version: current,
            version: None,
            notes: None,
            date: None,
        }),
    }
}

#[tauri::command]
fn updater_status(app: tauri::AppHandle) -> UpdaterStatus {
    let current_version = app.package_info().version.to_string();
    match resolve_updater_config() {
        Ok(config) => UpdaterStatus {
            enabled: true,
            reason: None,
            current_version,
            endpoint: Some(config.endpoint),
        },
        Err(reason) => UpdaterStatus {
            enabled: false,
            reason: Some(reason),
            current_version,
            endpoint: None,
        },
    }
}

#[tauri::command]
async fn check_for_update(app: tauri::AppHandle) -> Result<UpdateCheckInfo, String> {
    let config = resolve_updater_config()?;
    fetch_update(&app, &config).await
}

#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    let config = resolve_updater_config()?;
    let updater = build_updater(&app, &config)?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|err| format!("检查更新失败: {err}"))?
    else {
        return Err("当前已是最新版本".to_string());
    };
    update
        .download_and_install(|_chunk_len, _content_len| {}, || {})
        .await
        .map_err(|err| format!("下载或安装更新失败（需要有效的更新签名与安装包）: {err}"))?;
    #[cfg(not(target_os = "windows"))]
    {
        // Windows 下 NSIS 安装器会自行重启应用；其他平台由应用主动重启以运行新版本。
        app.restart();
    }
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            open_new_window(app);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            updater_status,
            check_for_update,
            install_update
        ])
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok().map(strip_verbatim_path);
            app.manage(BridgeManager::start(resource_dir));
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match resolve_updater_config() {
                    Ok(config) => {
                        log_line(&format!("自动更新已启用: {}", config.endpoint));
                        match fetch_update(&handle, &config).await {
                            Ok(info) if info.available => log_line(&format!(
                                "发现可用更新 v{}（当前 v{}）",
                                info.version.as_deref().unwrap_or("?"),
                                info.current_version
                            )),
                            Ok(_) => log_line("自动更新检查：当前已是最新版本"),
                            Err(err) => log_line(&format!("自动更新检查失败: {err}")),
                        }
                    }
                    Err(reason) => log_line(&format!("自动更新已禁用: {reason}")),
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Loom desktop shell");
    app.run(|app_handle, event| match event {
        tauri::RunEvent::Exit => {
            if let Some(bridge) = app_handle.try_state::<BridgeManager>() {
                bridge.stop();
            }
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } => {
            let remaining = app_handle.webview_windows().len();
            log_line(&format!("窗口已关闭 {label}，剩余窗口 {remaining}"));
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_project_root_walks_ancestors() {
        let base = env::temp_dir().join(format!("loom-tauri-root-test-{}", std::process::id()));
        let server_dir = base.join("apps/desktop/server");
        fs::create_dir_all(&server_dir).unwrap();
        fs::write(server_dir.join("server.ts"), "// test").unwrap();
        fs::write(base.join("package.json"), "{}").unwrap();
        let nested = base.join("apps/desktop/src-tauri/target/debug");
        fs::create_dir_all(&nested).unwrap();
        assert_eq!(find_project_root(&nested), Some(base.clone()));
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn find_bundle_dir_prefers_resource_and_exe_candidates() {
        let base = env::temp_dir().join(format!("loom-bundle-dir-test-{}", std::process::id()));
        let resource = base.join("resource");
        let exe_dir = base.join("install");
        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        let resource_bridge = resource.join("bridge");
        fs::create_dir_all(&resource_bridge).unwrap();
        fs::write(resource_bridge.join("server.mjs"), "// bundle").unwrap();
        fs::write(resource_bridge.join(node_name), "node").unwrap();
        assert_eq!(
            find_bundle_dir_from(Some(&resource), Some(&exe_dir)),
            Some(resource_bridge.clone())
        );

        let exe_bridge = exe_dir.join("resources").join("bridge");
        fs::create_dir_all(&exe_bridge).unwrap();
        fs::write(exe_bridge.join("server.mjs"), "// bundle").unwrap();
        fs::write(exe_bridge.join(node_name), "node").unwrap();
        assert_eq!(
            find_bundle_dir_from(None, Some(&exe_dir)),
            Some(exe_bridge.clone())
        );
        assert_eq!(
            find_bundle_dir_from(None, Some(&base.join("missing"))),
            None
        );
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn updater_config_disabled_reasons() {
        assert!(resolve_updater_config_from(false, None, None, true)
            .unwrap_err()
            .contains("未签名构建"));
        assert!(resolve_updater_config_from(
            false,
            None,
            Some("https://updates.example.test/latest.json".to_string()),
            true
        )
        .unwrap_err()
        .contains("签名公钥"));
        assert!(
            resolve_updater_config_from(false, Some("pk".to_string()), None, true)
                .unwrap_err()
                .contains("更新源地址")
        );
        assert!(resolve_updater_config_from(
            true,
            Some("pk".to_string()),
            Some("https://updates.example.test/latest.json".to_string()),
            true
        )
        .unwrap_err()
        .contains("禁用"));
        assert!(resolve_updater_config_from(
            false,
            Some("pk".to_string()),
            Some("http://updates.example.test/latest.json".to_string()),
            false
        )
        .unwrap_err()
        .contains("https"));
        assert!(resolve_updater_config_from(
            false,
            Some("pk".to_string()),
            Some("not-a-url".to_string()),
            true
        )
        .is_err());
    }

    #[test]
    fn updater_config_valid_and_trims_values() {
        let config = resolve_updater_config_from(
            false,
            Some("  pubkey-value  ".to_string()),
            Some(" https://updates.example.test/latest.json ".to_string()),
            false,
        )
        .unwrap();
        assert_eq!(config.pubkey, "pubkey-value");
        assert_eq!(config.endpoint, "https://updates.example.test/latest.json");

        let debug_config = resolve_updater_config_from(
            false,
            Some("pk".to_string()),
            Some("http://127.0.0.1:9099/latest.json".to_string()),
            true,
        )
        .unwrap();
        assert_eq!(debug_config.endpoint, "http://127.0.0.1:9099/latest.json");
    }
}
