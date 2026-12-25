mod acp;
mod attachments;
mod bridge;
pub mod catalog;
pub mod discovery;
pub mod executors;
pub mod meter;
pub mod media_adapter_runtime;
pub mod prices;
pub mod stream;
pub mod tools;
pub mod vault;
use reqwest::{Client, RequestBuilder, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tokio::sync::oneshot;

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Protocol {
    Responses,
    Chat,
    Messages,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    role: String,
    content: String,
}
#[derive(Deserialize, Default, PartialEq, Copy, Clone)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Executor {
    #[default]
    Direct,
    Pi,
    Workbench,
    Codex,
    Claude,
    Dsh,
    Freehand,
}

#[derive(Default, Clone, Copy, Deserialize, serde::Serialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Effort {
    #[default]
    Auto,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    #[serde(skip)]
    sink: Option<stream::Sink>,
    #[serde(skip)]
    skill: Option<tools::SkillWire>,
    #[serde(skip)]
    tools: Option<tools::Tools>,
    #[serde(skip)]
    delivery: stream::Delivery,
    #[serde(skip)]
    project_mode: Option<crate::workspace::Mode>,
    #[serde(skip)]
    native: Option<executors::codex_native::ChatLease>,
    #[serde(default)]
    effort: Effort,
    base_url: String,
    protocol: Protocol,
    model: String,
    api_key: String,
    instructions: String,
    prompt: String,
    #[serde(default)]
    attachments: Vec<attachments::Attachment>,
    #[serde(default)]
    history: Vec<Entry>,
    #[serde(default)]
    executor: Executor,
}

fn endpoint(base: &str, protocol: Protocol) -> Result<Url, &'static str> {
    let mut url = Url::parse(base).map_err(|_| "请检查 API 基址")?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || !url.has_host()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || base.contains('@')
        || base.chars().any(|c| c.is_whitespace() || c == '\\')
        || base.len() > 1024
    {
        return Err("请输入 HTTPS 或回环 HTTP 基址，不含凭据、参数和片段");
    }
    let prefix = url.path().trim_end_matches('/');
    if ["/responses", "/chat/completions", "/messages"]
        .iter()
        .any(|s| prefix.ends_with(s))
    {
        return Err("请仅填写 API 基址，不含具体接口路径");
    }
    let path = match protocol {
        Protocol::Responses => "responses",
        Protocol::Chat => "chat/completions",
        Protocol::Messages => "messages",
    };
    let prefix = if prefix.is_empty() { "/v1" } else { prefix };
    url.set_path(&format!("{prefix}/{path}"));
    Ok(url)
}

impl Query {
    fn request(&self, client: &Client) -> Result<RequestBuilder, &'static str> {
        let url = endpoint(&self.base_url, self.protocol)?;
        if self.model.trim().is_empty()
            || self.model.len() > 512
            || self.model.chars().any(char::is_control)
            || self.api_key.len() > 8192
            || !self.api_key.bytes().all(|c| c.is_ascii_graphic())
            || self.instructions.len() > 8192
            || self.prompt.trim().is_empty()
            || self.prompt.len() > 32768
        {
            return Err("请检查模型、密钥和输入长度");
        }
        let mut req = client.post(url);
        if !self.api_key.is_empty() {
            req = match self.protocol {
                Protocol::Messages => req.header("x-api-key", &self.api_key),
                _ => req.bearer_auth(&self.api_key),
            };
        }
        if self.history.len() > 24
            || !self.history.len().is_multiple_of(2)
            || self.history.iter().map(|x| x.content.len()).sum::<usize>() > 65536
            || self.history.iter().enumerate().any(|(i, x)| {
                x.content.trim().is_empty()
                    || x.role != if i % 2 == 0 { "user" } else { "assistant" }
            })
        {
            return Err("会话上下文无效");
        }
        let mut rows = json!(self.history);
        let user = json!({"role":"user","content":self.user_content()?});
        rows.as_array_mut().unwrap().push(user);
        let mut body = match self.protocol {
            Protocol::Responses => json!({"model":self.model,"instructions":self.instructions,
                "input":if self.history.is_empty() && self.attachments.is_empty(){json!(self.prompt)}else{rows},"stream":self.streaming(),"store":false}),
            Protocol::Chat => {
                rows.as_array_mut()
                    .unwrap()
                    .insert(0, json!({"role":"system","content":self.instructions}));
                json!({"model":self.model,"stream":self.streaming(),
                "messages":rows})
            }
            Protocol::Messages => {
                req = req.header("anthropic-version", "2023-06-01");
                json!({"model":self.model,"system":self.instructions,
                    "messages":rows,"max_tokens":2048,"stream":self.streaming()})
            }
        };
        if self.effort != Effort::Auto {
            match self.protocol {
                Protocol::Responses => body["reasoning"] = json!({"effort":self.effort}),
                Protocol::Chat => body["reasoning_effort"] = json!(self.effort),
                Protocol::Messages => body["output_config"] = json!({"effort":self.effort}),
            }
        }
        if self.request_summary() {
            match self.protocol {
                Protocol::Responses => body["reasoning"]["summary"] = json!("auto"),
                Protocol::Messages => {
                    body["thinking"] = json!({"type":"adaptive","display":"summarized"})
                }
                _ => (),
            }
        }
        self.prepare_tools(&mut body)?;
        if self.streaming() && matches!(self.protocol, Protocol::Chat) {
            body["stream_options"] = json!({"include_usage":true});
        }
        Ok(req.json(&body))
    }
}

