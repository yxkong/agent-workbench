//! Local executors. The CLI receives a task-scoped loopback credential.
//! The provider sees only the approved transcript, never the CLI environment or system metadata.
pub(crate) mod codex_native;

use super::{
    bridge::{self, Event},
    Executor, Query,
};
use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::{mpsc, oneshot},
    time::timeout,
};

#[derive(Serialize)]
pub struct Probe {
    id: &'static str,
    version: String,
    reason: String,
}
pub(crate) fn executable(name: &str) -> Option<PathBuf> {
    let mut paths = Vec::new();
    #[cfg(target_os = "macos")]
    if name == "codex" {
        paths.push(PathBuf::from("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"))
    }
    let file = format!("{}{}", name, std::env::consts::EXE_SUFFIX);
    if let Some(home) =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
    {
        if name == "cargo" {
            // Resolve a concrete toolchain, not a rustup dispatch symlink under a temporary HOME.
            let root = std::env::var_os("RUSTUP_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".rustup"));
            if let Ok(dirs) = std::fs::read_dir(root.join("toolchains")) {
                let mut bins: Vec<_> = dirs
                    .flatten()
                    .filter(|d| {
                        d.file_name()
                            .to_string_lossy()
                            .starts_with(&format!("stable-{}-", std::env::consts::ARCH))
                    })
                    .map(|d| d.path().join("bin").join(&file))
                    .collect();
                bins.sort();
                paths.extend(bins);
            }
        }
        for dir in [
            ".local/bin",
            ".claude/local",
            "bin",
            "AppData/Local/Programs/Codex",
        ] {
            paths.push(home.join(dir).join(&file))
        }
        if let Ok(dirs) = std::fs::read_dir(home.join(".nvm/versions/node")) {
            let mut list: Vec<_> = dirs
                .flatten()
                .map(|d| d.path().join("bin").join(&file))
                .collect();
            list.sort();
            paths.extend(list.into_iter().rev());
        }
    }
    if name == "go" {
        paths.push(Path::new("/usr/local/go/bin").join(&file));
    }
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        paths.push(Path::new(dir).join(&file))
    }
    paths
        .into_iter()
        .filter_map(|p| p.canonicalize().ok())
        .find(|p| {
            let Ok(meta) = p.metadata() else { return false };
            if !meta.is_file() {
                return false;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = meta.permissions().mode();
                if mode & 0o111 == 0 || mode & 0o022 != 0 {
                    return false;
                }
            }
            true
        })
}
pub(crate) fn isolated(path: &Path, root: &Path) -> Command {
    let mut cmd = Command::new(path);
    cmd.env_clear()
        .current_dir(root)
        .kill_on_drop(true)
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("TMPDIR", root)
        .env("TEMP", root)
        .env("TMP", root)
        .env("CODEX_HOME", root)
        .env("CLAUDE_CONFIG_DIR", root)
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env("DISABLE_AUTOUPDATER", "1")
        .env("NO_COLOR", "1")
        .env("NO_PROXY", "127.0.0.1,localhost,::1")
        .env("no_proxy", "127.0.0.1,localhost,::1")
        .env("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    if let Ok(win) = std::env::var("SystemRoot") {
        cmd.env("SystemRoot", win).creation_flags(0x08000000);
    }
    cmd
}
// npm publishes dsh with a node shebang. Keep the rest of its PATH isolated.
pub(super) fn cli_command(path: &Path, root: &Path, dsh: bool) -> Command {
    let mut cmd = isolated(path, root);
    let node_script = std::fs::canonicalize(path)
        .ok()
        .and_then(|target| target.extension().map(ToOwned::to_owned))
        .and_then(|value| value.to_str().map(str::to_owned))
        .is_some_and(|value| matches!(value.as_str(), "js" | "mjs" | "cjs"));
    if dsh {
        cmd.env("DSH_HOME", root.join(".dsh"));
    }
    if dsh || node_script {
        if let Some(node) = executable("node") {
            if let Some(bin) = node.parent() {
                if let Ok(paths) =
                    std::env::join_paths([bin, Path::new("/usr/bin"), Path::new("/bin")])
                {
                    cmd.env("PATH", paths);
                }
            }
        }
    }
    cmd
}
const DSH_VERSIONS: &[&str] = &["0.3.0-rc.1", "0.3.0-rc.2"];
async fn probe(id: &'static str) -> Probe {
    let mut p = Probe {
        id,
        version: String::new(),
        reason: "未找到受支持的本机程序".into(),
    };
    let Some(path) = executable(id) else { return p };
    p.reason = "无法验证版本，请检查安装".into();
    let Ok(root) = tempfile::tempdir() else {
        return p;
    };
    let Ok(Ok(output)) = timeout(
        Duration::from_secs(6),
        cli_command(&path, root.path(), id == "dsh")
            .arg("--version")
            .output(),
    )
    .await
    else {
        return p;
    };
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout);
        if let Some(version) = text.split_whitespace().find(|v| {
            v.chars().next().is_some_and(|c| c.is_ascii_digit()) && v.len() < 30 && v.contains('.')
        }) {
            p.version = version.to_owned();
            p.reason = if id == "dsh" && !DSH_VERSIONS.contains(&version) {
                format!("当前仅已验证 dsh {}", DSH_VERSIONS.join("、"))
            } else if id == "freehand" && version != "0.1.4" {
                "暂不支持该版本的 ACP 工具授权".into()
            } else {
                String::new()
            };
        }
    }
    p
}
#[cfg(not(test))]
#[tauri::command]
pub async fn detect_executors(window: tauri::Webview) -> Result<Vec<Probe>, String> {
    if window.label() != "workbench" {
        return Err("无效窗口".into());
    }
    let (codex, claude, dsh, freehand) = tokio::join!(
        probe("codex"),
        probe("claude"),
        probe("dsh"),
        probe("freehand")
    );
    Ok(vec![codex, claude, dsh, freehand])
}

