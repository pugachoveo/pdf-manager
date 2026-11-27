// Thin layer between the viewer and the desktop shell (Tauri).
// When the page runs in a plain browser (npm run dev), it falls back to web APIs
// so the UI can still be tried out without building the app.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl as tauriOpenUrl } from "@tauri-apps/plugin-opener";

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

export function openUrl(url: string) {
  if (isTauri) tauriOpenUrl(url);
  else window.open(url, "_blank", "noopener");
}

const isPdf = (p: string) => /\.pdf$/i.test(p);

export function onFileDrop(onDrop: (file: string | InMemoryFile) => void, onHover: (over: boolean) => void) {
  if (isTauri) {
    getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload;
      if (p.type === "enter") onHover(p.paths.some(isPdf));
      else if (p.type === "leave") onHover(false);
      else if (p.type === "drop") {
        onHover(false);
        const pdf = p.paths.find(isPdf);
        if (pdf) onDrop(pdf);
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
    const f = [...(e.dataTransfer?.files ?? [])].find((f) => isPdf(f.name));
    if (f) onDrop({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
  });
}

/** macOS: a PDF opened from Finder while the app is already running. */
export function onOpenFileRequest(handler: (path: string) => void) {
  if (isTauri) listen<string>("open-file", (e) => handler(e.payload));
}
