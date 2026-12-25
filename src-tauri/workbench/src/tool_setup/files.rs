use super::{safe_error, Result};
use fs2::FileExt;
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
};
pub fn safe_path(path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err(safe_error("CONFIG_PATH_INVALID"));
    }
    for component in path.ancestors() {
        if let Ok(meta) = fs::symlink_metadata(component) {
            if meta.file_type().is_symlink() {
                return Err(safe_error("CONFIG_SYMLINK"));
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err(safe_error("CONFIG_REPARSE_POINT"));
                }
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let uid = unsafe { libc::geteuid() };
                if meta.uid() != uid && meta.uid() != 0 {
                    return Err(safe_error("CONFIG_OWNER_INVALID"));
                };
                let standard_applications =
                    standard_applications_permissions(component, meta.uid(), meta.mode());
                if meta.mode() & 0o022 != 0 && meta.mode() & 0o1000 == 0 && !standard_applications {
                    return Err(safe_error("CONFIG_PERMISSIONS_INVALID"));
                }
            }
        }
    }
    Ok(())
}
#[cfg(unix)]
fn standard_applications_permissions(path: &Path, uid: u32, mode: u32) -> bool {
    cfg!(target_os = "macos") && path == Path::new("/Applications") && uid == 0 && mode & 0o002 == 0
}
#[cfg(all(test, unix, target_os = "macos"))]
mod standard_path_tests {
    #[test]
    fn only_the_standard_root_owned_applications_directory_allows_group_write() {
        let path = std::path::Path::new("/Applications");
        assert!(super::standard_applications_permissions(path, 0, 0o775));
        assert!(!super::standard_applications_permissions(path, 0, 0o777));
        assert!(!super::standard_applications_permissions(path, 501, 0o775));
        assert!(!super::standard_applications_permissions(
            std::path::Path::new("/tmp"),
            0,
            0o775,
        ));
    }
}
pub fn read_private(path: &Path) -> Result<Option<Vec<u8>>> {
    read_private_limit(path, 1024 * 1024, true)
}
// Model catalogs need not contain credentials and may legitimately be
// world-readable inside a private Codex directory. Still reject writable-by-
// others files and all links via safe_path / no-follow checks.
pub fn read_local_catalog(path: &Path) -> Result<Option<Vec<u8>>> {
    read_private_limit(path, 1024 * 1024, false)
}
pub fn read_private_limit(path: &Path, limit: u64, require_private: bool) -> Result<Option<Vec<u8>>> {
    safe_path(path)?;
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(safe_error("CONFIG_READ_FAILED")),
    };
    if !meta.is_file() || meta.len() > limit {
        return Err(safe_error("CONFIG_TOO_LARGE"));
    }
    #[cfg(windows)]
    windows_private_acl(path, false)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if require_private && meta.permissions().mode() & 0o077 != 0 {
            return Err(safe_error("CONFIG_PERMISSIONS_INVALID"));
        }
    }
    // The final component is opened no-follow as well as preflighted. A link
    // swapped between stat and read must not redirect secret config reads.
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        opts.custom_flags(libc::O_NOFOLLOW);
        let file = opts
            .open(path)
            .map_err(|_| safe_error("CONFIG_READ_FAILED"))?;
        let opened = file
            .metadata()
            .map_err(|_| safe_error("CONFIG_READ_FAILED"))?;
        if opened.ino() != meta.ino() || opened.dev() != meta.dev() || !opened.is_file() {
            return Err(safe_error("CONFIG_CONFLICT"));
        }
        return read_bounded(file, limit);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        opts.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
        let file = opts
            .open(path)
            .map_err(|_| safe_error("CONFIG_READ_FAILED"))?;
        let opened = file
            .metadata()
            .map_err(|_| safe_error("CONFIG_READ_FAILED"))?;
        if !opened.is_file() || opened.file_attributes() & 0x400 != 0 {
            return Err(safe_error("CONFIG_REPARSE_POINT"));
        }
        read_bounded(file, limit)
    }
}
fn read_bounded(file: File, limit: u64) -> Result<Option<Vec<u8>>> {
    use std::io::Read;
    let mut bytes = vec![];
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| safe_error("CONFIG_READ_FAILED"))?;
    if bytes.len() as u64 > limit {
        return Err(safe_error("CONFIG_TOO_LARGE"));
    }
    Ok(Some(bytes))
}
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    safe_path(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| safe_error("CONFIG_PATH_INVALID"))?;
    if !parent.exists() {
        private_dir(parent)?
    };
    safe_path(parent)?;
    let mut file =
        tempfile::NamedTempFile::new_in(parent).map_err(|_| safe_error("CONFIG_WRITE_FAILED"))?;
    #[cfg(windows)]
    windows_private_acl(file.path(), true)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| safe_error("CONFIG_WRITE_FAILED"))?
    }
    file.write_all(bytes)
        .map_err(|_| safe_error("CONFIG_WRITE_FAILED"))?;
    file.as_file()
        .sync_all()
        .map_err(|_| safe_error("CONFIG_WRITE_FAILED"))?;
    file.persist(path)
        .map_err(|_| safe_error("CONFIG_WRITE_FAILED"))?;
    #[cfg(unix)]
    {
        File::open(parent)
            .and_then(|f| f.sync_all())
            .map_err(|_| safe_error("CONFIG_WRITE_FAILED"))?
    }
    Ok(())
}
pub fn private_dir(path: &Path) -> Result<()> {
    safe_path(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(path)
            .or_else(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    Ok(())
                } else {
                    Err(e)
                }
            })
            .map_err(|_| safe_error("BACKUP_FAILED"))?;
    }
    #[cfg(windows)]
    {
        let existed = path.exists();
        fs::create_dir_all(path).map_err(|_| safe_error("BACKUP_FAILED"))?;
        windows_private_acl(path, !existed)?;
    }
    Ok(())
}

