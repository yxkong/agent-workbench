//! A password-protected age archive contains only the model catalog and saved API keys.
//! Never expose decrypted secrets or accept filesystem paths through webview IPC.
use super::{access, valid, Operation, Protocol, Saved};
use age::{scrypt, secrecy::SecretString};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::Path,
};
use tauri::Webview;
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

const LIMIT: usize = 4 * 1024 * 1024;
const INVALID: &str = "备份格式无效或版本不兼容";
const FAILURE: &str = "迁移口令不正确或备份已损坏";
const INTERRUPTED: &str = "凭据迁移中断，请重新尝试";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Catalog {
    version: u8,
    connections: Vec<Connection>,
    default_id: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Connection {
    id: String,
    name: String,
    base_url: String,
    protocol: Protocol,
    needs_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    delivery: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<Uuid>,
    models: Vec<Value>,
}
impl Connection {
    fn saved(&self) -> Option<Saved> {
        self.credential_id.map(|id| Saved {
            id,
            connection: self.id.clone(),
            auth: self.protocol,
        })
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    version: u8,
    catalog: Catalog,
    keys: Vec<String>,
}
impl Drop for Archive {
    fn drop(&mut self) {
        self.keys.zeroize()
    }
}
impl Archive {
    fn validate(&self) -> Result<(), String> {
        if self.version != 1
            || self.catalog.version != 2
            || self.catalog.connections.is_empty()
            || self.catalog.connections.len() > 256
            || self.catalog.connections.len() != self.keys.len()
        {
            return Err(INVALID.into());
        }
        for (c, k) in self.catalog.connections.iter().zip(&self.keys) {
            super::endpoint(&c.base_url, c.protocol)?;
            if c.models.is_empty()
                || c.credential_id.is_some() == k.is_empty()
                || (!k.is_empty() && (!valid(k) || !c.needs_key))
            {
                return Err(INVALID.into());
            }
        }
        Ok(())
    }
}
fn seal(data: &Archive, password: SecretString) -> Result<Vec<u8>, String> {
    data.validate()?;
    let plain = Zeroizing::new(serde_json::to_vec(data).map_err(|_| INVALID)?);
    if plain.len() > LIMIT - 4096 {
        return Err("模型配置过大".into());
    }
    let mut recipient = scrypt::Recipient::new(password);
    // Same bounded profile on fast and slow hosts (128 MiB), including debug builds.
    recipient.set_work_factor(if cfg!(test) { 10 } else { 17 });
    age::encrypt(&recipient, &plain).map_err(|_| "无法加密备份".into())
}
fn open(data: &[u8], password: SecretString) -> Result<Archive, String> {
    if data.len() > LIMIT {
        return Err("备份超过 4 MiB".into());
    }
    let mut identity = scrypt::Identity::new(password);
    identity.set_max_work_factor(17);
    let plain = Zeroizing::new(age::decrypt(&identity, data).map_err(|_| FAILURE)?);
    let archive: Archive = serde_json::from_slice(&plain).map_err(|_| INVALID)?;
    archive.validate()?;
    Ok(archive)
}
fn password(window: &Webview, pass: String) -> Result<SecretString, String> {
    if window.label() != "workbench" || pass.trim().chars().count() < 12 || pass.len() > 1024 {
        return Err("请使用至少 12 个字符的迁移口令".into());
    }
    Ok(pass.into())
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if path.extension().is_none_or(|ext| ext != "age") {
        return Err("请保留 .age 扩展名".into());
    }
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "请更换文件名或保存位置，不会覆盖已有文件")?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|_| "未能完整保存备份，请检查磁盘空间".into())
}

