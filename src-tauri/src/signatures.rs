//! Signature & stamp library, and placing them on PDF pages.
//!
//! The library lives only on this computer, in the app's data folder:
//! `<app data>/signatures/index.json` plus one transparent PNG per item. Scans and
//! photos are cleaned on import: the paper colour is estimated and turned into
//! transparency ("colour to alpha"), so the ink keeps its own colour and soft edges,
//! and the picture is cropped to the ink.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use image::{imageops::FilterType, DynamicImage, ImageFormat, Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::ops::{self, Jobs, OpResult};

#[derive(Serialize, Deserialize, Clone)]
pub struct SigItem {
    pub id: String,
    pub name: String,
    /// "signature" or "stamp"
    pub kind: String,
    /// Default width on the document, in millimetres.
    pub width_mm: f32,
    /// height / width of the image
    pub aspect: f32,
    pub file: String,
    pub created: u64,
}

/// Serialises index.json read-modify-write cycles.
#[derive(Default)]
pub struct Library(Mutex<()>);

fn lib_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("signatures");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn read_index(dir: &Path) -> Vec<SigItem> {
    std::fs::read(dir.join("index.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write_index(dir: &Path, items: &[SigItem]) -> Result<(), String> {
    let tmp = dir.join("index.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(items).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join("index.json")).map_err(|e| e.to_string())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------- image cleanup

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct CleanOptions {
    /// Turn the paper background into transparency.
    remove_bg: bool,
    /// 0..1: how aggressively faint greys (paper texture, shadows) are dropped.
    strength: f32,
    /// "keep", "blue" or "black": recolour the ink.
    tint: Tint,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Tint {
    Keep,
    Blue,
    Black,
}

const MAX_SIDE: u32 = 1600;

fn has_transparency(img: &RgbaImage) -> bool {
    let total = img.pixels().len().max(1);
    let clear = img.pixels().filter(|p| p[3] < 250).count();
    clear * 100 / total >= 1
}

/// Average colour of the brightest ~15% of pixels: the paper.
fn paper_colour(img: &RgbaImage) -> [f32; 3] {
    let mut lums: Vec<u16> = img
        .pixels()
        .map(|p| (p[0] as u16 * 3 + p[1] as u16 * 6 + p[2] as u16) / 10)
        .collect();
    lums.sort_unstable();
    let cut = lums[(lums.len() as f32 * 0.85) as usize];
    let (mut sum, mut n) = ([0f64; 3], 0f64);
    for p in img.pixels() {
        let l = (p[0] as u16 * 3 + p[1] as u16 * 6 + p[2] as u16) / 10;
        if l >= cut {
            for c in 0..3 {
                sum[c] += p[c] as f64;
            }
            n += 1.0;
        }
    }
    let n = n.max(1.0);
    [
        (sum[0] / n).max(1.0) as f32,
        (sum[1] / n).max(1.0) as f32,
        (sum[2] / n).max(1.0) as f32,
    ]
}

/// Paper colour for every spot of the sheet: scans are rarely evenly lit (shadows at
/// the edge, a phone photo's vignette), so the background is estimated per 32 px cell
/// from its brightest pixels and interpolated between cells. Cells covered mostly by
/// ink fall back to the sheet's overall paper colour.
struct PaperMap {
    cell: u32,
    gw: u32,
    gh: u32,
    colours: Vec<[f32; 3]>,
}

impl PaperMap {
    fn new(img: &RgbaImage) -> Self {
        let cell = 32;
        let (w, h) = img.dimensions();
        let gw = w.div_ceil(cell);
        let gh = h.div_ceil(cell);
        let global = paper_colour(img);
        let global_lum = global[0] * 0.3 + global[1] * 0.6 + global[2] * 0.1;
        let mut colours = Vec::with_capacity((gw * gh) as usize);
        let mut px: Vec<(f32, [f32; 3])> = Vec::with_capacity((cell * cell) as usize);
        for gy in 0..gh {
            for gx in 0..gw {
                px.clear();
                for y in gy * cell..((gy + 1) * cell).min(h) {
                    for x in gx * cell..((gx + 1) * cell).min(w) {
                        let p = img.get_pixel(x, y);
                        let c = [p[0] as f32, p[1] as f32, p[2] as f32];
                        px.push((c[0] * 0.3 + c[1] * 0.6 + c[2] * 0.1, c));
                    }
                }
                px.sort_by(|a, b| b.0.total_cmp(&a.0));
                let take = (px.len() * 3 / 10).max(1);
                let mut sum = [0f32; 3];
                for (_, c) in &px[..take] {
                    for i in 0..3 {
                        sum[i] += c[i];
                    }
                }
                let c = [sum[0] / take as f32, sum[1] / take as f32, sum[2] / take as f32];
                let lum = c[0] * 0.3 + c[1] * 0.6 + c[2] * 0.1;
                colours.push(if lum < global_lum * 0.8 { global } else { c });
            }
        }
        Self { cell, gw, gh, colours }
    }

    fn at(&self, x: u32, y: u32) -> [f32; 3] {
        let fx = ((x as f32 + 0.5) / self.cell as f32 - 0.5).clamp(0.0, (self.gw - 1) as f32);
        let fy = ((y as f32 + 0.5) / self.cell as f32 - 0.5).clamp(0.0, (self.gh - 1) as f32);
        let (x0, y0) = (fx.floor() as u32, fy.floor() as u32);
        let (x1, y1) = ((x0 + 1).min(self.gw - 1), (y0 + 1).min(self.gh - 1));
        let (tx, ty) = (fx - x0 as f32, fy - y0 as f32);
        let c = |gx: u32, gy: u32| self.colours[(gy * self.gw + gx) as usize];
        let (a, b, cc, d) = (c(x0, y0), c(x1, y0), c(x0, y1), c(x1, y1));
        let mut out = [0f32; 3];
        for i in 0..3 {
            let top = a[i] + (b[i] - a[i]) * tx;
            let bottom = cc[i] + (d[i] - cc[i]) * tx;
            out[i] = (top + (bottom - top) * ty).max(1.0);
        }
        out
    }
}

fn clean(src: DynamicImage, opts: CleanOptions) -> RgbaImage {
    let mut img = src.to_rgba8();
    if img.width().max(img.height()) > MAX_SIDE * 2 {
        // Work on a reasonable size first: scans are often 4000+ px.
        let s = (MAX_SIDE * 2) as f32 / img.width().max(img.height()) as f32;
        img = image::imageops::resize(
            &img,
            (img.width() as f32 * s).round().max(1.0) as u32,
            (img.height() as f32 * s).round().max(1.0) as u32,
            FilterType::Triangle,
        );
    }

    if opts.remove_bg && !has_transparency(&img) {
        let paper_map = PaperMap::new(&img);
        let floor = 0.04 + 0.16 * opts.strength.clamp(0.0, 1.0);
        let full = floor + 0.35;
        for (x, y, p) in img.enumerate_pixels_mut() {
            let paper = paper_map.at(x, y);
            // How much darker than paper, in the most-inked channel.
            let mut d = 0f32;
            for c in 0..3 {
                d = d.max((paper[c] - p[c] as f32) / paper[c]);
            }
            let alpha = ((d - floor) / (full - floor)).clamp(0.0, 1.0);
            if alpha <= 0.0 {
                *p = Rgba([0, 0, 0, 0]);
                continue;
            }
            // Ink colour that, laid over the paper with this alpha, gives the scan.
            let mut out = [0u8; 4];
            for c in 0..3 {
                let v = (p[c] as f32 - (1.0 - alpha) * paper[c]) / alpha;
                out[c] = v.clamp(0.0, 255.0) as u8;
            }
            out[3] = (alpha * 255.0).round() as u8;
            *p = Rgba(out);
        }
    }

    match opts.tint {
        Tint::Keep => {}
        Tint::Blue | Tint::Black => {
            let ink = if opts.tint == Tint::Blue { [27u8, 52, 168] } else { [20u8, 20, 24] };
            for p in img.pixels_mut() {
                p[0] = ink[0];
                p[1] = ink[1];
                p[2] = ink[2];
            }
        }
    }

    crop_to_ink(&img).unwrap_or(img)
}

/// Crops to the visible ink with a small margin.
fn crop_to_ink(img: &RgbaImage) -> Option<RgbaImage> {
    let (w, h) = img.dimensions();
    let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0, 0);
    for (x, y, p) in img.enumerate_pixels() {
        if p[3] > 12 {
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x);
            y1 = y1.max(y);
        }
    }
    if x1 < x0 || y1 < y0 {
        return None;
    }
    let pad = ((x1 - x0).max(y1 - y0) as f32 * 0.03) as u32 + 2;
    let x0 = x0.saturating_sub(pad);
    let y0 = y0.saturating_sub(pad);
    let x1 = (x1 + pad).min(w - 1);
    let y1 = (y1 + pad).min(h - 1);
    let mut out = image::imageops::crop_imm(img, x0, y0, x1 - x0 + 1, y1 - y0 + 1).to_image();
    if out.width().max(out.height()) > MAX_SIDE {
        let s = MAX_SIDE as f32 / out.width().max(out.height()) as f32;
        out = image::imageops::resize(
            &out,
            (out.width() as f32 * s).round().max(1.0) as u32,
            (out.height() as f32 * s).round().max(1.0) as u32,
            FilterType::Lanczos3,
        );
    }
    Some(out)
}

fn png_bytes(img: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

fn load(path: &str) -> Result<DynamicImage, String> {
    image::ImageReader::open(path)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .decode()
        .map_err(|e| format!("не удалось прочитать картинку: {e}"))
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub async fn sig_list(app: AppHandle) -> Result<Vec<SigItem>, String> {
    let dir = lib_dir(&app)?;
    Ok(read_index(&dir))
}

#[tauri::command]
pub async fn sig_image(app: AppHandle, id: String) -> Result<tauri::ipc::Response, String> {
    let dir = lib_dir(&app)?;
    let item = read_index(&dir)
        .into_iter()
        .find(|i| i.id == id)
        .ok_or("нет такой подписи")?;
    std::fs::read(dir.join(item.file))
        .map(tauri::ipc::Response::new)
        .map_err(|e| e.to_string())
}

/// Cleaned picture for the import dialog's preview (not saved anywhere).
#[tauri::command]
pub async fn sig_preview(path: String, options: CleanOptions) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let img = clean(load(&path)?, options);
        png_bytes(&img).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sig_import(
    app: AppHandle,
    lib: State<'_, Library>,
    path: String,
    name: String,
    kind: String,
    width_mm: f32,
    options: CleanOptions,
) -> Result<SigItem, String> {
    let dir = lib_dir(&app)?;
    let img = tauri::async_runtime::spawn_blocking(move || Ok::<_, String>(clean(load(&path)?, options)))
        .await
        .map_err(|e| e.to_string())??;
    let id = format!("{:x}{:04x}", now_secs(), rand_suffix());
    let file = format!("{id}.png");
    std::fs::write(dir.join(&file), png_bytes(&img)?).map_err(|e| e.to_string())?;
    let item = SigItem {
        id,
        name: name.trim().to_string(),
        kind,
        width_mm: width_mm.clamp(5.0, 300.0),
        aspect: img.height() as f32 / img.width().max(1) as f32,
        file,
        created: now_secs(),
    };
    let _guard = lib.0.lock().unwrap();
    let mut items = read_index(&dir);
    items.push(item.clone());
    write_index(&dir, &items)?;
    Ok(item)
}

#[tauri::command]
pub async fn sig_update(
    app: AppHandle,
    lib: State<'_, Library>,
    id: String,
    name: Option<String>,
    width_mm: Option<f32>,
) -> Result<SigItem, String> {
    let dir = lib_dir(&app)?;
    let _guard = lib.0.lock().unwrap();
    let mut items = read_index(&dir);
    let item = items.iter_mut().find(|i| i.id == id).ok_or("нет такой подписи")?;
    if let Some(n) = name {
        item.name = n.trim().to_string();
    }
    if let Some(w) = width_mm {
        item.width_mm = w.clamp(5.0, 300.0);
    }
    let out = item.clone();
    write_index(&dir, &items)?;
    Ok(out)
}

#[tauri::command]
pub async fn sig_delete(app: AppHandle, lib: State<'_, Library>, id: String) -> Result<(), String> {
    let dir = lib_dir(&app)?;
    let _guard = lib.0.lock().unwrap();
    let mut items = read_index(&dir);
    if let Some(pos) = items.iter().position(|i| i.id == id) {
        let item = items.remove(pos);
        write_index(&dir, &items)?;
        let _ = std::fs::remove_file(dir.join(item.file));
    }
    Ok(())
}

/// One stamp or text on one page: `matrix` maps its unit square into PDF user space.
/// Exactly one of `sig_id` (a library image) and `text` is set.
#[derive(Deserialize)]
pub struct Placement {
    page: i32,
    #[serde(default)]
    sig_id: Option<String>,
    #[serde(default)]
    text: Option<ops::TextSpec>,
    matrix: [f32; 6],
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn op_place(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    job: u32,
    input: String,
    output: String,
    password: Option<String>,
    placements: Vec<Placement>,
    as_annot: bool,
) -> Result<OpResult, String> {
    if placements.is_empty() {
        return Err("нечего вставлять".into());
    }
    let dir = lib_dir(&app)?;
    let items = read_index(&dir);
    let mut resolved = Vec::with_capacity(placements.len());
    for p in placements {
        let content = match (p.sig_id, p.text) {
            (_, Some(text)) => ops::PlaceContent::Text(text),
            (Some(id), None) => {
                let item = items.iter().find(|i| i.id == id).ok_or("подпись удалена из библиотеки")?;
                ops::PlaceContent::Image(dir.join(&item.file).to_string_lossy().into_owned())
            }
            (None, None) => return Err("пустая вставка".into()),
        };
        resolved.push(ops::PlaceItem { page: p.page, content, matrix: p.matrix });
    }
    ops::place(app, &jobs, job, input, output, password, resolved, as_annot).await
}

fn rand_suffix() -> u16 {
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    (t ^ (t >> 16)) as u16
}
