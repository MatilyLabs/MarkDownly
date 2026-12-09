#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod images;
mod markdown;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .manage(images::PreviewImages::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .register_asynchronous_uri_scheme_protocol("md-image", |context, request, responder| {
            let handle = context.app_handle().clone();
            let id = request.uri().path().trim_start_matches('/').to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(handle.state::<images::PreviewImages>().response(&id));
            });
        })
        .invoke_handler(tauri::generate_handler![
            files::open_document,
            files::save_document,
            markdown::render_document,
            images::attach_image_file,
            images::attach_image_paste,
        ])
        .run(tauri::generate_context!())
        .expect("MarkDownly failed to start");
}
