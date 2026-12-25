//! Text-only ACP client. No files, terminal, MCP servers or permissions are exposed.
use serde_json::{json, Value};
use std::path::Path;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

pub(super) fn config(address: &str, model: &str) -> String {
    json!({"provider":"openai-chat", "model":model, "api_base":format!("http://{address}/v1"),
        "auth":"api_key","api_key_env":"WORKBENCH_MODEL_TOKEN", "session_titles":"off",
        "retry_budget_s":0,"next_question":false,"request_max_retries":0,
        "stream_max_retries":0,"compaction":{"enabled":false}})
    .to_string()
}

pub(super) async fn chat(
    mut input: impl AsyncWrite + Unpin,
    output: impl AsyncRead + Unpin,
    cwd: &Path,
    text: &str,
) -> Result<String, String> {
    let mut lines = BufReader::new(output.take(3 * 1024 * 1024)).lines();
    let mut reply = String::new();
    let mut sid = String::new();
    for (id, method) in [(1, "initialize"), (2, "session/new"), (3, "session/prompt")] {
        let params = match id {
            1 => {
                json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}})
            }
            2 => json!({"cwd":cwd,"mcpServers":[]}),
            _ => json!({"sessionId":sid,"prompt":[{"type":"text","text":text}]}),
        };
        let request = json!({"jsonrpc":"2.0","method":method,"id":id,"params":params});
        input
            .write_all(format!("{request}\n").as_bytes())
            .await
            .map_err(|_| "FreeHand 未接受请求")?;
        loop {
            let line = lines
                .next_line()
                .await
                .map_err(|_| "FreeHand 输出无效")?
                .ok_or("FreeHand 已退出或输出超过限制")?;
            let v: Value = serde_json::from_str(&line).map_err(|_| "FreeHand 未返回 ACP 消息")?;
            if v["jsonrpc"] != "2.0" || !v["error"].is_null() {
                return Err("FreeHand 协议或执行失败".into());
            }
            if !v["method"].is_null() {
                if !v["id"].is_null()
                    || v["method"] != "session/update"
                    || id != 3
                    || v["params"]["sessionId"] != sid
                {
                    return Err("只读对话拒绝额外命令或授权".into());
                }
                let update = &v["params"]["update"];
                match update["sessionUpdate"].as_str() {
                    Some("agent_message_chunk") => reply.push_str(
                        update["content"]["text"]
                            .as_str()
                            .ok_or("不支持非文本回复")?,
                    ),
                    Some("tool_call" | "tool_call_update") => {
                        return Err("只读对话不允许工具调用".into())
                    }
                    _ => {}
                }
                continue;
            }
            if v["id"] != id {
                return Err("FreeHand 响应顺序不匹配".into());
            }
            let result = &v["result"];
            match id {
                1 if result["protocolVersion"] != 1 => return Err("FreeHand 协议版本不兼容".into()),
                2 => {
                    sid = result["sessionId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or("FreeHand 会话无效")?
                        .to_string()
                }
                3 if result["stopReason"] != "end_turn" => return Err("FreeHand 未完成回复".into()),
                _ => {}
            }
            break;
        }
    }
    Ok(reply.trim().to_owned())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn acp_requires_the_expected_session_and_denies_tools() {
        for (kind, session, ok) in [
            ("agent_message_chunk", "a", true),
            ("agent_message_chunk", "b", false),
            ("tool_call", "a", false),
        ] {
            let mut bytes = Vec::new();
            for line in [
                json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}),
                json!({"jsonrpc":"2.0","id":2,"result":{"sessionId":"a"}}),
                json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":kind,"content":{"text":"ok"}}}}),
                json!({"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}),
            ] {
                bytes.extend_from_slice(format!("{line}\n").as_bytes())
            }
            let mut request = Vec::new();
            let result = chat(
                &mut request,
                bytes.as_slice(),
                Path::new("/isolated"),
                "hello",
            )
            .await;
            if ok {
                assert_eq!(result.unwrap(), "ok")
            } else {
                assert!(result.is_err())
            }
            let requests: Vec<Value> = String::from_utf8(request)
                .unwrap()
                .lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect();
            assert_eq!(
                requests[0]["params"]["clientCapabilities"]["terminal"],
                false
            );
            assert_eq!(requests[1]["params"]["mcpServers"], json!([]));
            assert_eq!(requests[2]["params"]["prompt"][0]["text"], "hello");
        }
    }
}
