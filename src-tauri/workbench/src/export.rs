use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};
#[cfg(not(test))]
use tauri_plugin_dialog::DialogExt;

fn validate_png(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > 48 * 1024 * 1024
        || bytes.len() < 45
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        || !bytes.ends_with(b"\0\0\0\0IEND\xaeB\x60\x82")
    {
        return Err("仅接受有效的 PNG 导出数据".into());
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
        return Err("图片尺寸超出范围".into());
    }
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_limits(png::Limits {
        bytes: 80 * 1024 * 1024,
    });
    let mut reader = decoder.read_info().map_err(|_| "无法读取 PNG")?;
    if reader.info().animation_control.is_some() {
        return Err("仅支持静态 PNG".into());
    }
    while reader.next_row().map_err(|_| "PNG 数据损坏")?.is_some() {}
    reader.finish().map_err(|_| "PNG 数据不完整")?;
    Ok(())
}

fn save_new(path: &Path, bytes: &[u8]) -> Result<String, String> {
    save_as(path, bytes, "png")
}
fn save_as(path: &Path, bytes: &[u8], extension: &str) -> Result<String, String> {
    save_verified(path, bytes, extension, |file, bytes| file.write_all(bytes))
}

fn save_verified(
    path: &Path,
    bytes: &[u8],
    extension: &str,
    write: impl FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
) -> Result<String, String> {
    if !path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
    {
        return Err(format!("文件名请以 .{extension} 结尾"));
    }
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    // Verify the staged inode first. Publishing without replacement protects a
    // file that appears after the save dialog and never exposes a partial result.
    let mut staged =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("无法新建文件，{e}"))?;
    write(staged.as_file_mut(), bytes)
        .and_then(|_| staged.as_file().sync_all())
        .map_err(|e| format!("写入未完成，请检查所选路径。原件已保留。{e}"))?;
    verify_written(staged.as_file_mut(), bytes)
        .map_err(|e| format!("无法确认写出文件一致，请检查所选路径。原件已保留。{e}"))?;
    staged.persist_noclobber(path).map_err(|err| {
        if err.error.kind() == std::io::ErrorKind::AlreadyExists {
            "文件已存在，请更换文件名。原文件已保留。".to_owned()
        } else {
            format!("无法保存已核对文件，原件已保留。{}", err.error)
        }
    })?;
    Ok(path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned())
}

fn verify_written(file: &mut (impl Read + Seek), expected: &[u8]) -> std::io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    let mut chunk = [0_u8; 64 * 1024];
    for expected_chunk in expected.chunks(chunk.len()) {
        let read = &mut chunk[..expected_chunk.len()];
        file.read_exact(read)?;
        if read != expected_chunk {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
    }
    if file.read(&mut chunk[..1])? != 0 {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

#[cfg(not(test))]
#[tauri::command]
pub async fn export_png(
    window: tauri::Webview,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    if window.label() != "workbench" {
        return Err("无权导出".into());
    }
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("需要图片数据".into());
    };
    if data.len() > 48 * 1024 * 1024 {
        return Err("导出数据过大".into());
    }
    let bytes = data.clone();
    let dialog = window
        .dialog()
        .file()
        .set_file_name("output.png")
        .add_filter("PNG", &["png"]);
    tauri::async_runtime::spawn_blocking(move || {
        validate_png(&bytes)?;
        let Some(selection) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let path = selection.into_path().map_err(|_| "请选择本机目录")?;
        save_new(&path, &bytes).map(Some)
    })
    .await
    .map_err(|_| "导出中断，请核对所选路径")?
}

pub(crate) fn document_extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.starts_with(b"<!doctype html>") && bytes.len() <= 1024 * 1024 {
        let page = std::str::from_utf8(bytes).map_err(|_| "网页编码无效")?;
        let prefix = r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1">"#;
        let content = page.strip_prefix(prefix).ok_or("需要本机生成的离线网页")?;
        if content.ends_with("</main></body></html>")
            && !content.contains('\0')
            && content.split('<').skip(1).all(|s| {
                if s == "/html>" || s.starts_with("/a>") {
                    return true;
                }
                let Some((element, _)) = s.split_once('>') else {
                    return false;
                };
                if let Some(target) = element
                    .strip_prefix("a href=\"#page-")
                    .and_then(|v| v.strip_suffix('"'))
                {
                    return !target.is_empty() && target.bytes().all(|v| v.is_ascii_digit());
                }
                if element.split(' ').skip(1).any(|v| {
                    !["id=\"", "class=\"", "style=\"", "start=\""]
                        .iter()
                        .any(|attr| v.starts_with(attr))
                }) {
                    return false;
                }
                let tag = s
                    .trim_start_matches('/')
                    .split([' ', '>'])
                    .next()
                    .unwrap_or("");
                matches!(
                    tag,
                    "title"
                        | "head"
                        | "style"
                        | "body"
                        | "main"
                        | "section"
                        | "header"
                        | "b"
                        | "article"
                        | "div"
                        | "nav"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "p"
                        | "br"
                        | "hr"
                        | "strong"
                        | "em"
                        | "s"
                        | "code"
                        | "blockquote"
                        | "ol"
                        | "ul"
                        | "li"
                        | "table"
                        | "thead"
                        | "tbody"
                        | "th"
                        | "tr"
                        | "td"
                )
            })
        {
            return Ok("html");
        }
        return Err("仅支持无脚本的本机网页".into());
    }
    const VBA: &[u8] = b"vbaProject.bin";
    if bytes.len() > 24 * 1024 * 1024
        || !bytes.starts_with(b"PK\x03\x04")
        || bytes
            .windows(VBA.len())
            .any(|w| w.eq_ignore_ascii_case(VBA))
    {
        return Err("文件格式无效或过大".into());
    }
    // Chart workbooks are nested XLSX packages. Only the outer directory identifies the document.
    let archive =
        zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| "办公文件压缩包损坏")?;
    // A truncated outer package may still have a complete inner ZIP footer.
    if archive.offset() != 0 {
        return Err("办公文件压缩包不完整".into());
    }
    if !archive
        .file_names()
        .any(|name| name == "[Content_Types].xml")
    {
        return Err("办公文件缺少类型声明".into());
    }
    let formats = [
        ("word/document.xml", "docx"),
        ("ppt/presentation.xml", "pptx"),
        ("xl/workbook.xml", "xlsx"),
    ];
    let mut matches = formats
        .iter()
        .filter(|(name, _)| archive.file_names().any(|n| n == *name));
    match (matches.next(), matches.next()) {
        (Some((_, ext)), None) => Ok(*ext),
        _ => Err("无法识别办公文件类型".into()),
    }
}

