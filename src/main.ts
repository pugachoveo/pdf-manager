// pdf.js must be imported before the viewer module: the viewer reads globalThis.pdfjsLib.
import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  EventBus,
  LinkTarget,
  PDFFindController,
  PDFLinkService,
  PDFViewer,
} from "pdfjs-dist/web/pdf_viewer.mjs";
import "pdfjs-dist/web/pdf_viewer.css";
import "./style.css";
import * as native from "./native";
import { attachNativeRenderer, type NativeDoc } from "./native-render";
import "./ribbon";
import { initTools, takeDroppedFiles } from "./tools";
import { confirmLeave, initSignatures, resetPlacements, saveSigned } from "./signatures";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const container = $<HTMLDivElement>("viewerContainer");
const pageInput = $<HTMLInputElement>("page-input");
const pageCount = $("page-count");
const zoomSelect = $<HTMLSelectElement>("zoom-select");
const zoomCustom = $<HTMLOptionElement>("zoom-custom");
const docName = $("doc-name");
const findbar = $("findbar");
const findInput = $<HTMLInputElement>("find-input");
const findStatus = $("find-status");
const loading = $("loading");
const toast = $("toast");

// ---------------------------------------------------------------- viewer setup

const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK });
const findController = new PDFFindController({ eventBus, linkService });
const viewer = new PDFViewer({
  container,
  eventBus,
  linkService,
  findController,
  // Render a sharp "detail" layer only for the visible part of a zoomed-in page
  // instead of one gigantic canvas: zooming stays fast at 400%+.
  enableDetailCanvas: true,
  // Every pixel of a page travels from the native renderer as raw RGBA, so keep the
  // full-page canvas moderate (~8 Mpx); sharper zoom comes from the detail layer.
  maxCanvasPixels: 2 ** 23,
});
linkService.setViewer(viewer);

let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
let nativeDoc: NativeDoc | null = null;
/** Path on disk and password of the open document (null path for in-memory files). */
let currentFile: { path: string; password: string | null } | null = null;
let currentPath: string | null = null;
let loadSeq = 0;

// ---------------------------------------------------------------- loading

// Small files are read in one go; big ones are streamed in 1 MB pieces on demand,
// so a 300 MB catalogue shows its first page without reading the whole file.
const WHOLE_FILE_LIMIT = 8 * 1024 * 1024;
const RANGE_CHUNK = 1024 * 1024;

class FileRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  constructor(
    private path: string,
    length: number,
    initialData: Uint8Array,
  ) {
    super(length, initialData);
  }
  requestDataRange(begin: number, end: number) {
    native.readRange(this.path, begin, end).then(
      (chunk) => this.onDataRange(begin, chunk),
      (err) => console.error("range read failed", err),
    );
  }
}

async function openPath(path: string) {
  const name = path.split(/[\\/]/).pop() || path;
  try {
    native.trace("read start");
    const size = await native.fileSize(path);
    let source: Source;
    if (size <= WHOLE_FILE_LIMIT) {
      source = { data: await native.readFile(path) };
    } else {
      const head = await native.readRange(path, 0, RANGE_CHUNK);
      source = { range: new FileRangeTransport(path, size, head), rangeChunkSize: RANGE_CHUNK };
    }
    native.trace(`read done (${(size / 1e6).toFixed(1)} MB${size > WHOLE_FILE_LIMIT ? ", streamed" : ""})`);
    await openSource(source, name, path, path);
  } catch (err) {
    showToast(`Не удалось открыть «${name}»: ${errorText(err)}`, true);
  }
}

type Source = { data: Uint8Array } | { range: pdfjsLib.PDFDataRangeTransport; rangeChunkSize: number };

