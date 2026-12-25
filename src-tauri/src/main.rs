#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(not(test))]
use workbench_host::{models, projects};
#[cfg(not(test))]
fn workbench_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        #[cfg(target_os = "macos")]
        workbench_host::task_host::task_request,
        #[cfg(target_os = "macos")]
        workbench_host::task_host::control_window::task_control_open,
        #[cfg(target_os = "macos")]
        workbench_host::task_host::control_window::task_control_snapshot,
        #[cfg(target_os = "macos")]
        workbench_host::task_host::task_worker,
        #[cfg(target_os = "macos")]
        workbench_host::task_host::task_preview,
        workbench_host::export::export_office,
        workbench_host::export::export_media,
        workbench_host::export::narrate,
        workbench_host::export::export_png,
        projects::project,
        models::executors::detect_executors,
        models::catalog::register_models,
        workbench_host::media_adapters::media_adapter_list,
        workbench_host::media_adapters::media_adapter_import,
        workbench_host::media_adapters::media_adapter_enable,
        workbench_host::media_adapters::media_adapter_remove,
        models::discovery::list_models,
        models::prices::model_prices,
        workbench_host::workspace::approval::approval_host,
        workbench_host::workspace::approval::approval_cancel,
        workbench_host::workspace::approval::approval_view,
        workbench_host::workspace::approval::approval_decide,
        workbench_host::models::vault::transfer::export_connections,
        workbench_host::models::vault::transfer::import_connections,
        workbench_host::models::vault::store_model_key,
        workbench_host::models::vault::remove_model_key,
        workbench_host::models::media_adapter_runtime::media_adapter_execute,
        workbench_host::models::media_adapter_runtime::media_output_read,
        workbench_host::workspace::project_index,
        workbench_host::workspace::project_read,
        workbench_host::workspace::project_search,
        workbench_host::workspace::history::project_history,
        workbench_host::workspace::project_release,
        workbench_host::workspace::project_revoke,
        workbench_host::workspace::project_auto,
        workbench_host::workspace::project_write,
        workbench_host::workspace::project_test,
        workbench_host::workspace::terminal::project_shell,
        models::catalog::test_model,
        models::catalog::model_text,
        models::catalog::speech::model_speech,
        models::tools::model_tool_result,
        models::stop_model
    ]
}

#[cfg(not(test))]
fn main() {
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    if let Some(code) = workbench_host::task_host::cli(context.config()) {
        std::process::exit(code);
    }
    tauri::Builder::default()
        .setup(|app| {
            #[cfg(target_os = "macos")]
            if let Err(error) = workbench_host::task_host::mount(app.handle()) {
                eprintln!("Workbench task host unavailable: {}", error.kind());
            }
            let _ = app;
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .manage(models::Pending::default())
        .manage(workbench_host::workspace::Workspaces::default())
        .manage(models::catalog::Catalog::default())
        .manage(models::prices::Sources::default())
        .on_window_event(|window, event| {
            use tauri::Manager;
            if window.label() == "workbench"
                && matches!(
                    event,
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                )
            {
                window.state::<models::Pending>().stop_all();
                window
                    .state::<workbench_host::workspace::Workspaces>()
                    .clear();
                window.state::<models::catalog::Catalog>().clear();
            }
        })
        .invoke_handler({
            let common = workbench_handler();
            move |request: tauri::ipc::Invoke<tauri::Wry>| {
                #[cfg(target_os = "macos")]
                if workbench_host::task_host::control_window::is_control_window(
                    request.message.webview_ref().label(),
                ) {
                    return workbench_host::task_host::control_window::dispatch(request, &common);
                }
                common(request)
            }
        })
        .run(context)
        .expect("desktop startup failed");
}
