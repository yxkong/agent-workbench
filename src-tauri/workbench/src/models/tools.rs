//! Only complete, explicitly advertised workbench calls can cross the executor boundary.
use super::{stream::Delta, Protocol, Query};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
use tokio::sync::oneshot;
use uuid::Uuid;

// Keep some room for the final answer. The renderer uses the same ceiling.
pub const MAX_CALLS: usize = 64;
pub const NAME: &str = "workbench_project";
pub const BAD: &str = "项目工具调用不完整、重复或超出本轮权限";
#[derive(Deserialize, Serialize, Debug, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
pub struct Call {
    pub id: String,
    pub args: Value,
}
#[derive(Serialize, Debug)]
#[serde(untagged)]
pub enum Reply {
    Text(String),
    Tool(Call),
    Evidence { calls: Vec<Call> },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Exchange {
    pub call: Call,
    pub result: String,
}
pub struct Tools {
    pub evidence: bool,
    pub trace: Vec<Exchange>,
    pub check: Box<dyn Fn() -> Result<(), String> + Send + Sync>,
}
const SKILL: &str = "workbench_skill";
#[derive(Clone)]
pub(crate) struct SkillWire {
    action: String,
    input_refs: Vec<String>,
    parameters: Value,
}
impl SkillWire {
    // Only the host constructs the exact projection of the frozen skill.
    pub(crate) fn new(
        action: String,
        input_refs: Vec<String>,
        parameters: Value,
    ) -> Result<Self, &'static str> {
        if action.is_empty()
            || action.len() > 96
            || !action
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
            || input_refs.len() > 8
            || input_refs
                .iter()
                .any(|id| uuid::Uuid::parse_str(id).is_err())
            || !parameters.is_object()
            || parameters.to_string().len() > 32768
        {
            return Err(BAD);
        }
        Ok(Self {
            action,
            input_refs,
            parameters,
        })
    }
    fn schema(&self) -> Value {
        json!({
            "type":"object","additionalProperties":false,
            "required":["actionId","inputRefs","parameters"],
            "properties":{
                "actionId":{"type":"string","enum":[self.action]},
                "inputRefs":{"type":"array","enum":[self.input_refs]},
                "parameters":{"type":"object","enum":[self.parameters]}
            }
        })
    }
    fn matches(&self, args: &Value) -> bool {
        args == &json!({"actionId":self.action,"inputRefs":self.input_refs,"parameters":self.parameters})
    }
}
use crate::workspace::Mode;
pub const EVIDENCE: &str = "workbench_evidence";
pub const MAX_EVIDENCE: usize = 8;
fn evidence_args(args: &Value) -> bool {
    args.as_object().is_some_and(|o| o.len() == 2)
        && matches!(args["action"].as_str(), Some("inspect" | "code" | "page"))
        && args["index"].as_u64().is_some_and(|i| i > 0 && i <= 100000)
}
pub fn schema(mode: Option<Mode>) -> Value {
    if mode.is_none() {
        return json!({"type":"object","additionalProperties":false,"required":["action","index"],
            "properties":{"action":{"type":"string","enum":["inspect","code","page"]},
            "index":{"type":"integer","minimum":1,"maximum":100000}}});
    }
    let write = mode.is_some_and(Mode::editable);
    let mut schema = json!({"type":"object","additionalProperties":false,"properties":{
 "action":{"type":"string","enum":["lookup"]},"search":{"type":"string","description":"Literal symbol or keyword"},
 "paths":{"type":"array","items":{"type":"string"},"maxItems":4}},"required":["action"]});
    if write {
        schema["properties"]["action"]["enum"] = json!(["lookup", "edit"]);
        schema["properties"]["changes"] = json!({"type":"array","items":{"type":"object","properties":{"path":{"type":"string"},"find":{"type":"string"},"replace":{"type":"string"}},"required":["path","find","replace"],"additionalProperties":false}});
    }
    if mode.is_some_and(Mode::tests) {
        schema["properties"]["action"]["enum"]
            .as_array_mut()
            .unwrap()
            .push(json!("test"));
        schema["properties"]["test"] = json!({"type":"integer","minimum":0,"description":"Zero based test index, defaults to 0"});
    }
    if mode.is_some_and(Mode::commands) {
        schema["properties"]["action"]["enum"]
            .as_array_mut()
            .unwrap()
            .push(json!("shell"));
        schema["properties"]["command"] = json!({"type":"string","maxLength":16384,"description":"A foreground command in the project directory. Use the host system shell."});
    }
    schema
}
pub fn description(mode: Option<Mode>) -> &'static str {
    if mode.is_none() {
        return "Read only. inspect: verify one finding. code: check its local code. page: read a page. Use index from the current task.";
    }
    if mode == Some(Mode::Full) {
        return "Full access for this session: shell with command, lookup, edit, test. Only execute the user's task. Await receipt.";
    }
    if !mode.is_some_and(Mode::tests) {
        return "Inspect via lookup. Only when present, edit submits exact replacements. No command execution.";
    }
    "Use shell with command for Git history, installed tools and service queries. Each command requires explicit one-time approval. Use lookup for source, edit for exact changes and test for listed tests. Wait for each receipt."
}
impl Query {
    pub fn edits(&self) -> bool {
        self.project_mode.is_some_and(|m| m.editable())
    }
    pub fn evidence(&self) -> bool {
        self.tools.as_ref().is_some_and(|t| t.evidence)
    }
    fn tool_name(&self) -> &'static str {
        if self.skill.is_some() {
            SKILL
        } else if self.evidence() {
            EVIDENCE
        } else {
            NAME
        }
    }
    fn limit(&self) -> usize {
        if self.skill.is_some() {
            3
        } else if self.evidence() {
            MAX_EVIDENCE
        } else {
            MAX_CALLS
        }
    }
    pub fn tool_enabled(&self) -> bool {
        self.tools
            .as_ref()
            .is_some_and(|t| self.valid_tool_scope(t) && t.trace.len() < self.limit())
    }
    fn valid_tool_scope(&self, t: &Tools) -> bool {
        if self.skill.is_some() || self.executor == super::Executor::Workbench {
            self.skill.is_some()
                && self.executor == super::Executor::Workbench
                && !t.evidence
                && self.project_mode.is_none()
        } else {
            t.evidence == self.project_mode.is_none()
        }
    }
    pub fn check_call(&self, call: &Call) -> Result<(), String> {
        if !self.tool_enabled()
            || call.id.is_empty()
            || call.id.len() > 180
            || call.id.chars().any(char::is_control)
            || call.args.to_string().len() > 65536
            || self
                .tools
                .as_ref()
                .unwrap()
                .trace
                .iter()
                .any(|x| x.call.id == call.id)
            || !(if let Some(skill) = &self.skill {
                skill.matches(&call.args)
            } else if self.evidence() {
                evidence_args(&call.args)
            } else {
                match call.args["action"].as_str() {
                    Some("lookup") => true,
                    Some("edit") => self.edits(),
                    Some("test") => self.project_mode.is_some_and(Mode::tests),
                    Some("shell") => {
                        self.project_mode.is_some_and(Mode::commands)
                            && call.args.as_object().is_some_and(|v| v.len() == 2)
                            && call.args["command"].as_str().is_some_and(|s| {
                                !s.trim().is_empty() && s.len() <= 16384 && !s.contains('\0')
                            })
                    }
                    _ => false,
                }
            })
        {
            return Err(BAD.into());
        }
        Ok(())
    }
    pub fn prepare_tools(&self, body: &mut Value) -> Result<(), &'static str> {
        let Some(t) = &self.tools else {
            return if self.skill.is_some() || self.executor == super::Executor::Workbench {
                Err(BAD)
            } else {
                Ok(())
            };
        };
        if !self.valid_tool_scope(t) || t.trace.len() > self.limit() {
            return Err(BAD);
        }
        let resp = matches!(self.protocol, Protocol::Responses);
        let name = self.tool_name();
        let params = self
            .skill
            .as_ref()
            .map(SkillWire::schema)
            .unwrap_or_else(|| schema(self.project_mode));
        let desc = if self.skill.is_some() {
            "Execute only the exact skill action and bound references provided by Workbench."
        } else {
            description(self.project_mode)
        };
        if self.tool_enabled() {
            body["tools"] = json!([match self.protocol {
                Protocol::Chat =>
                    json!({"type":"function","function":{"name":name,"description":desc,"parameters":params}}),
                Protocol::Messages => json!({"name":name,"description":desc,"input_schema":params}),
                Protocol::Responses =>
                    json!({"type":"function","strict":false,"name":name,"description":desc,"parameters":params}),
            }]);
            if resp {
                body["parallel_tool_calls"] = json!(false);
            }
        }
        if t.trace.is_empty() {
            return Ok(());
        }
        if resp && body["input"].is_string() {
            body["input"] = json!([{"role":"user","content":self.prompt}]);
        }
        let rows = body[if resp { "input" } else { "messages" }]
            .as_array_mut()
            .ok_or(BAD)?;
        // Bound replays even for large tool output. Keep the newest complete pairs
        // and the original user task. Never splice an orphan tool result into history.
        let mut bytes = 0;
        let mut start = t.trace.len();
        for x in t.trace.iter().rev() {
            bytes += x.result.len() + x.call.args.to_string().len();
            if bytes > 128 * 1024 {
                break;
            }
            start -= 1;
        }
        for (i, x) in t.trace.iter().enumerate() {
            let id = &x.call.id;
            let args = &x.call.args;
            if self
                .skill
                .as_ref()
                .is_some_and(|skill| !skill.matches(args))
                || (t.evidence && !evidence_args(args))
                || id.chars().any(char::is_control)
                || id.is_empty()
                || id.len() > 180
                || x.result.len() > 32768
                || args.to_string().len() > 65536
                || t.trace[..i].iter().any(|y| y.call.id == *id)
            {
                return Err(BAD);
            }
            if i < start {
                continue;
            }
            let pair = match self.protocol {
                Protocol::Responses => [
                    json!({"type":"function_call","call_id":id,"name":name,"arguments":args.to_string()}),
                    json!({"type":"function_call_output","call_id":id,"output":x.result}),
                ],
                Protocol::Chat => [
                    json!({"role":"assistant","content":null,"tool_calls":[{"id":id,"type":"function","function":{"name":name,"arguments":args.to_string()}}]}),
                    json!({"role":"tool","tool_call_id":id,"content":x.result}),
                ],
                Protocol::Messages => [
                    json!({"role":"assistant","content":[{"type":"tool_use","id":id,"name":name,"input":args}]}),
                    json!({"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":x.result}]}),
                ],
            };
            rows.extend(pair);
        }
        Ok(())
    }
}
#[derive(Default)]
pub struct Parts {
    preceding: Vec<Call>,
    id: String,
    name: String,
    args: String,
    index: Option<u64>,
    pub finished: bool,
}
impl Parts {
    pub fn started(&self) -> bool {
        self.index.is_some()
    }
    pub fn push(
        &mut self,
        index: u64,
        id: &Value,
        name: &Value,
        args: &Value,
    ) -> Result<(), String> {
        if self.index.is_some_and(|i| i != index) || self.finished {
            return Err(BAD.into());
        }
        self.index = Some(index);
        if let Some(id) = id.as_str().filter(|s| !s.is_empty()) {
            if !self.id.is_empty() && self.id != id {
                return Err(BAD.into());
            }
            self.id = id.into()
        }
        if let Some(s) = name.as_str() {
            self.name += s
        }
        if let Some(s) = args.as_str() {
            self.args += s
        }
        if self.args.len() > 65536 || self.name.len() > 80 {
            return Err(BAD.into());
        }
        Ok(())
    }
    pub fn finish(&self, q: &Query) -> Result<Option<Call>, String> {
        if !self.started() {
            return Ok(None);
        }
        if !self.finished || self.name != q.tool_name() {
            return Err(BAD.into());
        }
        let call = Call {
            id: self.id.clone(),
            args: serde_json::from_str(&self.args).map_err(|_| BAD)?,
        };
        q.check_call(&call)?;
        Ok(Some(call))
    }
    pub(super) fn reply(&mut self, q: &Query) -> Result<Option<Reply>, String> {
        let Some(last) = self.finish(q)? else {
            return Ok(None);
        };
        if self.preceding.is_empty() {
            return Ok(Some(Reply::Tool(last)));
        }
        let mut calls = std::mem::take(&mut self.preceding);
        calls.push(last);
        let mut seen = std::collections::HashSet::new();
        if !calls.iter().all(|call| seen.insert(&call.id)) {
            return Err(BAD.into());
        }
        Ok(Some(Reply::Evidence { calls }))
    }
    pub(super) fn complete(&mut self, q: &Query, v: &Value) -> Result<(), String> {
        let p = q.protocol;
        let (items, kind) = match p {
            Protocol::Responses => (&v["output"], "function_call"),
            Protocol::Chat => (&v["choices"][0]["message"]["tool_calls"], "function"),
            Protocol::Messages => (&v["content"], "tool_use"),
        };
        for item in items
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| i["type"] == kind)
        {
            if self.started() {
                // Responses providers may emit several reads despite parallel_tool_calls=false.
                // Validate the entire batch before returning any call to the Pi loop.
                if !matches!(p, Protocol::Responses)
                    || q.executor != super::Executor::Pi
                    || !q.evidence()
                    || q.tools.as_ref().ok_or(BAD)?.trace.len() + self.preceding.len() + 2
                        > MAX_EVIDENCE
                {
                    return Err(BAD.into());
                }
                let previous = std::mem::take(self);
                let call = previous.finish(q)?.ok_or(BAD)?;
                self.preceding = previous.preceding;
                self.preceding.push(call);
            }
            match p {
                Protocol::Responses => {
                    self.push(0, &item["call_id"], &item["name"], &item["arguments"])?
                }
                Protocol::Chat => self.push(
                    0,
                    &item["id"],
                    &item["function"]["name"],
                    &item["function"]["arguments"],
                )?,
                Protocol::Messages => self.push(
                    0,
                    &item["id"],
                    &item["name"],
                    &json!(item["input"].to_string()),
                )?,
            }
            self.finished = match p {
                Protocol::Responses => v["status"] == "completed",
                Protocol::Chat => v["choices"][0]["finish_reason"] == "tool_calls",
                Protocol::Messages => v["stop_reason"] == "tool_use",
            };
        }
        Ok(())
    }
}
type Tickets = Mutex<HashMap<Uuid, oneshot::Sender<String>>>;
static WAITING: LazyLock<Tickets> = LazyLock::new(Default::default);
struct Ticket(Uuid);
impl Drop for Ticket {
    fn drop(&mut self) {
        if let Ok(mut map) = WAITING.lock() {
            map.remove(&self.0);
        }
    }
}
pub(super) fn resolve(ticket: Uuid, result: String) -> Result<(), String> {
    if result.is_empty() || result.len() > 32768 {
        return Err(BAD.into());
    }
    WAITING
        .lock()
        .map_err(|_| BAD)?
        .remove(&ticket)
        .ok_or(BAD)?
        .send(result)
        .map_err(|_| BAD.into())
}
#[tauri::command]
pub fn model_tool_result(
    window: tauri::Webview,
    ticket: Uuid,
    result: String,
) -> Result<(), String> {
    if window.label() != "workbench" {
        return Err(BAD.into());
    }
    resolve(ticket, result)
}
pub async fn invoke(q: &Query, call: Call) -> Result<String, String> {
    let ticket = Ticket(Uuid::new_v4());
    let (tx, rx) = oneshot::channel();
    WAITING.lock().map_err(|_| BAD)?.insert(ticket.0, tx);
    q.sink.as_ref().ok_or(BAD)?(Delta::Tool {
        ticket: ticket.0,
        call,
    })?;
    rx.await.map_err(|_| BAD.into())
}

