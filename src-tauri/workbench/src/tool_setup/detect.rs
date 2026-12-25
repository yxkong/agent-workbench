use super::{safe_error, Result};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
#[derive(Serialize)]
pub struct Detection {
    pub installed: bool,
    pub version: String,
}
pub fn require_version(detection: &Detection, frozen: &str) -> Result<()> {
    if !detection.installed || detection.version != frozen {
        return Err(safe_error("CLIENT_VERSION_CHANGED"));
    }
    Ok(())
}
pub fn version_output(program: &PathBuf) -> Result<String> {
    let output = bounded_output(program, &["--version"], 4096)?;
    String::from_utf8_lossy(&output)
        .split_whitespace()
        .find(|word| semver::Version::parse(word).is_ok())
        .map(str::to_string)
        .ok_or_else(|| safe_error("TOOL_VERSION_UNKNOWN"))
}
// Drain concurrently: waiting for exit before draining a pipe can deadlock
// even a legitimate bundled catalog which exceeds the pipe buffer.
pub fn bounded_output(program: &PathBuf, args: &[&str], limit: usize) -> Result<Vec<u8>> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    command.env(
        "PATH",
        trusted_child_path().ok_or_else(|| safe_error("TOOL_SOURCE_UNTRUSTED"))?,
    );
    run_bounded(command, limit)
}

pub fn run_bounded(mut command: Command, limit: usize) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut child = command
        .spawn()
        .map_err(|_| safe_error("TOOL_NOT_INSTALLED"))?;
    let start = Instant::now();
    let pipe = child
        .stdout
        .take()
        .ok_or_else(|| safe_error("TOOL_DETECT_FAILED"))?;
    let (send, recv) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = pipe.take(limit as u64 + 1).read_to_end(&mut bytes);
        let _ = send.send((result.is_ok() && bytes.len() <= limit).then_some(bytes));
    });
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|_| safe_error("TOOL_DETECT_FAILED"))?
        {
            if !status.success() {
                return Err(safe_error("TOOL_DETECT_FAILED"));
            }
            return recv
                .recv_timeout(Duration::from_secs(1))
                .ok()
                .flatten()
                .ok_or_else(|| safe_error("TOOL_OUTPUT_INVALID"));
        };
        if start.elapsed() > Duration::from_secs(5) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(safe_error("TOOL_DETECT_TIMEOUT"));
        };
        std::thread::sleep(Duration::from_millis(20));
    }
}

// A GUI launch may not inherit the user's shell PATH. Use only fixed,
// ownership-checked installation directories; never import project PATH shims.
#[cfg(unix)]
pub fn trusted_child_path() -> Option<std::ffi::OsString> {
    let mut dirs: Vec<(PathBuf, PathBuf)> = [
        ("/usr/bin", "/usr/bin"),
        ("/bin", "/bin"),
        ("/usr/sbin", "/usr/sbin"),
        ("/sbin", "/sbin"),
        ("/usr/local/bin", "/usr/local"),
        ("/opt/homebrew/bin", "/opt/homebrew"),
    ]
    .into_iter()
    .map(|(dir, root)| (dir.into(), root.into()))
    .collect();
    if let Some(home) = directories::BaseDirs::new() {
        dirs.push((
            home.home_dir().join(".local/bin"),
            home.home_dir().join(".local"),
        ));
        dirs.push((
            home.home_dir().join(".cargo/bin"),
            home.home_dir().join(".cargo"),
        ));
        let nvm = home.home_dir().join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(&nvm) {
            let mut versions: Vec<_> = entries
                .filter_map(|e| e.ok())
                .take(32)
                .map(|e| e.path().join("bin"))
                .collect();
            versions.sort();
            versions.reverse();
            dirs.extend(versions.into_iter().map(|dir| (dir, nvm.clone())));
        }
    }
    let safe: Vec<_> = dirs
        .into_iter()
        .filter_map(|(dir, root)| {
            super::files::safe_path(&root).ok()?;
            let root = std::fs::canonicalize(root).ok()?;
            let dir = std::fs::canonicalize(dir).ok()?;
            if !dir.starts_with(&root) || !dir.is_dir() || super::files::safe_path(&dir).is_err() {
                return None;
            }
            let node = dir.join("node");
            if node.exists() && trusted_executable(&node, &[root]).is_err() {
                return None;
            }
            Some(dir)
        })
        .collect();
    if safe.is_empty() {
        return None;
    }
    std::env::join_paths(safe).ok()
}

pub fn trusted_executable(program: &Path, roots: &[PathBuf]) -> Result<PathBuf> {
    if !program.is_absolute() {
        return Err(safe_error("TOOL_SOURCE_UNTRUSTED"));
    }
    let installed =
        std::fs::canonicalize(program).map_err(|_| safe_error("TOOL_SOURCE_UNTRUSTED"))?;
    let root = roots
        .iter()
        .filter(|r| super::files::safe_path(r).is_ok())
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .find(|root| installed.starts_with(root))
        .ok_or_else(|| safe_error("TOOL_SOURCE_UNTRUSTED"))?;
    if std::env::current_dir()
        .ok()
        .is_some_and(|cwd| installed.starts_with(&cwd) && !root.starts_with(&cwd))
    {
        return Err(safe_error("TOOL_SOURCE_UNTRUSTED"));
    }
    super::files::safe_path(&installed)?;
    let meta = std::fs::metadata(&installed).map_err(|_| safe_error("TOOL_SOURCE_UNTRUSTED"))?;
    if !meta.is_file() {
        return Err(safe_error("TOOL_SOURCE_UNTRUSTED"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(safe_error("TOOL_SOURCE_UNTRUSTED"));
        }
    }
    Ok(installed)
}

// Reads only the installed client's bundled directory. --bundled performs no
// refresh/API calls; remote templates cannot supply these instructions.
