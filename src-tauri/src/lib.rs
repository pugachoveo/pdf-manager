mod ops;
mod render;
mod signatures;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

static STARTED: OnceLock<Instant> = OnceLock::new();

/// A PDF waiting for the window to be ready: the one the app was launched with
/// (Windows passes it as a command-line argument; macOS sends an "Opened" event).
#[derive(Default)]
struct LaunchFile {
    pending: Option<String>,
    frontend_ready: bool,
}

type LaunchState = Mutex<LaunchFile>;

/// Documents opened in the native (MuPDF) renderer, by id.
#[derive(Default)]
struct NativeDocs {
    docs: Mutex<HashMap<u32, Arc<render::DocHandle>>>,
    next_id: AtomicU32,
}

#[derive(serde::Serialize)]
struct NativeDocInfo {
    id: u32,
    pages: i32,
}

#[tauri::command]
async fn native_open(
    path: String,
    password: Option<String>,
    state: tauri::State<'_, NativeDocs>,
) -> Result<NativeDocInfo, String> {
    let handle = tauri::async_runtime::spawn_blocking(move || render::DocHandle::open(path, password))
        .await
        .map_err(|e| e.to_string())??;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let pages = handle.page_count;
    state.docs.lock().unwrap().insert(id, Arc::new(handle));
    Ok(NativeDocInfo { id, pages })
}

#[tauri::command]
fn native_close(id: u32, state: tauri::State<'_, NativeDocs>) {
    state.docs.lock().unwrap().remove(&id);
}

/// Renders a page (or a zoomed-in tile of it) and returns raw RGBA pixels.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn native_render(
    id: u32,
    page: i32,
    scale_x: f32,
    scale_y: f32,
    rotation: f32,
    offset_x: f32,
    offset_y: f32,
    width: i32,
    height: i32,
    state: tauri::State<'_, NativeDocs>,
) -> Result<tauri::ipc::Response, String> {
    let handle = state
        .docs
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or("document closed")?;
    tauri::async_runtime::spawn_blocking(move || {
        handle.render(page, scale_x, scale_y, rotation, offset_x, offset_y, width, height)
    })
    .await
    .map_err(|e| e.to_string())?
    .map(tauri::ipc::Response::new)
}

/// Reads the whole file and hands the raw bytes to the page without JSON encoding.
#[tauri::command]
async fn read_pdf(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::read(&path))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn file_size(path: String) -> Result<u64, String> {
    std::fs::metadata(&path).map(|m| m.len()).map_err(|e| e.to_string())
}

/// Bytes `[begin, end)` of a file: lets pdf.js read big PDFs piece by piece.
#[tauri::command]
async fn read_range(path: String, begin: u64, end: u64) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = std::fs::File::open(&path)?;
        f.seek(SeekFrom::Start(begin))?;
        let mut buf = Vec::with_capacity(end.saturating_sub(begin) as usize);
        f.take(end.saturating_sub(begin)).read_to_end(&mut buf)?;
        Ok(buf)
    })
    .await
    .map_err(|e| e.to_string())?
    .map(tauri::ipc::Response::new)
    .map_err(|e| e.to_string())
}

/// Timing trace for performance work: set PDF_MANAGER_TRACE=<file> to collect it.
#[tauri::command]
fn trace(msg: String) {
    if let Some(path) = std::env::var_os("PDF_MANAGER_TRACE") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let since_launch = STARTED.get().map(|t| t.elapsed().as_millis()).unwrap_or(0);
            let _ = writeln!(f, "[{since_launch:>5} ms since launch] {msg}");
        }
    }
}

#[tauri::command]
fn take_initial_file(state: tauri::State<LaunchState>) -> Option<String> {
    let mut s = state.lock().unwrap();
    s.frontend_ready = true;
    s.pending.take()
}

fn file_from_args() -> Option<String> {
    std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    STARTED.get_or_init(Instant::now);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(NativeDocs::default())
        .manage(ops::Jobs::default())
        .manage(signatures::Library::default())
        .manage::<LaunchState>(Mutex::new(LaunchFile {
            pending: file_from_args(),
            frontend_ready: false,
        }))
        .invoke_handler(tauri::generate_handler![
            read_pdf,
            read_range,
            file_size,
            take_initial_file,
            trace,
            native_open,
            native_close,
            native_render,
            ops::op_merge,
            ops::op_split,
            ops::op_compress,
            ops::op_rasterize,
            ops::op_cancel,
            ops::page_sizes,
            signatures::sig_list,
            signatures::sig_image,
            signatures::sig_preview,
            signatures::sig_import,
            signatures::sig_update,
            signatures::sig_delete,
            signatures::op_place
        ])
        .build(tauri::generate_context!())
        .expect("error while building PDF Manager");

    app.run(|_app, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            use tauri::{Emitter, Manager};
            let Some(path) = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .map(|p| p.to_string_lossy().into_owned())
                .next()
            else {
                return;
            };
            let state = _app.state::<LaunchState>();
            let mut s = state.lock().unwrap();
            if s.frontend_ready {
                let _ = _app.emit("open-file", path);
                if let Some(w) = _app.get_webview_window("main") {
                    let _ = w.set_focus();
                }
            } else {
                s.pending = Some(path);
            }
        }
    });
}
