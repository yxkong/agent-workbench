//! Local, fixed-revision source search. A review token is not a shell grant.
use super::{guard, isolated, source, valid_name, Mode, Workspaces, FILE_LIMIT};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

#[derive(Deserialize)]
pub enum Revision {
    Head,
    Main,
    Releases,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Query {
    Find { terms: Vec<String> },
    Line { path: String, line: u32 },
}

const MISSING: &str = "本地没有可核对的 Git 记录";
const INVALID: &str = "无效的版本查证范围";
fn allowed(path: &str) -> bool {
    path.len() <= 200
        && path.ends_with(".go")
        && !path.ends_with("_test.go")
        && path.split('/').all(|s| {
            valid_name(s) && !matches!(s, "test" | "tests" | "fixtures" | "mocks" | "testdata")
        })
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-._".contains(&b))
        && source(path)
}
fn oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

async fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    #[cfg(unix)]
    let bin = Path::new("/usr/bin/git").to_path_buf();
    #[cfg(not(unix))]
    let bin = super::executable("git").ok_or(MISSING)?;
    let mut child = isolated(&bin, root)
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args([
            "--no-pager",
            "--no-replace-objects",
            "--git-dir=.git",
            "--work-tree=.",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "log.showSignature=false",
            "-c",
            "submodule.recurse=false",
        ])
        .args(args)
        .spawn()
        .map_err(|_| MISSING)?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .ok_or(MISSING)?
        .take(FILE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| MISSING)?;
    if bytes.len() as u64 > FILE_LIMIT {
        return Err(MISSING.into());
    }
    let status = child.wait().await.map_err(|_| MISSING)?;
    if !status.success() && !(args[0] == "grep" && status.code() == Some(1)) {
        return Err(MISSING.into());
    }
    String::from_utf8(bytes).map_err(|_| MISSING.into())
}

async fn regular(root: &Path, sha: &str, path: &str) -> bool {
    if !allowed(path) {
        return false;
    }
    git(root, &["ls-tree", sha, "--", path])
        .await
        .is_ok_and(|entry| entry.starts_with("100644 blob ") || entry.starts_with("100755 blob "))
}

async fn query(
    root: &Path,
    revision: Revision,
    expected: Option<String>,
    request: Query,
) -> Result<Value, String> {
    let dir = root.join(".git");
    if !dir.symlink_metadata().is_ok_and(|m| m.is_dir())
        || dir.join("commondir").exists()
        || dir.join("objects/info/alternates").exists()
    {
        return Err(MISSING.into());
    }
    let target = match revision {
        Revision::Head => "HEAD^{commit}",
        Revision::Main => "refs/remotes/origin/main^{commit}",
        Revision::Releases => "refs/remotes/origin/releases^{commit}",
    };
    let commit = git(root, &["rev-parse", "--verify", target]).await?;
    let sha = commit.trim();
    if !oid(sha) || expected.as_deref().is_some_and(|e| e != sha) {
        return Err(super::STALE.into());
    }
    match request {
        Query::Find { terms } => {
            if terms.is_empty()
                || terms.len() > 4
                || terms.iter().any(|s| {
                    !(3..=64).contains(&s.len())
                        || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                })
            {
                return Err(INVALID.into());
            }
            let mut args = vec![
                "grep",
                "--no-textconv",
                "--all-match",
                "-ilIF",
                "--threads=2",
            ];
            for t in &terms {
                args.extend(["-e", t])
            }
            args.extend([sha, "--", "*.go", ":!*_test.go"]);
            let hits = git(root, &args).await?;
            let mut files = Vec::new();
            let mut partial = false;
            for path in hits
                .lines()
                .filter_map(|s| s.split_once(':').map(|(_, p)| p))
                .filter(|p| allowed(p))
            {
                if files.len() >= 8 {
                    partial = true;
                    break;
                }
                if !regular(root, sha, path).await {
                    partial = true;
                    continue;
                }
                match git(root, &["cat-file", "blob", &format!("{sha}:{path}")]).await {
                    Ok(body) if !body.contains('\0') => {
                        files.push(json!({"path":path,"body":body}))
                    }
                    _ => partial = true,
                }
            }
            Ok(json!({"sha":sha,"files":files,"partial":partial}))
        }
        Query::Line { path, line } => {
            if expected.is_none()
                || line == 0
                || line > FILE_LIMIT as u32
                || !regular(root, sha, &path).await
            {
                return Err(INVALID.into());
            }
            let blame = git(
                root,
                &[
                    "blame",
                    "--no-textconv",
                    "--root",
                    "--incremental",
                    "-L",
                    &format!("{line},{line}"),
                    sha,
                    "--",
                    &path,
                ],
            )
            .await?;
            let id = blame
                .split_whitespace()
                .next()
                .filter(|s| oid(s))
                .ok_or(MISSING)?;
            let clean = |s: &str| {
                s.chars()
                    .filter(|c| {
                        !c.is_control()
                            && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                    })
                    .take(120)
                    .collect::<String>()
            };
            let author = blame
                .lines()
                .find_map(|l| l.strip_prefix("author "))
                .map(clean);
            let subject = blame
                .lines()
                .find_map(|l| l.strip_prefix("summary "))
                .map(clean);
            let log = git(
                root,
                &[
                    "log",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-merges",
                    "-6",
                    "--format=%H%x09%cs%x09%s",
                    sha,
                    "--",
                    &path,
                ],
            )
            .await
            .unwrap_or_default();
            let recent:Vec<_>=log.lines().filter_map(|l|{
                let mut parts=l.splitn(3,'\t');
                let hash=parts.next().filter(|h|oid(h))?;
                Some(json!({"id":hash,"date":clean(parts.next()?),"subject":clean(parts.next()?)}))
            }).collect();
            Ok(json!({"sha":sha,"id":id,"author":author,"subject":subject,"recent":recent}))
        }
    }
}

