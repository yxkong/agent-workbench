//! A desktop task window holds an in-memory, single-task view grant. The view
//! never becomes a task owner or receives a worker lease.
use super::{
    allowed_window, error, invalid, local_app_path, missing, unavailable, valid_id, LocalOrigin,
    LocalSubject, Query, SOURCE, WB66,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{
    ipc::Invoke, AppHandle, Manager, Webview, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry,
};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct TaskView {
    source_id: String,
    thread_id: String,
    task_id: String,
}

impl TaskView {
    fn valid(&self) -> bool {
        self.source_id == SOURCE && valid_id(&self.thread_id) && valid_id(&self.task_id)
    }

    fn request(&self) -> Value {
        json!({
            "version": 1, "operation": "get",
            "input": {"sourceId": self.source_id, "threadId": self.thread_id, "taskId": self.task_id}
        })
    }

    fn permits(&self, query: &Query) -> bool {
        matches!(
            query.operation.as_str(),
            "get" | "events" | "cancel" | "controlStatus"
        ) && query.input["sourceId"].as_str() == Some(self.source_id.as_str())
            && query.input["threadId"].as_str() == Some(self.thread_id.as_str())
            && query.input["taskId"].as_str() == Some(self.task_id.as_str())
    }
}

pub(super) type Grants = HashMap<String, TaskView>;
const LABEL_PREFIX: &str = "task-control-";
const MAX_VIEWS: usize = 8;

pub fn is_control_window(label: &str) -> bool {
    label.starts_with(LABEL_PREFIX)
}

/// Both products route this window before any general Workbench or Pulse API.
pub fn dispatch(invoke: Invoke<Wry>, handle: &impl Fn(Invoke<Wry>) -> bool) -> bool {
    if matches!(
        invoke.message.command(),
        "task_request" | "task_control_snapshot"
    ) {
        handle(invoke)
    } else {
        invoke.resolver.resolve(denial());
        true
    }
}

fn denial() -> Value {
    error("denied", "此窗口仅可访问已打开的原任务")
}

fn grant(window: &Webview, host: &WB66) -> Option<TaskView> {
    if !is_control_window(window.label()) || local_app_path(window).is_none() {
        return None;
    }
    host.views.lock().ok()?.get(window.label()).cloned()
}

/// Only the trusted primary workbench may grant an independent task view.
#[tauri::command]
pub async fn task_control_open(window: Webview, app: AppHandle, task: Value) -> Value {
    if !allowed_window(&window) {
        return denial();
    }
    let Ok(task) = serde_json::from_value::<TaskView>(task) else {
        return invalid();
    };
    if !task.valid() {
        return invalid();
    }
    let Some(host) = app.try_state::<Arc<WB66>>().map(|entry| Arc::clone(&entry)) else {
        return unavailable();
    };
    let result = host.call(
        LocalSubject::current(),
        LocalOrigin::Desktop,
        task.request(),
    );
    if result["ok"] != true {
        return result;
    }
    let label = format!("{LABEL_PREFIX}{}", uuid::Uuid::new_v4());
    let entry = match local_app_path(&window).as_deref() {
        Some("/workbench.html") => "workbench.html",
        Some(_) => "index.html",
        None => return denial(),
    };
    {
        let Ok(mut views) = host.views.lock() else {
            return unavailable();
        };
        if views.len() >= MAX_VIEWS {
            return error("unavailable", "任务窗口已达上限，请先关闭不再使用的窗口");
        }
        views.insert(label.clone(), task);
    }
    let Ok(view) = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(entry.into()))
        .title("任务详情")
        .inner_size(620., 480.)
        .min_inner_size(400., 300.)
        .disable_drag_drop_handler()
        .build()
    else {
        if let Ok(mut views) = host.views.lock() {
            views.remove(&label);
        }
        return unavailable();
    };
    view.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            if let Ok(mut views) = host.views.lock() {
                views.remove(&label);
            }
        }
    });
    json!({"ok":true,"value":null})
}

#[tauri::command]
pub fn task_control_snapshot(window: Webview, app: AppHandle) -> Value {
    let Some(host) = app.try_state::<Arc<WB66>>() else {
        return unavailable();
    };
    let Some(view) = grant(&window, &host) else {
        return missing();
    };
    host.call(
        LocalSubject::current(),
        LocalOrigin::Desktop,
        view.request(),
    )
}

/// Same TaskServiceV1 request and outcome, but a secondary window cannot
/// enumerate tasks, submit work, open another window, or issue worker commands.
pub(super) fn scoped_request(window: &Webview, host: &WB66, request: Value) -> Value {
    let Some(view) = grant(window, host) else {
        return denial();
    };
    let Ok(query) = serde_json::from_value::<Query>(request.clone()) else {
        return invalid();
    };
    if !view.permits(&query) {
        return denial();
    }
    host.call(LocalSubject::current(), LocalOrigin::Desktop, request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_window_can_only_observe_and_control_its_original_ref() {
        let view = TaskView {
            source_id: SOURCE.into(),
            thread_id: "thread".into(),
            task_id: "task".into(),
        };
        for operation in ["get", "events", "controlStatus", "cancel"] {
            let mut query: Query = serde_json::from_value(view.request()).unwrap();
            query.operation = operation.into();
            assert!(view.permits(&query));
            query.input["threadId"] = json!("other");
            assert!(!view.permits(&query));
            query.input = json!({"sourceId":SOURCE,"clientRequestId":"lookup"});
            assert!(!view.permits(&query));
        }
        for operation in ["submit", "list", "artifact", "resume", "steer"] {
            let mut query: Query = serde_json::from_value(view.request()).unwrap();
            query.operation = operation.into();
            assert!(!view.permits(&query));
        }
    }
}