// Adapt one complete provider text result to the CLI's expected event framing.
pub(super) fn events(executor: Executor, model: &str, text: &str) -> String {
    if executor == Executor::Freehand {
        let mut stream = String::new();
        for (delta, finish) in [
            (json!({"role":"assistant","content":text}), Value::Null),
            (json!({}), json!("stop")),
        ] {
            let row = json!({"id":"chatcmpl_workbench","object":"chat.completion.chunk","created":0,"model":model,"choices":[{"index":0,"delta":delta,"finish_reason":finish}]});
            stream += &format!("data: {row}\n\n")
        }
        return stream + "data: [DONE]\n\n";
    }
    let codex = executor == Executor::Codex;
    let mut out = String::new();
    let mut sequence = 0;
    let mut emit = |mut v: Value| {
        if codex {
            v["sequence_number"] = json!(sequence);
            sequence += 1
        }
        out += &format!("event: {}\ndata: {}\n\n", v["type"].as_str().unwrap(), v)
    };
    if codex {
        let mut response = json!({"id":"resp_workbench","object":"response","model":model,"created_at":0,"status":"in_progress","output":[]});
        emit(json!({"type":"response.created","response":response}));
        let mut item = json!({"id":"msg_workbench","type":"message","role":"assistant","content":[],"status":"in_progress"});
        emit(json!({"type":"response.output_item.added","output_index":0,"item":item}));
        emit(
            json!({"type":"response.content_part.added","item_id":"msg_workbench","output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}),
        );
        emit(
            json!({"type":"response.output_text.delta","item_id":"msg_workbench","output_index":0,"content_index":0,"delta":text}),
        );
        item["content"] = json!([{"type":"output_text","text":text,"annotations":[]}]);
        item["status"] = json!("completed");
        emit(json!({"type":"response.output_item.done","output_index":0,"item":item}));
        response["status"] = json!("completed");
        response["output"] = json!([item]);
        emit(json!({"type":"response.completed","response":response}));
    } else {
        emit(
            json!({"type":"message_start","message":{"id":"msg_workbench","type":"message","role":"assistant","model":model,"content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}),
        );
        emit(
            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
        );
        emit(
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}),
        );
        emit(json!({"type":"content_block_stop","index":0}));
        emit(
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":0}}),
        );
        emit(json!({"type":"message_stop"}));
    }
    out
}

fn gateway(executor: Executor, key: String, tx: mpsc::Sender<Event>, prompt: String) -> Router {
    let codex = executor == Executor::Codex;
    let path = if executor == Executor::Freehand {
        "/v1/chat/completions"
    } else if codex {
        "/v1/responses"
    } else {
        "/v1/messages"
    };
    Router::new().route(
        path,
        post(move |headers: HeaderMap, Json(data): Json<Value>| {
            let (key, tx, prompt) = (key.clone(), tx.clone(), prompt.clone());
            async move {
                let fail = |s: StatusCode| -> Response { s.into_response() };
                let (header, expected) = if !matches!(executor, Executor::Claude | Executor::Dsh) {
                    ("authorization", format!("Bearer {key}"))
                } else {
                    ("x-api-key", key)
                };
                if headers.get(header).and_then(|v| v.to_str().ok()) != Some(&expected) {
                    return fail(StatusCode::UNAUTHORIZED);
                }
                let items = &data[if codex { "input" } else { "messages" }];
                let last = items
                    .as_array()
                    .and_then(|a| a.iter().rev().find(|i| i["role"] == "user"));
                let valid = last.is_some_and(|m| {
                    m["content"] == prompt
                        || m["content"]
                            .as_array()
                            .is_some_and(|arr| arr.iter().any(|b| b["text"] == prompt))
                });
                let continuation = items.as_array().is_some_and(|a| {
                    a.iter().any(|v| {
                        v["type"] == "function_call_output"
                            || v["content"]
                                .as_array()
                                .is_some_and(|b| b.iter().any(|x| x["type"] == "tool_result"))
                    })
                });
                if (!valid && !continuation)
                    || data["stream"] != true
                    || headers.contains_key("origin")
                {
                    return fail(StatusCode::BAD_REQUEST);
                }
                let (respond, rx) = oneshot::channel();
                if tx.try_send(Event::Model(data, valid, respond)).is_err() {
                    return fail(StatusCode::CONFLICT);
                }
                match rx.await {
                    Ok(payload) => {
                        ([("content-type", "text/event-stream")], payload).into_response()
                    }
                    Err(_) => fail(StatusCode::BAD_GATEWAY),
                }
            }
        }),
    )
}
#[cfg(unix)]
async fn launch_codex_native(
    query: Query,
    exe: &Path,
) -> Result<(String, codex_native::CheckedCompletion), String> {
    let previous = query
        .native
        .as_ref()
        .and_then(|lease| lease.previous.clone());
    let fork_from = query
        .native
        .as_ref()
        .and_then(|lease| lease.fork_from.clone());
    let ephemeral = query.native.as_ref().is_some_and(|lease| lease.ephemeral);
    let host_home = query.native.as_ref().and_then(|lease| lease.home.clone());
    let fallback = host_home
        .is_none()
        .then(|| tempfile::tempdir().map_err(|_| "无法建立 Codex 原生隔离目录"))
        .transpose()?;
    let dir = host_home
        .as_deref()
        .or_else(|| fallback.as_ref().map(tempfile::TempDir::path))
        .ok_or("Codex 原生会话目录缺失")?;
    codex_native::verify_installed_version(exe, dir).await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "无法启动 Codex 本机模型通道")?;
    let addr = listener
        .local_addr()
        .map_err(|_| "无法读取 Codex 模型端口")?;
    let token = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel(1);
    let mut config = format!(
        r#"model = {}
model_provider = "workbench"
approval_policy = "never"
sandbox_mode = "read-only"
[features]
shell_tool = false
[model_providers.workbench]
name = "workbench"
base_url = "http://{addr}/v1"
wire_api = "responses"
env_key = "WORKBENCH_MODEL_TOKEN"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
"#,
        serde_json::to_string(&query.model).map_err(|_| "无效模型 ID")?
    );
    config.push_str(&codex_native::disabled_bundled_config(dir)?);
    std::fs::write(dir.join("config.toml"), config).map_err(|_| "无法初始化 Codex 原生配置")?;
    let mut command = cli_command(exe, dir, false);
    command.env("WORKBENCH_MODEL_TOKEN", &token);
    let mut router = gateway(
        Executor::Codex,
        token.clone(),
        tx.clone(),
        query.prompt.clone(),
    );
    if query.tool_enabled() {
        let secret = uuid::Uuid::new_v4().simple().to_string();
        bridge::setup(
            &mut command,
            dir,
            Executor::Codex,
            &addr.to_string(),
            &secret,
            query.evidence(),
        )?;
        router = router.merge(bridge::mcp(&secret, query.project_mode, tx.clone()));
    }
    use std::future::IntoFuture;
    let mut server = tokio::spawn(axum::serve(listener, router).into_future());
    let started = async {
        let mut session = codex_native::Session::start(command).await?;
        session.verify_skill_scope(dir).await?;
        let thread = if let Some(fork_from) = fork_from.as_ref() {
            session.fork_confirmed(fork_from).await?
        } else if let Some(previous) = previous.as_ref() {
            session.resume_confirmed(previous).await?
        } else {
            session.create(ephemeral).await?
        };
        let binding = session.begin(&thread, &query.prompt).await?;
        Ok::<_, String>((session, thread, binding))
    };
    let (mut session, _thread, binding) = match started.await {
        Ok(value) => value,
        Err(error) => {
            server.abort();
            return Err(error);
        }
    };
    let result = {
        let provider = bridge::serve(query, rx);
        let terminal = session.terminal(&binding);
        tokio::pin!(provider, terminal);
        tokio::select! {
            biased;
            _ = &mut server => Err("Codex 本机模型通道中断".to_string()),
            reply = &mut provider => match reply {
                Ok(reply) => Ok((reply, terminal.await?)),
                Err(error) => Err(error),
            },
            terminal = &mut terminal => match terminal {
                Ok(terminal) => Ok((provider.await?, terminal)),
                Err(error) => Err(error),
            },
        }
    };
    let (reply, terminal) = match result {
        Ok(pair) => pair,
        Err(error) => {
            if let Err(close) = session.close().await {
                server.abort();
                return Err(format!("{error}；{close}"));
            }
            server.abort();
            return Err(error);
        }
    };
    let checked = session.close_checked(&binding, &reply, terminal).await;
    server.abort();
    let checked = checked?;
    let body = checked.body().to_string();
    Ok((body, checked))
}

async fn launch(query: Query, exe: &Path) -> Result<String, String> {
    let dir = tempfile::tempdir().map_err(|_| "无法建立隔离目录")?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "无法启动本机模型通道")?;
    let addr = listener.local_addr().map_err(|_| "无法读取本机端口")?;
    let token = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel(1);
    let executor = query.executor;
    // The host owns the project. A CLI may reason about a proposal, never bypass batch review or test approval.
    let readonly = query.evidence() || query.project_mode.is_some_and(|mode| !mode.editable());
    let codex = executor == Executor::Codex;
    let native = query.tool_enabled();
    let mut router = gateway(executor, token.clone(), tx.clone(), query.prompt.clone());
    let secret = uuid::Uuid::new_v4().simple().to_string();
    if native {
        router = router.merge(bridge::mcp(&secret, query.project_mode, tx));
    }
    let mut cmd = cli_command(exe, dir.path(), executor == Executor::Dsh);
    if executor == Executor::Freehand {
        std::fs::write(
            dir.path().join("config.json"),
            super::acp::config(&addr.to_string(), &query.model),
        )
        .map_err(|_| "无法初始化独立配置")?;
        cmd.env("WORKBENCH_MODEL_TOKEN", token)
            .env("FREEHAND_HOME", dir.path())
            .arg("acp");
    } else if executor == Executor::Dsh {
        cmd.env("DEEPSEEK_BASE_URL", format!("http://{addr}/v1"))
            .env("DEEPSEEK_API_KEY", token);
        if native {
            bridge::setup(
                &mut cmd,
                dir.path(),
                executor,
                &addr.to_string(),
                &secret,
                query.evidence(),
            )?;
        }
        cmd.args([
            "--profile",
            "headless",
            "--permission-mode",
            "read-only",
            "--approval-policy",
            "never",
            "-",
        ]);
    } else if codex {
        let config = format!(
            r#"model_provider = "workbench"
approval_policy = "never"
[model_providers.workbench]
name = "workbench"
base_url = "http://{addr}/v1"
wire_api = "responses"
env_key = "WORKBENCH_MODEL_TOKEN"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
"#
        );
        std::fs::write(dir.path().join("config.toml"), config).map_err(|_| "无法初始化独立配置")?;
        cmd.env("WORKBENCH_MODEL_TOKEN", token).args([
            "exec",
            "--ephemeral",
            "--sandbox",
            "read-only",
            "--skip-git-repo-check",
            "--color",
            "never",
            "-c",
            "features.shell_tool=false",
            "-m",
            &query.model,
            "-",
        ]);
    } else {
        cmd.env("ANTHROPIC_BASE_URL", format!("http://{addr}"))
            .env("ANTHROPIC_API_KEY", token)
            .args([
                "-p",
                "--bare",
                "--permission-mode",
                if readonly && !native {
                    "plan"
                } else {
                    "dontAsk"
                },
                "--tools",
                "",
                "--strict-mcp-config",
                "--no-session-persistence",
                "--disable-slash-commands",
                "--model",
                &query.model,
                "--output-format",
                "json",
                "--max-turns",
                &if native {
                    (super::tools::MAX_CALLS + 1).to_string()
                } else {
                    "1".into()
                },
            ]);
    }
    if native && executor != Executor::Dsh {
        bridge::setup(
            &mut cmd,
            dir.path(),
            executor,
            &addr.to_string(),
            &secret,
            query.evidence(),
        )?;
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|_| "无法启动执行器")?;
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap().take(3 * 1024 * 1024);
    let prompt = query.prompt.clone();
    let cwd = dir.path().to_owned();
    let cli = async move {
        if executor == Executor::Freehand {
            let result = super::acp::chat(input, output, &cwd, &prompt).await;
            let _ = child.kill().await;
            return result;
        }
        input
            .write_all(prompt.as_bytes())
            .await
            .map_err(|_| "执行器未接受输入")?;
        drop(input);
        let mut buf = String::new();
        output
            .read_to_string(&mut buf)
            .await
            .map_err(|_| "未读到执行结果")?;
        if buf.len() >= 3 * 1024 * 1024 {
            return Err("执行器输出超出上限".to_string());
        }
        let exit = child.wait().await.map_err(|_| "无法读取执行器状态")?;
        if !exit.success() {
            return Err(format!(
                "执行器异常退出（{}），请检查版本和协议",
                exit.code().unwrap_or_default()
            ));
        }
        if codex || executor == Executor::Dsh {
            return Ok(buf.trim().to_string());
        }
        let v: Value = serde_json::from_str(&buf).map_err(|_| "Claude Code 输出格式异常")?;
        if v["is_error"] != false {
            return Err("Claude Code 未成功完成".into());
        }
        Ok(v["result"].as_str().unwrap_or("").trim().to_string())
    };
    let provider = bridge::serve(query, rx);
    use std::future::IntoFuture;
    let server = axum::serve(listener, router).into_future();
    tokio::pin!(cli, server);
    let expected = tokio::select! {
        biased;
        _ = &mut server => return Err("本机通道中断".into()),
        result = provider => result?,
        early = &mut cli => {
            early?;
            return Err("执行器未调用指定服务".into());
        }
    };
    let text = tokio::select! {
        _ = &mut server => return Err("本机通道中断".into()),
        result = &mut cli => result?,
    };
    if text.is_empty() || text != expected {
        return Err("执行器回执与服务结果不一致".into());
    }
    Ok(text)
}
#[cfg(unix)]
fn should_use_native_codex(id: &str, probe: Result<bool, String>) -> bool {
    id == "codex" && probe.unwrap_or(false)
}

pub(super) async fn run(
    query: Query,
) -> Result<(String, Option<codex_native::CheckedCompletion>), String> {
    // The local CLI wire format never selects or constrains the managed upstream protocol.
    let id = match query.executor {
        Executor::Codex => "codex",
        Executor::Claude => "claude",
        Executor::Dsh => "dsh",
        Executor::Freehand => "freehand",
        _ => return Err("无效的本机执行器".into()),
    };
    if query.model.starts_with('-')
        || query.model.len() > 128
        || query
            .model
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("无效模型 ID".into());
    }
    let exe = executable(id).ok_or("未找到执行器，请刷新检查安装")?;
    #[cfg(unix)]
    let native_codex = should_use_native_codex(id, codex_native::version_supported(&exe).await);
    #[cfg(unix)]
    if query.native.is_some() && !native_codex {
        return Err("Codex 版本未通过原生准入；本轮未发送，也不会静默切换兼容执行器".into());
    }
    #[cfg(unix)]
    if native_codex {
        let limit = if query.tool_enabled() { 1200 } else { 110 };
        let (text, checked) = timeout(Duration::from_secs(limit), launch_codex_native(query, &exe))
            .await
            .map_err(|_| "Codex 原生执行超时，请核对原任务")??;
        return Ok((text, Some(checked)));
    }
    if id == "dsh" && !probe("dsh").await.reason.is_empty() {
        return Err(format!(
            "需要 dsh {} 和兼容的 Node.js",
            DSH_VERSIONS.join(" 或 ")
        ));
    }
    if id == "freehand" && !probe("freehand").await.reason.is_empty() {
        return Err("需要 FreeHand 0.1.4".into());
    }
    let text = timeout(
        Duration::from_secs(if query.tool_enabled() { 1200 } else { 110 }),
        launch(query, &exe),
    )
    .await
    .map_err(|_| "执行器超时，请核对请求记录")??;
    Ok((text, None))
}