#[tauri::command]
pub async fn project_history(
    window: tauri::Webview,
    state: tauri::State<'_, Workspaces>,
    token: Uuid,
    revision: Revision,
    expected: Option<String>,
    request: Query,
) -> Result<Value, String> {
    guard(&window)?;
    let root = state.session(token, |s| {
        if s.mode == Mode::Review {
            Ok(s.root.clone())
        } else {
            Err(INVALID.into())
        }
    })?;
    let result = tokio::time::timeout(
        Duration::from_secs(7),
        query(&root, revision, expected, request),
    )
    .await
    .map_err(|_| "版本查证超时")??;
    state.session(token, |_| Ok(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_paths_and_identifiers() {
        assert!(allowed("repository/usage/query.go"));
        for p in [
            "../out.go",
            "/tmp/foo.go",
            ".hidden/config.go",
            "vendor/pkg/foo.go",
            "pkg/q_test.go",
            "-a:main.go",
            "secret.go",
        ] {
            assert!(!allowed(p))
        }
        assert!(!oid("main"));
        assert!(serde_json::from_str::<Query>(
            r#"{"kind":"find","terms":["query"],"args":"--help"}"#
        )
        .is_err());
    }
    #[tokio::test]
    async fn reads_only_pinned_source_and_commit() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let run = |args: &[&str]| {
            assert!(std::process::Command::new("git")
                .current_dir(root)
                .args([
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "user.name=sample",
                    "-c",
                    "user.email=test@example.invalid"
                ])
                .args(args)
                .status()
                .unwrap()
                .success())
        };
        run(&["init", "-q"]);
        std::fs::write(
            root.join("query.go"),
            "const sql = \"select row_count from reports\"",
        )
        .unwrap();
        run(&["add", "query.go"]);
        run(&["commit", "-qm", "add summary"]);
        let data = query(
            root,
            Revision::Head,
            None,
            Query::Find {
                terms: vec!["row_count".into(), "reports".into()],
            },
        )
        .await
        .unwrap();
        assert_eq!(data["files"][0]["path"], "query.go");
        let read = || Query::Line {
            path: "query.go".into(),
            line: 1,
        };
        let row = query(
            root,
            Revision::Head,
            Some(data["sha"].as_str().unwrap().to_owned()),
            read(),
        )
        .await
        .unwrap();
        assert_eq!(row["author"], "sample");
        assert_eq!(row["subject"], "add summary");
        assert!(query(root, Revision::Head, Some("wrong".into()), read())
            .await
            .is_err());
        assert!(query(
            root,
            Revision::Head,
            None,
            Query::Find {
                terms: vec!["--help".into()]
            }
        )
        .await
        .is_err());
    }
}
