//! Terminal capability is scoped to an indexed session and a single approved command or a live Full grant.
use super::{drain, guard, Mode, TestCommand, TestResult, Workspaces, EXPIRED};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::process::Command;
use uuid::Uuid;

// Never deserialize a one-shot approval from the webview. The same session and
// project identity must still be live at spawn, during execution and on return.
#[derive(Clone, Copy)]
enum Permit {
    Full(Uuid),
    Once(Mode, Option<Uuid>),
}
impl Permit {
    fn valid(self, s: &super::Session) -> bool {
        match self {
            Self::Full(id) => s.mode == Mode::Full && s.grant == Some(id),
            Self::Once(mode, grant) => {
                matches!(mode, Mode::Batch | Mode::Auto)
                    && s.mode == mode
                    && mode.automatic() == grant.is_some()
                    && s.grant == grant
            }
        }
    }
}
fn root(state: &Workspaces, token: Uuid, permit: Permit) -> Result<PathBuf, String> {
    state.session(token, |s| {
        if !permit.valid(s) {
            return Err(EXPIRED.into());
        }
        Ok(s.root.clone())
    })
}

fn shell(command: &str) -> Result<Command, String> {
    if command.trim().is_empty()
        || command.len() > 16384
        || command.chars().any(|c| {
            (c.is_control() && !matches!(c, '\n' | '\t'))
                || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err("命令为空或过长".into());
    }
    #[cfg(unix)]
    let mut child = Command::new("/bin/sh");
    #[cfg(unix)]
    child.arg("-c").arg(command);
    #[cfg(windows)]
    let mut child = Command::new(
        PathBuf::from(std::env::var_os("SystemRoot").ok_or(EXPIRED)?).join("System32/cmd.exe"),
    );
    #[cfg(windows)]
    child
        .creation_flags(0x08000000)
        .args(["/d", "/s", "/c"])
        .raw_arg(format!("\"{command}\""));
    Ok(child)
}

#[tauri::command]
pub async fn project_shell(
    window: tauri::Webview,
    state: tauri::State<'_, Workspaces>,
    token: Uuid,
    grant: Option<Uuid>,
    command: String,
) -> Result<TestResult, String> {
    guard(&window)?;
    let cmd = shell(&command)?;
    let mode = state.session(token, |s| Ok(s.mode))?;
    let permit = if mode == Mode::Full {
        Permit::Full(grant.ok_or(EXPIRED)?)
    } else {
        let once = Permit::Once(mode, grant);
        let dir = root(&state, token, once)?;
        super::approve(
            &window,
            &state,
            super::View::new(
                &dir,
                "运行这条命令？",
                command,
                "以你的身份运行，可读写文件、使用本机登录和联网。输出将发给当前模型。",
                "仅允许本次",
            ),
        )
        .await?;
        once
    };
    run(&state, token, permit, cmd).await
}
pub(super) async fn run_spec(
    state: &Workspaces,
    token: Uuid,
    spec: TestCommand,
) -> Result<TestResult, String> {
    let grant = state.session(token, |s| s.grant.ok_or_else(|| EXPIRED.to_string()))?;
    let mut cmd = Command::new(spec.exe);
    cmd.args(spec.args);
    run_limited(
        state,
        token,
        Permit::Full(grant),
        cmd,
        super::TEST_OUTPUT_LIMIT,
    )
    .await
}

async fn run(
    state: &Workspaces,
    token: Uuid,
    permit: Permit,
    cmd: Command,
) -> Result<TestResult, String> {
    run_limited(state, token, permit, cmd, 8192).await
}

async fn run_limited(
    state: &Workspaces,
    token: Uuid,
    permit: Permit,
    mut cmd: Command,
    limit: usize,
) -> Result<TestResult, String> {
    cmd.env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in [
        "HOME",
        "USERPROFILE",
        "PATH",
        "LANG",
        "TMPDIR",
        "TMP",
        "TEMP",
        "SystemRoot",
        "PATHEXT",
        "APPDATA",
        "LOCALAPPDATA",
    ] {
        if let Some(v) = std::env::var_os(name) {
            cmd.env(name, v);
        }
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut paths: Vec<_> = std::env::split_paths(&path)
            .filter(|p| p.is_absolute())
            .collect();
        paths
            .extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
        if let Some(home) = std::env::var_os("HOME") {
            paths.push(PathBuf::from(home).join(".cargo/bin"))
        }
        cmd.env(
            "PATH",
            std::env::join_paths(paths).map_err(|_| "命令搜索路径无效")?,
        );
    }
    // Recheck the capability under the same lock as spawn. No caller-selected cwd.
    let mut child = state.session(token, |s| {
        if !permit.valid(s) {
            return Err(EXPIRED.into());
        }
        cmd.current_dir(&s.root)
            .spawn()
            .map_err(|_| "终端命令启动失败".to_string())
    })?;
    let pid = child.id().ok_or(EXPIRED)?;
    let stdout = child.stdout.take().ok_or(EXPIRED)?;
    let stderr = child.stderr.take().ok_or(EXPIRED)?;
    let result = tokio::select! {
        biased;
        _=async {while root(state,token,permit).is_ok(){tokio::time::sleep(Duration::from_millis(80)).await;}}=>Err("已停止命令，项目授权已失效"),
        _=tokio::time::sleep(Duration::from_secs(90))=>Err("命令超过 90 秒，已停止等待"),
        result=async {tokio::join!(child.wait(),drain(stdout,limit),drain(stderr,limit))}=>Ok(result),
    };
    // A terminal action is foreground-only. Do not leave its process group on cancel.
    #[cfg(unix)]
    {
        let _ = Command::new("/bin/kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    if result.is_err() {
        #[cfg(windows)]
        if let Some(win) = std::env::var_os("SystemRoot") {
            let _ = Command::new(PathBuf::from(win).join("System32/taskkill.exe"))
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .status()
                .await;
        }
        let _ = child.kill().await;
    }
    let (status, out, err) = result?;
    root(state, token, permit)?;
    let status = status.map_err(|_| "无法等待命令退出")?;
    Ok(TestResult {
        ok: status.success(),
        exit: status.code(),
        output: format!("{out}\n{err}"),
    })
}
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::workspace::tests::fixture;
    #[tokio::test]
    async fn approved_command_uses_indexed_root_and_cannot_survive_revocation() {
        let (_dir, s) = fixture(Mode::Batch);
        let state = Workspaces::default();
        let token = Uuid::new_v4();
        let once = Permit::Once(Mode::Batch, None);
        state.0.lock().unwrap().sessions.push_back((token, s));
        for mode in [
            Mode::Plan,
            Mode::Review,
            Mode::Suggest,
            Mode::Assist,
            Mode::Patch,
            Mode::Full,
            Mode::Auto,
        ] {
            assert!(root(&state, token, Permit::Once(mode, None)).is_err());
        }
        assert!(root(
            &state,
            token,
            Permit::Once(Mode::Batch, Some(Uuid::new_v4()))
        )
        .is_err());
        assert!(shell("echo ok\u{202e}oops").is_err());
        let expected = root(&state, token, once).unwrap();
        let result = run(&state, token, once, shell("pwd").unwrap())
            .await
            .unwrap();
        assert_eq!(result.output.trim(), expected.to_str().unwrap());
        state.revoke(&expected).unwrap();
        assert!(run(&state, token, once, shell("touch wrong").unwrap())
            .await
            .is_err());
        assert!(!expected.join("wrong").exists());
    }
    #[tokio::test]
    async fn scoped_terminal_real_execution_revoke_and_replacement() {
        let (dir, mut s) = fixture(Mode::Auto);
        let project = s.root.clone();
        let state = Workspaces::default();
        let token = Uuid::new_v4();
        let id = Uuid::new_v4();
        let grant = Permit::Full(id);
        s.grant = Some(id);
        state.0.lock().unwrap().sessions.push_back((token, s));
        assert!(
            run(&state, token, grant, shell("echo wrong > wrong").unwrap())
                .await
                .is_err()
        );
        assert!(!project.join("wrong").exists());
        state
            .session(token, |s| {
                s.mode = Mode::Full;
                Ok(())
            })
            .unwrap();
        assert!(root(&state, token, Permit::Full(Uuid::new_v4())).is_err());
        let result = run(
            &state,
            token,
            grant,
            shell("printf ok > new.txt; cat new.txt; exit 3").unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(result.exit, Some(3));
        assert_eq!(result.output.trim(), "ok");
        let (res, _) = tokio::join!(
            run(&state, token, grant, shell("sleep 1; touch wrong").unwrap()),
            async {
                tokio::time::sleep(Duration::from_millis(120)).await;
                state.set_auto(None).unwrap();
            }
        );
        assert!(res.is_err());
        tokio::time::sleep(Duration::from_millis(1050)).await;
        assert!(!project.join("wrong").exists());
        assert!(root(&state, token, grant).is_err());
        let nested = dir.path().join("nested");
        std::fs::create_dir(&nested).unwrap();
        assert!(state
            .session(token, |s| {
                s.root = nested;
                Ok(())
            })
            .is_ok());
        assert!(state.session(token, |_| Ok(())).is_err());
    }
}
