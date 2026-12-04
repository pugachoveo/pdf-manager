//! File operations (merge, split, compress, rasterize) as Tauri commands.
//!
//! The work itself is done by native/ops.c on a background thread. Progress goes to
//! the window as `op-progress` events; `op_cancel` stops a running job. Results are
//! written to a temporary file next to the target and renamed only on success, so a
//! failed or cancelled job never leaves a half-written PDF behind.

use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

type ProgressFn = extern "C" fn(*mut c_void, c_int, c_int) -> c_int;

extern "C" {
    fn pm_merge(
        inputs: *const *const c_char,
        count: c_int,
        output: *const c_char,
        progress: ProgressFn,
        opaque: *mut c_void,
        err: *mut c_char,
        errlen: usize,
    ) -> c_int;
    fn pm_split(
        input: *const c_char,
        password: *const c_char,
        starts: *const c_int,
        ends: *const c_int,
        outputs: *const *const c_char,
        part_count: c_int,
        progress: ProgressFn,
        opaque: *mut c_void,
        err: *mut c_char,
        errlen: usize,
    ) -> c_int;
    fn pm_compress(
        input: *const c_char,
        output: *const c_char,
        password: *const c_char,
        image_dpi: c_int,
        jpeg_quality: c_int,
        progress: ProgressFn,
        opaque: *mut c_void,
        err: *mut c_char,
        errlen: usize,
    ) -> c_int;
    fn pm_place(
        input: *const c_char,
        output: *const c_char,
        password: *const c_char,
        items: *const CPlacement,
        count: c_int,
        as_annot: c_int,
        progress: ProgressFn,
        opaque: *mut c_void,
        err: *mut c_char,
        errlen: usize,
    ) -> c_int;
    fn pm_rasterize(
        input: *const c_char,
        output: *const c_char,
        password: *const c_char,
        dpi: c_int,
        cmyk: c_int,
        jpeg_quality: c_int,
        progress: ProgressFn,
        opaque: *mut c_void,
        err: *mut c_char,
        errlen: usize,
    ) -> c_int;
}

/// Must match `pm_placement` in native/sign.c field for field.
#[repr(C)]
struct CPlacement {
    page: c_int,
    image_path: *const c_char,
    text: *const c_char,
    font_path: *const c_char,
    font_size: f32,
    box_w: f32,
    box_h: f32,
    pad: f32,
    r: f32,
    g: f32,
    bl: f32,
    a: f32,
    b: f32,
    c: f32,
    d: f32,
    e: f32,
    f: f32,
}

/// Text put on a page: lines separated by '\n', laid out in a `w` x `h` point box.
#[derive(Clone, serde::Deserialize)]
pub struct TextSpec {
    pub text: String,
    pub size: f32,
    pub w: f32,
    pub h: f32,
    pub pad: f32,
    pub color: [f32; 3],
}

/// What goes into one spot: a library image or text.
pub enum PlaceContent {
    Image(String),
    Text(TextSpec),
}

/// A stamp or text to put on a page (see signatures.rs).
pub struct PlaceItem {
    pub page: i32,
    pub content: PlaceContent,
    pub matrix: [f32; 6],
}

/// Arial from the system, the same font the window uses to show placed text.
fn text_font_path() -> Result<String, String> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Some(win) = std::env::var_os("WINDIR") {
        candidates.push(std::path::Path::new(&win).join("Fonts").join("arial.ttf"));
    }
    for p in [
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/Library/Fonts/Arial.ttf",
        "/usr/share/fonts/truetype/msttcorefonts/Arial.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ] {
        candidates.push(p.into());
    }
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .ok_or_else(|| "не найден шрифт Arial для текста".to_string())
}

const PM_OK: c_int = 0;
const PM_CANCELLED: c_int = 2;
/// Error text the window recognises as "the user pressed Cancel".
pub const CANCELLED: &str = "cancelled";

#[derive(Default)]
pub struct Jobs(Mutex<HashMap<u32, Arc<AtomicBool>>>);

#[derive(Serialize, Clone)]
struct Progress {
    job: u32,
    done: i32,
    total: i32,
}

