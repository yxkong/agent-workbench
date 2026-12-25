use super::{Patch, Workspaces, EXPIRED};
use serde::Serialize;
use std::{path::Path, time::Duration};
use tauri::{Manager, Webview, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Clone, Serialize)]
pub struct View {
    title: &'static str,
    pub(super) root: String,
    detail: String,
    risk: &'static str,
    action: &'static str,
    patches: Vec<Patch>,
}
impl View {
    pub(super) fn new(
        root: &Path,
        title: &'static str,
        detail: impl Into<String>,
        risk: &'static str,
        action: &'static str,
    ) -> Self {
        Self {
            title,
            root: root.display().to_string(),
            detail: detail.into(),
            risk,
            action,
            patches: vec![],
        }
    }
    pub(super) fn batch(root: &Path, patches: &[Patch], undo: bool) -> Self {
        let mut view = Self::new(
            root,
            if undo {
                "撤销整批修改"
            } else {
                "应用整批修改"
            },
            format!(
                "{} 个文件 · 本次一起{}",
                patches.len(),
                if undo { "撤销" } else { "写入" }
            ),
            "请核对下方差异。文件有变化时会停止。",
            if undo { "撤销全部" } else { "应用全部" },
        );
        view.patches = patches.to_owned();
        view
    }
}
pub(super) struct Pending {
    label: String,
    pub(super) view: View,
    send: oneshot::Sender<bool>,
}
impl Workspaces {
    fn begin(&self, label: String, view: View) -> Result<oneshot::Receiver<bool>, String> {
        let mut access = self.0.lock().map_err(|_| EXPIRED)?;
        if access.pending.is_some() {
            return Err("请先处理当前审批".into());
        }
        let (send, receive) = oneshot::channel();
        access.pending = Some(Pending { label, view, send });
        Ok(receive)
    }
    fn decide(&self, label: &str, approved: bool) -> Result<(), String> {
        let mut access = self.0.lock().map_err(|_| EXPIRED)?;
        let pending = access
            .pending
            .take_if(|p| p.label == label)
            .ok_or(EXPIRED)?;
        pending.send.send(approved).map_err(|_| EXPIRED.into())
    }
}
// The parent shows its regular modal backdrop and can only cancel that request.
#[tauri::command]
pub fn approval_host(
    window: Webview,
    state: tauri::State<'_, Workspaces>,
    shade: tauri::ipc::Channel<Option<String>>,
) -> Result<(), String> {
    super::guard(&window)?;
    let mut access = state.0.lock().map_err(|_| EXPIRED)?;
    access.pending = None;
    access.shade = Some(shade);
    Ok(())
}

#[tauri::command]
pub fn approval_cancel(
    window: Webview,
    state: tauri::State<'_, Workspaces>,
    id: String,
) -> Result<(), String> {
    super::guard(&window)?;
    state.decide(&id, false)
}

#[tauri::command]
pub fn approval_view(window: Webview, state: tauri::State<'_, Workspaces>) -> Result<View, String> {
    let access = state.0.lock().map_err(|_| EXPIRED)?;
    let view = access
        .pending
        .as_ref()
        .filter(|p| p.label == window.label())
        .map(|p| p.view.clone())
        .ok_or(EXPIRED)?;
    drop(access);
    window.window().show().map_err(|_| EXPIRED)?;
    window.set_focus().map_err(|_| EXPIRED)?;
    Ok(view)
}
#[tauri::command]
pub fn approval_decide(
    window: Webview,
    state: tauri::State<'_, Workspaces>,
    approved: bool,
) -> Result<(), String> {
    state.decide(window.label(), approved)
}

// Only a fresh host-created window can answer. Neither a label supplied by JS nor the
// originating workbench can stand in for the IPC sender. Never hold the lock across await.
pub(super) async fn approve(
    window: &Webview,
    state: &Workspaces,
    view: View,
) -> Result<(), String> {
    let entry = if window
        .url()
        .map_err(|_| EXPIRED)?
        .path()
        .ends_with("/workbench.html")
    {
        "workbench.html"
    } else {
        "index.html"
    };
    display(window, state, view, entry).await
}

