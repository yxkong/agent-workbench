//! The webview only retains a random record ID. Resolve at the trusted HTTP boundary.
use super::{endpoint, Protocol};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tauri::{Manager, Webview};
use uuid::Uuid;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Saved {
    id: Uuid,
    connection: String,
    pub(super) auth: Protocol,
}

impl Saved {
    fn account(&self, app: &str, base: &str) -> Result<String, String> {
        endpoint(base, self.auth)?;
        if !self
            .connection
            .strip_prefix("model-")
            .is_some_and(|s| Uuid::parse_str(s).is_ok())
            || self.id.is_nil()
        {
            return Err("无效的连接凭据引用".into());
        }
        let auth = match self.auth {
            Protocol::Responses => "responses",
            Protocol::Chat => "chat",
            Protocol::Messages => "messages",
        };
        let input = format!("{app}\0{}\0{base}\0{auth}\0{}", self.connection, self.id);
        Ok(format!("{:x}", Sha256::digest(input)))
    }
}

pub mod transfer;

enum Operation {
    Read,
    Store(String),
    Remove,
}
const LOCKED: &str = "系统凭据库不可用，请检查系统授权后重试";
const MISSING: &str = "未找到已保存的密钥，请在模型服务中编辑连接并重新保存";

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn perform(entry: &keyring::Entry, operation: Operation) -> Result<String, String> {
    use keyring::Error::NoEntry;
    match operation {
        Operation::Read => entry
            .get_password()
            .map_err(|e| {
                if matches!(e, NoEntry) {
                    MISSING
                } else {
                    LOCKED
                }
                .to_owned()
            })
            .and_then(|s| {
                if valid(&s) {
                    Ok(s)
                } else {
                    Err(MISSING.into())
                }
            }),
        Operation::Store(key) => {
            if !valid(&key) {
                return Err("请检查密钥格式".into());
            }
            match entry.get_password() {
                Err(NoEntry) => (),
                Ok(_) => return Err("凭据已存在，请重新保存".into()),
                Err(_) => return Err(LOCKED.into()),
            }
            entry.set_password(&key).map_err(|_| LOCKED)?;
            if !entry.get_password().is_ok_and(|s| s == key) {
                perform(entry, Operation::Remove)?;
                return Err(LOCKED.into());
            }
            Ok(String::new())
        }
        Operation::Remove => match entry.delete_credential() {
            Ok(()) | Err(NoEntry) => Ok(String::new()),
            Err(_) => Err("无法删除系统凭据，请检查系统授权后重试".into()),
        },
    }
}

fn valid(key: &str) -> bool {
    !key.is_empty() && key.len() <= 8192 && key.bytes().all(|b| b.is_ascii_graphic())
}

async fn access(
    window: &Webview,
    base: &str,
    vault: Saved,
    operation: Operation,
) -> Result<String, String> {
    if window.label() != "workbench" {
        return Err("无效窗口".into());
    }
    let app = &window.config().identifier;
    let account = vault.account(app, base)?;
    let service = format!("{app}.model-connections");
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let entry = keyring::Entry::new(&service, &account).map_err(|_| LOCKED)?;
            #[cfg(target_os = "macos")]
            let _guard = crate::keychain_io();
            perform(&entry, operation)
        })
        .await
        .map_err(|_| LOCKED)?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (service, account, operation);
        Err("当前系统仅支持窗口临时密钥".into())
    }
}

pub(super) async fn read(window: &Webview, base: &str, vault: Saved) -> Result<String, String> {
    access(window, base, vault, Operation::Read).await
}
#[tauri::command]
pub async fn store_model_key(
    window: Webview,
    base_url: String,
    vault: Saved,
    key: String,
) -> Result<(), String> {
    access(&window, &base_url, vault, Operation::Store(key))
        .await
        .map(drop)
}
#[tauri::command]
pub async fn remove_model_key(
    window: Webview,
    base_url: String,
    vault: Saved,
) -> Result<(), String> {
    access(&window, &base_url, vault, Operation::Remove)
        .await
        .map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credential_scope_is_per_product_connection_address_auth_and_generation() {
        let mut v = Saved {
            id: Uuid::new_v4(),
            connection: format!("model-{}", Uuid::new_v4()),
            auth: Protocol::Chat,
        };
        let base = "https://example.invalid/v1";
        let id = v.account("app", base).unwrap();
        assert_ne!(id, v.account("other", base).unwrap());
        assert_ne!(id, v.account("app", "https://example.invalid/v2").unwrap());
        v.auth = Protocol::Messages;
        assert_ne!(id, v.account("app", base).unwrap());
        v.auth = Protocol::Chat;
        let mut rotated = v.clone();
        rotated.id = Uuid::new_v4();
        assert_ne!(id, rotated.account("app", base).unwrap());
        v.connection = format!("model-{}", Uuid::new_v4());
        assert_ne!(id, v.account("app", base).unwrap());
        v.connection = "invalid".into();
        assert!(v.account("app", base).is_err());
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn isolated_credential_lifecycle() {
        let e =
            keyring::Entry::new_with_credential(Box::<keyring::mock::MockCredential>::default());
        let op = |a| perform(&e, a);
        assert!(op(Operation::Read).is_err());
        assert!(op(Operation::Store("bad key".into())).is_err());
        assert_eq!(op(Operation::Store("fixture".into())).unwrap(), "");
        assert!(op(Operation::Store("another".into())).is_err());
        assert_eq!(op(Operation::Read).unwrap(), "fixture");
        op(Operation::Remove).unwrap();
        op(Operation::Remove).unwrap();
        assert!(op(Operation::Read).is_err());
    }
}
