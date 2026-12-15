fn forward_env(name: &str, target: &str) {
    println!("cargo:rerun-if-env-changed={name}");
    if let Ok(value) = std::env::var(name) {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            println!("cargo:rustc-env={target}={trimmed}");
        }
    }
}

fn main() {
    // 把发布时的更新源配置固化进可执行文件；未设置时运行时保持禁用自动更新。
    forward_env("LOOM_UPDATER_PUBKEY", "LOOM_UPDATER_PUBKEY_BUILTIN");
    forward_env("LOOM_UPDATER_ENDPOINT", "LOOM_UPDATER_ENDPOINT_BUILTIN");
    tauri_build::build()
}
