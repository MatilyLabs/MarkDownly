#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod images;
mod markdown;
mod pdf;

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::menu::{MenuBuilder, SubmenuBuilder};
use tauri::{Emitter, Manager};

#[derive(Default)]
struct OpenRequests(Mutex<Vec<PathBuf>>);

fn command_line_files(
    arguments: impl IntoIterator<Item = impl Into<PathBuf>>,
    directory: &Path,
) -> Vec<PathBuf> {
    arguments
        .into_iter()
        .map(Into::into)
        .filter_map(|path: PathBuf| {
            if path.to_string_lossy().starts_with('-') || !files::is_markdown_path(&path) {
                return None;
            }
            let path = directory.join(path);
            path.is_file().then_some(path)
        })
        .collect()
}

fn queue_open(app: &tauri::AppHandle, files: Vec<PathBuf>) {
    if files.is_empty() {
        return;
    }
    app.state::<OpenRequests>().0.lock().unwrap().extend(files);
    let _ = app.emit_to("main", "open-markdown-files", ());
}

#[tauri::command]
fn take_open_requests(state: tauri::State<'_, OpenRequests>) -> Vec<PathBuf> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

#[tauri::command]
fn app_platform() -> (&'static str, &'static str) {
    (std::env::consts::OS, std::env::consts::ARCH)
}

#[tauri::command]
fn show_default_apps(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(
                "ms-settings:defaultapps?registeredAppUser=MarkDownly",
                None::<&str>,
            )
            .or_else(|_| {
                app.opener()
                    .open_url("ms-settings:defaultapps", None::<&str>)
            })
            .map_err(|error| error.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Ok(())
    }
}

fn setup_menu(app: &mut tauri::App) -> tauri::Result<()> {
    let application = SubmenuBuilder::new(app, "MarkDownly")
        .text("about", "About MarkDownly")
        .text("updates", "Check for Updates…")
        .text("defaults", "Default Markdown App")
        .separator()
        .text("quit", "Quit MarkDownly")
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .text("new", "New Tab")
        .text("open", "Open Markdown Files…")
        .separator()
        .text("save", "Save")
        .text("save-as", "Save As…")
        .text("export-pdf", "Export Preview as PDF…")
        .text("reload", "Reload from Disk")
        .separator()
        .text("close-tab", "Close Tab")
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .text("undo", "Undo")
        .text("redo", "Redo")
        .separator()
        .text("find", "Find and Replace…")
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .text("code", "Code")
        .text("split", "Split")
        .text("preview", "Preview")
        .separator()
        .text("outline", "Toggle Outline")
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .text("previous", "Previous Tab")
        .text("next", "Next Tab")
        .separator()
        .text("minimize", "Minimize")
        .build()?;
    app.set_menu(
        MenuBuilder::new(app)
            .items(&[&application, &file, &edit, &view, &window])
            .build()?,
    )?;
    Ok(())
}

fn main() {
    let initial_files = std::env::current_dir()
        .ok()
        .map(|dir| command_line_files(std::env::args_os().skip(1), &dir))
        .unwrap_or_default();
    let builder = tauri::Builder::default().manage(OpenRequests(Mutex::new(initial_files)));
    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        queue_open(
            app,
            command_line_files(args.into_iter().skip(1), Path::new(&cwd)),
        );
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));
    builder
        .setup(|app| {
            setup_menu(app)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "minimize" {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.minimize();
                }
            } else {
                let _ = app.emit_to("main", "menu-action", event.id().as_ref());
            }
        })
        .manage(images::PreviewImages::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .register_asynchronous_uri_scheme_protocol("md-image", |context, request, responder| {
            let handle = context.app_handle().clone();
            let id = request.uri().path().trim_start_matches('/').to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(handle.state::<images::PreviewImages>().response(&id));
            });
        })
        .invoke_handler(tauri::generate_handler![
            files::open_document,
            files::document_identity,
            files::resolve_markdown_link,
            files::inspect_destination,
            files::save_document,
            markdown::render_document,
            pdf::export_preview_pdf,
            images::attach_image_file,
            images::attach_image_paste,
            take_open_requests,
            app_platform,
            show_default_apps,
        ])
        .build(tauri::generate_context!())
        .expect("MarkDownly failed to start")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                queue_open(
                    _app,
                    urls.into_iter()
                        .filter_map(|url| url.to_file_path().ok())
                        .filter(|path| files::is_markdown_path(path))
                        .collect(),
                );
            }
        });
}