#[cfg(test)]
mod evidence_tests {
    use super::*;
    #[test]
    fn workbench_skill_wire_is_exclusive_and_preserves_exact_types() {
        let reference = Uuid::new_v4().to_string();
        for protocol in [Protocol::Responses, Protocol::Chat, Protocol::Messages] {
            let mut q = super::super::tests::example(protocol);
            q.executor = super::super::Executor::Workbench;
            assert_eq!(q.prepare_tools(&mut json!({})), Err(BAD));
            q.skill = Some(
                SkillWire::new(
                    "audio.review".into(),
                    vec![reference.clone()],
                    json!({"seconds":2}),
                )
                .unwrap(),
            );
            q.tools = Some(Tools {
                evidence: false,
                trace: vec![],
                check: Box::new(|| Ok(())),
            });
            let mut body = json!({});
            q.prepare_tools(&mut body).unwrap();
            assert!(body.to_string().contains(SKILL));
            assert!(!body.to_string().contains(NAME));
            assert!(!body.to_string().contains(EVIDENCE));
            let good = json!({"actionId":"audio.review","inputRefs":[reference],"parameters":{"seconds":2}});
            assert!(q
                .check_call(&Call {
                    id: "ok".into(),
                    args: good.clone()
                })
                .is_ok());
            let mut different = good.clone();
            different["parameters"]["seconds"] = json!("2");
            assert!(q
                .check_call(&Call {
                    id: "coerced".into(),
                    args: different
                })
                .is_err());
            let mut extra = good.clone();
            extra["path"] = json!("/outside");
            assert!(q
                .check_call(&Call {
                    id: "extra".into(),
                    args: extra
                })
                .is_err());
            q.tools.as_mut().unwrap().evidence = true;
            assert_eq!(q.prepare_tools(&mut json!({})), Err(BAD));
            q.tools.as_mut().unwrap().evidence = false;
            q.project_mode = Some(Mode::Review);
            assert_eq!(q.prepare_tools(&mut json!({})), Err(BAD));
        }
    }