#[derive(Serialize)]
pub struct OpResult {
    outputs: Vec<String>,
    bytes_in: u64,
    bytes_out: u64,
}

struct ProgressCtx {
    app: AppHandle,
    job: u32,
    cancel: Arc<AtomicBool>,
}

extern "C" fn on_progress(opaque: *mut c_void, done: c_int, total: c_int) -> c_int {
    // SAFETY: `opaque` is the &ProgressCtx passed by `run_job`, alive for the whole call.
    let ctx = unsafe { &*(opaque as *const ProgressCtx) };
    let _ = ctx.app.emit(
        "op-progress",
        Progress {
            job: ctx.job,
            done,
            total,
        },
    );
    ctx.cancel.load(Ordering::Relaxed) as c_int
}

fn cstr(s: &str) -> Result<CString, String> {
    CString::new(s).map_err(|_| format!("invalid path: {s}"))
}

fn opt_cstr(s: &Option<String>) -> Result<Option<CString>, String> {
    s.as_deref().map(cstr).transpose()
}

fn ptr_or_null(s: &Option<CString>) -> *const c_char {
    s.as_ref().map_or(std::ptr::null(), |c| c.as_ptr())
}

/// `<target>.pdfmanager-tmp` in the same folder, so the final rename is atomic.
fn temp_path(target: &Path) -> PathBuf {
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(".pdfmanager-tmp");
    target.with_file_name(name)
}

fn same_file(a: &str, b: &str) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn file_len(p: impl AsRef<Path>) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

/// Runs `work` on a blocking thread with a progress context, then moves every
/// temporary output to its final name (or deletes them all on failure).
async fn run_job<F>(
    app: AppHandle,
    jobs: &Jobs,
    job: u32,
    inputs: Vec<String>,
    outputs: Vec<String>,
    work: F,
) -> Result<OpResult, String>
where
    F: FnOnce(&[CString], *mut c_void, &mut [c_char]) -> c_int + Send + 'static,
{
    for out in &outputs {
        if inputs.iter().any(|i| same_file(i, out)) {
            return Err("нельзя сохранять поверх исходного файла — выбери другое имя".into());
        }
    }
    let cancel = Arc::new(AtomicBool::new(false));
    jobs.0.lock().unwrap().insert(job, cancel.clone());

    let temps: Vec<PathBuf> = outputs.iter().map(|o| temp_path(Path::new(o))).collect();
    let temp_c: Vec<CString> = temps
        .iter()
        .map(|t| cstr(&t.to_string_lossy()))
        .collect::<Result<_, _>>()?;

    let ctx = ProgressCtx { app, job, cancel };
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let mut err = vec![0 as c_char; 1024];
        let code = work(&temp_c, &ctx as *const ProgressCtx as *mut c_void, &mut err);
        // SAFETY: the C side always NUL-terminates `err` (snprintf), and it starts zeroed.
        let msg = unsafe { CStr::from_ptr(err.as_ptr()) }.to_string_lossy().into_owned();
        (code, msg)
    })
    .await;
    jobs.0.lock().unwrap().remove(&job);

    let (code, msg) = outcome.map_err(|e| e.to_string())?;
    if code != PM_OK {
        for t in &temps {
            let _ = std::fs::remove_file(t);
        }
        return Err(if code == PM_CANCELLED {
            CANCELLED.into()
        } else {
            msg
        });
    }
    for (t, o) in temps.iter().zip(&outputs) {
        std::fs::rename(t, o).map_err(|e| format!("не удалось сохранить {o}: {e}"))?;
    }
    Ok(OpResult {
        bytes_in: inputs.iter().map(file_len).sum(),
        bytes_out: outputs.iter().map(file_len).sum(),
        outputs,
    })
}

