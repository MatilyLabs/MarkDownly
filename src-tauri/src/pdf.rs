use tauri::WebviewWindow;

#[tauri::command]
pub(crate) async fn export_preview_pdf(
    webview: WebviewWindow,
    path: Option<std::path::PathBuf>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let path = path.ok_or("Choose a PDF destination.")?;
        print_to_pdf(webview, path).await
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        webview.print().map_err(|error| error.to_string())
    }
}

#[cfg(windows)]
async fn print_to_pdf(webview: WebviewWindow, path: std::path::PathBuf) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment6, ICoreWebView2_7},
        PrintToPdfCompletedHandler,
    };
    use windows_core::{Interface, PCWSTR};

    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case("pdf"))
    {
        return Err("Choose an absolute PDF destination.".into());
    }
    let directory = path
        .parent()
        .ok_or("The PDF destination has no parent folder.")?;
    let temporary = tempfile::Builder::new()
        .prefix(".markdownly-")
        .suffix(".pdf")
        .tempfile_in(directory)
        .map_err(|error| error.to_string())?
        .into_temp_path();
    let wide_path: Vec<u16> = temporary.as_os_str().encode_wide().chain([0]).collect();
    let (sender, mut result) = tauri::async_runtime::channel(1);
    webview
        .with_webview(move |platform| {
            let completion_sender = sender.clone();
            let start = || -> windows_core::Result<()> {
                // WebView2 interfaces are accessed on the webview thread.
                unsafe {
                    let core: ICoreWebView2_7 = platform.controller().CoreWebView2()?.cast()?;
                    let environment: ICoreWebView2Environment6 = platform.environment().cast()?;
                    let settings = environment.CreatePrintSettings()?;
                    settings.SetShouldPrintBackgrounds(true)?;
                    settings.SetShouldPrintHeaderAndFooter(false)?;
                    let handler =
                        PrintToPdfCompletedHandler::create(Box::new(move |error, success| {
                            let outcome = error.map_err(|error| error.to_string()).and_then(|()| {
                                success
                                    .then_some(())
                                    .ok_or_else(|| "WebView2 could not write the PDF.".into())
                            });
                            let _ = completion_sender.try_send(outcome);
                            Ok(())
                        }));
                    core.PrintToPdf(PCWSTR(wide_path.as_ptr()), &settings, &handler)
                }
            };
            if let Err(error) = start() {
                let _ = sender.try_send(Err(error.to_string()));
            }
        })
        .map_err(|error| error.to_string())?;
    result.recv().await.ok_or("PDF export was interrupted.")??;
    tauri::async_runtime::spawn_blocking(move || {
        temporary.persist(path).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}