// Use only the OS-installed PowerShell without profiles. The script is fixed
// native code, never a downloaded template. Paths are passed as child-only
// environment data, not interpolated into commands. Reject broad allow ACLs;
// newly created artifacts are restricted before writing any sensitive bytes.
#[cfg(windows)]
fn windows_private_acl(path: &Path, create: bool) -> Result<()> {
    use base64::Engine;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    let script = r#"$ErrorActionPreference='Stop'; $p=$env:PULSE_PRIVATE_CONFIG_PATH; $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $a=Get-Acl -LiteralPath $p;
if($env:PULSE_PRIVATE_CONFIG_CREATE -eq '1') {
 $a.SetAccessRuleProtection($true,$false); foreach($r in @($a.Access)){[void]$a.RemoveAccessRuleSpecific($r)}; $a.SetOwner($sid);
 $inherit=[System.Security.AccessControl.InheritanceFlags]::None; if(Test-Path -LiteralPath $p -PathType Container){$inherit=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'};
 foreach($id in @($sid.Value,'S-1-5-18')){$r=[System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($id),[System.Security.AccessControl.FileSystemRights]::FullControl,$inherit,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow); [void]$a.AddAccessRule($r)}; Set-Acl -LiteralPath $p -AclObject $a; $a=Get-Acl -LiteralPath $p
}; if($a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value){exit 2}; foreach($r in $a.Access){if($r.AccessControlType -eq 'Allow'){$id=$r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; if($id -notin @($sid.Value,'S-1-5-18','S-1-5-32-544')){exit 3}}}; exit 0"#;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut child = Command::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &base64::engine::general_purpose::STANDARD.encode(bytes),
        ])
        .env("PULSE_PRIVATE_CONFIG_PATH", path)
        .env(
            "PULSE_PRIVATE_CONFIG_CREATE",
            if create { "1" } else { "0" },
        )
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| safe_error("CONFIG_ACL_UNAVAILABLE"))?;
    let start = Instant::now();
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|_| safe_error("CONFIG_ACL_UNAVAILABLE"))?
        {
            return if status.success() {
                Ok(())
            } else {
                Err(safe_error("CONFIG_PERMISSIONS_INVALID"))
            };
        }
        if start.elapsed() > Duration::from_secs(5) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(safe_error("CONFIG_ACL_TIMEOUT"));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
pub fn lock(root: &Path) -> Result<File> {
    private_dir(root)?;
    let path = root.join("operation.lock");
    safe_path(&path)?;
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts
        .open(path)
        .map_err(|_| safe_error("CONFIG_LOCK_FAILED"))?;
    file.try_lock_exclusive()
        .map_err(|_| safe_error("CONFIG_BUSY"))?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_roundtrip_and_symlink_rejection() {
        let dir = tempfile::tempdir().unwrap();
        let canonical = fs::canonicalize(dir.path()).unwrap();
        let path = canonical.join("config.json");
        atomic_write(&path, b"{}").unwrap();
        assert_eq!(read_private(&path).unwrap().unwrap(), b"{}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let link = canonical.join("link.json");
            symlink(&path, &link).unwrap();
            assert!(read_private(&link).is_err());
        }
    }
}
