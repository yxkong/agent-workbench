//! Speech uses a registered personal model. Never accept a destination or a key from the skill.
use super::{endpoint, validate, Catalog, Pending, Target};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Url};
use serde_json::{json, Value};
use uuid::Uuid;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Speech {
    revision: Uuid,
    model_ref: String,
    text: String,
    voice: String,
    rate: u16,
    session: Uuid,
}
fn prepare(t: &Target, s: &Speech) -> Result<(Url, Value), String> {
    if t.managed.is_some()
        || !matches!(t.model.as_str(), "speech-2.8-hd" | "speech-2.8-turbo")
        || !matches!(
            t.protocol,
            super::Protocol::Chat | super::Protocol::Responses
        )
    {
        return Err("请选择已启用的个人语音模型".into());
    }
    if s.text.trim().is_empty()
        || s.text.chars().count() > 1200
        || !(100..=260).contains(&s.rate)
        || !matches!(
            s.voice.as_str(),
            "Chinese (Mandarin)_Gentleman" | "female-shaonv" | "male-qn-qingse"
        )
    {
        return Err("请检查配音文稿、语速和声音".into());
    }
    let mut url = endpoint(&t.base_url, t.protocol)?;
    let path = url
        .path()
        .strip_suffix("chat/completions")
        .or_else(|| url.path().strip_suffix("responses"))
        .ok_or("不支持的语音协议")?;
    url.set_path(&format!("{path}audio/speech"));
    // The relay treats response_format as both encoding and container. Let it negotiate MPEG.
    Ok((
        url,
        json!({"model":t.model,"voice":s.voice,"input":s.text,"speed":s.rate as f64/175.0}),
    ))
}
#[tauri::command]
pub async fn model_speech(
    window: tauri::Webview,
    pending: tauri::State<'_, Pending>,
    catalog: tauri::State<'_, Catalog>,
    id: String,
    query: Speech,
) -> Result<Value, String> {
    validate(&window, &id)?;
    let lookup = || catalog.by_id(query.revision, &query.model_ref);
    let mut target = lookup()?;
    let (url, body) = prepare(&target, &query)?;
    pending
        .run(id, async {
            target.unlock(&window).await?;
            lookup()?;
            if target.needs_key && target.api_key.is_empty() {
                return Err("语音连接不可用，请选择可用连接".into());
            }
            let client = Client::builder()
                .timeout(std::time::Duration::from_secs(110))
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .map_err(|_| "无法创建语音连接")?;
            let mut request = client
                .post(url)
                .json(&body)
                .header("X-Business-Session-Id", query.session.to_string());
            if !target.api_key.is_empty() {
                request = request.bearer_auth(&target.api_key)
            }
            let mut response = request
                .send()
                .await
                .map_err(|_| "未收到语音回执，重试前请先核对账单")?;
            if !response.status().is_success() {
                return Err(format!(
                    "配音请求未成功（HTTP {}），请检查所选模型与声音。未自动重试。",
                    response.status().as_u16()
                ));
            }
            if !response
                .headers()
                .get("content-type")
                .and_then(|s| s.to_str().ok())
                .is_some_and(|s| {
                    s.starts_with("audio/") || s.starts_with("application/octet-stream")
                })
            {
                return Err("语音服务没有返回音频，请先核对记录".into());
            }
            let rid = ["x-open-hubs-request-id", "x-request-id"]
                .into_iter()
                .find_map(|name| response.headers().get(name)?.to_str().ok())
                .filter(|s| {
                    s.len() <= 100
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
                })
                .map(str::to_owned);
            let mut audio = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| "音频接收中断，请先核对账单")?
            {
                if audio.len() + chunk.len() > 12 * 1024 * 1024 {
                    return Err("音频过大，请缩短文稿".into());
                }
                audio.extend_from_slice(&chunk);
            }
            if audio.is_empty() {
                return Err("语音服务返回空文件".into());
            }
            lookup()?;
            Ok(json!({"audio":STANDARD.encode(audio),"requestId":rid}))
        })
        .await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn voice_target_and_protocol_are_bound() {
        let mut t:Target=serde_json::from_value(json!({"id":format!("model-{}",Uuid::new_v4()),"model":"speech-2.8-hd","baseUrl":"https://example.org/team/v1/","protocol":"chat","needsKey":true,"apiKey":""})).unwrap();
        let mut s = Speech {
            revision: Uuid::new_v4(),
            model_ref: t.id.clone(),
            session: Uuid::new_v4(),
            voice: "Chinese (Mandarin)_Gentleman".into(),
            rate: 175,
            text: "晨光".into(),
        };
        let (url, data) = prepare(&t, &s).unwrap();
        assert_eq!(url.as_str(), "https://example.org/team/v1/audio/speech");
        assert!(data.get("response_format").is_none());
        t.managed = Some(Uuid::new_v4());
        assert!(prepare(&t, &s).is_err());
        t.managed = None;
        s.rate = 500;
        assert!(prepare(&t, &s).is_err());
        s.rate = 175;
        t.model = "text".into();
        assert!(prepare(&t, &s).is_err());
    }
}
