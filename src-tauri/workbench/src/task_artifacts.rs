//! Private staging for WB-66. A staged object is not a delivery or a public reference.
//! Task state owns publication, authorization and retention. No caller-supplied paths.
use crate::export::document_extension;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const MAX_EXCEL_BYTES: usize = 24 * 1024 * 1024;

#[derive(Debug)]
pub(crate) enum ArtifactError {
    Io(std::io::Error),
    Invalid,
    Corrupt,
    UnsafeLocation,
}

impl From<std::io::Error> for ArtifactError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ArtifactRef {
    pub(crate) id: Uuid,
    pub(crate) sha256: [u8; 32],
    pub(crate) size: usize,
}

pub(crate) struct PrivateArtifacts(PathBuf);

impl PrivateArtifacts {
    pub(crate) fn root(&self) -> &Path {
        &self.0
    }

    // The product's existing, host-owned application data directory is the only parent.
    // Only generated IDs, not titles, request paths or shell arguments form object names.
    pub fn open(app_data: &Path) -> Result<Self, ArtifactError> {
        let parent = fs::symlink_metadata(app_data)?;
        if !parent.is_dir() || parent.permissions().mode() & 0o022 != 0 {
            return Err(ArtifactError::UnsafeLocation);
        }
        let root = app_data.join("task-artifacts-v1");
        match fs::DirBuilder::new().mode(0o700).create(&root) {
            Ok(()) => File::open(app_data)?.sync_all()?,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        Self::require_private(&root)?;
        Ok(Self(root))
    }

    fn require_private(path: &Path) -> Result<(), ArtifactError> {
        let entry = fs::symlink_metadata(path)?;
        if !entry.is_dir() || entry.permissions().mode() & 0o077 != 0 {
            return Err(ArtifactError::UnsafeLocation);
        }
        Ok(())
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.0.join(id.hyphenated().to_string())
    }

    pub fn stage_excel(&self, bytes: &[u8]) -> Result<ArtifactRef, ArtifactError> {
        if bytes.len() > MAX_EXCEL_BYTES || document_extension(bytes).ok() != Some("xlsx") {
            return Err(ArtifactError::Invalid);
        }
        Self::require_private(&self.0)?;
        let artifact = ArtifactRef {
            id: Uuid::new_v4(),
            sha256: Sha256::digest(bytes).into(),
            size: bytes.len(),
        };
        let mut file = tempfile::NamedTempFile::new_in(&self.0)?;
        file.as_file_mut()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
        file.write_all(bytes)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(self.path(artifact.id))
            .map_err(|error| error.error)?;
        File::open(&self.0)?.sync_all()?;
        self.read_excel(artifact)?;
        Ok(artifact)
    }

    // Only after the task journal authorizes a full reference and returns this metadata.
    // Verification precedes use; the consumer receives the bytes that were actually verified.
    pub fn read_excel(&self, artifact: ArtifactRef) -> Result<Vec<u8>, ArtifactError> {
        if artifact.size == 0 || artifact.size > MAX_EXCEL_BYTES {
            return Err(ArtifactError::Invalid);
        }
        Self::require_private(&self.0)?;
        let path = self.path(artifact.id);
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file()
            || meta.permissions().mode() & 0o077 != 0
            || meta.len() != artifact.size as u64
        {
            return Err(ArtifactError::Corrupt);
        }
        let mut bytes = Vec::with_capacity(artifact.size);
        File::open(path)?
            .take((artifact.size + 1) as u64)
            .read_to_end(&mut bytes)?;
        let digest: [u8; 32] = Sha256::digest(&bytes).into();
        if bytes.len() != artifact.size
            || digest != artifact.sha256
            || document_extension(&bytes).ok() != Some("xlsx")
        {
            return Err(ArtifactError::Corrupt);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::os::unix::fs::symlink;

    fn workbook() -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, xml) in [
            ("[Content_Types].xml", "<Types/>"),
            ("xl/workbook.xml", "<workbook/>"),
        ] {
            writer
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(xml.as_bytes()).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn checked_excel_bytes_survive_reopen_and_changes_are_rejected() {
        let app = tempfile::tempdir().unwrap();
        fs::set_permissions(app.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let store = PrivateArtifacts::open(app.path()).unwrap();
        assert!(matches!(
            store.stage_excel(b"not an archive"),
            Err(ArtifactError::Invalid)
        ));
        let original = workbook();
        let item = store.stage_excel(&original).unwrap();
        drop(store);
        let store = PrivateArtifacts::open(app.path()).unwrap();
        assert_eq!(store.read_excel(item).unwrap(), original);
        let mut changed = original;
        changed[43] ^= 1;
        fs::write(store.path(item.id), changed).unwrap();
        assert!(matches!(
            store.read_excel(item),
            Err(ArtifactError::Corrupt)
        ));
    }

    #[test]
    fn replacement_symlinks_and_nonprivate_root_are_refused() {
        let app = tempfile::tempdir().unwrap();
        fs::set_permissions(app.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let external = tempfile::tempdir().unwrap();
        let root = app.path().join("task-artifacts-v1");
        symlink(external.path(), &root).unwrap();
        assert!(matches!(
            PrivateArtifacts::open(app.path()),
            Err(ArtifactError::UnsafeLocation)
        ));
        fs::remove_file(&root).unwrap();
        let store = PrivateArtifacts::open(app.path()).unwrap();
        let original = workbook();
        let item = store.stage_excel(&original).unwrap();
        fs::write(external.path().join("elsewhere"), original).unwrap();
        fs::remove_file(store.path(item.id)).unwrap();
        symlink(external.path().join("elsewhere"), store.path(item.id)).unwrap();
        assert!(matches!(
            store.read_excel(item),
            Err(ArtifactError::Corrupt)
        ));
    }
}