/** `filePath` is set when the PDF is a file on disk: then pages are painted natively. */
async function openSource(source: Source, name: string, key: string, filePath?: string) {
  // Unsaved signatures or text on the current document: ask first.
  if (!(await confirmLeave("open"))) return;
  const seq = ++loadSeq;
  let password: string | null = null;
  loading.hidden = false;

  const task = pdfjsLib.getDocument({
    ...source,
    cMapUrl: "/pdfjs/cmaps/",
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    wasmUrl: "/pdfjs/wasm/",
    iccUrl: "/pdfjs/iccs/",
    enableHWA: true,
  });
  task.onPassword = async (update: (pw: string) => void, reason: number) => {
    const pw = await askPassword(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD);
    if (pw === null) task.destroy();
    else update((password = pw));
  };

  try {
    const doc = await task.promise;
    native.trace("document parsed");
    if (seq !== loadSeq) {
      doc.loadingTask.destroy();
      return;
    }
    const nativeNext = filePath ? await attachNativeRenderer(doc, filePath, password) : null;
    native.trace(nativeNext ? "native renderer attached" : "rendering with pdf.js");
    if (seq !== loadSeq) {
      nativeNext?.close();
      doc.loadingTask.destroy();
      return;
    }
    const prev = pdfDoc;
    nativeDoc?.close();
    nativeDoc = nativeNext;
    pdfDoc = doc;
    currentPath = key;
    currentFile = filePath ? { path: filePath, password } : null;

    if (resetPlacements() > 0) showToast("Поставленные подписи сброшены: открыт другой документ");
    viewer.setDocument(doc);
    linkService.setDocument(doc, null);
    prev?.loadingTask.destroy();

    docName.textContent = name;
    docName.title = key;
    pageCount.textContent = `/ ${doc.numPages}`;
    document.body.classList.add("has-doc");
    native.setTitle(`${name} — PDF Manager`);

    eventBus.on(
      "pagesinit",
      () => {
        const saved = loadViewState(key);
        viewer.currentScaleValue = saved?.scale ?? "page-width";
        if (saved?.rotation) viewer.pagesRotation = saved.rotation;
        if (saved?.page && saved.page <= doc.numPages) viewer.currentPageNumber = saved.page;
        pageInput.value = String(viewer.currentPageNumber);
        native.trace("pages laid out");
      },
      { once: true },
    );
    eventBus.on(
      "pagerendered",
      () => {
        loading.hidden = true;
        native.trace("first page drawn");
      },
      { once: true },
    );
    container.focus();
  } catch (err) {
    loading.hidden = true;
    if (seq !== loadSeq) return;
    const msg = (err as Error)?.name === "PasswordException" ? "неверный пароль" : errorText(err);
    showToast(`Не удалось открыть «${name}»: ${msg}`, true);
  }
}

async function openDialog() {
  const path = await native.pickFile();
  if (typeof path === "string") openPath(path);
  else if (path) openSource({ data: path.data }, path.name, path.name);
}

// ---------------------------------------------------------------- remembering place

type ViewState = { page: number; scale: string; rotation: number };
const STATE_KEY = "pdf-manager:view:";

function loadViewState(key: string): ViewState | null {
  try {
    const raw = localStorage.getItem(STATE_KEY + key);
    return raw ? (JSON.parse(raw) as ViewState) : null;
  } catch {
    return null;
  }
}

let saveTimer = 0;
function saveViewState() {
  if (!currentPath || !pdfDoc) return;
  const key = currentPath;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      const state: ViewState = {
        page: viewer.currentPageNumber,
        scale: viewer.currentScaleValue,
        rotation: viewer.pagesRotation,
      };
      localStorage.setItem(STATE_KEY + key, JSON.stringify(state));
    } catch {
      /* storage unavailable: not critical */
    }
  }, 400);
}

// ---------------------------------------------------------------- toolbar

eventBus.on("pagechanging", (e: { pageNumber: number }) => {
  pageInput.value = String(e.pageNumber);
  saveViewState();
});

