use super::vault::{self, Saved};
use crate::media_adapters::{
    execute_adapter, load_book, AdapterExecution, AdapterExecutionReply, AdapterManifest,
};
use tauri::{AppHandle, Manager, Webview};

/// Vault lookup uses the exact saved connection base URL; only endpoint
/// construction strips a trailing `/v1` when manifest paths already start with
/// `/v1/` so OpenAI-compatible base URLs never produce `/v1/v1/...`.
pub(crate) fn adapter_endpoint_base(base_url: &str, _manifest: &AdapterManifest, _kind: &str) -> String {
    // Manifest endpoint paths are full API paths from the host root (e.g.
    // `/v1/images/tasks` or `/gateway/dispatch`). Connection base URLs default to
    // a trailing `/v1` in the shared service model, so strip that suffix for
    // endpoint building after vault lookup has used the exact saved base URL.
    let trimmed = base_url.trim_end_matches('/');
    trimmed.strip_suffix("/v1").unwrap_or(trimmed).to_owned()
}

fn manifest(app: &AppHandle, id: &str) -> Result<AdapterManifest, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("media-adapters.json");
    let record = load_book(&path)
        .map_err(|error| error.to_string())?
        .items
        .into_iter()
        .find(|record| record.manifest.id == id)
        .ok_or_else(|| format!("找不到媒体适配器：{id}"))?;
    if !record.enabled {
        return Err(format!("媒体适配器已停用：{id}"));
    }
    Ok(record.manifest)
}

#[tauri::command]
pub async fn media_adapter_execute(
    window: Webview,
    app: AppHandle,
    mut input: AdapterExecution,
    vault: Option<Saved>,
) -> Result<AdapterExecutionReply, String> {
    if window.label() != "workbench" {
        return Err("只有通用工作台可以执行自定义媒体适配器".into());
    }
    let manifest = manifest(&app, &input.adapter_id)?;
    if let Some(vault) = vault {
        input.api_key = vault::read(&window, &input.base_url, vault).await?;
    }
    input.base_url = adapter_endpoint_base(&input.base_url, &manifest, &input.kind);
    if input.action == "download" && input.output_path.is_none() {
        let ext = if input.kind == "video" { "mp4" } else { "png" };
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("media-outputs");
        let path = dir.join(format!("{}.{}", uuid::Uuid::new_v4(), ext));
        input.output_path = Some(path.to_string_lossy().into_owned());
    }
    execute_adapter(&manifest, &input)
        .await
        .map_err(|error| error.to_string())
}


#[tauri::command]
pub fn media_output_read(
    window: Webview,
    app: AppHandle,
    path: String,
) -> Result<String, String> {
    if window.label() != "workbench" {
        return Err("只有通用工作台可以读取媒体产物".into());
    }
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("media-outputs")
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let target = std::path::Path::new(&path)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if !target.starts_with(&root) || !target.is_file() {
        return Err("媒体产物不在受管理的媒体目录内".into());
    }
    let bytes = std::fs::read(&target).map_err(|error| error.to_string())?;
    if bytes.is_empty() || bytes.len() > 32 * 1024 * 1024 {
        return Err("媒体产物为空或超过预览上限".into());
    }
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.len() >= 12 && bytes.get(4..8) == Some(b"ftyp") {
        "video/mp4"
    } else {
        return Err("媒体产物格式无法识别".into());
    };
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_base_strips_trailing_v1_for_media_paths() {
        let sample: AdapterManifest = serde_json::from_value(serde_json::json!({
            "schema_version": "agent-workbench.media-adapter/v1",
            "id": "sample.media",
            "name": "Sample",
            "version": "1.0.0",
            "protocol": "sample-media-v1",
            "auth": "bearer",
            "capabilities": {}
        })).unwrap();
        assert_eq!(
            adapter_endpoint_base("https://gateway.example.com/v1/", &sample, "video"),
            "https://gateway.example.com"
        );
        assert_eq!(
            adapter_endpoint_base("https://gateway.example.com/v1", &sample, "image"),
            "https://gateway.example.com"
        );
        assert_eq!(
            adapter_endpoint_base("http://127.0.0.1:8080", &sample, "image"),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            adapter_endpoint_base("http://127.0.0.1:8080/v1", &sample, "image"),
            "http://127.0.0.1:8080"
        );
    }
}