#[cfg(not(test))]
#[tauri::command]
pub async fn export_office(
    window: tauri::Webview,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    if window.label() != "workbench" {
        return Err("无权导出".into());
    }
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("需要文件数据".into());
    };
    if data.len() > 24 * 1024 * 1024 {
        return Err("文件过大".into());
    }
    let bytes = data.clone();
    let dialog = window.dialog().file();
    tauri::async_runtime::spawn_blocking(move || {
        let ext = document_extension(&bytes)?;
        let Some(selection) = dialog
            .set_file_name(format!("output.{ext}"))
            .add_filter(if ext == "html" { "HTML" } else { "Office" }, &[ext])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = selection.into_path().map_err(|_| "请选择本机目录")?;
        save_as(&path, &bytes, ext).map(Some)
    })
    .await
    .map_err(|_| "导出中断，请核对所选路径")?
}

#[path = "mp4.rs"]
mod mp4;

fn media_extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() > 48 << 20 || bytes.len() < 44 {
        return Err("媒体文件大小无效".into());
    }
    if bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WAVE" {
        let length = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        if length(4) + 8 != bytes.len()
            || &bytes[12..16] != b"fmt "
            || length(16) < 16
            || bytes[20..22] != [1, 0]
            || !matches!(bytes[22..24], [1 | 2, 0])
            || !(8000..=96000).contains(&length(24))
            || bytes[34..36] != [16, 0]
        {
            return Err("需要 16 位 PCM WAV 音频".into());
        }
        let mut at = 12;
        while at + 8 <= bytes.len() {
            let size = length(at + 4);
            if size > bytes.len() - at - 8 {
                break;
            }
            if &bytes[at..at + 4] == b"data"
                && size > 0
                && size % (2 * bytes[22] as usize) == 0
                && at + 8 + size == bytes.len()
                && bytes[at + 8..].iter().any(|b| *b != 0)
            {
                return Ok("wav");
            }
            at += 8 + size + (size % 2);
        }
        return Err("音频无声或数据不完整".into());
    }
    let (w, h, t) = mp4::metadata(bytes).map_err(|_| "无法读取视频")?;
    if !(1..=4096).contains(&w) || !(1..=4096).contains(&h) || !matches!(t, Some(1..=600000)) {
        return Err("视频尺寸或时长无效".into());
    }
    Ok("mp4")
}

#[cfg(not(test))]
#[tauri::command]
pub async fn export_media(
    window: tauri::Webview,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    if window.label() != "workbench" {
        return Err("无权导出".into());
    }
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("需要媒体文件".into());
    };
    let ext = media_extension(data)?;
    let bytes = data.clone();
    let dialog = window
        .dialog()
        .file()
        .set_file_name(format!("output.{ext}"))
        .add_filter("Media", &[ext]);
    tauri::async_runtime::spawn_blocking(move || {
        let Some(selection) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let path = selection.into_path().map_err(|_| "请选择本机目录")?;
        save_as(&path, &bytes, ext).map(Some)
    })
    .await
    .map_err(|_| "导出中断")?
}

