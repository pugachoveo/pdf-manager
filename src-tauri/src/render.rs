//! Native page rendering with MuPDF.
//!
//! Each open document lives on its own thread (MuPDF documents can't be shared
//! between threads). That thread turns pages into display lists — the parsed
//! drawing commands, cheap to build. Display lists *can* be shared, so the slow
//! part (decoding images, rasterising) runs on a thread pool, several pages and
//! zoom tiles at a time.

use std::collections::{HashMap, VecDeque};
use std::sync::{mpsc, Arc, Mutex};

use mupdf::{Colorspace, Device, DisplayList, Document, IRect, Matrix, Pixmap, Rect};

/// How many parsed pages each document keeps around.
const PAGE_CACHE: usize = 32;

type Job = Box<dyn FnOnce(&mut DocState) + Send>;
type PageEntry = (Arc<DisplayList>, Rect);

struct DocState {
    doc: Document,
    pages: HashMap<i32, PageEntry>,
    order: VecDeque<i32>,
}

impl DocState {
    fn page(&mut self, index: i32) -> Result<PageEntry, String> {
        if let Some(entry) = self.pages.get(&index) {
            return Ok(entry.clone());
        }
        let page = self.doc.load_page(index).map_err(err)?;
        let bounds = page.bounds().map_err(err)?;
        let mut list = DisplayList::new(bounds).map_err(err)?;
        {
            let dev = Device::from_display_list(&mut list).map_err(err)?;
            // Page content and annotation appearances. Form widgets are left out:
            // the viewer draws interactive form fields itself.
            page.run_contents(&dev, &Matrix::IDENTITY).map_err(err)?;
            page.run_annotations(&dev, &Matrix::IDENTITY).map_err(err)?;
        }
        let entry = (Arc::new(list), bounds);
        self.pages.insert(index, entry.clone());
        self.order.push_back(index);
        if self.order.len() > PAGE_CACHE {
            if let Some(old) = self.order.pop_front() {
                self.pages.remove(&old);
            }
        }
        Ok(entry)
    }
}

pub struct DocHandle {
    jobs: Mutex<mpsc::Sender<Job>>,
    pub page_count: i32,
}

impl DocHandle {
    pub fn open(path: String, password: Option<String>) -> Result<Self, String> {
        let (jobs_tx, jobs_rx) = mpsc::channel::<Job>();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<i32, String>>();

        std::thread::Builder::new()
            .name("mupdf-document".into())
            .spawn(move || {
                let opened = (|| {
                    let mut doc = Document::open(path.as_str()).map_err(err)?;
                    if doc.needs_password().map_err(err)? {
                        let ok = match &password {
                            Some(pw) => doc.authenticate(pw).map_err(err)?,
                            None => false,
                        };
                        if !ok {
                            return Err("password required".to_string());
                        }
                    }
                    let count = doc.page_count().map_err(err)?;
                    Ok((doc, count))
                })();
                match opened {
                    Ok((doc, count)) => {
                        let _ = ready_tx.send(Ok(count));
                        let mut state = DocState {
                            doc,
                            pages: HashMap::new(),
                            order: VecDeque::new(),
                        };
                        // Runs until the handle is dropped (document closed).
                        for job in jobs_rx {
                            job(&mut state);
                        }
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                    }
                }
            })
            .map_err(err)?;

        let page_count = ready_rx.recv().map_err(err)??;
        Ok(Self {
            jobs: Mutex::new(jobs_tx),
            page_count,
        })
    }

    fn page(&self, index: i32) -> Result<PageEntry, String> {
        let (tx, rx) = mpsc::channel();
        self.jobs
            .lock()
            .unwrap()
            .send(Box::new(move |state: &mut DocState| {
                let _ = tx.send(state.page(index));
            }))
            .map_err(|_| "document closed".to_string())?;
        rx.recv().map_err(|_| "document closed".to_string())?
    }

    /// Renders page `index` into a `width`×`height` RGBA image.
    ///
    /// The page is scaled by `scale_x`/`scale_y` (PDF points → device pixels), turned by
    /// `rotation` degrees, put with its top-left corner at the origin and then shifted
    /// by (`offset_x`, `offset_y`) — a negative offset selects a zoomed-in tile.
    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &self,
        index: i32,
        scale_x: f32,
        scale_y: f32,
        rotation: f32,
        offset_x: f32,
        offset_y: f32,
        width: i32,
        height: i32,
    ) -> Result<Vec<u8>, String> {
        let (list, bounds) = self.page(index)?;

        let mut ctm = Matrix::new_scale(scale_x, scale_y);
        ctm.concat(Matrix::new_rotate(rotation));
        let placed = bounds.transform(&ctm);
        ctm.concat(Matrix::new_translate(-placed.x0 + offset_x, -placed.y0 + offset_y));

        let mut pixmap =
            Pixmap::new_with_rect(&Colorspace::device_rgb(), IRect::new(0, 0, width, height), true)
                .map_err(err)?;
        pixmap.clear_with(255).map_err(err)?;
        {
            let dev = Device::from_pixmap(&pixmap).map_err(err)?;
            let area = Rect {
                x0: 0.0,
                y0: 0.0,
                x1: width as f32,
                y1: height as f32,
            };
            list.run(&dev, &ctm, area).map_err(err)?;
        }
        Ok(pixmap.samples().to_vec())
    }
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