#[tauri::command]
pub fn op_cancel(job: u32, jobs: State<'_, Jobs>) {
    if let Some(flag) = jobs.0.lock().unwrap().get(&job) {
        flag.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub async fn op_merge(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    job: u32,
    inputs: Vec<String>,
    output: String,
) -> Result<OpResult, String> {
    if inputs.len() < 2 {
        return Err("нужно минимум два файла".into());
    }
    let inputs_c: Vec<CString> = inputs.iter().map(|s| cstr(s)).collect::<Result<_, _>>()?;
    run_job(app, &jobs, job, inputs.clone(), vec![output], move |tmp, opaque, err| {
        let ptrs: Vec<*const c_char> = inputs_c.iter().map(|c| c.as_ptr()).collect();
        // SAFETY: all pointers outlive the call; `err` is writable for its length.
        unsafe {
            pm_merge(
                ptrs.as_ptr(),
                ptrs.len() as c_int,
                tmp[0].as_ptr(),
                on_progress,
                opaque,
                err.as_mut_ptr(),
                err.len(),
            )
        }
    })
    .await
}

/// `parts` are 1-based inclusive page ranges; one file per part, written into
/// `out_dir` as `<base>_<range>.pdf` (existing files are never overwritten).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn op_split(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    job: u32,
    input: String,
    password: Option<String>,
    parts: Vec<(i32, i32)>,
    out_dir: String,
    base_name: String,
) -> Result<OpResult, String> {
    if parts.is_empty() {
        return Err("не задано ни одной части".into());
    }
    let dir = PathBuf::from(&out_dir);
    let mut outputs = Vec::with_capacity(parts.len());
    for &(a, b) in &parts {
        let label = if a == b { format!("стр{a}") } else { format!("стр{a}-{b}") };
        let mut candidate = dir.join(format!("{base_name}_{label}.pdf"));
        let mut n = 2;
        while candidate.exists() || outputs.contains(&candidate.to_string_lossy().into_owned()) {
            candidate = dir.join(format!("{base_name}_{label} ({n}).pdf"));
            n += 1;
        }
        outputs.push(candidate.to_string_lossy().into_owned());
    }
    let starts: Vec<c_int> = parts.iter().map(|p| p.0 - 1).collect();
    let ends: Vec<c_int> = parts.iter().map(|p| p.1 - 1).collect();
    let input_c = cstr(&input)?;
    let pw = opt_cstr(&password)?;
    run_job(app, &jobs, job, vec![input], outputs, move |tmp, opaque, err| {
        let out_ptrs: Vec<*const c_char> = tmp.iter().map(|c| c.as_ptr()).collect();
        // SAFETY: all pointers outlive the call; arrays have `parts.len()` entries.
        unsafe {
            pm_split(
                input_c.as_ptr(),
                ptr_or_null(&pw),
                starts.as_ptr(),
                ends.as_ptr(),
                out_ptrs.as_ptr(),
                out_ptrs.len() as c_int,
                on_progress,
                opaque,
                err.as_mut_ptr(),
                err.len(),
            )
        }
    })
    .await
}

/// `image_dpi` 0 = lossless clean-up only; otherwise images above it are scaled
/// down and stored as JPEG of `jpeg_quality`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn op_compress(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    job: u32,
    input: String,
    output: String,
    password: Option<String>,
    image_dpi: i32,
    jpeg_quality: i32,
) -> Result<OpResult, String> {
    let input_c = cstr(&input)?;
    let pw = opt_cstr(&password)?;
    run_job(app, &jobs, job, vec![input], vec![output], move |tmp, opaque, err| {
        // SAFETY: all pointers outlive the call.
        unsafe {
            pm_compress(
                input_c.as_ptr(),
                tmp[0].as_ptr(),
                ptr_or_null(&pw),
                image_dpi,
                jpeg_quality,
                on_progress,
                opaque,
                err.as_mut_ptr(),
                err.len(),
            )
        }
    })
    .await
}

