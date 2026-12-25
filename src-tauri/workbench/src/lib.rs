pub mod models;
pub mod media_adapters;
pub mod projects;
pub mod tool_setup;
#[cfg(unix)]
pub(crate) mod task_artifacts;
#[cfg(target_os = "macos")]
pub mod task_host;
#[cfg(target_os = "macos")]
pub(crate) mod task_ipc;
pub(crate) mod task_store;

pub mod export;
pub mod workspace;

// Security.framework's interaction switch is shared across keychain clients in this process.
#[cfg(target_os = "macos")]
pub fn keychain_io() -> std::sync::MutexGuard<'static, ()> {
    static IO: std::sync::Mutex<()> = std::sync::Mutex::new(());
    IO.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}
