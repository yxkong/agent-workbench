//! WB-66 local IPC transport. Only the desktop can own the listener;
//! this module does not identify a site connection or execute a task.
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
            net::{UnixListener, UnixStream},
        },
    },
    path::{Path, PathBuf},
    time::Duration,
};

const MAX_FRAME: usize = 256 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct LocalSubject(libc::uid_t);
impl LocalSubject {
    pub fn current() -> Self {
        Self(unsafe { libc::geteuid() })
    }
    pub fn id(self) -> String {
        format!("macos:{}", self.0)
    }
    fn for_peer(stream: &UnixStream) -> io::Result<Self> {
        let (mut uid, mut gid) = (0, 0);
        if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let subject = Self(uid);
        if subject != Self::current() {
            return Err(denied());
        }
        Ok(subject)
    }
}

fn denied() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "local desktop endpoint not trusted",
    )
}

fn private_path(app_data: &Path, create: bool) -> io::Result<PathBuf> {
    let uid = LocalSubject::current().0;
    let parent = fs::symlink_metadata(app_data)?;
    if !parent.is_dir() || parent.uid() != uid || parent.mode() & 0o022 != 0 {
        return Err(denied());
    }
    let dir = app_data.join("wb66");
    if create {
        match fs::DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => File::open(app_data)?.sync_all()?,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    let info = fs::symlink_metadata(&dir)?;
    if !info.is_dir() || info.uid() != uid || info.mode() & 0o077 != 0 {
        return Err(denied());
    }
    Ok(dir)
}

/// Darwin limits Unix pathname length. Long profiles keep the writer lock and
/// journal at their product data path; only the socket lives in a private temp dir.
fn socket_address(dir: &Path, create: bool) -> io::Result<PathBuf> {
    let standard = dir.join("task.sock");
    let max_address = std::mem::size_of::<libc::sockaddr_un>()
        - std::mem::offset_of!(libc::sockaddr_un, sun_path);
    if standard.as_os_str().as_bytes().len() < max_address {
        return Ok(standard);
    }

    let temp = Path::new("/private/tmp");
    let parent = fs::symlink_metadata(temp)?;
    if !parent.is_dir() || parent.uid() != 0 || parent.mode() & libc::S_ISVTX as u32 == 0 {
        return Err(denied());
    }
    let identity = dir.canonicalize()?;
    let digest = Sha256::digest(identity.as_os_str().as_bytes());
    let digest: String = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let endpoint = temp.join(format!("wb66-{}-{digest}", LocalSubject::current().0));
    if create {
        match fs::DirBuilder::new().mode(0o700).create(&endpoint) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    let info = fs::symlink_metadata(&endpoint)?;
    if !info.is_dir() || info.uid() != LocalSubject::current().0 || info.mode() & 0o077 != 0 {
        return Err(denied());
    }
    Ok(endpoint.join("task.sock"))
}

fn checked_socket(path: &Path, check_mode: bool) -> io::Result<()> {
    let info = fs::symlink_metadata(path)?;
    if !info.file_type().is_socket()
        || info.uid() != LocalSubject::current().0
        || (check_mode && info.mode() & 0o077 != 0)
    {
        return Err(denied());
    }
    Ok(())
}

pub(crate) struct LocalListener {
    listener: UnixListener,
    _lock: File,
    profile: PathBuf,
}

impl LocalListener {
    pub fn open(app_data: &Path) -> io::Result<Self> {
        let dir = private_path(app_data, true)?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(dir.join("host.lock"))?;
        let meta = lock.metadata()?;
        if !meta.is_file()
            || meta.uid() != LocalSubject::current().0
            || meta.mode() & 0o077 != 0
            || meta.nlink() != 1
        {
            return Err(denied());
        }
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let address = socket_address(&dir, true)?;
        match checked_socket(&address, false) {
            Ok(()) => fs::remove_file(&address)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let listener = UnixListener::bind(&address)?;
        fs::set_permissions(&address, fs::Permissions::from_mode(0o600))?;
        checked_socket(&address, true)?;
        Ok(Self {
            listener,
            _lock: lock,
            profile: dir,
        })
    }

    pub fn serve_one(&self, handle: impl FnOnce(LocalSubject, &[u8]) -> Vec<u8>) -> io::Result<()> {
        let (mut stream, _) = self.listener.accept()?;
        let subject = LocalSubject::for_peer(&stream)?;
        deadlines(&stream)?;
        let request = read_frame(&mut stream)?;
        write_frame(&mut stream, &handle(subject, &request))
    }
}

/// Called only after this process holds the product listener lock.
pub(crate) fn private_journal(owner: &LocalListener) -> io::Result<PathBuf> {
    let path = owner.profile.join("tasks.sqlite3");
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)?;
    let info = file.metadata()?;
    if !info.is_file()
        || info.uid() != LocalSubject::current().0
        || info.mode() & 0o077 != 0
        || info.nlink() != 1
    {
        return Err(denied());
    }
    Ok(path)
}

/// If the product desktop is not listening this returns an error; it cannot launch it.
pub(crate) fn call(app_data: &Path, request: &[u8]) -> io::Result<Vec<u8>> {
    let address = socket_address(&private_path(app_data, false)?, false)?;
    checked_socket(&address, true)?;
    let mut stream = UnixStream::connect(address)?;
    LocalSubject::for_peer(&stream)?;
    deadlines(&stream)?;
    write_frame(&mut stream, request)?;
    read_frame(&mut stream)
}

fn deadlines(stream: &UnixStream) -> io::Result<()> {
    stream.set_read_timeout(Some(IO_TIMEOUT))?;
    stream.set_write_timeout(Some(IO_TIMEOUT))
}

fn read_frame(input: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut size = [0; 4];
    input.read_exact(&mut size)?;
    let size = u32::from_be_bytes(size) as usize;
    if size == 0 || size > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid frame length",
        ));
    }
    let mut data = vec![0; size];
    input.read_exact(&mut data)?;
    Ok(data)
}