fn blocks(content: &Value, kind: &str) -> String {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == kind)
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract(protocol: Protocol, data: &Value) -> Result<String, &'static str> {
    if !data["error"].is_null() || data["type"] == "error" {
        return Err("模型服务返回错误，请核对协议、模型和访问权限");
    }
    let incomplete = "模型未完成回复，可能达到长度上限或需要工具";
    let text = match protocol {
        Protocol::Responses => {
            if data["status"] != "completed" {
                return Err(incomplete);
            }
            data["output"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| m["type"] == "message" && m["role"] == "assistant")
                .map(|m| blocks(&m["content"], "output_text"))
                .collect::<Vec<_>>()
                .join("\n")
        }
        Protocol::Chat => {
            let first = &data["choices"][0];
            if first["finish_reason"] != "stop" {
                return Err(incomplete);
            }
            let content = &first["message"]["content"];
            content
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| blocks(content, "text"))
        }
        Protocol::Messages => {
            if !matches!(
                data["stop_reason"].as_str(),
                Some("end_turn" | "stop_sequence")
            ) {
                return Err(incomplete);
            }
            blocks(&data["content"], "text")
        }
    };
    if text.trim().is_empty() {
        return Err("未收到文本，请核对协议与模型能力");
    }
    Ok(text.trim().to_owned())
}

fn apply_mode(mut query: Query) -> Query {
    if let Some(mode) = query.project_mode {
        query.instructions = format!(
            "{} 只使用本次工作台提供的工具，操作结果以实际回执为准。\n{}",
            mode.instruction(),
            query.instructions
        );
    }
    query
}

pub(crate) async fn execute_with_native(
    query: Query,
) -> Result<(String, Option<executors::codex_native::CheckedCompletion>), String> {
    let query = apply_mode(query);
    match query.executor {
        Executor::Direct | Executor::Pi => send(query).await.map(|text| (text, None)),
        Executor::Workbench => Err("自研执行器尚未获得本轮宿主绑定".into()),
        Executor::Codex | Executor::Claude | Executor::Dsh | Executor::Freehand => {
            executors::run(query).await
        }
    }
}

async fn execute(query: Query) -> Result<String, String> {
    execute_with_native(query).await.map(|(text, _native)| text)
}