eventBus.on("scalechanging", (e: { scale: number; presetValue?: string }) => {
  const preset = e.presetValue ?? "";
  const match = [...zoomSelect.options].find((o) => o.value === preset || (!preset && Number(o.value) === e.scale));
  if (match && match !== zoomCustom) {
    zoomCustom.hidden = true;
    zoomSelect.value = match.value;
  } else {
    zoomCustom.hidden = false;
    zoomCustom.textContent = `${Math.round(e.scale * 100)}%`;
    zoomSelect.value = "custom";
  }
  saveViewState();
});

eventBus.on("rotationchanging", saveViewState);

pageInput.addEventListener("change", () => {
  const n = parseInt(pageInput.value, 10);
  if (pdfDoc && n >= 1 && n <= pdfDoc.numPages) viewer.currentPageNumber = n;
  else pageInput.value = String(viewer.currentPageNumber);
  container.focus();
});
pageInput.addEventListener("focus", () => pageInput.select());

zoomSelect.addEventListener("change", () => {
  if (zoomSelect.value !== "custom") viewer.currentScaleValue = zoomSelect.value;
  container.focus();
});

$("btn-open").addEventListener("click", openDialog);
$("btn-open-empty").addEventListener("click", openDialog);
$("btn-prev").addEventListener("click", () => viewer.previousPage());
$("btn-next").addEventListener("click", () => viewer.nextPage());
$("btn-zoom-in").addEventListener("click", () => viewer.increaseScale());
$("btn-zoom-out").addEventListener("click", () => viewer.decreaseScale());
$("btn-rotate").addEventListener("click", rotate);
$("btn-fit-width").addEventListener("click", () => (viewer.currentScaleValue = "page-width"));
$("btn-fit-page").addEventListener("click", () => (viewer.currentScaleValue = "page-fit"));
$("btn-search").addEventListener("click", () => (findbar.hidden ? openFind() : closeFind()));

function rotate() {
  if (pdfDoc) viewer.pagesRotation = (viewer.pagesRotation + 90) % 360;
}

// Ctrl/Cmd + wheel (and trackpad pinch) zooms around the cursor.
container.addEventListener(
  "wheel",
  (e) => {
    if (!(e.ctrlKey || e.metaKey) || !pdfDoc) return;
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025));
    viewer.updateScale({ scaleFactor: factor, origin: [e.clientX, e.clientY], drawingDelay: 250 });
  },
  { passive: false },
);

// Links inside the PDF: external ones go to the system browser, never into this window.
container.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest("a");
  const href = a?.getAttribute("href");
  if (a && href && /^(https?:|mailto:)/i.test(href)) {
    e.preventDefault();
    native.openUrl(href);
  }
});

// ---------------------------------------------------------------- search

function openFind() {
  if (!pdfDoc) return;
  findbar.hidden = false;
  $("btn-search").classList.add("active");
  const selected = window.getSelection()?.toString().trim();
  if (selected && selected.length < 100 && !selected.includes("\n")) findInput.value = selected;
  findInput.focus();
  findInput.select();
  if (findInput.value) dispatchFind("");
}

function closeFind() {
  findbar.hidden = true;
  $("btn-search").classList.remove("active");
  eventBus.dispatch("findbarclose", { source: null });
  container.focus();
}

function dispatchFind(type: "" | "again", findPrevious = false) {
  eventBus.dispatch("find", {
    source: null,
    type,
    query: findInput.value,
    caseSensitive: false,
    entireWord: false,
    highlightAll: true,
    findPrevious,
    matchDiacritics: false,
  });
}

findInput.addEventListener("input", () => dispatchFind(""));
findInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    dispatchFind("again", e.shiftKey);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeFind();
  }
});
$("find-next").addEventListener("click", () => dispatchFind("again"));
$("find-prev").addEventListener("click", () => dispatchFind("again", true));
$("find-close").addEventListener("click", closeFind);

eventBus.on("updatefindmatchescount", (e: { matchesCount: { current: number; total: number } }) => {
  const { current, total } = e.matchesCount;
  findStatus.textContent = total ? `${current} из ${total}` : findInput.value ? "Нет совпадений" : "";
});
eventBus.on("updatefindcontrolstate", (e: { state: number; matchesCount: { current: number; total: number } }) => {
  if (e.state === 1 /* NOT_FOUND */) findStatus.textContent = findInput.value ? "Нет совпадений" : "";
  else if (e.matchesCount?.total) findStatus.textContent = `${e.matchesCount.current} из ${e.matchesCount.total}`;
});

