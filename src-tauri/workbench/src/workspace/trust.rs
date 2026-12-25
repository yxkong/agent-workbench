//! Per-product, machine-local read consent. No authorization from renderer history.
use super::{verify_root, STALE};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};
use tauri::Manager;

const DISK: &str = "无法更新项目读取信任，请检查应用数据目录权限";
pub(crate) fn identity(root: &Path) -> Result<String, String> {
    verify_root(root)?;
    let m = fs::symlink_metadata(root).map_err(|_| STALE)?;
    if !m.is_dir() {
        return Err(STALE.into());
    }
    let mut hash = Sha256::new();
    hash.update(root.as_os_str().as_encoded_bytes());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        hash.update(m.dev().to_le_bytes());
        hash.update(m.ino().to_le_bytes());
    }
    if let Ok(time) = m.created() {
        hash.update(
            time.duration_since(std::time::UNIX_EPOCH)
                .map_err(|_| STALE)?
                .as_nanos()
                .to_le_bytes(),
        );
    } else if !cfg!(unix) {
        return Err(STALE.into());
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub(super) struct Store(PathBuf);
impl Store {
    pub fn local(view: &tauri::Webview) -> Result<Self, String> {
        Ok(Self(
            view.path()
                .app_local_data_dir()
                .map_err(|_| DISK)?
                .join("project-consent-v1"),
        ))
    }
    fn file(&self, root: &Path) -> PathBuf {
        self.0.join(format!(
            "{:x}",
            Sha256::digest(root.as_os_str().as_encoded_bytes())
        ))
    }
    fn safe(&self) -> bool {
        fs::symlink_metadata(&self.0).is_ok_and(|m| m.is_dir())
    }
    pub fn known(&self, root: &Path, id: &str) -> bool {
        let file = self.file(root);
        self.safe()
            && fs::symlink_metadata(&file).is_ok_and(|m| m.is_file() && m.len() == 64)
            && fs::read_to_string(file).is_ok_and(|v| v == id)
    }
    pub fn remember(&self, root: &Path, id: &str) -> Result<(), String> {
        if identity(root)? != id {
            return Err(STALE.into());
        }
        fs::create_dir_all(&self.0).map_err(|_| DISK)?;
        if !self.safe() {
            return Err(DISK.into());
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&self.0).map_err(|_| DISK)?;
        tmp.write_all(id.as_bytes())
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|_| DISK)?;
        tmp.persist(self.file(root)).map_err(|_| DISK)?;
        Ok(())
    }
    pub fn remove(&self, root: &Path) -> Result<(), String> {
        if !self.0.exists() {
            return Ok(());
        }
        if !self.safe() {
            return Err(DISK.into());
        }
        match fs::remove_file(self.file(root)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            _ => Err(DISK.into()),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trust_survives_restart_only_for_original_directory_and_product() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().canonicalize().unwrap();
        let root = home.join("code");
        fs::create_dir(&root).unwrap();
        let id = identity(&root).unwrap();
        let open = || Store(home.join("base"));
        assert!(!open().known(&root, &id));
        open().remember(&root, &id).unwrap();
        fs::write(root.join("index.ts"), "new contents").unwrap();
        assert!(open().known(&root, &identity(&root).unwrap()));
        assert!(!Store(home.join("pulse")).known(&root, &id));
        fs::rename(&root, home.join("moved")).unwrap();
        fs::create_dir(&root).unwrap();
        assert!(!open().known(&root, &identity(&root).unwrap()));
        assert!(open().remember(&root, &id).is_err());
        let id = identity(&root).unwrap();
        open().remember(&root, &id).unwrap();
        open().remove(&root).unwrap();
        assert!(!open().known(&root, &id));
        fs::write(open().file(&root), "broken").unwrap();
        assert!(!open().known(&root, &id));
    }
}
