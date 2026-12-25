use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};
#[cfg(not(test))]
use tauri_plugin_dialog::DialogExt;

fn folder(path: &Path) -> Result<PathBuf, String> {
    let dir = path
        .canonicalize()
        .map_err(|_| "目录不存在，请重新关联项目")?;
    if !dir.is_dir() || fs::read_dir(&dir).is_err() {
        return Err("无法访问目录，请检查权限或重新关联".into());
    }
    Ok(dir)
}
fn selected_text(dir: &Path, path: &Path) -> Result<String, String> {
    let file = path.canonicalize().map_err(|_| "无法定位所选文件")?;
    if !file.starts_with(dir) || !file.is_file() {
        return Err("请选择该项目内的普通文本文件".into());
    }
    let mut text = String::new();
    fs::File::open(&file)
        .map_err(|_| "无法打开文件")?
        .take(32001)
        .read_to_string(&mut text)
        .map_err(|_| "请使用 UTF-8 文本文件")?;
    if text.contains('\0') || text.trim().is_empty() || text.encode_utf16().count() > 8000 {
        return Err("文件为空、非文本或超过 8000 字符".into());
    }
    Ok(format!(
        "【{}】\n{}",
        file.file_name().unwrap_or_default().to_string_lossy(),
        text
    ))
}
#[cfg(not(test))]
#[tauri::command]
pub async fn project(
    window: tauri::Webview,
    state: tauri::State<'_, crate::workspace::Workspaces>,
    action: String,
    path: String,
) -> Result<Option<String>, String> {
    if window.label() != "workbench" {
        return Err("无法访问项目".into());
    }
    let dialog = window.dialog().file();
    let choose = action == "choose";
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        if action == "choose" {
            let Some(selection) = dialog.blocking_pick_folder() else {
                return Ok(None);
            };
            let dir = folder(&selection.into_path().map_err(|_| "请选择本机目录")?)?;
            return Ok(Some(dir.to_str().ok_or("目录名编码无效")?.to_owned()));
        }
        let dir = folder(Path::new(&path))?;
        if dir != Path::new(&path) {
            return Err("项目目录发生变化，请重新关联".into());
        }
        match action.as_str() {
            "check" => Ok(None),
            "attach" => {
                let Some(selection) = dialog.set_directory(&dir).blocking_pick_file() else {
                    return Ok(None);
                };
                selected_text(&dir, &selection.into_path().map_err(|_| "请选择本机文件")?).map(Some)
            }
            _ => Err("未知项目操作".into()),
        }
    })
    .await
    .map_err(|_| "项目操作中断")??;
    if choose {
        if let Some(path) = &result {
            let root = Path::new(path);
            state.remember(&window, root, &crate::workspace::trust::identity(root)?)?;
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_selected_local_text() {
        let d = tempfile::tempdir().unwrap();
        let root = folder(d.path()).unwrap();
        let p = root.join("sample");
        fs::write(&p, "ok").unwrap();
        assert!(selected_text(&root, &p).unwrap().ends_with("ok"));
        assert!(folder(&p).is_err());
        let outside = tempfile::NamedTempFile::new().unwrap();
        assert!(selected_text(&root, outside.path()).is_err());
        #[cfg(unix)]
        {
            let link = root.join("external");
            std::os::unix::fs::symlink(outside.path(), &link).unwrap();
            assert!(selected_text(&root, &link).is_err());
        }
        fs::write(&p, "x".repeat(8001)).unwrap();
        assert!(selected_text(&root, &p).is_err());
    }
}