async fn send(query: Query) -> Result<String, String> {
    match infer(&query).await? {
        tools::Reply::Text(text) => Ok(text),
        _ => Err(tools::BAD.into()),
    }
}
pub(crate) async fn infer_workbench_step(
    mut query: Query,
    skill: tools::SkillWire,
    check: Box<dyn Fn() -> Result<(), String> + Send + Sync>,
) -> Result<tools::Reply, String> {
    if query.executor != Executor::Workbench
        || query.project_mode.is_some()
        || query.tools.is_some()
        || !query.attachments.is_empty()
        || !query.history.is_empty()
    {
        return Err("本机技能回合不与项目、受管取证或对话材料混用".into());
    }
    // The prompt contains fixed capability guidance; a caller's conversation
    // history, workbook bytes, names or contents never become model input.
    query.prompt = "Use the one authorized Workbench skill to verify the selected original without modifying it.".into();
    query.instructions = "Return one complete call for the advertised skill only. Never invent identifiers, results or approvals.".into();
    query.skill = Some(skill);
    query.tools = Some(tools::Tools {
        evidence: false,
        trace: vec![],
        check,
    });
    infer(&query).await
}
async fn infer(query: &Query) -> Result<tools::Reply, String> {
    if let Some(t) = &query.tools {
        (t.check)()?;
    }
    let client = Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(90))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_proxy()
        .build()
        .map_err(|_| "无法初始化模型客户端")?;
    let response = query.request(&client)?.send().await.map_err(|e| {
        if e.is_timeout() {
            "等待超时，服务可能已处理，请核对后再试"
        } else {
            "连接失败，请检查基址、网络和证书"
        }
    })?;
    let status = response.status();
    if !status.is_success() {
        let hint = match status.as_u16() {
            400 | 422 if query.effort != Effort::Auto => {
                "请检查模型、协议和推理强度是否兼容，可改回默认后重试"
            }
            400 | 422 if query.streaming() => {
                "请检查模型和协议。若不支持摘要或流式，可切换到仅流式正文或完整回复"
            }
            401 | 403 => "请核对本次密钥和模型授权",
            404 | 405 => "请核对 API 基址、协议和模型 ID",
            429 => "请求受限，请检查额度或稍后再试",
            300..=399 => "已拒绝重定向，请填写最终 API 基址",
            _ => "请检查模型配置和服务状态",
        };
        return Err(format!("HTTP {} · {hint}", status.as_u16()));
    }
    stream::read(query, response).await
}

#[derive(Default)]
struct Tasks {
    running: HashMap<String, (oneshot::Sender<()>, bool)>,
    // A synchronous stop IPC may arrive before the async handler registers its UUID.
    early: std::collections::VecDeque<String>,
}
#[derive(Default)]
pub struct Pending(Mutex<Tasks>);
impl Pending {
    async fn run<T>(
        &self,
        id: String,
        work: impl std::future::Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        self.run_bound(id, false, work).await
    }
    async fn run_bound<T>(
        &self,
        id: String,
        managed: bool,
        work: impl std::future::Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let (tx, rx) = oneshot::channel();
        {
            let mut tasks = self.0.lock().map_err(|_| "无法开始任务")?;
            if let Some(index) = tasks.early.iter().position(|i| i == &id) {
                tasks.early.remove(index);
                return Err("任务已停止".into());
            }
            if tasks.running.contains_key(&id) || tasks.running.len() >= 4 {
                return Err("已有请求正在运行".into());
            }
            tasks.running.insert(id.clone(), (tx, managed));
        }
        let result = tokio::select! {
        biased;
        _=rx=>Err("已停止等待，服务可能已收到请求".into()),
        result=work=>result,
        };
        self.0
            .lock()
            .map_err(|_| "无法结束任务")?
            .running
            .remove(&id);
        result
    }
    fn stop(&self, id: String) {
        if let Ok(mut tasks) = self.0.lock() {
            if let Some((stop, _)) = tasks.running.remove(&id) {
                let _ = stop.send(());
            } else {
                if tasks.early.len() >= 32 {
                    tasks.early.pop_front();
                }
                tasks.early.push_back(id)
            }
        }
    }
    pub fn stop_managed(&self) {
        if let Ok(mut tasks) = self.0.lock() {
            tasks.running.retain(|_, (_, managed)| !*managed);
        }
    }
    pub fn stop_all(&self) {
        if let Ok(mut tasks) = self.0.lock() {
            tasks.running.clear();
        }
    }
}