/// Flattens every page into one image (`jpeg_quality` 0 = lossless).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn op_rasterize(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    job: u32,
    input: String,
    output: String,
    password: Option<String>,
    dpi: i32,
    cmyk: bool,
    jpeg_quality: i32,
) -> Result<OpResult, String> {
    if !(36..=1200).contains(&dpi) {
        return Err("разрешение должно быть от 36 до 1200 dpi".into());
    }
    let input_c = cstr(&input)?;
    let pw = opt_cstr(&password)?;
    run_job(app, &jobs, job, vec![input], vec![output], move |tmp, opaque, err| {
        // SAFETY: all pointers outlive the call.
        unsafe {
            pm_rasterize(
                input_c.as_ptr(),
                tmp[0].as_ptr(),
                ptr_or_null(&pw),
                dpi,
                cmyk as c_int,
                jpeg_quality,
                on_progress,
                opaque,
                err.as_mut_ptr(),
                err.len(),
            )
        }
    })
    .await
}

/// Page sizes in points (after /Rotate) — lets the window estimate raster sizes.
#[tauri::command]
pub async fn page_sizes(path: String) -> Result<Vec<(f32, f32)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let doc = mupdf::Document::open(path.as_str()).map_err(|e| e.to_string())?;
        let n = doc.page_count().map_err(|e| e.to_string())?;
        (0..n)
            .map(|i| {
                let b = doc.load_page(i).and_then(|p| p.bounds()).map_err(|e| e.to_string())?;
                Ok((b.x1 - b.x0, b.y1 - b.y0))
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Puts library images and text onto pages and saves to `output` (called from signatures.rs).
#[allow(clippy::too_many_arguments)]
pub async fn place(
    app: AppHandle,
    jobs: &Jobs,
    job: u32,
    input: String,
    output: String,
    password: Option<String>,
    items: Vec<PlaceItem>,
    as_annot: bool,
) -> Result<OpResult, String> {
    let input_c = cstr(&input)?;
    let pw = opt_cstr(&password)?;
    let has_text = items.iter().any(|i| matches!(i.content, PlaceContent::Text(_)));
    let font = if has_text { Some(cstr(&text_font_path()?)?) } else { None };
    // (image path, text, spec) per item, owned here so the pointers stay valid.
    let mut owned: Vec<(i32, [f32; 6], Option<CString>, Option<(CString, TextSpec)>)> = Vec::with_capacity(items.len());
    for i in items {
        match i.content {
            PlaceContent::Image(path) => owned.push((i.page, i.matrix, Some(cstr(&path)?), None)),
            PlaceContent::Text(spec) => {
                if spec.w <= 0.0 || spec.h <= 0.0 || spec.size <= 0.0 {
                    return Err("пустой текст".into());
                }
                owned.push((i.page, i.matrix, None, Some((cstr(&spec.text)?, spec))))
            }
        }
    }
    run_job(app, jobs, job, vec![input], vec![output], move |tmp, opaque, err| {
        let null = std::ptr::null();
        let c_items: Vec<CPlacement> = owned
            .iter()
            .map(|(page, m, image, text)| {
                let spec = text.as_ref().map(|(_, s)| s);
                CPlacement {
                    page: *page,
                    image_path: image.as_ref().map_or(null, |p| p.as_ptr()),
                    text: text.as_ref().map_or(null, |(t, _)| t.as_ptr()),
                    font_path: font.as_ref().map_or(null, |f| f.as_ptr()),
                    font_size: spec.map_or(0.0, |s| s.size),
                    box_w: spec.map_or(0.0, |s| s.w),
                    box_h: spec.map_or(0.0, |s| s.h),
                    pad: spec.map_or(0.0, |s| s.pad),
                    r: spec.map_or(0.0, |s| s.color[0]),
                    g: spec.map_or(0.0, |s| s.color[1]),
                    bl: spec.map_or(0.0, |s| s.color[2]),
                    a: m[0],
                    b: m[1],
                    c: m[2],
                    d: m[3],
                    e: m[4],
                    f: m[5],
                }
            })
            .collect();
        // SAFETY: all pointers (paths, texts, font, items, temp output) outlive the call.
        unsafe {
            pm_place(
                input_c.as_ptr(),
                tmp[0].as_ptr(),
                ptr_or_null(&pw),
                c_items.as_ptr(),
                c_items.len() as c_int,
                as_annot as c_int,
                on_progress,
                opaque,
                err.as_mut_ptr(),
                err.len(),
            )
        }
    })
    .await
}
