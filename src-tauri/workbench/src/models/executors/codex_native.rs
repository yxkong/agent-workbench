//! Codex app-server calls only. The compatibility exec adapter remains
//! separate. IDs in this driver are issued by the process, not by model text.
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

const LIMIT: usize = 256 * 1024;
pub(crate) const VERIFIED_VERSION: &str = "codex-cli 0.157.1";
const BUNDLED_DISABLED: [&str; 7] = [
    "create-statusline",
    "imagegen",
    "openai-docs",
    "plugin-creator",
    "review-agent",
    "skill-creator",
    "skill-installer",
];
pub(crate) fn disabled_bundled_config(home: &Path) -> Result<String, String> {
    let mut config = String::new();
    for skill in BUNDLED_DISABLED {
        let path = home
            .join("skills")
            .join(".system")
            .join(skill)
            .join("SKILL.md");
        let text = path.to_str().ok_or(SCOPE)?;
        let encoded = serde_json::to_string(text).map_err(|_| SCOPE)?;
        config.push_str(&format!(
            "\n[[skills.config]]\npath={encoded}\nenabled=false\n"
        ));
    }
    Ok(config)
}

/// A version mismatch selects the visibly labelled compatibility adapter. A
/// probe failure also stays on that adapter; native calls verify again.
pub(crate) async fn version_supported(binary: &Path) -> Result<bool, String> {
    let root = tempfile::tempdir().map_err(|_| DISCONNECTED)?;
    let mut command = super::cli_command(binary, root.path(), false);
    command.arg("--version");
    let result = tokio::time::timeout(Duration::from_secs(4), command.output())
        .await
        .map_err(|_| DISCONNECTED)?
        .map_err(|_| DISCONNECTED)?;
    Ok(result.status.success()
        && result.stdout.len() <= 256
        && std::str::from_utf8(&result.stdout)
            .map(|text| text.trim() == VERIFIED_VERSION)
            .unwrap_or(false))
}
pub(crate) async fn verify_installed_version(binary: &Path, root: &Path) -> Result<(), String> {
    let mut command = super::cli_command(binary, root, false);
    command.arg("--version");
    let result = tokio::time::timeout(Duration::from_secs(4), command.output())
        .await
        .map_err(|_| DISCONNECTED)?
        .map_err(|_| DISCONNECTED)?;
    if !result.status.success()
        || result.stdout.len() > 256
        || std::str::from_utf8(&result.stdout)
            .map_err(|_| SCOPE)?
            .trim()
            != VERIFIED_VERSION
    {
        return Err("Codex 版本未通过原生能力准入；不会切换执行器".into());
    }
    Ok(())
}
const DISCONNECTED: &str = "Codex 原生通道断开；只允许回查原任务";
const SCOPE: &str = "Codex 原生会话或轮次与当前授权不一致";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NativeIds {
    pub(crate) thread: String,
    pub(crate) turn: String,
}

/// Host-issued idempotency key and the last independently confirmed turn.
/// The renderer supplies only its conversation and turn identifiers; the
/// native IDs here are loaded by the trusted host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ChatLease {
    pub(crate) conversation: String,
    pub(crate) request: String,
    pub(crate) ephemeral: bool,
    pub(crate) home: Option<PathBuf>,
    pub(crate) previous: Option<NativeIds>,
    pub(crate) fork_from: Option<NativeIds>,
}
pub(crate) enum Terminal {
    Completed(String),
    Interrupted,
    Failed,
}

/// Unforgeable by JSON callers: produced only after the native result matches
/// Workbench's independent model-bridge receipt and the child exits normally.
pub(crate) struct CheckedCompletion {
    ids: NativeIds,
    body: String,
}
impl CheckedCompletion {
    pub(crate) fn ids(&self) -> &NativeIds {
        &self.ids
    }
    pub(crate) fn body(&self) -> &str {
        &self.body
    }
    #[cfg(test)]
    pub(crate) fn checked(ids: NativeIds, body: impl Into<String>) -> Self {
        Self {
            ids,
            body: body.into(),
        }
    }
}