#[cfg(target_os = "macos")]
async fn synthesize(text: String, voice: String, rate: u16) -> Result<Vec<u8>, String> {
    if !matches!(
        voice.as_str(),
        "Tingting" | "Meijia" | "Samantha" | "Daniel"
    ) || !(100..=260).contains(&rate)
        || text.trim().is_empty()
        || text.chars().count() > 1200
        || text.contains("[[")
        || text.contains('\0')
    {
        return Err("请检查配音内容、声音与语速".into());
    }
    let dir = tempfile::tempdir().map_err(|_| "无法创建配音临时目录")?;
    let input = dir.path().join("speech.txt");
    let out = dir.path().join("speech.wav");
    std::fs::write(&input, text).map_err(|_| "配音文稿写入失败")?;
    let status = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        tokio::process::Command::new("/usr/bin/say")
            .kill_on_drop(true)
            .args(["-v", &voice, "-r", &rate.to_string(), "-f"])
            .arg(&input)
            .arg("-o")
            .arg(&out)
            .args(["--file-format=WAVE", "--data-format=LEI16@22050"])
            .stderr(std::process::Stdio::null())
            .status(),
    )
    .await
    .map_err(|_| "合成超时，请缩短文稿")?
    .map_err(|_| "系统语音服务不可用")?;
    if !status.success() {
        return Err("语音合成失败，请检查本机已安装的声音".into());
    }
    let bytes = std::fs::read(out).map_err(|_| "未生成语音文件")?;
    if media_extension(&bytes)? != "wav" {
        return Err("语音文件校验失败".into());
    }
    Ok(bytes)
}

