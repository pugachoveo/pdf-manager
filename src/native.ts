// Thin layer between the viewer and the desktop shell (Tauri).
// When the page runs in a plain browser (npm run dev), it falls back to web APIs
// so the UI can still be tried out without building the app.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl as tauriOpenUrl, revealItemInDir } from "@tauri-apps/plugin-opener";

export const isTauri = "__TAURI_INTERNALS__" in window;

/** A file picked in browser mode, where there is no file path. */
export type InMemoryFile = { name: string; data: Uint8Array };

export async function readFile(path: string): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("read_pdf", { path });
  return new Uint8Array(buf);
}

export async function fileSize(path: string): Promise<number> {
  return invoke<number>("file_size", { path });
}

/** Bytes [begin, end) of a file. */
export async function readRange(path: string, begin: number, end: number): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("read_range", { path, begin, end });
  return new Uint8Array(buf);
}

/** PDF the app was launched with (double-click in Explorer/Finder), if any. */
export async function takeInitialFile(): Promise<string | null> {
  if (!isTauri) return null;
  return invoke<string | null>("take_initial_file");
}

export async function pickFile(): Promise<string | InMemoryFile | null> {
  if (isTauri) {
    const path = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "PDF", extensions: ["pdf", "PDF"] }],
    });
    return typeof path === "string" ? path : null;
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf,.pdf";
    input.onchange = async () => {
      const f = input.files?.[0];
      resolve(f ? { name: f.name, data: new Uint8Array(await f.arrayBuffer()) } : null);
    };
    input.click();
  });
}

/** Milliseconds since the page started loading, sent to the trace file (no-op unless enabled). */
export function trace(label: string) {
  const msg = `${label}: ${Math.round(performance.now())} ms`;
  if (isTauri) invoke("trace", { msg }).catch(() => {});
  else console.info(`[trace] ${msg}`);
}

export function setTitle(title: string) {
  if (isTauri) getCurrentWindow().setTitle(title);
  else document.title = title;
}

/**
 * The window's close button (or Alt+F4 / Cmd+Q on the window): `mayClose` decides;
 * the window stays open when it resolves false. Desktop app only.
 */
export function onCloseRequested(mayClose: () => Promise<boolean>) {
  if (!isTauri) return;
  getCurrentWindow().onCloseRequested(async (event) => {
    let ok = true;
    try {
      ok = await mayClose();
    } catch {
      ok = true; // never trap the user in the window because of a bug
    }
    if (!ok) event.preventDefault();
  });
}

export function openUrl(url: string) {
  if (isTauri) tauriOpenUrl(url);
  else window.open(url, "_blank", "noopener");
}

const isPdf = (p: string) => /\.pdf$/i.test(p);

/** Calls `onDrop` with every PDF dropped on the window (paths, or files in browser mode). */
export function onFileDrop(onDrop: (files: (string | InMemoryFile)[]) => void, onHover: (over: boolean) => void) {
  if (isTauri) {
    getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload;
      if (p.type === "enter") onHover(p.paths.some(isPdf));
      else if (p.type === "leave") onHover(false);
      else if (p.type === "drop") {
        onHover(false);
        const pdfs = p.paths.filter(isPdf);
        if (pdfs.length) onDrop(pdfs);
      }
    });
    return;
  }
  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    onHover(true);
  });
  window.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) onHover(false);
  });
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    onHover(false);
    const files = [...(e.dataTransfer?.files ?? [])].filter((f) => isPdf(f.name));
    const loaded = await Promise.all(files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
    if (loaded.length) onDrop(loaded);
  });
}

/** macOS: a PDF opened from Finder while the app is already running. */
export function onOpenFileRequest(handler: (path: string) => void) {
  if (isTauri) listen<string>("open-file", (e) => handler(e.payload));
}

// ---------------------------------------------------------------- file tools

/**
 * Automated UI tests set these through DevTools so the file dialogs answer without
 * opening system windows: `__PM_TEST_DIR` (save/folder target) and `__PM_TEST_OPEN`
 * (files "picked" in the open dialog). Never set in normal use.
 */
type TestHooks = { __PM_TEST_DIR?: string; __PM_TEST_OPEN?: string[] };
const testDir = (): string | undefined => (window as unknown as TestHooks).__PM_TEST_DIR;

export async function pickPdfs(): Promise<string[]> {
  if (!isTauri) return [];
  const testOpen = (window as unknown as TestHooks).__PM_TEST_OPEN;
  if (testOpen) return testOpen;
  const r = await open({ multiple: true, directory: false, filters: [{ name: "PDF", extensions: ["pdf", "PDF"] }] });
  return Array.isArray(r) ? r : typeof r === "string" ? [r] : [];
}

export async function pickImage(): Promise<string | null> {
  if (!isTauri) return null;
  const testOpen = (window as unknown as TestHooks).__PM_TEST_OPEN;
  if (testOpen) return testOpen[0] ?? null;
  const r = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Картинки", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff", "PNG", "JPG", "JPEG"] }],
  });
  return typeof r === "string" ? r : null;
}

export async function pickFolder(defaultPath?: string): Promise<string | null> {
  if (!isTauri) return null;
  if (testDir()) return testDir()!;
  const r = await open({ directory: true, multiple: false, defaultPath });
  return typeof r === "string" ? r : null;
}

export async function pickSavePath(defaultPath: string): Promise<string | null> {
  if (!isTauri) return null;
  if (testDir()) return joinPath(testDir()!, basename(defaultPath));
  const r = await save({ defaultPath, filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (!r) return null;
  return /\.pdf$/i.test(r) ? r : r + ".pdf";
}

export function revealInFolder(path: string) {
  if (isTauri) revealItemInDir(path);
}

export interface OpResult {
  outputs: string[];
  bytes_in: number;
  bytes_out: number;
}

let nextJob = 1;

/** A running file operation: its result, live progress and a way to stop it. */
export function runOperation(
  command: string,
  args: Record<string, unknown>,
  onProgress: (done: number, total: number) => void,
): { result: Promise<OpResult>; cancel: () => void } {
  const job = nextJob++;
  const unlisten = listen<{ job: number; done: number; total: number }>("op-progress", (e) => {
    if (e.payload.job === job) onProgress(e.payload.done, e.payload.total);
  });
  const result = invoke<OpResult>(command, { ...args, job }).finally(() => unlisten.then((u) => u()));
  return { result, cancel: () => void invoke("op_cancel", { job }) };
}

export async function pageSizes(path: string): Promise<[number, number][]> {
  return invoke("page_sizes", { path });
}

export function dirname(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i > 0 ? path.slice(0, i) : path;
}

export function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}
