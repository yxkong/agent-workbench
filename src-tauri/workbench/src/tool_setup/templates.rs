use super::{digest, safe_error};
use super::Result;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

pub const CODEX: &str = include_str!("../../templates/tool-setup/codex.json");
pub const CLAUDE_CODE: &str = include_str!("../../templates/tool-setup/claude-code.json");
pub const CLAUDE_DESKTOP: &str = include_str!("../../templates/tool-setup/claude-desktop.json");
const WORKBUDDY: &str = include_str!("../../templates/tool-setup/workbuddy.json");
const DEEPSEEK_HARNESS: &str = include_str!("../../templates/tool-setup/deepseek-harness.json");

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Template {
    pub schema_version: u32,
    pub template_id: String,
    pub template_version: String,
    pub tool: String,
    pub adapter_schema: String,
    pub engine_contract_version: u32,
    pub client_min: String,
    #[serde(default)]
    pub client_max: String,
    pub slots: Vec<String>,
    pub context_default: u32,
    pub compact_policy: String,
}
impl Template {
    pub fn parse(raw: &[u8]) -> Result<Self> {
        if raw.len() > 128 * 1024 {
            return Err(safe_error("TEMPLATE_TOO_LARGE"));
        };
        let t: Self = super::strict_json::parse(raw)?;
        let expected = match t.tool.as_str() {
            "codex" => ("codex_config_profile_file_v1", "eighty_percent"),
            "claude-code" => ("claude_settings_v1", "work_window"),
            "claude-desktop" => ("claude_gateway_import_v1", "native"),
            "workbuddy" => ("workbuddy_models_v1", "native"),
            "deepseek-harness" => ("deepseek_harness_profiles_v1", "native"),
            _ => return Err(safe_error("TEMPLATE_INVALID")),
        };
        if t.schema_version != 1
            || t.engine_contract_version != if t.tool == "codex" { 2 } else { 1 }
            || t.adapter_schema != expected.0
            || t.compact_policy != expected.1
            || t.context_default != 400000
            || t.slots
                .iter()
                .any(|s| !["default", "opus", "sonnet", "haiku", "subagent"].contains(&s.as_str()))
        {
            return Err(safe_error("ENGINE_UPDATE_REQUIRED"));
        };
        let min = super::client_version::parse(&t.tool, &t.client_min)?;
        let max = if t.tool == "codex" && t.client_max.is_empty() {
            None
        } else {
            Some(super::client_version::parse(&t.tool, &t.client_max)?)
        };
        let version =
            Version::parse(&t.template_version).map_err(|_| safe_error("TEMPLATE_INVALID"))?;
        let slots: HashSet<_> = t.slots.iter().collect();
        if max.is_some_and(|max| min >= max)
            || t.template_id != format!("{}-v1", t.tool)
            || !version.pre.is_empty()
            || !version.build.is_empty()
            || slots.len() != t.slots.len()
            || !slots.contains(&"default".to_string())
            || (t.tool != "claude-code" && t.slots != ["default"])
        {
            return Err(safe_error("TEMPLATE_INVALID"));
        }
        Ok(t)
    }
    pub fn compatible(&self, version: &str) -> Result<()> {
        let v = super::client_version::parse(&self.tool, version)?;
        let min = super::client_version::parse(&self.tool, &self.client_min)
            .map_err(|_| safe_error("TEMPLATE_INVALID"))?;
        let max = if self.tool == "codex" && self.client_max.is_empty() {
            None
        } else {
            Some(
                super::client_version::parse(&self.tool, &self.client_max)
                    .map_err(|_| safe_error("TEMPLATE_INVALID"))?,
            )
        };
        let below_min = if self.tool == "claude-desktop" {
            v < min
        } else {
            Version::parse(version).map_err(|_| safe_error("CLIENT_VERSION_UNKNOWN"))?
                < Version::parse(&self.client_min).map_err(|_| safe_error("TEMPLATE_INVALID"))?
        };
        if max.is_some_and(|max| min >= max || v >= max) || below_min {
            return Err(safe_error(&format!(
                "CLIENT_VERSION_UNSUPPORTED|{}|{}|{}|{}",
                self.tool, version, self.client_min, self.client_max
            )));
        };
        Ok(())
    }
}
pub fn builtin(tool: &str) -> Result<(Template, String)> {
    let raw = match tool {
        "codex" => CODEX,
        "claude-code" => CLAUDE_CODE,
        "claude-desktop" => CLAUDE_DESKTOP,
        "workbuddy" => WORKBUDDY,
        "deepseek-harness" => DEEPSEEK_HARNESS,
        _ => return Err(safe_error("TOOL_UNSUPPORTED")),
    };
    Ok((Template::parse(raw.as_bytes())?, digest(raw.as_bytes())))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Index {
    pub schema_version: u32,
    pub namespace: String,
    pub channel: String,
    pub release_seq: u64,
    pub published_at: i64,
    pub expires_at: i64,
    pub templates: Vec<Release>,
    pub revoked_payload_hashes: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Release {
    pub template_id: String,
    pub template_version: String,
    pub tool: String,
    pub payload_path: String,
    pub payload_length: usize,
    pub payload_sha256: String,
}
#[derive(Default, Serialize, Deserialize)]
pub struct TrustState {
    pub accepted_seq: u64,
    pub accepted_digest: String,
    pub revoked: HashSet<String>,
    #[serde(default)]
    pub versions: HashMap<String, String>,
    #[serde(default)]
    pub allowed: HashSet<String>,
    #[serde(default)]
    pub expires_at: i64,
}
pub fn verify_index(
    raw: &[u8],
    signature: &str,
    pubkey: &str,
    now: i64,
    state: &mut TrustState,
    domain: &[u8],
    namespace: &str,
) -> Result<Index> {
    if raw.len() > 256 * 1024 {
        return Err(safe_error("TEMPLATE_TOO_LARGE"));
    };
    let key = minisign::PublicKey::from_base64(pubkey)
        .map_err(|_| safe_error("TEMPLATE_TRUST_INVALID"))?;
    let sig = minisign::SignatureBox::from_string(signature)
        .map_err(|_| safe_error("TEMPLATE_SIGNATURE_INVALID"))?;
    let mut message = domain.to_vec();
    message.extend(raw);
    minisign::verify(
        &key,
        &sig,
        std::io::Cursor::new(message),
        true,
        false,
        false,
    )
    .map_err(|_| safe_error("TEMPLATE_SIGNATURE_INVALID"))?;
    let index: Index = super::strict_json::parse(raw)?;
    let hash = digest(raw);
    if index.schema_version != 1
        || index.namespace != namespace
        || index.channel != "stable-v2"
        || index.release_seq == 0
        || index.published_at <= 0
        || index.expires_at <= index.published_at
        || index.templates.len() > 128
        || index.published_at > now + 300
        || index.expires_at <= now
        || index.expires_at - index.published_at > 30 * 86400
        || index.release_seq < state.accepted_seq
        || (index.release_seq == state.accepted_seq
            && !state.accepted_digest.is_empty()
            && state.accepted_digest != hash)
    {
        return Err(safe_error("TEMPLATE_STALE"));
    }
    let mut versions = state.versions.clone();
    let mut identities = HashSet::new();
    for entry in &index.templates {
        let identity = format!("{}@{}", entry.template_id, entry.template_version);
        let version =
            Version::parse(&entry.template_version).map_err(|_| safe_error("TEMPLATE_INVALID"))?;
        if !["codex", "claude-code", "claude-desktop"].contains(&entry.tool.as_str())
            || entry.template_id != format!("{}-v1", entry.tool)
            || !version.pre.is_empty()
            || !version.build.is_empty()
            || entry.payload_length == 0
            || entry.payload_length > 128 * 1024
            || !valid_hash(&entry.payload_sha256)
            || entry.payload_path != format!("templates/{}.json", entry.payload_sha256)
            || entry.payload_path.contains([':', '%', '\\', '?', '#'])
            || entry.payload_path.starts_with('/')
            || entry
                .payload_path
                .split('/')
                .any(|s| s == ".." || s.is_empty())
        {
            return Err(safe_error("TEMPLATE_PATH_INVALID"));
        }
        if !identities.insert(identity.clone())
            || versions
                .get(&identity)
                .is_some_and(|h| h != &entry.payload_sha256)
        {
            return Err(safe_error("TEMPLATE_EQUIVOCATION"));
        }
        versions.insert(identity, entry.payload_sha256.clone());
    }
    if index.revoked_payload_hashes.iter().any(|h| !valid_hash(h)) {
        return Err(safe_error("TEMPLATE_INVALID"));
    }
    state.accepted_seq = index.release_seq;
    state.accepted_digest = hash;
    state.versions = versions;
    state.allowed = index
        .templates
        .iter()
        .map(|r| r.payload_sha256.clone())
        .collect();
    state.expires_at = index.expires_at;
    state
        .revoked
        .extend(index.revoked_payload_hashes.iter().cloned());
    Ok(index)
}
pub fn valid_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
// A bundled template is part of the trusted app release. Before the first
// accepted remote index, its age alone must not disable configuration. Once a
// signed index has been accepted, its expiry, allowlist and revocations still
// apply; falling back must not erase that history.
pub fn verify_bundled(trust: &TrustState, hash: &str, now: i64, built: i64) -> Result<()> {
    if built <= 0
        || now < built - 300
        || trust.revoked.contains(hash)
        || (trust.accepted_seq > 0 && (trust.expires_at <= now || !trust.allowed.contains(hash)))
    {
        return Err(safe_error("TEMPLATE_STALE"));
    }
    Ok(())
}
pub fn verify_payload(raw: &[u8], release: &Release, state: &TrustState) -> Result<Template> {
    if raw.len() != release.payload_length
        || digest(raw) != release.payload_sha256
        || state.revoked.contains(&release.payload_sha256)
        || (state.accepted_seq > 0 && !state.allowed.contains(&release.payload_sha256))
    {
        return Err(safe_error("TEMPLATE_REVOKED_OR_CORRUPT"));
    };
    let t = Template::parse(raw)?;
    if t.tool != release.tool
        || t.template_id != release.template_id
        || t.template_version != release.template_version
    {
        return Err(safe_error("TEMPLATE_MIXED"));
    };
    Ok(t)
}
pub async fn fetch_public(url: &url::Url) -> Result<Vec<u8>> {
    let loopback = cfg!(debug_assertions)
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
    if (url.scheme() != "https" && !loopback) || url.username() != "" || url.password().is_some() {
        return Err(safe_error("TEMPLATE_ORIGIN_INVALID"));
    };
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| safe_error("TEMPLATE_NETWORK_FAILED"))?;
    let mut response = client
        .get(url.clone())
        .send()
        .await
        .map_err(|_| safe_error("TEMPLATE_NETWORK_FAILED"))?;
    if !response.status().is_success() || response.content_length().is_some_and(|n| n > 256 * 1024)
    {
        return Err(safe_error("TEMPLATE_NETWORK_FAILED"));
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| safe_error("TEMPLATE_NETWORK_FAILED"))?
    {
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err(safe_error("TEMPLATE_TOO_LARGE"));
        }
        bytes.extend(chunk);
    }
    Ok(bytes)
}

// The origin and signing root are compile-time inputs. Neither accounts nor a
// web view can change them. No device/key credentials are used for these GETs.

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_templates_parse_and_reject_untrusted_payloads() {
        for tool in ["codex", "claude-code", "claude-desktop", "workbuddy", "deepseek-harness"] {
            let (t, hash) = builtin(tool).unwrap();
            assert_eq!(t.tool, tool);
            assert_eq!(hash.len(), 64);
            verify_bundled(&TrustState::default(), &hash, 2000, 1000).unwrap();
        }
        assert!(builtin("unknown-tool").is_err());
    }
}