#[tauri::command]
pub async fn export_connections(
    window: Webview,
    catalog: Catalog,
    passphrase: String,
) -> Result<bool, String> {
    let pass = password(&window, passphrase)?;
    let dialog = window
        .dialog()
        .file()
        .set_title("导出模型服务与已保存密钥的加密备份")
        .set_file_name("model-connections.age")
        .add_filter("age", &["age"]);
    let Some(file) = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|_| INTERRUPTED)?
    else {
        return Ok(false);
    };
    let path = file.into_path().map_err(|_| "请选择本机路径")?;
    let mut archive = Archive {
        version: 1,
        catalog,
        keys: vec![],
    };
    for c in &archive.catalog.connections {
        archive.keys.push(match c.saved() {
            Some(saved) => access(&window, &c.base_url, saved, Operation::Read).await?,
            None => String::new(),
        })
    }
    tauri::async_runtime::spawn_blocking(move || write_new(&path, &seal(&archive, pass)?))
        .await
        .map_err(|_| INTERRUPTED)??;
    Ok(true)
}

#[tauri::command]
pub async fn import_connections(
    window: Webview,
    passphrase: String,
) -> Result<Option<Catalog>, String> {
    let pass = password(&window, passphrase)?;
    let dialog = window
        .dialog()
        .file()
        .set_title("导入模型服务与已保存的密钥")
        .add_filter("age", &["age"]);
    let archive =
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<Archive>, String> {
            let Some(file) = dialog.blocking_pick_file() else {
                return Ok(None);
            };
            let path = file.into_path().map_err(|_| "请选择本机文件")?;
            if !path.is_file() {
                return Err(INVALID.into());
            }
            let mut data = Vec::new();
            File::open(path)
                .and_then(|f| f.take((LIMIT + 1) as u64).read_to_end(&mut data))
                .map_err(|_| "无法读取备份文件")?;
            open(&data, pass).map(Some)
        })
        .await
        .map_err(|_| INTERRUPTED)??;
    let Some(mut archive) = archive else {
        return Ok(None);
    };
    let mut stored: Vec<(String, Saved)> = Vec::new();
    for (c, key) in archive
        .catalog
        .connections
        .iter_mut()
        .zip(&mut archive.keys)
    {
        c.id = format!("model-{}", Uuid::new_v4());
        if key.is_empty() {
            continue;
        }
        c.credential_id = Some(Uuid::new_v4());
        let saved = c.saved().ok_or(INVALID)?;
        if let Err(e) = access(
            &window,
            &c.base_url,
            saved.clone(),
            Operation::Store(std::mem::take(key)),
        )
        .await
        {
            let mut failed = false;
            for (base, id) in stored {
                failed |= access(&window, &base, id, Operation::Remove).await.is_err()
            }
            return Err(if failed {
                "导入失败，部分新凭据未能清除，请检查系统凭据库".into()
            } else {
                e
            });
        }
        stored.push((c.base_url.clone(), saved))
    }
    Ok(Some(Catalog {
        version: 2,
        connections: std::mem::take(&mut archive.catalog.connections),
        default_id: archive.catalog.default_id.take(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_authenticated_archive() {
        let fixture = Archive {
            version: 1,
            catalog: Catalog {
                version: 2,
                default_id: None,
                connections: vec![Connection {
                    id: format!("model-{}", Uuid::new_v4()),
                    name: "Sample".into(),
                    base_url: "https://example.invalid/v1".into(),
                    protocol: Protocol::Chat,
                    needs_key: true,
                    credential_id: Some(Uuid::new_v4()),
                    delivery: None,
                    models: vec![serde_json::json!({"model":"example"})],
                }],
            },
            keys: vec!["synthetic-token".into()],
        };
        let pass = || SecretString::from("example-test-password".to_owned());
        let mut data = seal(&fixture, pass()).unwrap();
        let file = tempfile::tempdir().unwrap();
        let path = file.path().join("transfer.age");
        write_new(&path, &data).unwrap();
        assert!(write_new(&path, &data).is_err());
        assert!(data.starts_with(b"age-encryption.org/v1"));
        assert!(!String::from_utf8_lossy(&data).contains("synthetic-token"));
        let decoded = open(&std::fs::read(path).unwrap(), pass()).unwrap();
        assert_eq!(decoded.keys[0], fixture.keys[0]);
        assert!(!serde_json::to_string(&decoded.catalog)
            .unwrap()
            .contains("synthetic-token"));
        assert!(open(&data, "incorrect password".to_string().into()).is_err());
        *data.last_mut().unwrap() ^= 1;
        assert!(open(&data, pass()).is_err());
    }
}
