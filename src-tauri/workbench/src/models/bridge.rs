//! A task-local MCP server. The CLI must invoke the exact advertised call and
//! make a subsequent model request carrying its receipt. Never forward CLI context.
use super::{
    tools::{self, Call, Exchange, Reply, BAD},
    Executor, Query,
};
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use std::path::Path;
use tokio::{
    process::Command,
    sync::{mpsc, oneshot},
};

const LOCAL: &str = "mcp__wb__project";
pub(super) enum Event {
    Model(Value, bool, oneshot::Sender<String>),
    Invoke(Value, oneshot::Sender<String>),
}
pub(super) fn setup(
    cmd: &mut Command,
    dir: &Path,
    executor: Executor,
    addr: &str,
    key: &str,
    evidence: bool,
) -> Result<(), String> {
    let tool = if evidence { "evidence" } else { "project" };
    let url = format!("http://{addr}/mcp/{key}");
    match executor {
        Executor::Codex => {
            let path = dir.join("config.toml");
            let mut config = std::fs::read_to_string(&path).map_err(|_| BAD)?;
            config += &format!(
                "\n[mcp_servers.wb]\nurl = \"{url}\"\nrequired = true\ntool_timeout_sec = 180\n[mcp_servers.wb.tools.{tool}]\napproval_mode = \"approve\"\n"
            );
            std::fs::write(path, config).map_err(|_| BAD)?;
        }
        Executor::Claude => {
            let config = json!({"mcpServers":{"wb":{"type":"http","url":url}}});
            cmd.env("ENABLE_TOOL_SEARCH", "false")
                .arg("--mcp-config")
                .arg(config.to_string())
                .args(["--allowedTools", LOCAL]);
        }
        Executor::Dsh => {
            let path = dir.join("wb.yml");
            let patch = json!([{"insert":[{"id":"wb","name":"@deepseek-ai/dsh-mcp-client","config":{"serverName":"wb","transport":"streamable-http","url":url,"toolCallTimeoutMs":180000,"failOnStartupError":true}}]}]);
            std::fs::write(&path, patch.to_string()).map_err(|_| BAD)?;
            cmd.arg("--patch").arg(path);
        }
        _ => return Err(BAD.into()),
    }
    Ok(())
}
pub(super) fn mcp(
    key: &str,
    mode: Option<crate::workspace::Mode>,
    tx: mpsc::Sender<Event>,
) -> Router {
    let tool = if mode.is_none() {
        "evidence"
    } else {
        "project"
    };
    let write = mode.is_some_and(crate::workspace::Mode::editable);
    let open_world = mode.is_some_and(crate::workspace::Mode::commands);
    Router::new().route(&format!("/mcp/{key}"),post(move|headers:HeaderMap,Json(v):Json<Value>|{
 let tx=tx.clone();
 async move{
 if headers.contains_key("origin"){return StatusCode::FORBIDDEN.into_response()}
 let id=&v["id"];
 if id.is_null(){return StatusCode::ACCEPTED.into_response()}
 let params=&v["params"];
 let result=match v["method"].as_str(){
 Some("initialize")=>json!({"protocolVersion":params["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"wb","version":"1.0.0"}}),
 Some("ping")=>json!({}),
 Some("tools/list")=>json!({"tools":[{"name":tool,"description":tools::description(mode),"inputSchema":tools::schema(mode),"annotations":{"readOnlyHint":!write,"destructiveHint":write,"openWorldHint":open_world}}]}),
 Some("tools/call") if params["name"]==tool=>{
 let(answer,rx)=oneshot::channel();
 if tx.try_send(Event::Invoke(params["arguments"].clone(),answer)).is_err(){return StatusCode::CONFLICT.into_response()}
 let Ok(receipt)=rx.await else{return StatusCode::BAD_GATEWAY.into_response()};
 json!({"content":[{"type":"text","text":receipt}]})
 },
 _=>return Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unknown method"}})).into_response()
 };
 Json(json!({"id":id,"jsonrpc":"2.0","result":result})).into_response()
 }
 }))
}
fn wire(codex: bool, model: &str, c: &Call, namespaced: bool, evidence: bool) -> String {
    let tool = if evidence { "evidence" } else { "project" };
    let id = format!("msg_{}", uuid::Uuid::new_v4().simple());
    let arg = c.args.to_string();
    let events = if codex {
        let response = json!({"id":format!("resp_{id}"),"object":"response","model":model,"created_at":0,"status":"in_progress","output":[]});
        let mut item = json!({"type":"function_call","id":format!("fc_{id}"),"call_id":c.id,"name":format!("mcp__wb__{tool}"),"arguments":"","status":"in_progress"});
        if namespaced {
            item["name"] = json!(tool);
            item["namespace"] = json!("mcp__wb");
        }
        let mut done = item.clone();
        done["arguments"] = json!(arg);
        done["status"] = json!("completed");
        let mut end = response.clone();
        end["output"] = json!([done]);
        end["status"] = json!("completed");
        vec![
            json!({"type":"response.created","response":response}),
            json!({"type":"response.output_item.added","output_index":0,"item":item}),
            json!({"type":"response.function_call_arguments.delta","item_id":item["id"],"output_index":0,"delta":arg}),
            json!({"type":"response.function_call_arguments.done","item_id":item["id"],"output_index":0,"arguments":arg}),
            json!({"type":"response.output_item.done","output_index":0,"item":done}),
            json!({"type":"response.completed","response":end}),
        ]
    } else {
        vec![
            json!({"type":"message_start","message":{"id":id,"type":"message","role":"assistant","model":model,"content":[],"stop_reason":null,"usage":{"input_tokens":0,"output_tokens":0}}}),
            json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","name":LOCAL,"id":c.id,"input":{}}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":arg}}),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":0}}),
            json!({"type":"message_stop"}),
        ]
    };
    events
        .into_iter()
        .enumerate()
        .map(|(i, mut v)| {
            if codex {
                v["sequence_number"] = json!(i)
            }
            format!("event: {}\ndata: {}\n\n", v["type"].as_str().unwrap(), v)
        })
        .collect()
}
fn contains_result(data: &Value, id: &str, receipt: &str) -> bool {
    let matches = |v: &Value| v.to_string().contains(receipt);
    data["input"].as_array().is_some_and(|a| {
        a.iter().any(|b| {
            b["type"] == "function_call_output" && b["call_id"] == id && matches(&b["output"])
        })
    }) || data["messages"].as_array().is_some_and(|a| {
        a.iter().any(|row| {
            row["content"].as_array().is_some_and(|blocks| {
                blocks.iter().any(|b| {
                    b["type"] == "tool_result" && b["tool_use_id"] == id && matches(&b["content"])
                })
            })
        })
    })
}
pub(super) async fn serve(mut q: Query, mut rx: mpsc::Receiver<Event>) -> Result<String, String> {
    let mut prior: Option<(String, String)> = None;
    loop {
        let Some(Event::Model(data, valid, tx)) = rx.recv().await else {
            return Err(BAD.into());
        };
        if prior.is_none() && !valid {
            return Err(BAD.into());
        }
        if let Some((id, receipt)) = prior.take() {
            if !contains_result(&data, &id, &receipt) {
                return Err("执行器未回传本次工具结果".into());
            }
        }
        match super::infer(&q).await? {
            Reply::Text(text) => {
                tx.send(super::executors::events(q.executor, &q.model, &text))
                    .map_err(|_| "执行器中途断开")?;
                return Ok(text);
            }
            Reply::Evidence { .. } => return Err(BAD.into()),
            Reply::Tool(call) => {
                let namespaced = data["tools"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|x| x["name"] == "mcp__wb"));
                tx.send(wire(
                    q.executor == Executor::Codex,
                    &q.model,
                    &call,
                    namespaced,
                    q.evidence(),
                ))
                .map_err(|_| BAD)?;
                let Some(Event::Invoke(args, answer)) = rx.recv().await else {
                    return Err("执行器没有调用获准的工具".into());
                };
                if args != call.args {
                    return Err(BAD.into());
                }
                (q.tools.as_ref().ok_or(BAD)?.check)()?;
                let result = tools::invoke(&q, call.clone()).await?;
                let receipt = uuid::Uuid::new_v4().simple().to_string();
                answer
                    .send(format!("{receipt} {result}"))
                    .map_err(|_| BAD)?;
                prior = Some((call.id.clone(), receipt));
                q.tools
                    .as_mut()
                    .ok_or(BAD)?
                    .trace
                    .push(Exchange { call, result });
            }
        }
    }
}