    #[test]
    fn multiple_completed_reads_are_atomic_and_limited_to_pi_evidence() {
        let mut q = super::super::tests::example(Protocol::Responses);
        q.executor = super::super::Executor::Pi;
        q.tools = Some(Tools {
            evidence: true,
            trace: vec![],
            check: Box::new(|| Ok(())),
        });
        let item = |id: &str, action: &str| {
            json!({"type":"function_call", "name":EVIDENCE, "call_id":id,
            "arguments":json!({"action":action, "index":1}).to_string()})
        };
        let one = item("a", "inspect");
        let two = item("b", "code");
        let read = |q: &Query, items: Vec<Value>| -> Result<Reply, String> {
            let mut parts = Parts::default();
            parts.complete(q, &json!({"status":"completed","output":items}))?;
            parts.reply(q)?.ok_or(BAD.into())
        };
        let pair = vec![one.clone(), two.clone()];
        let Reply::Evidence { calls } = read(&q, pair.clone()).unwrap() else {
            panic!()
        };
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "a");
        assert_eq!(calls[1].args["action"], "code");
        assert!(read(&q, vec![one.clone(), item("a", "code")]).is_err());
        assert!(read(&q, vec![one.clone(), item("b", "submit")]).is_err());
        assert!(read(&q, vec![item("x", "edit"), two.clone()]).is_err());
        q.executor = super::super::Executor::Codex;
        assert!(read(&q, pair.clone()).is_err());
        q.executor = super::super::Executor::Pi;
        q.tools.as_mut().unwrap().trace = (0..7)
            .map(|i| Exchange {
                call: Call {
                    id: i.to_string(),
                    args: json!({"action":"page","index":1}),
                },
                result: "{}".into(),
            })
            .collect();
        assert!(read(&q, pair).is_err());
        assert!(matches!(read(&q, vec![one]), Ok(Reply::Tool(_))));
    }
    #[test]
    fn scoped_read_only_and_bounded() {
        for protocol in [Protocol::Chat, Protocol::Messages, Protocol::Responses] {
            let mut q = super::super::tests::example(protocol);
            q.tools = Some(Tools {
                evidence: true,
                trace: vec![],
                check: Box::new(|| Ok(())),
            });
            let mut body = json!({});
            q.prepare_tools(&mut body).unwrap();
            assert!(body.to_string().contains(EVIDENCE));
            assert!(!body.to_string().contains(NAME));
            let valid = json!({"action":"code","index":11});
            let check = |args| {
                q.check_call(&Call {
                    id: "c".into(),
                    args,
                })
            };
            assert!(check(valid.clone()).is_ok());
            for args in [
                json!({"action":"lookup","index":1}),
                json!({"action":"submit","index":1}),
                json!({"action":"inspect","index":1,"path":"x"}),
                json!({"action":"page","index":0}),
            ] {
                assert!(check(args).is_err());
            }
            let mut parts = Parts::default();
            parts
                .push(0, &json!("c"), &json!(NAME), &json!(valid.to_string()))
                .unwrap();
            parts.finished = true;
            assert!(parts.finish(&q).is_err());
            q.project_mode = Some(Mode::Full);
            assert!(!q.tool_enabled());
            q.project_mode = None;
            for i in 0..MAX_EVIDENCE {
                q.tools.as_mut().unwrap().trace.push(Exchange {
                    call: Call {
                        id: i.to_string(),
                        args: valid.clone(),
                    },
                    result: "{}".into(),
                });
            }
            assert!(!q.tool_enabled());
        }
    }
}