#[cfg(not(test))]
#[tauri::command]
pub async fn narrate(
    window: tauri::Webview,
    text: String,
    voice: String,
    rate: u16,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "workbench" {
        return Err("无权合成".into());
    }
    #[cfg(target_os = "macos")]
    return synthesize(text, voice, rate)
        .await
        .map(tauri::ipc::Response::new);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (text, voice, rate);
        Err("本机配音目前需要 macOS".into())
    }
}
#[cfg(all(test, target_os = "macos"))]
#[tokio::test]
async fn speech_uses_local_input_and_validates_wave() {
    let mut data = synthesize(
        "核对制作结果，保留原始记录。".into(),
        "Tingting".into(),
        175,
    )
    .await
    .unwrap();
    assert_eq!(media_extension(&data).unwrap(), "wav");
    data.pop();
    assert!(media_extension(&data).is_err());
    assert!(synthesize("[[test]]".into(), "Samantha".into(), 175)
        .await
        .is_err());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_export_does_not_publish_a_partial_document() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("report.docx");
        let original = b"verified original";
        let failed = save_verified(&destination, original, "docx", |file, bytes| {
            file.write_all(&bytes[..5])?;
            Err(std::io::Error::other("simulated interrupted write"))
        });
        assert!(failed.is_err());
        assert!(
            !destination.exists(),
            "failed export exposed an unusable final file"
        );
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        assert_eq!(
            save_as(&destination, original, "docx").unwrap(),
            "report.docx"
        );
        assert_eq!(std::fs::read(&destination).unwrap(), original);
        assert!(save_as(&destination, b"replacement", "docx").is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), original);
    }

    #[test]
    fn mismatched_bytes_are_not_published_and_late_destination_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("report.docx");
        let wrong = save_verified(&destination, b"source", "docx", |file, _| {
            file.write_all(b"wrong!")
        });
        assert!(wrong.unwrap_err().contains("文件一致"));
        assert!(!destination.exists());
        let concurrent = save_verified(&destination, b"source", "docx", |file, bytes| {
            file.write_all(bytes)?;
            std::fs::write(&destination, b"external")
        });
        assert!(concurrent.unwrap_err().contains("文件已存在"));
        assert_eq!(std::fs::read(&destination).unwrap(), b"external");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn verifies_full_write_not_just_the_first_chunk_or_length() {
        let expected = vec![7; 131_113];
        assert!(verify_written(&mut std::io::Cursor::new(&expected), &expected).is_ok());
        let mut altered = expected.clone();
        altered[131_112] = 8;
        assert!(verify_written(&mut std::io::Cursor::new(&altered), &expected).is_err());
        assert!(verify_written(&mut std::io::Cursor::new(&altered[..131_010]), &expected).is_err());
        altered[131_112] = 7;
        altered.push(0);
        assert!(verify_written(&mut std::io::Cursor::new(&altered), &expected).is_err());
    }

    #[test]
    fn offline_pages_require_restricted_content() {
        let prefix = r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1">"#;
        let check = |body: &str| {
            document_extension(
                format!("{prefix}</head><body><main>{body}</main></body></html>").as_bytes(),
            )
        };
        assert_eq!(check("<section><p>标题</p></section>").unwrap(), "html");
        for invalid in [
            "<script></script>",
            "<iframe>",
            "<meta http-equiv=refresh>",
            "<a href='https://example.org'>",
            "<img src=file:///tmp/a>",
        ] {
            assert!(check(invalid).is_err());
        }
        assert!(document_extension(b"<!doctype html><html></html>").is_err());
    }

    fn package(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for &(name, data) in entries {
            archive
                .start_file(
                    name,
                    zip::write::SimpleFileOptions::default()
                        .compression_method(zip::CompressionMethod::Stored),
                )
                .unwrap();
            archive.write_all(data).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }

    #[test]
    fn chart_workbook_is_not_a_second_document_root() {
        let types = ("[Content_Types].xml", b"<Types/>".as_slice());
        let ppt = ("ppt/presentation.xml", b"<presentation/>".as_slice());
        let sheet = ("xl/workbook.xml", b"<workbook/>".as_slice());
        let workbook = package(&[types, sheet]);
        assert_eq!(document_extension(&workbook).unwrap(), "xlsx");
        let data = package(&[types, ppt, ("ppt/embeddings/Sheet.xlsx", &workbook)]);
        assert_eq!(document_extension(&data).unwrap(), "pptx");
        assert!(document_extension(&package(&[types, ppt, sheet])).is_err());
        assert!(document_extension(&package(&[types, ppt, ("ppt/vbaProject.bin", b"")])).is_err());
        assert!(document_extension(&package(&[ppt])).is_err());
        assert!(document_extension(&data[..data.len() - 22]).is_err());
    }

    #[test]
    fn office_export_checks_type_and_never_replaces() {
        let data = package(&[("[Content_Types].xml", b""), ("word/document.xml", b"")]);
        let ext = document_extension(&data).unwrap();
        assert_eq!(ext, "docx");
        assert!(document_extension(b"bad").is_err());
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("new.docx");
        assert!(save_as(&file, &data, "xlsx").is_err());
        save_as(&file, &data, ext).unwrap();
        assert!(save_as(&file, b"replace", ext).is_err());
        assert_eq!(std::fs::read(file).unwrap(), data);
    }
    #[test]
    #[ignore = "requires the five files produced by the media studio"]
    fn media_files_round_trip() {
        let source = std::path::PathBuf::from(std::env::var_os("WORKBENCH_MEDIA_DIR").unwrap());
        let dest = tempfile::tempdir().unwrap();
        for name in [
            "image.png",
            "video.mp4",
            "speech.wav",
            "music.wav",
            "effect.wav",
        ] {
            let data = std::fs::read(source.join(name)).unwrap();
            let path = dest.path().join(name);
            if name.ends_with(".png") {
                validate_png(&data).unwrap();
                save_new(&path, &data).unwrap();
            } else {
                let ext = media_extension(&data).unwrap();
                assert!(media_extension(&data[..data.len() / 2]).is_err());
                save_as(&path, &data, ext).unwrap();
            }
            let ext = path.extension().unwrap().to_str().unwrap();
            assert!(save_as(&path, &data, ext).is_err());
            assert!(std::fs::read(path).unwrap() == data);
            println!("round trip {name}, {} bytes", data.len());
        }
    }

    #[test]
    fn valid_png_round_trips_and_corruption_is_rejected() {
        let mut bytes = vec![];
        {
            let mut writer = png::Encoder::new(&mut bytes, 2, 2).write_header().unwrap();
            writer.write_image_data(&[0, 0, 0, 0]).unwrap();
            writer.finish().unwrap();
        }
        validate_png(&bytes).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.png");
        save_new(&file, &bytes).unwrap();
        assert_eq!(std::fs::read(file).unwrap(), bytes);
        let i = bytes.windows(4).position(|w| w == b"IDAT").unwrap();
        bytes[i + 4] ^= 1;
        assert!(validate_png(&bytes).is_err());
        bytes[16..20].copy_from_slice(&4097u32.to_be_bytes());
        assert!(validate_png(&bytes).unwrap_err().contains("尺寸"));
    }
    #[test]
    fn invalid_data_is_rejected() {
        for data in [&[][..], &[0; 120][..]] {
            assert!(validate_png(data).is_err());
        }
    }
    #[test]
    fn existing_files_and_wrong_extensions_are_preserved() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("export.png");
        assert!(save_new(&root.path().join("export.txt"), b"no").is_err());
        save_new(&path, b"first").unwrap();
        assert!(save_new(&path, b"second").is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"first");
    }
}