// Product integrations supply their own policy and summary. No generic IPC entry point.
pub async fn confirm_action(
    parent: &Webview,
    entry: &'static str,
    title: &'static str,
    detail: String,
    risk: &'static str,
    action: &'static str,
) -> Result<(), String> {
    let state = parent.state::<Workspaces>();
    let view = View {
        title,
        root: String::new(),
        detail,
        risk,
        action,
        patches: Vec::new(),
    };
    display(parent, &state, view, entry).await
}
async fn display(
    window: &Webview,
    state: &Workspaces,
    view: View,
    entry: &str,
) -> Result<(), String> {
    let label = format!("approval-{}", Uuid::new_v4());
    let title = view.title;
    let height = if view.patches.is_empty() && !view.root.is_empty() {
        304.
    } else {
        442.
    };
    let builder =
        WebviewWindowBuilder::new(window.app_handle(), &label, WebviewUrl::App(entry.into()))
            .title(title)
            .visible(false)
            .inner_size(536., height)
            .disable_drag_drop_handler()
            .resizable(false)
            .decorations(false)
            .skip_taskbar(true)
            .center();
    let builder = if let Some(parent) = window.app_handle().get_webview_window(window.label()) {
        builder.parent(&parent).map_err(|_| EXPIRED)?
    } else {
        #[cfg(target_os = "macos")]
        let builder = builder.parent_raw(window.window().ns_window().map_err(|_| EXPIRED)?);
        #[cfg(not(target_os = "macos"))]
        let builder = builder.always_on_top(true);
        builder
    };
    let rx = state.begin(label.clone(), view)?;
    let shade = if window.label() == "workbench" {
        state.0.lock().map_err(|_| EXPIRED)?.shade.clone()
    } else {
        None
    };
    if let Some(channel) = &shade {
        let _ = channel.send(Some(label.clone()));
    }
    let child = builder.build().map_err(|_| {
        if let Some(channel) = &shade {
            let _ = channel.send(None);
        }
        let _ = state.decide(&label, false);
        "无法打开审批窗口，未执行操作"
    })?;
    let disable_parent = shade.is_none()
        && window.window().is_enabled().unwrap_or(false)
        && window.window().set_enabled(false).is_ok();
    let id = label.clone();
    let app = window.app_handle().clone();
    child.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = app.state::<Workspaces>().decide(&id, false);
        }
    });
    if let (Ok(pos), Ok(outer), Ok(inner)) = (
        window.window().outer_position(),
        window.window().outer_size(),
        child.outer_size(),
    ) {
        let _ = child.set_position(tauri::PhysicalPosition::new(
            pos.x + outer.width.saturating_sub(inner.width) as i32 / 2,
            pos.y + outer.height.saturating_sub(inner.height) as i32 / 2,
        ));
    }
    let result = tokio::time::timeout(Duration::from_secs(120), rx).await;
    let _ = state.decide(&label, false);
    let _ = child.destroy();
    if let Some(channel) = shade {
        let _ = channel.send(None);
    }
    if disable_parent {
        let _ = window.window().set_enabled(true);
    }
    let _ = window.set_focus();
    match result {
        Ok(Ok(true)) => Ok(()),
        Err(_) => Err("审批已超时，未执行操作".into()),
        _ => Err("已取消，未执行操作".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn isolated_once_and_cancel_on_clear() {
        let state = Workspaces::default();
        let new = || {
            View::new(
                Path::new("demo"),
                "测试",
                "node --test",
                "仅可信项目",
                "运行一次",
            )
        };
        let rx = state.begin("approval-first".into(), new()).unwrap();
        assert!(state.begin("second".into(), new()).is_err());
        assert!(state.decide("workbench", true).is_err());
        assert!(state.decide("approval-other", true).is_err());
        state.decide("approval-first", true).unwrap();
        assert!(rx.await.unwrap());
        let rx = state.begin("approval-second".into(), new()).unwrap();
        assert!(state.decide("approval-first", true).is_err());
        state.clear();
        assert!(rx.await.is_err());
    }
}