// ---------------------------------------------------------------- keyboard

window.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const typing = e.target instanceof HTMLInputElement;

  if (mod && e.key.toLowerCase() === "o") {
    e.preventDefault();
    openDialog();
  } else if (mod && e.key.toLowerCase() === "s") {
    e.preventDefault(); // the webview has no "save page" here
    if (!($("tool-dialog") as HTMLDialogElement).open) saveSigned();
  } else if (mod && e.key.toLowerCase() === "f") {
    e.preventDefault();
    openFind();
  } else if (mod && (e.key === "=" || e.key === "+")) {
    e.preventDefault();
    viewer.increaseScale();
  } else if (mod && e.key === "-") {
    e.preventDefault();
    viewer.decreaseScale();
  } else if (mod && e.key === "0") {
    e.preventDefault();
    viewer.currentScaleValue = "page-width";
  } else if (mod && e.key.toLowerCase() === "r") {
    e.preventDefault(); // also blocks the webview's own "reload page"
    rotate();
  } else if (e.key === "Escape" && !findbar.hidden) {
    closeFind();
  } else if (!typing && pdfDoc && !mod) {
    if (e.key === "Home") {
      e.preventDefault();
      viewer.currentPageNumber = 1;
    } else if (e.key === "End") {
      e.preventDefault();
      viewer.currentPageNumber = pdfDoc.numPages;
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && container.scrollWidth <= container.clientWidth) {
      e.preventDefault();
      if (e.key === "ArrowLeft") viewer.previousPage();
      else viewer.nextPage();
    }
  }
});

// ---------------------------------------------------------------- drag & drop, file events

native.onFileDrop(
  (files) => {
    document.body.classList.remove("drag-over");
    const paths = files.filter((f): f is string => typeof f === "string");
    if (paths.length && takeDroppedFiles(paths)) return;
    const first = files[0];
    if (typeof first === "string") openPath(first);
    else openSource({ data: first.data }, first.name, first.name);
  },
  (over) => document.body.classList.toggle("drag-over", over),
);
native.onOpenFileRequest(openPath);

const currentDoc = () => (currentFile && pdfDoc ? { ...currentFile, pages: pdfDoc.numPages } : null);
initTools({ current: currentDoc, openPath });
initSignatures({ viewer, eventBus, current: currentDoc, openPath, toast: showToast });
// Closing the window with unsaved signatures or text asks to save them first.
native.onCloseRequested(() => confirmLeave("close"));

// ---------------------------------------------------------------- small UI helpers

let toastTimer = 0;
function showToast(text: string, error = false) {
  toast.textContent = text;
  toast.classList.toggle("error", error);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.hidden = true), error ? 6000 : 3000);
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function askPassword(wrong: boolean): Promise<string | null> {
  const dlg = $<HTMLDialogElement>("password-dialog");
  const input = $<HTMLInputElement>("password-input");
  $("password-label").textContent = wrong ? "Неверный пароль, попробуй ещё раз" : "Документ защищён паролем";
  input.value = "";
  loading.hidden = true;
  dlg.showModal();
  input.focus();
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok" ? input.value : null), { once: true });
  });
}

// ---------------------------------------------------------------- start

native.trace("script start");
const initial = await native.takeInitialFile();
if (initial) openPath(initial);

// Dev only (plain browser): http://localhost:1420/?open=/test-pdfs/x.pdf
if (import.meta.env.DEV && !native.isTauri) {
  const url = new URLSearchParams(location.search).get("open");
  if (url) {
    const res = await fetch(url);
    openSource({ data: new Uint8Array(await res.arrayBuffer()) }, url.split("/").pop()!, url);
  }
}
