//! Declarative provider contracts for generated media.
//!
//! A model catalog declares controls; an adapter declares where those controls
//! are legal in that provider's request. A host product may mount its own
//! built-in adapter. The general product can load additional JSON manifests
//! without executing user-supplied code.

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::header::{HeaderName, HeaderValue, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::Duration;
#[cfg(not(test))]
use tauri::{AppHandle, Manager, Webview};

mod strict_json {
    include!("tool_setup/strict_json.rs");
}

pub const MANIFEST_SCHEMA: &str = "agent-workbench.media-adapter/v1";
pub const MAX_MANIFEST_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AdapterManifest {
    pub schema_version: String,
    pub id: String,
    pub name: String,
    pub version: String,
    pub protocol: String,
    pub auth: AuthKind,
    #[serde(default)]
    pub auth_header: Option<String>,
    pub capabilities: BTreeMap<String, AdapterCapability>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthKind {
    Bearer,
    ApiKey,
    None,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AdapterEndpoints {
    pub submit: Endpoint,
    pub status: Endpoint,
    pub cancel: Option<Endpoint>,
    pub download: Option<Endpoint>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Endpoint {
    pub method: String,
    pub path: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ResponseMapping {
    pub task_id: Vec<String>,
    pub status: Vec<String>,
    pub progress: Vec<String>,
    pub download_url: Vec<String>,
    pub error: Vec<String>,
    #[serde(default)]
    pub status_values: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AdapterCapability {
    /// Canonical operation -> provider modes that enable it.
    pub modes: BTreeMap<String, Vec<String>>,
    /// Canonical parameter -> request path. Unknown catalog parameters use
    /// `default_parameter_target` with `{name}` replaced by their exact name.
    pub parameter_targets: BTreeMap<String, String>,
    pub default_parameter_target: String,
    #[serde(default)]
    pub request_targets: BTreeMap<String, String>,
    #[serde(default)]
    pub reference_roles: BTreeSet<String>,
    #[serde(default)]
    pub reference_targets: BTreeMap<String, String>,
    pub endpoints: AdapterEndpoints,
    pub response: ResponseMapping,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AdapterRecord {
    pub manifest: AdapterManifest,
    pub enabled: bool,
    pub digest: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AdapterBook {
    pub version: u32,
    pub items: Vec<AdapterRecord>,
}

impl AdapterManifest {
    pub fn parse(raw: &str) -> Result<Self> {
        let manifest: Self = strict_json::parse(raw.as_bytes()).context("媒体适配器清单不是有效 JSON")?;
        manifest.validate()?;
        Ok(manifest)
    }

    pub fn validate(&self) -> Result<()> {
        if self.schema_version != MANIFEST_SCHEMA {
            bail!("不支持的媒体适配器版本：{}", self.schema_version);
        }
        if !slug(&self.id) {
            bail!("媒体适配器 ID 只能包含小写字母、数字、点和短横线");
        }
        if self.name.trim().is_empty() || self.name.len() > 80 {
            bail!("媒体适配器名称不能为空且最多 80 个字符");
        }
        if !version(&self.version) {
            bail!("媒体适配器版本必须是 1 到 64 个安全字符");
        }
        if !slug(&self.protocol) {
            bail!("媒体适配器协议标识无效");
        }
        if self
            .auth_header
            .as_deref()
            .is_some_and(|name| !auth_header_name(name))
        {
            bail!("媒体适配器鉴权请求头无效");
        }
        if matches!(self.auth, AuthKind::None) && self.auth_header.is_some() {
            bail!("无需鉴权的媒体适配器不能声明鉴权请求头");
        }
        if self.capabilities.is_empty() {
            bail!("媒体适配器必须声明至少一种能力");
        }
        for (kind, capability) in &self.capabilities {
            if !matches!(kind.as_str(), "image" | "video") {
                bail!("不支持的媒体类型：{kind}");
            }
            if capability.modes.is_empty() {
                bail!("{kind} 能力必须声明至少一个操作");
            }
            for (operation, modes) in &capability.modes {
                if !matches!(
                    operation.as_str(),
                    "generate" | "edit" | "first_frame" | "references"
                ) {
                    bail!("不支持的规范操作：{operation}");
                }
                if modes.is_empty() || modes.iter().any(|mode| !token(mode)) {
                    bail!("{kind}.{operation} 的提供方模式无效");
                }
            }
            if !capability.default_parameter_target.contains("{name}")
                || !valid_parameter_target(&capability.default_parameter_target)
            {
                bail!("{kind} 的默认参数字段必须包含且只包含一个 {{name}}");
            }
            for (name, target) in &capability.parameter_targets {
                if !token(name) || !valid_parameter_target(target) || target.contains("{name}") {
                    bail!("{kind}.{name} 的请求字段映射无效");
                }
            }
            for (name, target) in &capability.request_targets {
                if !matches!(name.as_str(), "model" | "prompt") || !valid_parameter_target(target) {
                    bail!("{kind} 的基础请求字段映射无效");
                }
            }
            if capability
                .reference_roles
                .iter()
                .any(|role| !matches!(role.as_str(), "reference" | "first_frame"))
            {
                bail!("{kind} 的参考图角色无效");
            }
            for (role, target) in &capability.reference_targets {
                if !capability.reference_roles.contains(role)
                    || !valid_parameter_target(target)
                    || target.contains('{')
                {
                    bail!("{kind} 的参考素材映射无效");
                }
            }
            validate_endpoint(&capability.endpoints.submit, false)?;
            validate_endpoint(&capability.endpoints.status, true)?;
            if let Some(cancel) = &capability.endpoints.cancel {
                validate_endpoint(cancel, true)?;
            }
            if let Some(download) = &capability.endpoints.download {
                validate_endpoint(download, true)?;
            }
            for (provider, canonical) in &capability.response.status_values {
                if !token(provider)
                    || !matches!(
                        canonical.as_str(),
                        "queued" | "running" | "succeeded" | "failed" | "cancelled"
                    )
                {
                    bail!("{kind} 的状态映射无效");
                }
            }
        }
        Ok(())
    }

    pub fn digest(&self) -> Result<String> {
        Ok(Sha256::digest(serde_json::to_vec(self)?)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect())
    }

    pub fn capability(&self, kind: &str) -> Result<&AdapterCapability> {
        self.capabilities
            .get(kind)
            .with_context(|| format!("媒体适配器 {} 未声明 {kind} 能力", self.id))
    }

    pub fn parameter_target<'a>(&'a self, kind: &str, name: &str) -> Result<String> {
        let capability = self.capability(kind)?;
        Ok(capability
            .parameter_targets
            .get(name)
            .cloned()
            .unwrap_or_else(|| capability.default_parameter_target.replace("{name}", name)))
    }

    /// Map canonical creation parameter values through this manifest's declared
    /// parameter targets. Null and empty-string values are omitted; booleans and
    /// numbers (including false and 0) are preserved.
    pub fn map_parameter_values(
        &self,
        kind: &str,
        values: &BTreeMap<String, Value>,
    ) -> Result<Map<String, Value>> {
        let mut mapped = Value::Object(Default::default());
        for (name, value) in values {
            if value.is_null() || value.as_str() == Some("") {
                continue;
            }
            let target = self.parameter_target(kind, name)?;
            insert_target(&mut mapped, &target, value.clone())?;
        }
        Ok(mapped.as_object().cloned().unwrap_or_default())
    }

    pub fn canonical_modes(
        &self,
        kind: &str,
        provider_modes: &[String],
    ) -> Result<BTreeSet<String>> {
        let capability = self.capability(kind)?;
        let mut canonical = capability
            .modes
            .iter()
            .filter(|(_, modes)| modes.iter().any(|mode| provider_modes.contains(mode)))
            .map(|(operation, _)| operation.clone())
            .collect::<BTreeSet<_>>();
        // Early catalogs already emitted the canonical operation name. Keep
        // those records readable while provider aliases are rolled out.
        canonical.extend(
            provider_modes
                .iter()
                .filter(|mode| capability.modes.contains_key(mode.as_str()))
                .cloned(),
        );
        Ok(canonical)
    }

    pub fn request_target(&self, kind: &str, name: &str) -> Result<String> {
        let capability = self.capability(kind)?;
        Ok(capability
            .request_targets
            .get(name)
            .cloned()
            .unwrap_or_else(|| name.to_owned()))
    }

    pub fn reference_target(&self, kind: &str, role: &str) -> Result<String> {
        let capability = self.capability(kind)?;
        if !capability.reference_roles.contains(role) {
            bail!("媒体适配器 {} 未声明参考素材角色 {role}", self.id);
        }
        Ok(capability
            .reference_targets
            .get(role)
            .cloned()
            .unwrap_or_else(|| format!("inputs.{role}")))
    }
}

impl AdapterBook {
    pub fn empty() -> Self {
        Self {
            version: 1,
            items: Vec::new(),
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.version != 1 {
            bail!("不支持的媒体适配器存储版本");
        }
        let mut ids = BTreeSet::new();
        for record in &self.items {
            record.manifest.validate()?;
            if !ids.insert(record.manifest.id.clone()) {
                bail!("媒体适配器 ID 重复：{}", record.manifest.id);
            }
            if record.digest != record.manifest.digest()? {
                bail!("媒体适配器摘要不一致：{}", record.manifest.id);
            }
        }
        Ok(())
    }
}

impl AdapterCapability {
    /// Top-level request locations this adapter understands. Nested parameter
    /// locations still belong to one of these roots.
    pub fn request_roots(&self) -> BTreeSet<String> {
        self.parameter_targets
            .values()
            .filter_map(|target| simple_target_root(target))
            .filter(|root| root != "provider_options")
            .collect()
    }
}

pub fn load_book(path: &Path) -> Result<AdapterBook> {
    if !path.exists() {
        return Ok(AdapterBook::empty());
    }
    let meta = fs::metadata(path)?;
    if meta.len() > MAX_MANIFEST_BYTES as u64 {
        bail!("媒体适配器存储超过 256 KiB");
    }
    let bytes = fs::read(path)?;
    let book: AdapterBook = strict_json::parse(&bytes).context("媒体适配器存储格式无效")?;
    book.validate()?;
    Ok(book)
}

pub fn import_manifest(path: &Path, raw: &str) -> Result<AdapterRecord> {
    if raw.len() > MAX_MANIFEST_BYTES {
        bail!("媒体适配器清单超过 256 KiB");
    }
    let manifest = AdapterManifest::parse(raw)?;
    let mut book = load_book(path)?;
    let record = AdapterRecord {
        digest: manifest.digest()?,
        manifest,
        enabled: true,
    };
    match book
        .items
        .iter()
        .position(|item| item.manifest.id == record.manifest.id)
    {
        Some(index) => book.items[index] = record.clone(),
        None => book.items.push(record.clone()),
    }
    book.items
        .sort_by(|left, right| left.manifest.id.cmp(&right.manifest.id));
    save_book(path, &book)?;
    Ok(record)
}

pub fn set_manifest_enabled(path: &Path, id: &str, enabled: bool) -> Result<AdapterRecord> {
    let mut book = load_book(path)?;
    let record = book
        .items
        .iter_mut()
        .find(|item| item.manifest.id == id)
        .with_context(|| format!("找不到媒体适配器：{id}"))?;
    record.enabled = enabled;
    let result = record.clone();
    save_book(path, &book)?;
    Ok(result)
}

pub fn remove_manifest(path: &Path, id: &str) -> Result<()> {
    let mut book = load_book(path)?;
    let before = book.items.len();
    book.items.retain(|item| item.manifest.id != id);
    if book.items.len() == before {
        bail!("找不到媒体适配器：{id}");
    }
    save_book(path, &book)
}

const MAX_JSON_RESPONSE: usize = 4 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES: usize = 48 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdapterExecution {
    pub adapter_id: String,
    pub kind: String,
    /// Canonical creation operation: generate, edit, first_frame or references.
    pub media_operation: String,
    /// HTTP step: submit, status, cancel or download.
    pub action: String,
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub request: Option<Value>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub output_path: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AdapterExecutionReply {
    pub task_id: Option<String>,
    pub status: Option<String>,
    pub progress: Option<Value>,
    pub download_url: Option<String>,
    pub error: Option<String>,
    pub output_path: Option<String>,
    pub bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
}

fn base_url(raw: &str) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(raw).context("媒体服务基址无效")?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || url.host_str().is_none()
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || raw
            .chars()
            .any(|character| character.is_whitespace() || character == '\\')
        || raw.len() > 1024
    {
        bail!("媒体服务仅支持 HTTPS 或本机回环 HTTP，且基址不能包含凭据、参数或片段");
    }
    Ok(url)
}

fn endpoint_url(base: &reqwest::Url, path: &str, task_id: Option<&str>) -> Result<reqwest::Url> {
    let path = if let Some(task_id) = task_id {
        if task_id.is_empty()
            || task_id.len() > 256
            || !task_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
        {
            bail!("媒体任务号无效");
        }
        path.replace("{task_id}", task_id)
    } else {
        path.to_owned()
    };
    let mut url = base.clone();
    let root = url.path().trim_end_matches('/');
    url.set_path(&format!("{root}/{}", path.trim_start_matches('/')));
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn insert_target(root: &mut Value, target: &str, value: Value) -> Result<()> {
    let parts = target
        .split('.')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    if parts.is_empty() {
        bail!("媒体适配器请求字段为空");
    }
    let mut current = root;
    for (index, part) in parts.iter().enumerate() {
        let last = index + 1 == parts.len();
        if current.is_null() {
            *current = if part.parse::<usize>().is_ok() {
                Value::Array(Vec::new())
            } else {
                Value::Object(Default::default())
            };
        }
        match current {
            Value::Object(object) => {
                if last {
                    if object.contains_key(*part) {
                        bail!("媒体适配器请求字段 {target} 发生重复映射");
                    }
                    object.insert((*part).to_owned(), value);
                    return Ok(());
                }
                current = object.entry((*part).to_owned()).or_insert(Value::Null);
            }
            Value::Array(items) => {
                let position = part.parse::<usize>().context("数组映射必须使用非负序号")?;
                if position > 4096 {
                    bail!("媒体适配器数组映射序号过大");
                }
                while items.len() <= position {
                    items.push(Value::Null);
                }
                if last {
                    if !items[position].is_null() {
                        bail!("媒体适配器请求字段 {target} 发生重复映射");
                    }
                    items[position] = value;
                    return Ok(());
                }
                current = &mut items[position];
            }
            _ => bail!("媒体适配器请求字段 {target} 与已有结构冲突"),
        }
    }
    Ok(())
}

pub fn map_adapter_request(
    manifest: &AdapterManifest,
    kind: &str,
    media_operation: &str,
    request: &Value,
) -> Result<Value> {
    let capability = manifest.capability(kind)?;
    if !capability.modes.contains_key(media_operation) {
        bail!(
            "媒体适配器 {} 未声明规范操作 {media_operation}",
            manifest.id
        );
    }
    let source = request.as_object().context("媒体请求必须是对象")?;
    let mut mapped = Value::Object(Default::default());
    for name in ["model", "prompt"] {
        if let Some(value) = source.get(name) {
            insert_target(
                &mut mapped,
                &manifest.request_target(kind, name)?,
                value.clone(),
            )?;
        }
    }
    if !source.get("model").is_some_and(Value::is_string) {
        bail!("媒体请求缺少模型 ID");
    }
    if let Some(inputs) = source.get("inputs") {
        let inputs = inputs.as_object().context("媒体请求 inputs 必须是对象")?;
        for (role, value) in inputs {
            insert_target(
                &mut mapped,
                &manifest.reference_target(kind, role)?,
                value.clone(),
            )?;
        }
    }
    for (name, value) in source {
        if matches!(name.as_str(), "model" | "prompt" | "inputs") || value.is_null() {
            continue;
        }
        let target = manifest.parameter_target(kind, name)?;
        let mapped_value = if target == "size" {
            if let Some(pair) = value.as_str().and_then(|text| {
                let (w, h) = text.trim().split_once(['x', 'X', '*'])?;
                Some((w.trim().parse::<u64>().ok()?, h.trim().parse::<u64>().ok()?))
            }) {
                if pair.0 == 0 || pair.1 == 0 {
                    bail!("图片尺寸宽高必须大于 0");
                }
                serde_json::json!({"width": pair.0, "height": pair.1})
            } else {
                value.clone()
            }
        } else {
            value.clone()
        };
        insert_target(&mut mapped, &target, mapped_value)?;
    }
    Ok(mapped)
}

fn mapped_path<'a>(value: &'a Value, paths: &[String]) -> Option<&'a Value> {
    paths.iter().find_map(|path| {
        if path.starts_with('/') {
            value.pointer(path)
        } else {
            value_at_target(value, path)
        }
    })
}

fn mapped_string(value: &Value, paths: &[String]) -> Option<String> {
    mapped_path(value, paths).and_then(|item| match item {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    })
}

pub fn canonical_status(capability: &AdapterCapability, raw: &str) -> Result<String> {
    let status = capability
        .response
        .status_values
        .get(raw)
        .or_else(|| capability.response.status_values.get(&raw.to_ascii_lowercase()))
        .map(String::as_str)
        .unwrap_or(raw);
    if matches!(
        status,
        "queued" | "running" | "succeeded" | "failed" | "cancelled"
    ) {
        Ok(status.to_owned())
    } else {
        bail!("媒体提供方返回了未映射的状态：{raw}")
    }
}

pub fn mapped_reply(capability: &AdapterCapability, value: &Value) -> Result<AdapterExecutionReply> {
    let status = mapped_string(value, &capability.response.status)
        .map(|raw| canonical_status(capability, &raw))
        .transpose()?;
    Ok(AdapterExecutionReply {
        task_id: mapped_string(value, &capability.response.task_id),
        status,
        progress: mapped_path(value, &capability.response.progress).cloned(),
        download_url: mapped_string(value, &capability.response.download_url),
        error: mapped_string(value, &capability.response.error),
        output_path: None,
        bytes: None,
        data_base64: None,
    })
}

fn auth_header(manifest: &AdapterManifest) -> Result<Option<HeaderName>> {
    let default = match manifest.auth {
        AuthKind::Bearer => "authorization",
        AuthKind::ApiKey => "x-api-key",
        AuthKind::None => return Ok(None),
    };
    let name = manifest.auth_header.as_deref().unwrap_or(default);
    let name = HeaderName::from_bytes(name.as_bytes()).context("媒体适配器鉴权请求头无效")?;
    Ok(Some(name))
}

fn authorization(
    manifest: &AdapterManifest,
    api_key: &str,
) -> Result<Option<(HeaderName, HeaderValue)>> {
    let Some(name) = auth_header(manifest)? else {
        return Ok(None);
    };
    if api_key.is_empty()
        || api_key.len() > 8192
        || !api_key.bytes().all(|byte| byte.is_ascii_graphic())
    {
        bail!("媒体服务缺少有效密钥");
    }
    let value = if matches!(manifest.auth, AuthKind::Bearer) {
        format!("Bearer {api_key}")
    } else {
        api_key.to_owned()
    };
    Ok(Some((
        name,
        HeaderValue::from_str(&value).context("媒体服务密钥格式无效")?,
    )))
}

fn endpoint<'a>(capability: &'a AdapterCapability, action: &str) -> Result<&'a Endpoint> {
    match action {
        "submit" => Ok(&capability.endpoints.submit),
        "status" => Ok(&capability.endpoints.status),
        "cancel" => capability
            .endpoints
            .cancel
            .as_ref()
            .context("当前媒体适配器未声明取消端点"),
        "download" => capability
            .endpoints
            .download
            .as_ref()
            .context("当前媒体适配器未声明下载端点"),
        _ => bail!("不支持的媒体适配器动作：{action}"),
    }
}

fn valid_download(kind: &str, bytes: &[u8]) -> bool {
    match kind {
        "image" => {
            bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                || bytes.starts_with(b"\xff\xd8\xff")
                || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
        }
        "video" => bytes.len() >= 12 && bytes.get(4..8) == Some(b"ftyp"),
        _ => false,
    }
}

fn method(name: &str) -> Result<reqwest::Method> {
    match name {
        "GET" => Ok(reqwest::Method::GET),
        "POST" => Ok(reqwest::Method::POST),
        "PUT" => Ok(reqwest::Method::PUT),
        "PATCH" => Ok(reqwest::Method::PATCH),
        "DELETE" => Ok(reqwest::Method::DELETE),
        _ => bail!("不支持的 HTTP 方法：{name}"),
    }
}

pub async fn execute_adapter(
    manifest: &AdapterManifest,
    input: &AdapterExecution,
) -> Result<AdapterExecutionReply> {
    let capability = manifest.capability(&input.kind)?;
    // Adapters such as async image tasks return a signed download URL in status replies instead of
    // declaring a download endpoint. Fetch that URL without forwarding provider credentials to the
    // asset host.
    let url_download = input.action == "download" && capability.endpoints.download.is_none();
    let url = if url_download {
        let raw = input
            .request
            .as_ref()
            .and_then(|value| value.get("downloadUrl").or_else(|| value.get("download_url")).or_else(|| value.get("url")))
            .and_then(Value::as_str)
            .context("媒体适配器未声明下载端点，且调用方未提供下载地址")?;
        let parsed = reqwest::Url::parse(raw).context("媒体下载地址无效")?;
        let local = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
        if !(parsed.scheme() == "https" || (local && parsed.scheme() == "http"))
            || parsed.host_str().is_none()
            || parsed.username() != ""
            || parsed.password().is_some()
        {
            bail!("媒体下载地址仅支持 HTTPS 或本机回环 HTTP，且不能包含用户凭据");
        }
        parsed
    } else {
        let endpoint = endpoint(capability, &input.action)?;
        let task = if matches!(input.action.as_str(), "status" | "cancel" | "download") {
            Some(input.task_id.as_deref().context("媒体查询缺少任务号")?)
        } else {
            None
        };
        endpoint_url(&base_url(&input.base_url)?, &endpoint.path, task)?
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut request = if url_download {
        client.get(url)
    } else {
        client.request(method(&endpoint(capability, &input.action)?.method)?, url)
    };
    if !url_download {
        if let Some((name, value)) = authorization(manifest, &input.api_key)? {
            request = request.header(name, value);
        }
    }
    if input.action == "submit" {
        let mapped = map_adapter_request(
            manifest,
            &input.kind,
            &input.media_operation,
            input.request.as_ref().context("媒体提交缺少请求")?,
        )?;
        request = request
            .header(CONTENT_TYPE, "application/json")
            .json(&mapped);
    }
    let response = request.send().await.context("媒体服务请求失败")?;
    let state = response.status();
    if input.action == "download" {
        if !state.is_success() {
            bail!("媒体下载失败：HTTP {}", state.as_u16());
        }
        let declared = response.content_length().unwrap_or(0) as usize;
        if declared > MAX_DOWNLOAD_BYTES {
            bail!("媒体文件超过 48 MiB");
        }
        let bytes = response.bytes().await.context("读取媒体下载内容失败")?;
        if bytes.is_empty() || bytes.len() > MAX_DOWNLOAD_BYTES {
            bail!("媒体文件为空或超过 48 MiB");
        }
        if !valid_download(&input.kind, &bytes) {
            bail!("媒体下载内容不是有效的图片或视频文件");
        }
        let path = input
            .output_path
            .as_deref()
            .context("媒体下载缺少保存路径")?;
        let path = Path::new(path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(path)
            .context("媒体保存路径不可用或文件已存在")?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        return Ok(AdapterExecutionReply {
            task_id: input.task_id.clone(),
            status: None,
            progress: None,
            download_url: None,
            error: None,
            output_path: Some(path.to_string_lossy().into_owned()),
            bytes: Some(bytes.len()),
            data_base64: if bytes.len() <= 32 * 1024 * 1024 { Some(STANDARD.encode(&bytes)) } else { None },
        });
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_JSON_RESPONSE as u64)
    {
        bail!("媒体服务响应超过 4 MiB");
    }
    let bytes = response.bytes().await.context("读取媒体服务响应失败")?;
    if bytes.len() > MAX_JSON_RESPONSE {
        bail!("媒体服务响应超过 4 MiB");
    }
    let value = serde_json::from_slice::<Value>(&bytes).ok();
    let mut reply = value
        .as_ref()
        .map(|value| mapped_reply(capability, value))
        .transpose()?
        .unwrap_or(AdapterExecutionReply {
            task_id: None,
            status: None,
            progress: None,
            download_url: None,
            error: None,
            output_path: None,
            bytes: None,
            data_base64: None,
        });
    if !state.is_success() {
        bail!(
            "媒体服务失败：HTTP {}{}",
            state.as_u16(),
            reply
                .error
                .as_deref()
                .map(|error| format!(" · {error}"))
                .unwrap_or_default()
        );
    }
    if value.is_none() {
        bail!("媒体服务没有返回有效 JSON");
    }
    if matches!(input.action.as_str(), "submit" | "status") && reply.task_id.is_none() {
        reply.task_id = input.task_id.clone();
    }
    Ok(reply)
}

#[derive(Serialize)]
pub struct AdapterView {
    pub builtin: Vec<AdapterRecord>,
    pub custom: Vec<AdapterRecord>,
}

#[cfg(not(test))]
fn adapter_path(app: &AppHandle) -> Result<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("media-adapters.json"))
        .context("无法定位媒体适配器配置目录")
}

#[cfg(not(test))]
fn ensure_workbench(window: &Webview) -> Result<(), String> {
    (window.label() == "workbench")
        .then_some(())
        .ok_or_else(|| "只有通用工作台可以管理自定义媒体适配器".into())
}

#[cfg(not(test))]
#[tauri::command]
pub fn media_adapter_list(window: Webview, app: AppHandle) -> Result<AdapterView, String> {
    ensure_workbench(&window)?;
    let builtin: Vec<AdapterRecord> = Vec::new();
    let custom = load_book(&adapter_path(&app).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?
        .items;
    Ok(AdapterView {
        builtin,
        custom,
    })
}

#[cfg(not(test))]
#[tauri::command]
pub fn media_adapter_import(
    window: Webview,
    app: AppHandle,
    manifest: String,
) -> Result<AdapterRecord, String> {
    ensure_workbench(&window)?;
    import_manifest(
        &adapter_path(&app).map_err(|error| error.to_string())?,
        &manifest,
    )
    .map_err(|error| error.to_string())
}

#[cfg(not(test))]
#[tauri::command]
pub fn media_adapter_enable(
    window: Webview,
    app: AppHandle,
    id: String,
    enabled: bool,
) -> Result<AdapterRecord, String> {
    ensure_workbench(&window)?;
    set_manifest_enabled(
        &adapter_path(&app).map_err(|error| error.to_string())?,
        &id,
        enabled,
    )
    .map_err(|error| error.to_string())
}

#[cfg(not(test))]
#[tauri::command]
pub fn media_adapter_remove(window: Webview, app: AppHandle, id: String) -> Result<(), String> {
    ensure_workbench(&window)?;
    remove_manifest(&adapter_path(&app).map_err(|error| error.to_string())?, &id)
        .map_err(|error| error.to_string())
}

fn save_book(path: &Path, book: &AdapterBook) -> Result<()> {
    book.validate()?;
    let bytes = serde_json::to_vec_pretty(book)?;
    if bytes.len() > MAX_MANIFEST_BYTES {
        bail!("媒体适配器存储超过 256 KiB");
    }
    let parent = path.parent().context("媒体适配器存储缺少父目录")?;
    fs::create_dir_all(parent)?;
    let temp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    fs::rename(&temp, path)?;
    Ok(())
}

pub fn value_at_target<'a>(request: &'a Value, target: &str) -> Option<&'a Value> {
    let mut value = request;
    for segment in target.split('.') {
        value = match value {
            Value::Object(object) => object.get(segment)?,
            Value::Array(items) => items.get(segment.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(value)
}

pub fn is_provider_option(target: &str, name: &str) -> bool {
    target == format!("provider_options.{name}")
}

fn slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-_".contains(&byte)
        })
}

fn version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".+-_".contains(&byte))
}

fn token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

fn auth_header_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-".contains(&byte))
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "host" | "content-length" | "content-type" | "transfer-encoding" | "connection"
        )
}