#[cfg(test)]
mod tests {
    use super::super::Protocol;
    use super::*;
    #[tokio::test]
    async fn refuses_unmanaged_adapter() {
        let q = super::super::tests::example(Protocol::Chat);
        assert!(run(q).await.is_err());
    }

    #[tokio::test]
    #[ignore = "requires installed Codex and Claude Code; loopback only"]
    async fn local_cli() {
        for (executor, id) in [(Executor::Codex, "codex"), (Executor::Claude, "claude")] {
            let info = probe(id).await;
            assert!(info.reason.is_empty());
            verify_routes(executor, id, &info.version).await
        }
    }
    #[tokio::test]
    async fn managed_direct_and_pi() {
        verify_routes(Executor::Pi, "pi", "embedded").await;
        verify_routes(Executor::Direct, "direct", "native").await;
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn freehand_acp_peer() {
        verify_routes(Executor::Freehand, "acp", "fixture").await;
    }
    #[tokio::test]
    #[ignore = "requires local dsh in WORKBENCH_TEST_DSH"]
    async fn local_dsh() {
        let path = PathBuf::from(std::env::var_os("WORKBENCH_TEST_DSH").unwrap());
        let dir = tempfile::tempdir().unwrap();
        let ver = cli_command(&path, dir.path(), true)
            .arg("--version")
            .output()
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&ver.stdout);
        let version = text.trim();
        assert!(
            DSH_VERSIONS.contains(&version),
            "unsupported dsh: {version}"
        );
        verify_routes(Executor::Dsh, "dsh", version).await;
    }
    #[cfg(unix)]
    #[test]
    fn native_codex_requires_exact_probe() {
        assert!(should_use_native_codex("codex", Ok(true)));
        assert!(!should_use_native_codex("codex", Ok(false)));
        assert!(!should_use_native_codex(
            "codex",
            Err("probe failed".into())
        ));
        assert!(!should_use_native_codex("claude", Ok(true)));
    }
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires the actual pinned Codex app-server and localhost-only OS sandbox"]
    async fn actual_codex_native_tool_loop_round_trips_host_mcp() {
        use super::super::{
            stream::Delta,
            tools::{resolve, Tools},
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let exe = PathBuf::from(std::env::var_os("WORKBENCH_TEST_APP_SERVER").unwrap());
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        let text = "原生项目工具链已闭环";
        let route = Router::new().route(
            "/v1/responses",
            post(move |Json(body): Json<Value>| {
                let count = seen.fetch_add(1, Ordering::SeqCst);
                async move {
                    assert_eq!(body["model"], "sample-native-model");
                    assert_eq!(body["stream"], true);
                    let events = if count == 0 {
                        assert!(body.to_string().contains("WB75_NATIVE_TOOL_LOOP"));
                        assert!(body["tools"].to_string().contains("workbench_project"));
                        let args = json!({"action":"lookup","search":"nativeValue"}).to_string();
                        let item = json!({
                            "type":"function_call","id":"fc_native_tool","call_id":"call_native_tool",
                            "name":"workbench_project","arguments":"","status":"in_progress"
                        });
                        let mut done = item.clone();
                        done["arguments"] = json!(args);
                        done["status"] = json!("completed");
                        let response = json!({
                            "id":"resp_native_tool","object":"response","created_at":1,
                            "model":"sample-native-model","status":"in_progress","output":[]
                        });
                        let mut response_done = response.clone();
                        response_done["status"] = json!("completed");
                        response_done["output"] = json!([done]);
                        vec![
                            json!({"type":"response.created","sequence_number":0,"response":response}),
                            json!({"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":item}),
                            json!({"type":"response.function_call_arguments.delta","sequence_number":2,"item_id":"fc_native_tool","output_index":0,"delta":args}),
                            json!({"type":"response.function_call_arguments.done","sequence_number":3,"item_id":"fc_native_tool","output_index":0,"arguments":args}),
                            json!({"type":"response.output_item.done","sequence_number":4,"output_index":0,"item":done}),
                            json!({"type":"response.completed","sequence_number":5,"response":response_done}),
                        ]
                    } else {
                        assert!(body.to_string().contains("export const nativeValue = 7"));
                        let block = json!({"type":"output_text","text":text,"annotations":[]});
                        let item = json!({"type":"message","id":"msg_native_tool","role":"assistant","status":"completed","content":[block]});
                        let response = json!({"id":"resp_native_tool_done","object":"response","created_at":1,"model":"sample-native-model","status":"completed","output":[item],"usage":{"input_tokens":10,"output_tokens":7,"total_tokens":17}});
                        vec![
                            json!({"type":"response.created","sequence_number":0,"response":{"id":"resp_native_tool_done","object":"response","created_at":1,"model":"sample-native-model","status":"in_progress","output":[]}}),
                            json!({"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_native_tool","output_index":0,"content_index":0,"delta":text}),
                            json!({"type":"response.completed","sequence_number":2,"response":response}),
                        ]
                    };
                    (
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        events
                            .into_iter()
                            .map(|event| format!("data: {event}\n\n"))
                            .collect::<String>(),
                    )
                }
            }),
        );
        let tools = Arc::new(AtomicUsize::new(0));
        let used = tools.clone();
        tokio::select! {
            _ = axum::serve(upstream, route) => panic!("upstream fixture closed"),
            result = tokio::time::timeout(Duration::from_secs(45), async {
                let mut query = super::super::tests::example(Protocol::Responses);
                query.executor = Executor::Codex;
                query.model = "sample-native-model".into();
                query.prompt = "WB75_NATIVE_TOOL_LOOP".into();
                query.base_url = format!("http://{upstream_addr}/v1");
                query.project_mode = Some(crate::workspace::Mode::Batch);
                query.tools = Some(Tools {
                    evidence: false,
                    trace: vec![],
                    check: Box::new(|| Ok(())),
                });
                query.sink = Some(Box::new(move |delta| {
                    if let Delta::Tool { ticket, call } = delta {
                        assert_eq!(call.args, json!({"action":"lookup","search":"nativeValue"}));
                        assert_eq!(used.fetch_add(1, Ordering::SeqCst), 0);
                        resolve(ticket, "export const nativeValue = 7".into())?;
                    }
                    Ok(())
                }));
                launch_codex_native(query, &exe).await
            }) => {
                let (body, checked) = result.unwrap().unwrap();
                assert_eq!(body, text);
                assert_eq!(checked.body(), text);
            },
        }
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert_eq!(tools.load(Ordering::SeqCst), 1);
    }
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires the actual pinned Codex app-server and localhost-only OS sandbox"]
    async fn actual_codex_native_production_path_round_trips_one_model_request() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let exe = PathBuf::from(std::env::var_os("WORKBENCH_TEST_APP_SERVER").unwrap());
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        let text = "本机原生生产路径已闭环";
        let route = Router::new().route(
            "/v1/responses",
            post(move |Json(body): Json<Value>| {
                let seen = seen.clone();
                async move {
                    seen.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(body["model"], "sample-native-model");
                    assert_eq!(body["stream"], true);
                    assert!(body.to_string().contains("WB75_PRODUCTION_NATIVE"));
                    let block = json!({"type":"output_text","text":text,"annotations":[]});
                    let item = json!({"type":"message","id":"msg_native","role":"assistant","status":"completed","content":[block]});
                    let response = json!({"id":"resp_native","object":"response","created_at":1,"model":"sample-native-model","status":"completed","output":[item],"usage":{"input_tokens":10,"output_tokens":7,"total_tokens":17}});
                    let events = [
                        json!({"type":"response.created","sequence_number":0,"response":{"id":"resp_native","object":"response","created_at":1,"model":"sample-native-model","status":"in_progress","output":[]}}),
                        json!({"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_native","output_index":0,"content_index":0,"delta":text}),
                        json!({"type":"response.completed","sequence_number":2,"response":response}),
                    ];
                    (
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        events.into_iter().map(|event| format!("data: {event}\n\n")).collect::<String>(),
                    )
                }
            }),
        );
        tokio::select! {
            _ = axum::serve(upstream, route) => panic!("upstream fixture closed"),
            result = tokio::time::timeout(Duration::from_secs(40), async {
                let mut query = super::super::tests::example(Protocol::Responses);
                query.executor = Executor::Codex;
                query.model = "sample-native-model".into();
                query.prompt = "WB75_PRODUCTION_NATIVE".into();
                query.base_url = format!("http://{upstream_addr}/v1");
                query.sink = Some(Box::new(|_| Ok(())));
                launch_codex_native(query, &exe).await
            }) => {
                let (body, checked) = result.unwrap().unwrap();
                assert_eq!(body, text);
                assert_eq!(checked.body(), text);
            },
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires the actual pinned Codex app-server and localhost-only OS sandbox"]
    async fn actual_codex_native_resumes_same_thread_after_process_restart() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let exe = PathBuf::from(std::env::var_os("WORKBENCH_TEST_APP_SERVER").unwrap());
        let home = tempfile::tempdir().unwrap();
        let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        let route = Router::new().route(
            "/v1/responses",
            post(move |Json(body): Json<Value>| {
                let count = seen.fetch_add(1, Ordering::SeqCst);
                async move {
                    let text = match count {
                        0 => "第一轮已由原生线程确认",
                        1 => "第二轮沿同一原生线程确认",
                        _ => "第三轮从已确认点另起分支",
                    };
                    assert!(body.to_string().contains(match count {
                        0 => "WB75_RESUME_ONE",
                        1 => "WB75_RESUME_TWO",
                        _ => "WB75_FORK_THREE",
                    }));
                    let block = json!({"type":"output_text","text":text,"annotations":[]});
                    let item = json!({"type":"message","id":format!("msg_native_{count}"),"role":"assistant","status":"completed","content":[block]});
                    let response = json!({"id":format!("resp_native_{count}"),"object":"response","created_at":1,"model":"sample-native-model","status":"completed","output":[item],"usage":{"input_tokens":10,"output_tokens":7,"total_tokens":17}});
                    let events = [
                        json!({"type":"response.created","sequence_number":0,"response":{"id":format!("resp_native_{count}"),"object":"response","created_at":1,"model":"sample-native-model","status":"in_progress","output":[]}}),
                        json!({"type":"response.output_text.delta","sequence_number":1,"item_id":format!("msg_native_{count}"),"output_index":0,"content_index":0,"delta":text}),
                        json!({"type":"response.completed","sequence_number":2,"response":response}),
                    ];
                    (
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        events.into_iter().map(|event| format!("data: {event}

")).collect::<String>(),
                    )
                }
            }),
        );
        let run = async {
            let mut first_query = super::super::tests::example(Protocol::Responses);
            first_query.executor = Executor::Codex;
            first_query.model = "sample-native-model".into();
            first_query.prompt = "WB75_RESUME_ONE".into();
            first_query.base_url = format!("http://{upstream_addr}/v1");
            first_query.sink = Some(Box::new(|_| Ok(())));
            first_query.native = Some(codex_native::ChatLease {
                conversation: uuid::Uuid::new_v4().to_string(),
                request: uuid::Uuid::new_v4().to_string(),
                ephemeral: false,
                home: Some(home.path().to_path_buf()),
                previous: None,
                fork_from: None,
            });
            let first = launch_codex_native(first_query, &exe).await?;
            assert_eq!(first.0, "第一轮已由原生线程确认");
            let mut second_query = super::super::tests::example(Protocol::Responses);
            second_query.executor = Executor::Codex;
            second_query.model = "sample-native-model".into();
            second_query.prompt = "WB75_RESUME_TWO".into();
            second_query.base_url = format!("http://{upstream_addr}/v1");
            second_query.sink = Some(Box::new(|_| Ok(())));
            second_query.native = Some(codex_native::ChatLease {
                conversation: uuid::Uuid::new_v4().to_string(),
                request: uuid::Uuid::new_v4().to_string(),
                ephemeral: false,
                home: Some(home.path().to_path_buf()),
                previous: Some(first.1.ids().clone()),
                fork_from: None,
            });
            let second = launch_codex_native(second_query, &exe).await?;
            assert_eq!(second.0, "第二轮沿同一原生线程确认");
            assert_eq!(second.1.ids().thread, first.1.ids().thread);
            assert_ne!(second.1.ids().turn, first.1.ids().turn);
            let mut branch_query = super::super::tests::example(Protocol::Responses);
            branch_query.executor = Executor::Codex;
            branch_query.model = "sample-native-model".into();
            branch_query.prompt = "WB75_FORK_THREE".into();
            branch_query.base_url = format!("http://{upstream_addr}/v1");
            branch_query.sink = Some(Box::new(|_| Ok(())));
            branch_query.native = Some(codex_native::ChatLease {
                conversation: uuid::Uuid::new_v4().to_string(),
                request: uuid::Uuid::new_v4().to_string(),
                ephemeral: false,
                home: Some(home.path().to_path_buf()),
                previous: None,
                fork_from: Some(second.1.ids().clone()),
            });
            let branch = launch_codex_native(branch_query, &exe).await?;
            Ok::<_, String>((first, second, branch))
        };
        let (_first, second, branch) = tokio::select! {
            _ = axum::serve(upstream, route) => panic!("upstream fixture closed"),
            result = tokio::time::timeout(Duration::from_secs(90), run) => result.unwrap().unwrap(),
        };
        assert_eq!(branch.0, "第三轮从已确认点另起分支");
        assert_ne!(branch.1.ids().thread, second.1.ids().thread);
        assert_ne!(branch.1.ids().turn, second.1.ids().turn);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }
    #[tokio::test]
    #[ignore = "requires local Codex; synthetic loopback only"]
    async fn evidence_loop() {
        use super::super::{
            stream::Delta,
            tools::{resolve, Tools},
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let mut q = super::super::tests::example(Protocol::Chat);
        q.executor = Executor::Codex;
        q.tools = Some(Tools {
            evidence: true,
            trace: vec![],
            check: Box::new(|| Ok(())),
        });
        q.sink = Some(Box::new(|d| {
            if let Delta::Tool { ticket, call } = d {
                assert_eq!(call.args, json!({"action":"inspect","index":11}));
                resolve(ticket, "checked_11".into())?;
            }
            Ok(())
        }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        q.base_url = format!("http://{}/v1", l.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let hits = calls.clone();
        let router=Router::new().route("/v1/chat/completions",post(move|Json(data):Json<Value>|{
            let count=hits.fetch_add(1,Ordering::SeqCst);
            async move {
                let tool=&data["tools"][0]["function"];
                assert_eq!(tool["name"],"workbench_evidence");
                assert!(!tool.to_string().contains("shell"));
                let msg=if count==0{
                    json!({"message":{"tool_calls":[{"id":"c1","type":"function","function":{"name":"workbench_evidence","arguments":r#"{"action":"inspect","index":11}"#}}]},"finish_reason":"tool_calls"})
                }else{
                    assert_eq!(data["messages"].as_array().unwrap().last().unwrap()["content"],"checked_11");
                    json!({"message":{"content":"42981"},"finish_reason":"stop"})
                };
                Json(json!({"choices":[msg]}))
            }
        }));
        tokio::select! {
            _=axum::serve(l,router)=>panic!(),
            result=timeout(Duration::from_secs(40),dispatch(q))=>assert_eq!(result.unwrap().unwrap(),"42981")
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
    #[tokio::test]
    #[ignore = "requires local CLI tools; synthetic loopback only"]
    async fn project_loop() {
        use super::super::{
            stream::Delta,
            tools::{resolve, Tools},
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        for (executor, id) in [
            (Executor::Codex, "codex"),
            (Executor::Claude, "claude"),
            (Executor::Dsh, "dsh"),
        ] {
            let mut q = super::super::tests::example(Protocol::Chat);
            q.executor = executor;
            q.project_mode = Some(crate::workspace::Mode::Batch);
            q.tools = Some(Tools {
                evidence: false,
                trace: vec![],
                check: Box::new(|| Ok(())),
            });
            let count = Arc::new(AtomicUsize::new(0));
            let hits = count.clone();
            q.sink = Some(Box::new(move |d| {
                if let Delta::Tool { ticket, call } = d {
                    eprintln!("{id} MCP {}", call.args["action"]);
                    resolve(ticket, "receipt_4567".into())?;
                }
                Ok(())
            }));
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            q.base_url = format!("http://{}/v1", l.local_addr().unwrap());
            let router=Router::new().route("/v1/chat/completions",post(move|Json(data):Json<Value>|{
 let n=hits.fetch_add(1,Ordering::SeqCst);
 async move{
 eprintln!("{id} upstream round {}",n+1);
 assert_eq!(data["model"],"sample-model");
 assert_eq!(data["tools"][0]["function"]["name"],"workbench_project");
 if n>0{assert_eq!(data["messages"].as_array().unwrap().last().unwrap()["content"],"receipt_4567")}
 let value=if n<9{
 assert!(data["tools"][0]["function"]["parameters"]["properties"]["action"]["enum"].as_array().unwrap().contains(&json!("shell")));
 let args=match n {
 0=>json!({"action":"lookup","search":"foo"}),
 1=>json!({"action":"edit","changes":[{"path":"a.ts","find":"foo","replace":"bar"}]}),
 2=>json!({"action":"test","test":0}),
 _=>json!({"action":"shell","command":format!("git log -{n} --oneline")})};
 json!({"choices":[{"message":{"tool_calls":[{"id":format!("call_{n}"),"type":"function","function":{"name":"workbench_project","arguments":args.to_string()}}]},"finish_reason":"tool_calls"}]})
 }else{json!({"choices":[{"message":{"content":"42981"},"finish_reason":"stop"}]})};
 Json(value)
 }}));
            tokio::select! {
            _=axum::serve(l,router)=>panic!(),
            result=timeout(Duration::from_secs(38),dispatch(q))=>assert_eq!(result.unwrap().unwrap(),"42981")
            }
            assert_eq!(count.load(Ordering::SeqCst), 10);
        }
    }
    #[tokio::test]
    #[ignore = "requires explicit authorization for two billed requests per run"]
    async fn live_project_lookup() {
        use super::super::{
            stream::Delta,
            tools::{resolve, Tools},
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let mut q = super::super::tests::example(
            match std::env::var("WORKBENCH_TEST_PROTOCOL").unwrap().as_str() {
                "responses" => Protocol::Responses,
                "chat" => Protocol::Chat,
                "messages" => Protocol::Messages,
                _ => panic!("invalid protocol"),
            },
        );
        q.executor = match std::env::var("WORKBENCH_TEST_ENGINE").unwrap().as_str() {
            "codex" => Executor::Codex,
            "claude" => Executor::Claude,
            "dsh" => Executor::Dsh,
            _ => panic!("unknown engine"),
        };
        q.project_mode = Some(crate::workspace::Mode::Review);
        q.base_url = std::env::var("WORKBENCH_TEST_URL").unwrap();
        q.model = std::env::var("WORKBENCH_TEST_MODEL").unwrap();
        q.api_key = std::env::var("WORKBENCH_TEST_API_KEY").unwrap();
        q.prompt="请调用一次 workbench_project 工具，action 为 lookup，search 为 sampleValue，查找它的定义。然后仅回复其五位数字，不猜测。".into();
        q.instructions="Read-only synthetic fixture. Call lookup exactly once. After the receipt, answer with the number only.".into();
        let count = Arc::new(AtomicUsize::new(0));
        let hits = count.clone();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.ts");
        let n = 10000 + (uuid::Uuid::new_v4().as_u128() % 90000);
        std::fs::write(&path, format!("export const sampleValue = {n}")).unwrap();
        q.tools = Some(Tools {
            evidence: false,
            trace: vec![],
            check: Box::new(move || {
                if hits.load(Ordering::SeqCst) >= 2 {
                    return Err("test request limit".into());
                }
                Ok(())
            }),
        });
        let tools = Arc::new(AtomicUsize::new(0));
        let used = tools.clone();
        let billed = count.clone();
        q.sink = Some(Box::new(move |d| {
            match d {
                Delta::Usage(u) => {
                    billed.fetch_add(1, Ordering::SeqCst);
                    let mut value = serde_json::to_value(u).unwrap();
                    value["requestId"] = json!(value["requestId"].is_string());
                    eprintln!("usage {value}")
                }
                Delta::Tool { ticket, call } => {
                    if call.args["action"] != "lookup"
                        || call.args["search"] != "sampleValue"
                        || used.fetch_add(1, Ordering::SeqCst) > 0
                    {
                        return Err("unexpected call".into());
                    }
                    eprintln!("native MCP lookup: synthetic sample.ts");
                    resolve(ticket, std::fs::read_to_string(&path).unwrap())?
                }
                _ => (),
            }
            Ok(())
        }));
        eprintln!(
            "{} / {} / {}",
            std::env::var("WORKBENCH_TEST_ENGINE").unwrap(),
            q.model,
            std::env::var("WORKBENCH_TEST_PROTOCOL").unwrap()
        );
        let text = dispatch(q).await.unwrap();
        assert_eq!(tools.load(Ordering::SeqCst), 1);
        assert_eq!(count.load(Ordering::SeqCst), 2);
        assert!(text.contains(&n.to_string()));
        eprintln!("Verified value from fixture after two calls");
    }
    async fn dispatch(q: Query) -> Result<String, String> {
        if q.executor == Executor::Dsh {
            let path = PathBuf::from(std::env::var_os("WORKBENCH_TEST_DSH").unwrap());
            return launch(super::super::apply_mode(q), &path).await;
        }
        #[cfg(unix)]
        if q.executor == Executor::Freehand {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("acp-fixture");
            std::fs::write(&path, include_bytes!("../../tests/fixtures/acp.py")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            return launch(super::super::apply_mode(q), &path).await;
        }
        super::super::execute(q).await
    }
    async fn verify_routes(executor: Executor, id: &str, version: &str) {
        for (protocol, path, body) in [
            (
                Protocol::Responses,
                "/v1/responses",
                json!({"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"42981"}]}]}),
            ),
            (
                Protocol::Messages,
                "/v1/messages",
                json!({"stop_reason":"end_turn","content":[{"type":"text","text":"42981"}]}),
            ),
            (
                Protocol::Chat,
                "/v1/chat/completions",
                json!({"choices":[{"finish_reason":"stop","message":{"content":"42981"}}]}),
            ),
        ] {
            let mut q = super::super::tests::example(protocol);
            q.executor = executor;
            let (tx, rx) = std::sync::mpsc::channel();
            q.sink = Some(Box::new(move |d| tx.send(d).map_err(|_| "lost".into())));
            let mode = match protocol {
                Protocol::Responses => crate::workspace::Mode::Plan,
                Protocol::Messages => crate::workspace::Mode::Batch,
                Protocol::Chat => crate::workspace::Mode::Auto,
            };
            q.project_mode = Some(mode);
            q.history = vec![
                super::super::Entry {
                    role: "user".into(),
                    content: "修改进度".into(),
                },
                super::super::Entry {
                    role: "assistant".into(),
                    content: "[工作台回执 · 已写入 · 2 个文件 · 测试命令失败]".into(),
                },
            ];
            q.effort = super::super::Effort::High;
            q.model = "managed-model-alpha".into();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            q.base_url = format!("http://{}/v1", listener.local_addr().unwrap());
            let router = Router::new().route(
                path,
                post(move |h: HeaderMap, Json(data): Json<Value>| async move {
                    assert_eq!(data["model"], "managed-model-alpha");
                    assert!(data.to_string().contains(mode.instruction()));
                    assert!(data.to_string().contains("工作台回执 · 已写入 · 2 个文件 · 测试命令失败"));
                    assert!(data["project"].is_null());
                    assert_eq!(data["stream"], true);
                    assert!(data["tools"].is_null());
                    let level = match protocol {
                        Protocol::Messages => &data["output_config"]["effort"],
                        Protocol::Chat => &data["reasoning_effort"],
                        Protocol::Responses => &data["reasoning"]["effort"],
                    };
                    assert_eq!(level, "high");
                    if matches!(protocol, Protocol::Messages) {
                        assert_eq!(h["x-api-key"], "fixture")
                    } else {
                        assert_eq!(h["authorization"], "Bearer fixture")
                    }
                    let mut events=vec![];
                    for text in ["429","81"]{
                        events.push(match protocol{
                            Protocol::Chat=>json!({"choices":[{"delta":{"content":text}}]}),
                            Protocol::Messages=>json!({"type":"content_block_delta","delta":{"type":"text_delta","text":text}}),
                            Protocol::Responses=>json!({"type":"response.output_text.delta","delta":text}),
                        });
                    }
                    match protocol{
                        Protocol::Chat=>events.push(json!({"choices":[{"delta":{},"finish_reason":"stop"}]})),
                        Protocol::Messages=>{
                            events.push(json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}));
                            events.push(json!({"type":"message_stop"}));
                        }
                        Protocol::Responses=>{
                            assert_eq!(data["reasoning"]["summary"],"auto");
                            events.push(json!({"type":"response.completed","response":body}));
                        }
                    }
                    let mut wire=events.iter().map(|v|format!("data: {v}\r\n\r\n")).collect::<String>();
                    if matches!(protocol,Protocol::Chat){wire.push_str("data: [DONE]\n\n")}
                    ([("content-type","text/event-stream")],wire)
                }),
            );
            tokio::select! {
                _=axum::serve(listener,router)=>panic!(),
                result=timeout(Duration::from_secs(20),dispatch(q))=>assert_eq!(result.unwrap().unwrap(),"42981")
            }
            use super::super::stream::Delta;
            assert_eq!(
                rx.try_iter().collect::<Vec<_>>(),
                vec![
                    Delta::Text("429".into()),
                    Delta::Text("81".into()),
                    Delta::Usage(Default::default())
                ]
            );
            println!("{} {} => {} managed-model-alpha", id, version, path);
        }
    }
}