fn write_frame(output: &mut impl Write, data: &[u8]) -> io::Result<()> {
    if data.is_empty() || data.len() > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid frame length",
        ));
    }
    output.write_all(&(data.len() as u32).to_be_bytes())?;
    output.write_all(data)?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn profile() -> tempfile::TempDir {
        // macOS sockaddr_un is short; production uses the product data directory.
        tempfile::Builder::new()
            .prefix("wb66-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")
            .unwrap()
    }

    #[test]
    fn only_one_host_with_os_identity_restart_and_no_cli_side_effect() {
        let profile = profile();
        assert!(call(profile.path(), b"no desktop").is_err());
        assert!(!profile.path().join("wb66").exists());

        for _ in 0..2 {
            let listener = LocalListener::open(profile.path()).unwrap();
            assert!(LocalListener::open(profile.path()).is_err());
            std::thread::scope(|s| {
                s.spawn(|| {
                    listener
                        .serve_one(|subject, request| {
                            assert_eq!(subject.id(), LocalSubject::current().id());
                            assert_eq!(request, b"request");
                            b"response".to_vec()
                        })
                        .unwrap()
                });
                assert_eq!(call(profile.path(), b"request").unwrap(), b"response");
            });
        }
    }

    #[test]
    fn rejects_unsafe_socket_path_without_removing_files() {
        let origin = profile();
        let other = profile();
        let dir = origin.path().join("wb66");
        symlink(other.path(), &dir).unwrap();
        assert!(LocalListener::open(origin.path()).is_err());
        assert!(call(origin.path(), b"request").is_err());
        assert!(!other.path().join("host.lock").exists());
        fs::remove_file(&dir).unwrap();
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let sentinel = dir.join("task.sock");
        fs::write(&sentinel, b"must not be deleted").unwrap();
        assert!(LocalListener::open(origin.path()).is_err());
        assert!(call(origin.path(), b"request").is_err());
        assert_eq!(fs::read(sentinel).unwrap(), b"must not be deleted");
    }

    #[test]
    fn long_profiles_use_private_scoped_socket_but_fixed_persistent_lock_and_journal() {
        let outer = profile();
        let base = outer.path().join("base".repeat(22));
        let pulse = outer.path().join("pulse".repeat(22));
        for directory in [&base, &pulse] {
            fs::DirBuilder::new().mode(0o700).create(directory).unwrap();
        }
        let listener = LocalListener::open(&base).unwrap();
        let other = LocalListener::open(&pulse).unwrap();
        let path = socket_address(&listener.profile, false).unwrap();
        let alternate = socket_address(&other.profile, false).unwrap();
        assert_ne!(path, alternate);
        assert!(path.starts_with("/private/tmp"));
        assert!(private_journal(&listener).unwrap().starts_with(&base));
        assert!(private_journal(&other).unwrap().starts_with(&pulse));
        assert!(LocalListener::open(&base).is_err());
        std::thread::scope(|s| {
            s.spawn(|| listener.serve_one(|_, _| b"base".to_vec()).unwrap());
            s.spawn(|| other.serve_one(|_, _| b"pulse".to_vec()).unwrap());
            assert_eq!(call(&base, b"request").unwrap(), b"base");
            assert_eq!(call(&pulse, b"request").unwrap(), b"pulse");
        });
        drop(listener);
        drop(other);
        for socket in [path, alternate] {
            fs::remove_file(&socket).unwrap();
            fs::remove_dir(socket.parent().unwrap()).unwrap();
        }
    }

    #[test]
    fn rejects_empty_oversize_and_cutoff_frames() {
        assert!(read_frame(&mut [0; 4].as_slice()).is_err());
        assert!(read_frame(&mut u32::MAX.to_be_bytes().as_slice()).is_err());
        assert!(read_frame(&mut [0, 0, 0, 2, b'x'].as_slice()).is_err());
        let mut output = Vec::new();
        assert!(write_frame(&mut output, &[0; MAX_FRAME + 1]).is_err());
        assert!(output.is_empty());
    }
}
