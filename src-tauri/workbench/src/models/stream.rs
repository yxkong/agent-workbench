//! Wire framing belongs to sse-stream. Only normalize managed model events here.
use super::{
    extract,
    meter::Usage,
    tools::{Call, Parts, Reply},
    Protocol, Query,
};
use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Default, Copy, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Delivery {
    #[default]
    Auto,
    Summary,
    Text,
    Buffered,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub enum Delta {
    Text(String),
    Summary(String),
    Thinking,
    Tool { ticket: uuid::Uuid, call: Call },
    Usage(Usage),
}
pub(super) type Sink = Box<dyn Fn(Delta) -> Result<(), String> + Send + Sync>;
const INCOMPLETE: &str = "回复未完成。请检查连接或模型输出限制。";
const BAD: &str = "无法解析模型事件，请核对调用协议或切换到完整回复。";
const TOO_LARGE: &str = "模型响应超出限制";
const LIMIT: usize = 8 * 1024 * 1024;

impl Query {
    pub(super) fn streaming(&self) -> bool {
        self.sink.is_some() && self.delivery != Delivery::Buffered
    }
    pub(super) fn request_summary(&self) -> bool {
        self.streaming()
            && (self.delivery == Delivery::Summary
                || (self.delivery == Delivery::Auto
                    && matches!(self.protocol, Protocol::Responses)))
    }
    fn emit(&self, delta: Delta) -> Result<(), String> {
        if self.delivery == Delivery::Buffered {
            return Ok(());
        }
        if let Some(send) = &self.sink {
            send(delta)?;
        }
        Ok(())
    }
}

#[derive(Default)]
struct State {
    answer: String,
    parts: Parts,
    usage: Usage,
    summary: String,
    thinking: bool,
    stopped: bool,
    events: usize,
    last_sequence: Option<u64>,
}

impl State {
    fn text(&mut self, q: &Query, value: &str) -> Result<(), String> {
        if value.is_empty() {
            return Ok(());
        }
        if self.answer.len() + value.len() > 2 * 1024 * 1024 {
            return Err(TOO_LARGE.into());
        }
        self.answer.push_str(value);
        q.emit(Delta::Text(value.into()))
    }
    fn summary(&mut self, q: &Query, value: &str) -> Result<(), String> {
        if matches!(q.delivery, Delivery::Text | Delivery::Buffered) || value.is_empty() {
            return Ok(());
        }
        if self.summary.len() + value.len() > 128 * 1024 {
            return Err(TOO_LARGE.into());
        }
        self.summary.push_str(value);
        q.emit(Delta::Summary(value.into()))
    }
    fn thinking(&mut self, q: &Query) -> Result<(), String> {
        if !self.thinking && self.answer.is_empty() {
            self.thinking = true;
            q.emit(Delta::Thinking)?;
        }
        Ok(())
    }
    // Full JSON responses and final Responses events may contain a complete summary instead of deltas.
    fn final_summary(&mut self, q: &Query, v: &Value) -> Result<(), String> {
        if !self.summary.is_empty() {
            return Ok(());
        }
        if let Some(items) = v["output"].as_array() {
            for item in items.iter().filter(|v| v["type"] == "reasoning") {
                let text = super::blocks(&item["summary"], "summary_text");
                self.summary(q, &text)?;
            }
        }
        if let Some(summary) = v["choices"][0]["message"]["reasoning_summary"].as_str() {
            self.summary(q, summary)?;
        }
        if matches!(q.protocol, Protocol::Messages) && q.request_summary() {
            for block in v["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|b| b["type"] == "thinking")
            {
                self.summary(q, block["thinking"].as_str().unwrap_or_default())?;
            }
        }
        Ok(())
    }
    fn accept(&mut self, q: &Query, event: Option<&str>, data: &str) -> Result<bool, String> {
        self.events += 1;
        if self.events > 65536 {
            return Err(TOO_LARGE.into());
        }
        if data.trim() == "[DONE]" {
            if matches!(q.protocol, Protocol::Chat) && self.stopped {
                return Ok(true);
            }
            return Err(INCOMPLETE.into());
        }
        let v: Value = serde_json::from_str(data).map_err(|_| BAD)?;
        let kind = v["type"].as_str().or(event).unwrap_or_default();
        if !v["error"].is_null()
            || matches!(kind, "error" | "response.failed" | "response.incomplete")
        {
            return Err(INCOMPLETE.into());
        }
        self.usage.observe(&v);
        match q.protocol {
            Protocol::Responses => {
                if let Some(seq) = v["sequence_number"].as_u64() {
                    if self.last_sequence.is_some_and(|prev| seq <= prev) {
                        return Ok(false);
                    }
                    self.last_sequence = Some(seq)
                }
                match kind {
                    "response.output_text.delta" => {
                        self.text(q, v["delta"].as_str().ok_or(BAD)?)?
                    }
                    "response.reasoning_summary_text.delta" => {
                        self.summary(q, v["delta"].as_str().ok_or(BAD)?)?
                    }
                    "response.reasoning_summary_text.done" if self.summary.is_empty() => {
                        self.summary(q, v["text"].as_str().unwrap_or_default())?
                    }
                    "response.output_item.added" if v["item"]["type"] == "reasoning" => {
                        self.thinking(q)?
                    }
                    "response.completed" => {
                        let response = &v["response"];
                        self.final_summary(q, response)?;
                        if !response["status"].is_null() && response["status"] != "completed" {
                            return Err(INCOMPLETE.into());
                        }
                        self.parts.complete(q, response)?;
                        if self.parts.started() {
                            return Ok(true);
                        }
                        if response["output"].is_array() {
                            let final_text = extract(q.protocol, response)?;
                            if !self.answer.is_empty() && final_text != self.answer.trim() {
                                // The verified terminal message is authoritative (e.g. multiple content blocks).
                                self.answer = final_text;
                            } else if self.answer.is_empty() {
                                self.text(q, &final_text)?;
                            }
                        }
                        return Ok(true);
                    }
                    _ => (),
                }
            }
            Protocol::Chat => {
                let Some(choice) = v["choices"]
                    .as_array()
                    .and_then(|items| items.iter().find(|c| c["index"].as_u64().unwrap_or(0) == 0))
                else {
                    return Ok(false);
                };
                if self.stopped {
                    return Err(INCOMPLETE.into());
                }
                let d = &choice["delta"];
                if let Some(calls) = d["tool_calls"].as_array() {
                    if !q.tool_enabled() || calls.len() > 1 {
                        return Err(INCOMPLETE.into());
                    }
                    for call in calls {
                        self.parts.push(
                            call["index"].as_u64().unwrap_or(0),
                            &call["id"],
                            &call["function"]["name"],
                            &call["function"]["arguments"],
                        )?;
                    }
                } else if !d["tool_calls"].is_null() || !d["function_call"].is_null() {
                    return Err(INCOMPLETE.into());
                }
                if let Some(s) = d["reasoning_summary"].as_str() {
                    self.summary(q, s)?
                }
                if d["reasoning_content"].is_string() || d["reasoning"].is_string() {
                    self.thinking(q)?
                }
                if let Some(s) = d["content"].as_str() {
                    self.text(q, s)?
                }
                if !choice["finish_reason"].is_null() {
                    if choice["finish_reason"] == "tool_calls" && self.parts.started() {
                        self.parts.finished = true
                    } else if choice["finish_reason"] != "stop" || self.parts.started() {
                        return Err(INCOMPLETE.into());
                    }
                    self.stopped = true;
                }
            }
            Protocol::Messages => {
                let d = &v["delta"];
                match kind {
                    "content_block_start" => {
                        let block = &v["content_block"];
                        match block["type"].as_str() {
                            Some("text") => {
                                self.text(q, block["text"].as_str().unwrap_or_default())?
                            }
                            Some("thinking" | "redacted_thinking") => self.thinking(q)?,
                            Some("tool_use") if q.tool_enabled() && !self.parts.started() => {
                                self.parts.push(
                                    v["index"].as_u64().ok_or(BAD)?,
                                    &block["id"],
                                    &block["name"],
                                    &Value::Null,
                                )?;
                            }
                            Some("tool_use" | "server_tool_use") => return Err(INCOMPLETE.into()),
                            _ => (),
                        }
                    }
                    "content_block_delta" => match d["type"].as_str() {
                        Some("input_json_delta") if self.parts.started() => self.parts.push(
                            v["index"].as_u64().ok_or(BAD)?,
                            &Value::Null,
                            &Value::Null,
                            &d["partial_json"],
                        )?,
                        Some("text_delta") => self.text(q, d["text"].as_str().ok_or(BAD)?)?,
                        Some("thinking_delta") if q.request_summary() => {
                            self.summary(q, d["thinking"].as_str().unwrap_or_default())?
                        }
                        Some("thinking_delta") => self.thinking(q)?,
                        _ => (),
                    },
                    "message_delta" if !d["stop_reason"].is_null() => {
                        if d["stop_reason"] == "tool_use" && self.parts.started() {
                            self.parts.finished = true;
                        } else if self.parts.started()
                            || !matches!(
                                d["stop_reason"].as_str(),
                                Some("end_turn" | "stop_sequence")
                            )
                        {
                            return Err(INCOMPLETE.into());
                        }
                        self.stopped = true;
                    }
                    "message_stop" if self.stopped => return Ok(true),
                    "message_stop" => return Err(INCOMPLETE.into()),
                    _ => (),
                }
            }
        }
        Ok(false)
    }
}

pub(super) async fn read(q: &Query, response: reqwest::Response) -> Result<Reply, String> {
    let mut state = State {
        usage: Usage::from_headers(response.headers()),
        ..State::default()
    };
    let result = parse(q, response, &mut state).await;
    state.usage.emit(q)?;
    result
}
async fn parse(
    q: &Query,
    mut response: reqwest::Response,
    state: &mut State,
) -> Result<Reply, String> {
    let sse = response
        .headers()
        .get("content-type")
        .and_then(|s| s.to_str().ok())
        .is_some_and(|s| {
            s.split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("text/event-stream")
        });
    if !sse {
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| INCOMPLETE)? {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(TOO_LARGE.into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let data: Value = serde_json::from_slice(&bytes).map_err(|_| BAD)?;
        state.usage.observe(&data);
        state.parts.complete(q, &data)?;
        if let Some(reply) = state.parts.reply(q)? {
            return Ok(reply);
        }
        let text = extract(q.protocol, &data).map_err(String::from)?;
        state.final_summary(q, &data)?;
        return Ok(Reply::Text(text));
    }
    let chunks = stream::try_unfold((response, 0usize), |(mut response, total)| async move {
        let next = response
            .chunk()
            .await
            .map_err(|_| std::io::Error::other(INCOMPLETE))?;
        match next {
            None => Ok::<_, std::io::Error>(None),
            Some(chunk) => {
                let total = total + chunk.len();
                if total > LIMIT {
                    return Err(std::io::Error::other(TOO_LARGE));
                }
                Ok(Some((chunk, (response, total))))
            }
        }
    });
    let mut events = Box::pin(sse_stream::SseStream::from_bytes_stream(chunks));
    while let Some(item) = events.next().await {
        let event = item.map_err(|_| BAD)?;
        let Some(data) = event.data.filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        if state.accept(q, event.event.as_deref(), &data)? {
            if let Some(reply) = state.parts.reply(q)? {
                return Ok(reply);
            }
            if state.answer.trim().is_empty() {
                return Err("未收到正文，请检查协议或模型能力".into());
            }
            return Ok(Reply::Text(state.answer.trim().to_owned()));
        }
    }
    Err(INCOMPLETE.into())
}

#[cfg(test)]
mod tests {
    use super::super::tests::example;
    use super::*;
    use serde_json::json;
    use std::sync::mpsc::{channel, Receiver};
    #[test]
    fn native_tool_frames_and_metering() {
        use super::super::tools::{Exchange, Tools};
        for p in [Protocol::Chat, Protocol::Messages, Protocol::Responses] {
            let (mut q, rx) = fixture(p);
            q.project_mode = Some(crate::workspace::Mode::Review);
            q.tools = Some(Tools {
                evidence: false,
                trace: vec![],
                check: Box::new(|| Ok(())),
            });
            let args = json!({"action":"lookup","search":"one"}).to_string();
            let frames = match p {
                Protocol::Chat => vec![
                    json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"workbench_project","arguments":&args[..8]}}]}}]}),
                    json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":&args[8..]}}]},"finish_reason":"tool_calls"}]}),
                    json!({"choices":[],"usage":{"prompt_tokens":13,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":3}}}),
                ],
                Protocol::Messages => vec![
                    json!({"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":3,"output_tokens":1}}}),
                    json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"c","name":"workbench_project"}}),
                    json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":args}}),
                    json!({"type":"content_block_stop","index":1}),
                    json!({"type":"message_delta","usage":{"output_tokens":7},"delta":{"stop_reason":"tool_use"}}),
                    json!({"type":"message_stop"}),
                ],
                Protocol::Responses => vec![
                    json!({"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":13,"output_tokens":7,"input_tokens_details":{"cached_tokens":3}},"output":[{"type":"function_call","name":"workbench_project","call_id":"c","arguments":args}]}}),
                ],
            };
            let mut s = State::default();
            let mut done = false;
            for v in frames {
                done = s.accept(&q, None, &v.to_string()).unwrap()
            }
            if matches!(p, Protocol::Chat) {
                done = s.accept(&q, None, "[DONE]").unwrap()
            }
            assert!(done);
            let call = s.parts.finish(&q).unwrap().unwrap();
            assert_eq!(call.args["search"], "one");
            s.usage.emit(&q).unwrap();
            let Delta::Usage(usage) = rx.try_recv().unwrap() else {
                panic!()
            };
            let v = serde_json::to_value(usage).unwrap();
            assert_eq!(v["input"], 13);
            assert_eq!(v["read"], 3);
            assert_eq!(v["output"], 7);
            assert_eq!(v["write"], Value::Null);
            q.tools.as_mut().unwrap().trace.push(Exchange {
                call: call.clone(),
                result: "synthetic receipt".into(),
            });
            assert!(q.check_call(&call).is_err());
            let req = q.request(&reqwest::Client::new()).unwrap().build().unwrap();
            let v: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            assert!(v.to_string().contains("synthetic receipt"));
            assert!(!v["tools"].to_string().contains("\"edit\""));
        }
    }
    #[test]
    fn no_unauthorized_or_truncated_call() {
        use super::super::tools::Tools;
        let (mut q, _) = fixture(Protocol::Chat);
        q.project_mode = Some(crate::workspace::Mode::Review);
        q.tools = Some(Tools {
            evidence: false,
            trace: vec![],
            check: Box::new(|| Ok(())),
        });
        let mut parts = Parts::default();
        parts
            .push(
                0,
                &json!("id"),
                &json!("workbench_project"),
                &json!(json!({"action":"edit"}).to_string()),
            )
            .unwrap();
        assert!(parts.finish(&q).is_err());
        parts.finished = true;
        assert!(parts.finish(&q).is_err());
        assert!(parts
            .push(1, &json!("id2"), &json!("other"), &Value::Null)
            .is_err());
    }
    fn fixture(protocol: Protocol) -> (Query, Receiver<Delta>) {
        let mut q = example(protocol);
        let (tx, rx) = channel();
        q.sink = Some(Box::new(move |d| tx.send(d).map_err(|_| "closed".into())));
        (q, rx)
    }
    #[test]
    fn summaries_are_separate_and_duplicates_not_replayed() {
        let (q, events) = fixture(Protocol::Responses);
        let mut s = State::default();
        for line in [
            json!({"type":"response.output_item.added","item":{"type":"reasoning","encrypted_content":"ignored"}}),
            json!({"type":"response.reasoning_summary_text.delta","delta":"摘要","sequence_number":1}),
            json!({"type":"response.reasoning_summary_text.done","text":"摘要"}),
            json!({"type":"response.output_text.delta","delta":"答","sequence_number":2}),
            json!({"type":"response.output_text.delta","delta":"答","sequence_number":2}),
        ] {
            assert!(!s.accept(&q, None, &line.to_string()).unwrap())
        }
        assert!(s
            .accept(
                &q,
                None,
                r#"{"type":"response.completed","response":{"status":"completed"}}"#
            )
            .unwrap());
        assert_eq!(
            events.try_iter().collect::<Vec<_>>(),
            vec![
                Delta::Thinking,
                Delta::Summary("摘要".into()),
                Delta::Text("答".into())
            ]
        );
        assert_eq!(s.answer, "答");
    }
    #[test]
    fn opt_in_summarized_messages_and_compatibility() {
        let (mut q, events) = fixture(Protocol::Messages);
        let mut state = State::default();
        let body = |q: &Query| {
            let request = q.request(&reqwest::Client::new()).unwrap().build().unwrap();
            serde_json::from_slice::<Value>(request.body().unwrap().as_bytes().unwrap()).unwrap()
        };
        assert_eq!(body(&q)["stream"], true);
        assert!(body(&q)["thinking"].is_null());
        state
            .accept(
                &q,
                Some("content_block_delta"),
                r#"{"delta":{"type":"thinking_delta","thinking":"never expose"}}"#,
            )
            .unwrap();
        state
            .accept(
                &q,
                Some("content_block_delta"),
                r#"{"delta":{"type":"signature_delta","signature":"never expose"}}"#,
            )
            .unwrap();
        q.delivery = Delivery::Summary;
        assert_eq!(body(&q)["thinking"]["display"], "summarized");
        state
            .accept(
                &q,
                Some("content_block_delta"),
                r#"{"delta":{"type":"thinking_delta","thinking":"brief"}}"#,
            )
            .unwrap();
        q.delivery = Delivery::Buffered;
        assert_eq!(body(&q)["stream"], false);
        state.text(&q, "final").unwrap();
        assert_eq!(
            events.try_iter().collect::<Vec<_>>(),
            vec![Delta::Thinking, Delta::Summary("brief".into())]
        );
    }
    #[test]
    fn stop_reason_and_terminal_event_are_required() {
        for (protocol, event) in [
            (
                Protocol::Chat,
                r#"{"choices":[{"finish_reason":"length"}]}"#,
            ),
            (Protocol::Chat, "[DONE]"),
            (Protocol::Messages, r#"{"type":"message_stop"}"#),
            (
                Protocol::Messages,
                r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"}}"#,
            ),
            (Protocol::Responses, r#"{"type":"response.incomplete"}"#),
            (
                Protocol::Responses,
                r#"{"type":"response.failed","error":{"message":"private"}}"#,
            ),
            (
                Protocol::Responses,
                r#"{"type":"response.completed","response":{"status":"failed"}}"#,
            ),
        ] {
            let (q, _rx) = fixture(protocol);
            let mut state = State::default();
            state.text(&q, "partial").unwrap();
            assert_eq!(state.accept(&q, None, event).unwrap_err(), INCOMPLETE);
        }
    }
    #[tokio::test]
    async fn split_frames_and_utf8_then_disconnect() {
        use axum::{
            body::{Body, Bytes},
            routing::post,
            Router,
        };
        let wire="\u{feff}: heartbeat\r\n\r\ndata: {\"choices\":\r\ndata: [{\"delta\":{\"reasoning_content\":\"hidden\",\"content\":\"文字\"}}]}\r\n\r\n";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (mut q, events) = fixture(Protocol::Chat);
        q.base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move || async move {
                let chunks = stream::iter(
                    wire.as_bytes()
                        .chunks(1)
                        .map(|b| Ok::<_, std::io::Error>(Bytes::from_static(b))),
                );
                (
                    [("content-type", "text/event-stream; charset=utf-8")],
                    Body::from_stream(chunks),
                )
            }),
        );
        tokio::select! {
            _=axum::serve(listener,app)=>panic!(),
            result=super::super::send(q)=>assert_eq!(result.unwrap_err(),INCOMPLETE)
        }
        assert_eq!(
            events.try_iter().collect::<Vec<_>>(),
            vec![
                Delta::Thinking,
                Delta::Text("文字".into()),
                Delta::Usage(Default::default())
            ]
        );
    }
}