#[cfg(not(test))]
#[tauri::command]
pub fn stop_model(window: tauri::Webview, pending: tauri::State<'_, Pending>, id: String) {
    if window.label() == "workbench" && uuid::Uuid::parse_str(&id).is_ok() {
        pending.stop(id)
    }
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use Protocol::*;
    pub(crate) fn example(protocol: Protocol) -> Query {
        Query {
            project_mode: None,
            native: None,
            attachments: vec![],
            sink: None,
            skill: None,
            tools: None,
            delivery: Default::default(),
            base_url: "http://127.0.0.1:8080/v1".into(),
            protocol,
            history: vec![],
            executor: Executor::Direct,
            effort: Effort::Auto,
            model: "sample-model".into(),
            api_key: "fixture".into(),
            instructions: "请简短回答。".into(),
            prompt: "请仅回复数字 42981。".into(),
        }
    }
    pub(crate) fn workbook_test_query(base: String) -> Query {
        let mut query = example(Chat);
        query.base_url = base;
        query.executor = Executor::Workbench;
        query
    }
    #[tokio::test]
    async fn workbench_structured_step_round_trips_through_the_native_loopback_transport() {
        use axum::{routing::post, Json, Router};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut query = example(Chat);
        query.executor = Executor::Workbench;
        query.base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let reference = uuid::Uuid::new_v4().to_string();
        let skill =
            tools::SkillWire::new("audio.review".into(), vec![reference.clone()], json!({}))
                .unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        let router = Router::new().route("/v1/chat/completions", post(move |Json(request): Json<Value>| {
            let reference = reference.clone();
            let seen = seen.clone();
            async move {
                seen.fetch_add(1, Ordering::SeqCst);
                assert_eq!(request["tools"][0]["function"]["name"], "workbench_skill");
                assert_eq!(request["tools"].as_array().unwrap().len(), 1);
                assert!(!request.to_string().contains("42981"));
                Json(json!({"choices":[{"message":{"tool_calls":[{"id":"c1","type":"function",
                    "function":{"name":"workbench_skill","arguments":json!({"actionId":"audio.review","inputRefs":[reference],"parameters":{}}).to_string()}}]},"finish_reason":"tool_calls"}]}))
            }
        }));
        let outcome = tokio::select! {
            _ = axum::serve(listener, router) => panic!("loopback fixture closed"),
            result = tokio::time::timeout(Duration::from_secs(6), infer_workbench_step(query, skill, Box::new(|| Ok(())))) => result.unwrap().unwrap(),
        };
        assert!(matches!(outcome, tools::Reply::Tool(call) if call.id == "c1"));
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
    #[test]
    fn effort_mapping_and_omission() {
        let client = Client::new();
        for protocol in [Responses, Chat, Messages] {
            let mut q = example(protocol);
            for level in [
                Effort::Auto,
                Effort::Low,
                Effort::Medium,
                Effort::High,
                Effort::Xhigh,
                Effort::Max,
            ] {
                q.effort = level;
                let r = q.request(&client).unwrap().build().unwrap();
                let v: Value =
                    serde_json::from_slice(r.body().unwrap().as_bytes().unwrap()).unwrap();
                let fields = [
                    &v["reasoning"]["effort"],
                    &v["reasoning_effort"],
                    &v["output_config"]["effort"],
                ];
                if level == Effort::Auto {
                    assert!(fields.iter().all(|f| f.is_null()));
                    continue;
                }
                let i = match protocol {
                    Responses => 0,
                    Chat => 1,
                    Messages => 2,
                };
                assert_eq!(*fields[i], json!(level));
                assert_eq!(fields.iter().filter(|f| !f.is_null()).count(), 1);
            }
        }
    }
    #[tokio::test]
    async fn revoke_managed_keeps_personal_requests() {
        let tasks = Pending::default();
        let request = |key: &str, managed| {
            tasks.run_bound(
                key.to_owned(),
                managed,
                std::future::pending::<Result<(), String>>(),
            )
        };
        let control = async {
            tokio::task::yield_now().await;
            tasks.stop_managed();
            let running = tasks.0.lock().unwrap();
            assert!(
                running.running.contains_key("personal")
                    && !running.running.contains_key("managed")
            );
            drop(running);
            tasks.stop_all();
        };
        let (a, b, _) = tokio::join!(
            request("personal", false),
            request("managed", true),
            control
        );
        assert!(a.is_err() && b.is_err());
    }
    #[tokio::test]
    async fn cancellation_and_concurrency() {
        let tasks = Pending::default();
        tasks.stop("pre".into());
        assert!(tasks
            .run::<()>("pre".into(), async {
                panic!("pre-cancelled request executed")
            })
            .await
            .is_err());
        let slow = |key: &str| {
            tasks.run(
                key.to_owned(),
                std::future::pending::<Result<String, String>>(),
            )
        };
        let control = async {
            tokio::task::yield_now().await;
            assert!(slow("fifth").await.is_err());
            tasks.stop("a".into());
            assert_eq!(tasks.0.lock().unwrap().running.len(), 3);
            tasks.stop_all();
        };
        let (a, b, c, d, _) = tokio::join!(slow("a"), slow("b"), slow("c"), slow("d"), control);
        for result in [a, b, c, d] {
            assert!(result.unwrap_err().contains("停止"))
        }
        assert!(tasks.0.lock().unwrap().running.is_empty());
    }
    #[test]
    fn typed_endpoints_and_auth() {
        let client = Client::new();
        for (p, suffix) in [
            (Responses, "responses"),
            (Chat, "chat/completions"),
            (Messages, "messages"),
        ] {
            let q = example(p);
            let r = q.request(&client).unwrap().build().unwrap();
            let body: Value =
                serde_json::from_slice(r.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(r.url().path(), format!("/v1/{suffix}"));
            assert_eq!(
                endpoint("https://api.example.org/gateway/v1/", p)
                    .unwrap()
                    .path(),
                format!("/gateway/v1/{suffix}")
            );
            assert_eq!(
                endpoint("https://api.example.org", p).unwrap().path(),
                r.url().path()
            );
            assert_eq!(
                r.headers().contains_key("authorization"),
                !matches!(p, Messages)
            );
            assert_eq!(r.headers().contains_key("x-api-key"), matches!(p, Messages));
            match p {
                Responses => {
                    assert_eq!(body["instructions"], q.instructions);
                    assert_eq!(body["input"], q.prompt);
                    assert_eq!(body["store"], false);
                }
                Chat => {
                    assert_eq!(body["messages"][0]["content"], q.instructions);
                    assert_eq!(body["messages"][1]["content"], q.prompt);
                }
                Messages => {
                    assert_eq!(body["system"], q.instructions);
                    assert_eq!(r.headers()["anthropic-version"], "2023-06-01");
                }
            }
        }
        for bad in [
            "http://remote.invalid",
            "https://k@x",
            "https://x?a=1",
            "file:///a",
            "https://x/v1/messages",
            "http://localhost.example.org",
        ] {
            assert!(endpoint(bad, Responses).is_err());
        }
    }
    #[test]
    fn contexts() {
        for p in [Chat, Messages, Responses] {
            let mut q = example(p);
            q.history = vec![
                Entry {
                    role: "user".into(),
                    content: "first".into(),
                },
                Entry {
                    role: "assistant".into(),
                    content: "reply".into(),
                },
            ];
            let req = q.request(&Client::new()).unwrap().build().unwrap();
            let body: Value =
                serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            let list = if matches!(p, Responses) {
                &body["input"]
            } else {
                &body["messages"]
            };
            let end = list.as_array().unwrap().len();
            assert_eq!(list[end - 3]["content"], "first");
            assert_eq!(list[end - 2]["content"], "reply");
            assert_eq!(list[end - 1]["content"], q.prompt);
            q.history[0].role = "system".into();
            assert!(q.request(&Client::new()).is_err());
        }
    }
    #[test]
    fn no_hidden_blocks_or_partial_success() {
        let text = json!({"stop_reason":"end_turn","content":[{"type":"thinking","text":"private"},{"type":"text","text":"yes"}]});
        assert_eq!(extract(Messages, &text).unwrap(), "yes");
        assert!(extract(
            Chat,
            &json!({"choices":[{"message":{"content":"cut"},"finish_reason":"length"}]})
        )
        .is_err());
        assert!(extract(Responses, &json!({"status":"completed","output":[]})).is_err());
        assert!(extract(
            Messages,
            &json!({"stop_reason":"end_turn","error":{"message":"secret"}})
        )
        .unwrap_err()
        .find("secret")
        .is_none());
    }
    #[test]
    #[ignore = "requires an explicitly configured service and may incur charges"]
    fn live_text() {
        use std::env::var;
        let protocol = match var("WORKBENCH_TEST_PROTOCOL").unwrap().as_str() {
            "responses" => Responses,
            "messages" => Messages,
            "chat" => Chat,
            _ => panic!("unknown protocol"),
        };
        let mut q = example(protocol);
        q.base_url = var("WORKBENCH_TEST_URL").unwrap();
        q.model = var("WORKBENCH_TEST_MODEL").unwrap();
        q.api_key = var("WORKBENCH_TEST_API_KEY").unwrap_or_default();
        let path = endpoint(&q.base_url, protocol).unwrap();
        let reply = tauri::async_runtime::block_on(execute(q)).unwrap();
        assert!(
            reply.contains("42981"),
            "response didn't include the synthetic marker"
        );
        println!("{} => received expected marker 42981", path.path());
    }
}