fn valid_parameter_target(target: &str) -> bool {
    !target.is_empty()
        && target.len() <= 256
        && !target.starts_with('.')
        && !target.ends_with('.')
        && !target.contains("..")
        && target
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-{}".contains(&byte))
}

fn simple_target_root(target: &str) -> Option<String> {
    let root = target.split('.').next()?;
    token(root).then(|| root.to_owned())
}

fn validate_endpoint(endpoint: &Endpoint, task_id: bool) -> Result<()> {
    if !matches!(
        endpoint.method.as_str(),
        "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
    ) {
        bail!("不支持的 HTTP 方法：{}", endpoint.method);
    }
    if !endpoint.path.starts_with('/')
        || endpoint.path.len() > 2048
        || endpoint.path.contains("..")
        || endpoint.path.contains('?')
        || endpoint.path.contains('#')
        || endpoint.path.contains('\\')
        || endpoint.path.chars().any(char::is_control)
    {
        bail!("媒体适配器路径必须是安全的绝对 API 路径");
    }
    let task_marker = endpoint.path.matches("{task_id}").count();
    let placeholder = endpoint.path.replace("{task_id}", "");
    if placeholder.contains('{')
        || placeholder.contains('}')
        || task_marker > 1
        || (task_id && task_marker == 0)
        || (!task_id && task_marker != 0)
    {
        bail!("任务状态或取消路径必须包含且只包含一个 {{task_id}}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest() -> Value {
        json!({
            "schema_version": MANIFEST_SCHEMA,
            "id": "custom.media",
            "name": "Custom Media",
            "version": "1.0.0",
            "protocol": "json-media-v1",
            "auth": "api_key",
            "auth_header": "x-media-key",
            "capabilities": {
                "video": {
                    "modes": {"generate": ["text-to-video"], "first_frame": ["image-to-video"]},
                    "parameter_targets": {"size": "resolution", "duration": "duration", "ratio": "aspect_ratio"},
                    "default_parameter_target": "provider_options.{name}",
                    "request_targets": {"model": "engine", "prompt": "job.instructions"},
                    "reference_roles": ["reference", "first_frame"],
                    "reference_targets": {"reference": "job.reference_images", "first_frame": "job.first_frame"},
                    "endpoints": {
                        "submit": {"method": "POST", "path": "/media/submit"},
                        "status": {"method": "GET", "path": "/media/{task_id}"},
                        "cancel": {"method": "DELETE", "path": "/media/{task_id}"},
                        "download": {"method": "GET", "path": "/media/{task_id}/content"}
                    },
                    "response": {
                        "task_id": ["/job/id"],
                        "status": ["/job/state"],
                        "progress": ["/job/progress"],
                        "download_url": ["/output/url"],
                        "error": ["/error"],
                        "status_values": {"WAITING": "queued", "WORKING": "running", "DONE": "succeeded", "BROKEN": "failed", "STOPPED": "cancelled"}
                    }
                }
            }
        })
    }

    #[test]
    fn custom_manifest_is_validated_and_normalized() {
        let parsed = AdapterManifest::parse(&manifest().to_string()).unwrap();
        assert_eq!(
            parsed.parameter_target("video", "size").unwrap(),
            "resolution"
        );
        assert_eq!(
            parsed.parameter_target("video", "seed").unwrap(),
            "provider_options.seed"
        );
        assert_eq!(
            parsed.request_target("video", "prompt").unwrap(),
            "job.instructions"
        );
        assert_eq!(
            parsed.reference_target("video", "first_frame").unwrap(),
            "job.first_frame"
        );
        assert_eq!(
            parsed.capability("video").unwrap().request_roots(),
            BTreeSet::from([
                "resolution".into(),
                "duration".into(),
                "aspect_ratio".into()
            ])
        );
    }

    #[test]
    fn request_mapping_is_data_driven_and_rejects_unknown_reference_roles() {
        let parsed = AdapterManifest::parse(&manifest().to_string()).unwrap();
        let mapped = map_adapter_request(
            &parsed,
            "video",
            "first_frame",
            &json!({
                "model": "vendor-video",
                "prompt": "animate this frame",
                "inputs": {
                    "first_frame": {"type": "image", "url": "https://example.invalid/frame.png"}
                },
                "size": "1280x720",
                "duration": 5,
                "ratio": "16:9",
                "seed": 17
            }),
        )
        .unwrap();
        assert_eq!(mapped["engine"], "vendor-video");
        assert_eq!(mapped["job"]["instructions"], "animate this frame");
        assert_eq!(mapped["job"]["first_frame"]["type"], "image");
        assert_eq!(mapped["resolution"], "1280x720");
        assert_eq!(mapped["duration"], 5);
        assert_eq!(mapped["aspect_ratio"], "16:9");
        assert_eq!(mapped["provider_options"]["seed"], 17);
        assert!(mapped.get("inputs").is_none());
        assert!(map_adapter_request(
            &parsed,
            "video",
            "first_frame",
            &json!({"model":"vendor-video","inputs":{"last_frame":{}}}),
        )
        .is_err());
    }

    #[test]
    fn executable_paths_and_duplicate_task_markers_are_rejected() {
        let mut raw = manifest();
        raw["capabilities"]["video"]["endpoints"]["status"]["path"] =
            json!("/media/{task_id}/../admin");
        assert!(AdapterManifest::parse(&raw.to_string()).is_err());
        raw = manifest();
        raw["capabilities"]["video"]["endpoints"]["status"]["path"] =
            json!("/media/{task_id}/{task_id}");
        assert!(AdapterManifest::parse(&raw.to_string()).is_err());
        raw = manifest();
        raw["capabilities"]["video"]["endpoints"]["status"]["path"] = json!("/media/{other}");
        assert!(AdapterManifest::parse(&raw.to_string()).is_err());
    }

    #[test]
    fn executable_headers_reference_targets_and_status_words_are_rejected() {
        let mut raw = manifest();
        raw["auth_header"] = json!("Authorization\nInjected");
        assert!(AdapterManifest::parse(&raw.to_string()).is_err());
        raw = manifest();
        raw["capabilities"]["video"]["reference_targets"]["unknown"] = json!("job.unknown");
        assert!(AdapterManifest::parse(&raw.to_string()).is_err());
        raw = manifest();
        raw["capabilities"]["video"]["response"]["status_values"]["WORKING"] = json!("executing");
        assert!(AdapterManifest::parse(&raw.to_string()).is_err());
    }

    #[test]
    fn simple_object_gets_are_exact_and_do_not_recurse() {
        let value = json!({"output": {"format": "png"}, "provider_options": {"seed": 3}});
        assert_eq!(
            value_at_target(&value, "output.format"),
            Some(&json!("png"))
        );
        assert_eq!(
            value_at_target(&value, "provider_options.seed"),
            Some(&json!(3))
        );
        assert_eq!(value_at_target(&value, "format"), None);
    }

    #[test]
    fn execution_reply_uses_the_frontend_camel_case_contract() {
        let reply = AdapterExecutionReply {
            task_id: Some("task-1".into()),
            status: Some("running".into()),
            progress: Some(json!(42)),
            download_url: Some("https://example.invalid/result".into()),
            error: None,
            output_path: Some("/tmp/result.mp4".into()),
            bytes: Some(12),
            data_base64: None,
        };
        let value = serde_json::to_value(reply).unwrap();
        assert_eq!(value["taskId"], "task-1");
        assert_eq!(value["downloadUrl"], "https://example.invalid/result");
        assert_eq!(value["outputPath"], "/tmp/result.mp4");
        assert!(value.get("task_id").is_none());
    }

    #[tokio::test]
    async fn synthetic_second_protocol_runs_submit_status_cancel_download_per_connection() {
        use axum::{
            extract::{Json, Path as AxumPath},
            http::HeaderMap,
            response::IntoResponse,
            routing::{get, post},
            Router,
        };
        use std::sync::{Arc, Mutex};

        async fn submit(headers: HeaderMap, Json(body): Json<Value>) -> Json<Value> {
            let key = headers
                .get("x-media-key")
                .and_then(|value| value.to_str().ok())
                .unwrap();
            assert_eq!(body["engine"], "vendor-video");
            Json(json!({"job":{"id":format!("task-{key}"),"state":"WAITING"}}))
        }
        async fn status(AxumPath(id): AxumPath<String>, headers: HeaderMap) -> Json<Value> {
            assert!(headers.contains_key("x-media-key"));
            Json(json!({"job":{"id":id,"state":"WORKING","progress":42}}))
        }
        async fn cancel(AxumPath(id): AxumPath<String>, headers: HeaderMap) -> Json<Value> {
            assert!(headers.contains_key("x-media-key"));
            Json(json!({"job":{"id":id,"state":"STOPPED"}}))
        }
        async fn download(
            AxumPath(_id): AxumPath<String>,
            headers: HeaderMap,
        ) -> impl IntoResponse {
            assert!(headers.contains_key("x-media-key"));
            b"\0\0\0\x18ftypmp42".to_vec()
        }
        async fn failed(headers: HeaderMap) -> Json<Value> {
            assert!(headers.contains_key("x-media-key"));
            Json(json!({"job":{"id":"task-failed","state":"BROKEN"},"error":"quota exhausted"}))
        }
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorder = seen.clone();
        let app = Router::new()
            .route(
                "/a/media/submit",
                post({
                    let recorder = recorder.clone();
                    move |headers: HeaderMap, body: Json<Value>| {
                        let recorder = recorder.clone();
                        async move {
                            recorder.lock().unwrap().push("a".into());
                            submit(headers, body).await
                        }
                    }
                }),
            )
            .route(
                "/b/media/submit",
                post({
                    let recorder = recorder.clone();
                    move |headers: HeaderMap, body: Json<Value>| {
                        let recorder = recorder.clone();
                        async move {
                            recorder.lock().unwrap().push("b".into());
                            submit(headers, body).await
                        }
                    }
                }),
            )
            .route("/a/media/{id}", get(status).delete(cancel))
            .route("/b/media/{id}", get(status).delete(cancel))
            .route("/failure/media/submit", post(failed))
            .route("/a/media/{id}/content", get(download))
            .route("/b/media/{id}/content", get(download));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let parsed = AdapterManifest::parse(&manifest().to_string()).unwrap();
        let request = json!({
            "model": "vendor-video",
            "prompt": "animate this frame",
            "inputs": {"first_frame": {"type": "image", "url": "data:image/png;base64,AA=="}},
            "duration": 5
        });
        let run =
            |path: &str, key: &str, action: &str, task_id: Option<&str>, output: Option<&Path>| {
                AdapterExecution {
                    adapter_id: "custom.media".into(),
                    kind: "video".into(),
                    media_operation: "first_frame".into(),
                    action: action.into(),
                    base_url: format!("http://{address}/{path}"),
                    api_key: key.into(),
                    request: (action == "submit").then(|| request.clone()),
                    task_id: task_id.map(str::to_owned),
                    output_path: output.map(|path| path.to_string_lossy().into_owned()),
                }
            };
        let first = execute_adapter(&parsed, &run("a", "key-a", "submit", None, None))
            .await
            .unwrap();
        let second = execute_adapter(&parsed, &run("b", "key-b", "submit", None, None))
            .await
            .unwrap();
        assert_eq!(first.task_id.as_deref(), Some("task-key-a"));
        assert_eq!(second.task_id.as_deref(), Some("task-key-b"));
        assert_eq!(first.status.as_deref(), Some("queued"));
        let status = execute_adapter(
            &parsed,
            &run("a", "key-a", "status", Some("task-key-a"), None),
        )
        .await
        .unwrap();
        assert_eq!(status.status.as_deref(), Some("running"));
        assert_eq!(status.progress, Some(json!(42)));
        let cancel = execute_adapter(
            &parsed,
            &run("a", "key-a", "cancel", Some("task-key-a"), None),
        )
        .await
        .unwrap();
        assert_eq!(cancel.status.as_deref(), Some("cancelled"));
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("result.bin");
        let download = execute_adapter(
            &parsed,
            &run("a", "key-a", "download", Some("task-key-a"), Some(&output)),
        )
        .await
        .unwrap();
        assert_eq!(download.bytes, Some(12));
        assert_eq!(std::fs::read(output).unwrap(), b"\0\0\0\x18ftypmp42");
        let failed = execute_adapter(&parsed, &run("failure", "key-a", "submit", None, None))
            .await
            .unwrap();
        assert_eq!(failed.status.as_deref(), Some("failed"));
        assert_eq!(failed.error.as_deref(), Some("quota exhausted"));
        assert_eq!(*seen.lock().unwrap(), ["a", "b"]);
        server.abort();
    }

    #[test]
    fn helper_does_not_accept_unbounded_manifest_text() {
        let mut raw = manifest();
        raw["name"] = json!("x".repeat(81));
        assert!(AdapterManifest::parse(&raw.to_string()).is_err());
    }

    #[test]
    fn user_manifests_persist_and_update_existing_ids() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("media-adapters.json");
        let imported = import_manifest(&path, &manifest().to_string()).unwrap();
        assert!(imported.enabled);
        assert_eq!(load_book(&path).unwrap().items.len(), 1);
        assert!(
            !set_manifest_enabled(&path, "custom.media", false)
                .unwrap()
                .enabled
        );
        assert!(!load_book(&path).unwrap().items[0].enabled);
        remove_manifest(&path, "custom.media").unwrap();
        assert!(load_book(&path).unwrap().items.is_empty());

        let duplicate = manifest().to_string();
        import_manifest(&path, &duplicate).unwrap();
        assert_eq!(load_book(&path).unwrap().items.len(), 1);
    }

    #[test]
    fn tampered_or_oversized_store_is_rejected_without_rewrite() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("media-adapters.json");
        import_manifest(&path, &manifest().to_string()).unwrap();
        let original = std::fs::read(&path).unwrap();
        let mut store: Value = serde_json::from_slice(&original).unwrap();
        store["items"][0]["manifest"]["version"] = json!("2.0.0");
        std::fs::write(&path, serde_json::to_vec(&store).unwrap()).unwrap();
        assert!(load_book(&path).is_err());
        assert!(import_manifest(&path, &manifest().to_string()).is_err());

        std::fs::write(&path, vec![b' '; MAX_MANIFEST_BYTES + 1]).unwrap();
        assert!(load_book(&path).is_err());
    }


    #[test]
    fn adapter_manifest_and_store_reject_duplicate_json_keys() {
        let raw = manifest().to_string();
        let with_duplicate = raw.replacen("\"id\":", "\"id\":\"evil.override\",\"id\":", 1);
        assert!(AdapterManifest::parse(&with_duplicate).is_err());

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("media-adapters.json");
        import_manifest(&path, &raw).unwrap();
        let book = load_book(&path).unwrap();
        let compact = serde_json::to_string(&book).unwrap();
        assert!(compact.contains("\"version\":1"));
        let dup_store = compact.replacen("\"version\":1", "\"version\":1,\"version\":1", 1);
        std::fs::write(&path, dup_store).unwrap();
        assert!(load_book(&path).is_err());
    }
}
