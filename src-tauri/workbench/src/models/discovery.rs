use super::{endpoint, Pending, Protocol};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeSet, time::Duration};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Connection {
    base_url: String,
    api_key: String,
    vault: Option<super::vault::Saved>,
    protocol: Protocol,
}

#[derive(Serialize)]
pub struct Listing {
    models: Vec<String>,
    partial: bool,
}

fn extract(data: &Value) -> Result<Listing, String> {
    let body = data.get("data").unwrap_or(data);
    let items = body
        .as_array()
        .or_else(|| body.get("items")?.as_array())
        .or_else(|| body.get("models")?.as_array())
        .ok_or("未识别模型列表，请手动填写模型 ID")?;
    let mut names = BTreeSet::new();
    let mut partial = [data, body].iter().any(|v| {
        v["has_more"] == true || v["total"].as_u64().is_some_and(|n| n > items.len() as u64)
    });
    for row in items {
        let Some(name) = row["id"]
            .as_str()
            .or_else(|| row["model"].as_str())
            .or_else(|| row.as_str())
        else {
            partial = true;
            continue;
        };
        if name.is_empty()
            || name.starts_with('-')
            || name.encode_utf16().count() > 128
            || name.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        {
            partial = true;
            continue;
        }
        if names.len() >= 1000 {
            partial = true;
            break;
        }
        names.insert(name.to_owned());
    }
    if names.is_empty() {
        return Err("服务未返回可选模型，可手动填写模型 ID".into());
    }
    Ok(Listing {
        models: names.into_iter().collect(),
        partial,
    })
}

async fn discover(c: Connection) -> Result<Listing, String> {
    let mut url = endpoint(&c.base_url, Protocol::Responses)?;
    url.path_segments_mut()
        .map_err(|_| "基址无效")?
        .pop()
        .push("models");
    if c.api_key.len() > 8192 || !c.api_key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("密钥格式无效".into());
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_proxy()
        .build()
        .map_err(|_| "无法初始化连接")?;
    let mut req = client.get(url);
    if matches!(c.protocol, Protocol::Messages) {
        req = req.header("anthropic-version", "2023-06-01");
        if !c.api_key.is_empty() {
            req = req.header("x-api-key", c.api_key)
        }
    } else if !c.api_key.is_empty() {
        req = req.bearer_auth(c.api_key)
    }
    let mut result = req
        .send()
        .await
        .map_err(|_| "获取模型失败，请检查网络、证书和基址")?;
    if !result.status().is_success() {
        let hint = match result.status().as_u16() {
            401 | 403 => "请检查密钥及目录权限",
            300..=399 => "已拒绝重定向，请填写最终基址",
            _ => "目录不可用，可手动填写模型 ID",
        };
        return Err(format!("HTTP {} · {hint}", result.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = result.chunk().await.map_err(|_| "模型目录响应中断")? {
        if body.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("目录超过 2 MiB，请手动填写模型 ID".into());
        }
        body.extend_from_slice(&chunk)
    }
    extract(&serde_json::from_slice(&body).map_err(|_| "目录格式无效，请手动填写模型 ID")?)
}
#[tauri::command]
pub async fn list_models(
    window: tauri::Webview,
    pending: tauri::State<'_, Pending>,
    id: String,
    connection: Connection,
) -> Result<Listing, String> {
    super::catalog::validate(&window, &id)?;
    pending
        .run(id, async move {
            let mut c = connection;
            if let Some(vault) = c.vault.take() {
                if !c.api_key.is_empty() || c.protocol != vault.auth {
                    return Err("连接认证不一致".into());
                }
                c.api_key = super::vault::read(&window, &c.base_url, vault).await?;
            }
            discover(c).await
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn directory_is_not_a_route() {
        let l=extract(&json!({"data":{"items":[{"id":"b","url":"https://example.invalid"},{"model":"a"},"b","-arg","bad space"]}})).unwrap();
        assert_eq!(l.models, ["a", "b"]);
        assert!(l.partial);
        assert!(extract(&json!({"error":"sensitive"})).is_err());
        assert!(extract(&json!({"data":[]})).is_err());
    }
    #[tokio::test]
    async fn directory_protocols() {
        use axum::{http::HeaderMap, routing::get, Json, Router};
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/gateway/v1", socket.local_addr().unwrap());
        let app = Router::new().route(
            "/gateway/v1/models",
            get(|h: HeaderMap| async move {
                let name = if h.contains_key("x-api-key") {
                    assert_eq!(h["x-api-key"], "local");
                    assert!(h.contains_key("anthropic-version"));
                    assert!(!h.contains_key("authorization"));
                    "m"
                } else {
                    assert_eq!(h["authorization"], "Bearer local");
                    "o"
                };
                Json(json!({"data":[{"id":name}],"has_more":true}))
            }),
        );
        let job = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        for protocol in [Protocol::Responses, Protocol::Chat, Protocol::Messages] {
            let l = discover(Connection {
                base_url: base_url.clone(),
                api_key: "local".into(),
                vault: None,
                protocol,
            })
            .await
            .unwrap();
            assert_eq!(
                l.models,
                [if matches!(protocol, Protocol::Messages) {
                    "m"
                } else {
                    "o"
                }]
            );
            assert!(l.partial)
        }
        job.abort();
    }
}