pub(crate) struct Session {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next: u64,
    thread: Option<String>,
    turn: Option<String>,
    events: VecDeque<Value>,
    admitted_root: Option<PathBuf>,
}
impl Session {
    // The caller uses the existing isolated, pinned CLI, private HOME and
    // localhost provider. No user login or arbitrary command is accepted here.
    pub(crate) async fn start(mut command: Command) -> Result<Self, String> {
        command
            .args(["app-server", "--listen", "stdio://"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().map_err(|_| DISCONNECTED)?;
        let stdin = child.stdin.take().ok_or(DISCONNECTED)?;
        let stdout = BufReader::new(child.stdout.take().ok_or(DISCONNECTED)?);
        let mut this = Self {
            child,
            stdin,
            stdout,
            next: 0,
            thread: None,
            turn: None,
            events: VecDeque::new(),
            admitted_root: None,
        };
        this.rpc(
            "initialize",
            json!({"clientInfo":{"name":"workbench","version":"1"}}),
        )
        .await?;
        this.send(json!({"method":"initialized","params":{}}))
            .await?;
        Ok(this)
    }
    async fn send(&mut self, message: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&message).map_err(|_| SCOPE)?;
        if bytes.len() > LIMIT {
            return Err(SCOPE.into());
        }
        bytes.push(b'\n');
        tokio::time::timeout(Duration::from_secs(4), self.stdin.write_all(&bytes))
            .await
            .map_err(|_| DISCONNECTED)?
            .map_err(|_| DISCONNECTED.into())
    }
    async fn receive(&mut self) -> Result<Value, String> {
        let mut line = Vec::new();
        let mut bounded = (&mut self.stdout).take((LIMIT + 1) as u64);
        let size = tokio::time::timeout(
            Duration::from_secs(18),
            bounded.read_until(b'\n', &mut line),
        )
        .await
        .map_err(|_| DISCONNECTED)?
        .map_err(|_| DISCONNECTED)?;
        if size == 0 {
            return Err(DISCONNECTED.into());
        }
        if line.len() > LIMIT || line.last() != Some(&b'\n') {
            return Err("Codex 原生回执过大或不完整".into());
        }
        serde_json::from_slice(&line).map_err(|_| DISCONNECTED.into())
    }
    async fn rpc(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next += 1;
        let id = self.next;
        self.send(json!({"id":id,"method":method,"params":params}))
            .await?;
        for _ in 0..128 {
            let value = self.receive().await?;
            if value.get("method").is_some() {
                if let Some(request_id) = value.get("id") {
                    self.send(json!({"id":request_id,"error":{"code":-32601,
                        "message":"No native server-initiated approval or tool grants are authorized."}})).await?;
                } else if self.events.len() < 128 {
                    self.events.push_back(value);
                } else {
                    return Err("Codex 原生事件积压".into());
                }
            } else if value["id"] == id {
                return value
                    .get("result")
                    .cloned()
                    .ok_or_else(|| format!("Codex 原生步骤被拒绝：{method}"));
            } else {
                return Err(SCOPE.into());
            }
        }
        Err("Codex 原生协议未收到匹配回执".into())
    }
    pub(crate) async fn verify_skill_scope(&mut self, root: &Path) -> Result<(), String> {
        if self.thread.is_some() || self.turn.is_some() || self.admitted_root.is_some() {
            return Err(SCOPE.into());
        }
        let root = root.canonicalize().map_err(|_| SCOPE)?;
        let rows = self
            .rpc("skills/list", json!({"cwds":[root],"forceReload":true}))
            .await?;
        let entries = rows["data"].as_array().ok_or(SCOPE)?;
        if entries.len() != 1 {
            return Err(SCOPE.into());
        }
        let group = &entries[0];
        if group["cwd"].as_str().map(Path::new) != Some(root.as_path())
            || !group["errors"].as_array().is_some_and(Vec::is_empty)
        {
            return Err(SCOPE.into());
        }
        for item in group["skills"].as_array().ok_or(SCOPE)? {
            let name = item["name"].as_str().ok_or(SCOPE)?;
            let path = item["path"]
                .as_str()
                .map(Path::new)
                .ok_or(SCOPE)?
                .canonicalize()
                .map_err(|_| SCOPE)?;
            if !BUNDLED_DISABLED.contains(&name)
                || item["scope"] != "system"
                || item["enabled"] != false
                || path != root.join("skills/.system").join(name).join("SKILL.md")
            {
                return Err("Codex 原生发现未授权技能或目录；未派发模型请求".into());
            }
        }
        // Project tools use the task-scoped MCP bridge; bundled skills stay disabled.
        self.admitted_root = Some(root);
        Ok(())
    }

    pub(crate) async fn create(&mut self, ephemeral: bool) -> Result<String, String> {
        if self.thread.is_some() {
            return Err(SCOPE.into());
        }
        let root = self.admitted_root.as_ref().ok_or(SCOPE)?;
        let answer = self
            .rpc(
                "thread/start",
                json!({"cwd":root,"modelProvider":"workbench","ephemeral":ephemeral,"approvalPolicy":"never","sandbox":"read-only"}),
            )
            .await?;
        let id = Self::id(&answer["thread"]["id"])?;
        self.thread = Some(id.clone());
        Ok(id)
    }
    pub(crate) async fn begin(&mut self, thread: &str, input: &str) -> Result<NativeIds, String> {
        if self.thread.as_deref() != Some(thread) || self.turn.is_some() || input.is_empty() {
            return Err(SCOPE.into());
        }
        let answer=self.rpc("turn/start",json!({"threadId":thread,"input":[{"type":"text","text":input,"text_elements":[]}]})).await?;
        let turn = Self::id(&answer["turn"]["id"])?;
        self.turn = Some(turn.clone());
        Ok(NativeIds {
            thread: thread.into(),
            turn,
        })
    }
    fn id(value: &Value) -> Result<String, String> {
        let text = value.as_str().ok_or(SCOPE)?;
        if uuid::Uuid::parse_str(text).is_err() {
            return Err(SCOPE.into());
        }
        Ok(text.to_string())
    }
    pub(crate) async fn terminal(&mut self, binding: &NativeIds) -> Result<Terminal, String> {
        if self.thread.as_deref() != Some(&binding.thread)
            || self.turn.as_deref() != Some(&binding.turn)
        {
            return Err(SCOPE.into());
        }
        let mut message = None;
        for _ in 0..128 {
            let event = match self.events.pop_front() {
                Some(value) => value,
                None => self.receive().await?,
            };
            if let Some(id) = event.get("id") {
                self.send(json!({"id":id,"error":{"code":-32601,"message":"Native approval and tool requests are not granted."}})).await?;
                continue;
            }
            let frame = &event["params"];
            if event["method"] == "item/completed" && frame["item"]["type"] == "agentMessage" {
                if frame["threadId"] != binding.thread || frame["turnId"] != binding.turn {
                    continue; // A late event does not prove the current body.
                }
                let phase = frame["item"]["phase"].as_str();
                if phase.is_none() || phase == Some("final_answer") {
                    message = frame["item"]["text"].as_str().map(str::to_owned);
                }
                continue;
            }
            if event["method"] != "turn/completed" {
                continue;
            }
            if frame["threadId"] != binding.thread || frame["turn"]["id"] != binding.turn {
                continue; // Stale terminal cannot complete the new turn.
            }
            self.turn = None;
            return match frame["turn"]["status"].as_str() {
                Some("completed") => message
                    .filter(|text| !text.trim().is_empty())
                    .map(Terminal::Completed)
                    .ok_or_else(|| String::from("Codex 原生正文未获证；只允许回查原任务")),
                Some("interrupted") => Ok(Terminal::Interrupted),
                Some("failed") => Ok(Terminal::Failed),
                _ => Err(SCOPE.into()),
            };
        }
        Err(DISCONNECTED.into())
    }
    pub(crate) async fn resume_confirmed(
        &mut self,
        confirmed: &NativeIds,
    ) -> Result<String, String> {
        if self.turn.is_some()
            || uuid::Uuid::parse_str(&confirmed.thread).is_err()
            || uuid::Uuid::parse_str(&confirmed.turn).is_err()
        {
            return Err(SCOPE.into());
        }
        let root = self.admitted_root.as_ref().ok_or(SCOPE)?;
        let result = self
            .rpc(
                "thread/resume",
                json!({"cwd":root,"modelProvider":"workbench","threadId":confirmed.thread,"approvalPolicy":"never","sandbox":"read-only"}),
            )
            .await?;
        let id = Self::id(&result["thread"]["id"])?;
        if id != confirmed.thread {
            return Err(SCOPE.into());
        }
        self.thread = Some(id.clone());
        Ok(id)
    }
    pub(crate) async fn fork_confirmed(&mut self, confirmed: &NativeIds) -> Result<String, String> {
        if self.turn.is_some()
            || self
                .thread
                .as_deref()
                .is_some_and(|thread| thread != confirmed.thread)
            || uuid::Uuid::parse_str(&confirmed.turn).is_err()
        {
            return Err(SCOPE.into());
        }
        let root = self.admitted_root.as_ref().ok_or(SCOPE)?;
        let result = self
            .rpc(
                "thread/fork",
                json!({"cwd":root,"modelProvider":"workbench","threadId":confirmed.thread,"lastTurnId":confirmed.turn,
            "approvalPolicy":"never","sandbox":"read-only","ephemeral":false}),
            )
            .await?;
        let id = Self::id(&result["thread"]["id"])?;
        if id == confirmed.thread {
            return Err(SCOPE.into());
        }
        // A fork cannot advance the old task. The returned thread is the new
        // authorization boundary and may receive its own first turn.
        self.thread = Some(id.clone());
        Ok(id)
    }

    pub(crate) async fn steer(
        &mut self,
        binding: &NativeIds,
        approved: &str,
    ) -> Result<(), String> {
        if self.thread.as_deref() != Some(&binding.thread)
            || self.turn.as_deref() != Some(&binding.turn)
            || approved.trim().is_empty()
        {
            return Err(SCOPE.into());
        }
        let result = self
            .rpc(
                "turn/steer",
                json!({
                    "threadId": binding.thread, "expectedTurnId": binding.turn,
                    "input":[{"type":"text","text":approved,"text_elements":[]}]
                }),
            )
            .await?;
        if result["turnId"] != binding.turn {
            return Err(SCOPE.into());
        }
        Ok(())
    }

    pub(crate) async fn interrupt(&mut self, binding: &NativeIds) -> Result<(), String> {
        if self.thread.as_deref() != Some(&binding.thread)
            || self.turn.as_deref() != Some(&binding.turn)
        {
            return Err(SCOPE.into());
        }
        self.rpc(
            "turn/interrupt",
            json!({"threadId":binding.thread,"turnId":binding.turn}),
        )
        .await?;
        // Ack is not proof that the original turn stopped. Keep its ID.
        Ok(())
    }
    pub(crate) async fn verify_and_close(
        mut self,
        binding: &NativeIds,
        bridge_result: &str,
    ) -> Result<CheckedCompletion, String> {
        let terminal = self.terminal(binding).await?;
        self.close_checked(binding, bridge_result, terminal).await
    }

    pub(crate) async fn close_checked(
        self,
        binding: &NativeIds,
        bridge_result: &str,
        terminal: Terminal,
    ) -> Result<CheckedCompletion, String> {
        let native_state = match &terminal {
            Terminal::Completed(body) => format!("正文 {} 字节", body.len()),
            Terminal::Interrupted => "已中断".into(),
            Terminal::Failed => "执行失败".into(),
        };
        let result = match terminal {
            Terminal::Completed(body) if body == bridge_result => Some(CheckedCompletion {
                ids: binding.clone(),
                body,
            }),
            _ => None,
        };
        self.close().await?;
        result.ok_or_else(|| {
            format!(
                "Codex 原生结果与本机桥回执不一致；只允许回查原任务（原生：{}；桥：{} 字节）",
                native_state,
                bridge_result.len()
            )
        })
    }

    pub(crate) async fn close(mut self) -> Result<(), String> {
        drop(self.stdin);
        let close = async {
            // Drain stdio through EOF before waiting; the child may flush pending events.
            let mut tail = Vec::new();
            (&mut self.stdout)
                .take((LIMIT + 1) as u64)
                .read_to_end(&mut tail)
                .await?;
            let status = self.child.wait().await?;
            Ok::<bool, std::io::Error>(tail.len() <= LIMIT && status.success())
        };
        if matches!(
            tokio::time::timeout(Duration::from_secs(5), close).await,
            Ok(Ok(true))
        ) {
            return Ok(());
        }
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await;
        Err("Codex 原生通道未正常退出；只允许回查原任务".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Json, Router};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[tokio::test]
    #[ignore = "requires the actual pinned app-server binary and localhost-only OS sandbox"]
    async fn actual_app_server_closes_and_reopens_original_and_forks_without_reinfer() {
        let binary =
            std::path::PathBuf::from(std::env::var_os("WORKBENCH_TEST_APP_SERVER").unwrap());
        let dir = tempfile::tempdir().unwrap();
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let canonical = dir.path().canonicalize().unwrap();
        verify_installed_version(&binary, &canonical).await.unwrap();
        let config=format!(
            "model = \"fixture\"\nmodel_provider = \"workbench\"\napproval_policy = \"never\"\nsandbox_mode = \"read-only\"\n[model_providers.workbench]\nname = \"workbench\"\nbase_url = \"http://{addr}/v1\"\nwire_api = \"responses\"\nenv_key = \"WORKBENCH_MODEL_TOKEN\"\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n"
        );
        std::fs::write(dir.path().join("config.toml"), &config).unwrap();
        let start = || {
            let mut cmd = super::super::cli_command(&binary, dir.path(), false);
            cmd.env("WORKBENCH_MODEL_TOKEN", "isolated-local-fixture");
            Session::start(cmd)
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let route=Router::new().route("/v1/responses",post(move|Json(body):Json<Value>| {
            let seen=seen.clone();
            async move {
                seen.fetch_add(1,Ordering::SeqCst);
                if body.to_string().contains("WB75_HOLD_FOR_INTERRUPT") {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
                let text="本机回环已确认";
                let block=json!({"type":"output_text","text":text,"annotations":[]});
                let item=json!({"type":"message","id":"msg_fixture","role":"assistant","status":"completed","content":[block]});
                let base=json!({"id":"resp_fixture","object":"response","created_at":1,"model":"fixture","status":"in_progress","output":[]});
                let mut completed=base.clone();
                completed["status"]=json!("completed");
                completed["output"]=json!([item]);
                completed["usage"]=json!({"input_tokens":10,"output_tokens":7,"total_tokens":17});
                let events=[
                    json!({"type":"response.created","response":base}),
                    json!({"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_fixture","role":"assistant","status":"in_progress","content":[]}}),
                    json!({"type":"response.content_part.added","output_index":0,"content_index":0,"item_id":"msg_fixture","part":{"type":"output_text","text":"","annotations":[]}}),
                    json!({"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"msg_fixture","delta":text}),
                    json!({"type":"response.output_item.done","output_index":0,"item":item}),
                    json!({"type":"response.completed","response":completed}),
                ];
                ([(axum::http::header::CONTENT_TYPE,"text/event-stream")],events.into_iter().enumerate().map(|(i,mut v)|{
                    v["sequence_number"]=json!(i);
                    format!("data: {v}\n\n")
                }).collect::<String>())
            }
        }));
        tokio::select! {
            _=axum::serve(socket,route)=>panic!("local fixture closed"),
            _=async {
                let mut rejects=start().await.unwrap();
                assert!(rejects.verify_skill_scope(&canonical).await.unwrap_err().contains("未授权技能"));
                assert!(rejects.create(false).await.is_err());
                rejects.close().await.unwrap();
                assert_eq!(calls.load(Ordering::SeqCst),0);
                std::fs::write(dir.path().join("config.toml"),
                    format!("{config}{}",disabled_bundled_config(&canonical).unwrap())).unwrap();
                use crate::task_store::{Admission,Fence,FrozenBinding,FrozenModel,LocalOrigin,Locator,Scope,TaskJournal};
                let path=dir.path().join("host-tasks.sqlite3");
                let mut journal=TaskJournal::open(&path).unwrap();
                let scope=Scope{subject:"fixture",source:"native"};
                let target=FrozenBinding{engine:"codex".into(),engine_version:"0.157.1".into(),adapter_version:"app-server-v1".into(),
                    build_digest:[1;32],capability_digest:[2;32],policy_digest:[3;32],
                    model:Some(FrozenModel {protocol:crate::models::Protocol::Responses,target_digest:[4;32]}),skill:None};
                let task=journal.submit(scope,Admission {key:"codex-exact",origin:LocalOrigin::Desktop,request:json!({}),
                    thread:"wb-thread",after_task:None,binding:&target,auth_generation:1,created_at_ms:100}).unwrap();
                let locator=Locator {thread:&task.thread,task:&task.task};
                let fence=Fence{attempt:&task.attempt,goal_revision:task.goal_revision,auth_generation:task.auth_generation,last_seq:task.last_seq};
                let seq=journal.claim_codex_native(scope,locator,fence,&target,101).unwrap();
                let active=Fence{last_seq:seq,..fence};
                let mut child=start().await.unwrap();
                assert!(child.create(false).await.is_err());
                child.verify_skill_scope(&canonical).await.unwrap();
                let thread=child.create(false).await.unwrap();
                journal.set_codex_native_ids(scope,locator,active,&target,&thread,None).unwrap();
                let bound=child.begin(&thread,"回复确认").await.unwrap();
                journal.set_codex_native_ids(scope,locator,active,&target,&thread,Some(&bound.turn)).unwrap();
                assert!(journal.confirmed_codex_native(scope,locator,active,&target).is_err());
                let proof=child.verify_and_close(&bound,"本机回环已确认").await.unwrap();
                assert_eq!(proof.body(),"本机回环已确认");
                journal.complete_codex_native(scope,locator,active,&target,&proof,102).unwrap();
                drop(journal);
                let reopened=TaskJournal::open(&path).unwrap();
                let original=reopened.get(scope,locator).unwrap().unwrap();
                assert_eq!(original.state,"completed");
                let finished=Fence{last_seq:original.last_seq,..fence};
                assert!(reopened.confirmed_codex_native(Scope{subject:"other",..scope},locator,finished,&target).is_err());
                assert!(reopened.confirmed_codex_native(scope,locator,Fence{auth_generation:2,..finished},&target).is_err());
                let durable=reopened.confirmed_codex_native(scope,locator,finished,&target).unwrap();
                assert_eq!(durable,bound);
                let mut later=start().await.unwrap();
                later.verify_skill_scope(&canonical).await.unwrap();
                assert_eq!(later.resume_confirmed(&durable).await.unwrap(),thread);
                let fork=later.fork_confirmed(&durable).await.unwrap();
                assert_ne!(thread,fork);
                assert_eq!(calls.load(Ordering::SeqCst),1);
                later.close().await.unwrap();
                let mut active=start().await.unwrap();
                active.verify_skill_scope(&canonical).await.unwrap();
                let ephemeral=active.create(true).await.unwrap();
                let running=active.begin(&ephemeral,"WB75_HOLD_FOR_INTERRUPT").await.unwrap();
                let bogus=NativeIds { thread: ephemeral, turn: uuid::Uuid::new_v4().to_string() };
                assert!(active.steer(&bogus,"不允许发往下一轮").await.is_err());
                assert!(active.interrupt(&bogus).await.is_err());
                tokio::time::timeout(Duration::from_secs(3),async {
                    while calls.load(Ordering::SeqCst) < 2 {tokio::time::sleep(Duration::from_millis(10)).await;}
                }).await.unwrap();
                active.steer(&running,"中文追加；只限这一轮").await.unwrap();
                active.interrupt(&running).await.unwrap();
                assert!(matches!(active.terminal(&running).await.unwrap(),Terminal::Interrupted));
                assert!(active.steer(&running,"停止后不得继续").await.is_err());
                active.close().await.unwrap();
                let mut reopened=start().await.unwrap();
                reopened.verify_skill_scope(&canonical).await.unwrap();
                assert!(reopened.resume_confirmed(&running).await.is_err());
                assert_eq!(calls.load(Ordering::SeqCst),2);
                reopened.close().await.unwrap();
            } => {}
        }
    }
}
