use std::path::PathBuf;

fn main() {
    build_pdf_ops();
    tauri_build::build()
}

/// Compiles native/*.c against the MuPDF headers that ship with the `mupdf-sys`
/// crate (the same MuPDF that `mupdf-sys` builds and links into the app).
fn build_pdf_ops() {
    println!("cargo:rerun-if-changed=native");
    let include = mupdf_include_dir().expect(
        "MuPDF headers not found: expected mupdf-sys-<version>/mupdf/include in the cargo registry",
    );
    // MuPDF's bundled libjpeg is used directly for streaming JPEG output.
    let root = include.parent().unwrap().to_path_buf();
    cc::Build::new()
        .file("native/ops.c")
        .file("native/rasterize.c")
        .file("native/encoder.c")
        .file("native/images.c")
        .file("native/sign.c")
        .include(&include)
        .include(root.join("thirdparty").join("libjpeg"))
        .include(root.join("scripts").join("libjpeg"))
        .include(root.join("source").join("fitz"))
        .warnings(false)
        .compile("pdf_ops");
}

fn mupdf_include_dir() -> Option<PathBuf> {
    const MUPDF_SYS: &str = "mupdf-sys-0.8.0"; // keep in sync with Cargo.lock
    let cargo_home = std::env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(|h| PathBuf::from(h).join(".cargo"))
        })?;
    let registry = cargo_home.join("registry").join("src");
    std::fs::read_dir(registry)
        .ok()?
        .flatten()
        .map(|index| index.path().join(MUPDF_SYS).join("mupdf").join("include"))
        .find(|p| p.join("mupdf").join("fitz.h").is_file())
}
