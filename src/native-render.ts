// Swaps pdf.js's own page painting for MuPDF running natively in Rust.
//
// pdf.js still does everything else — layout, text selection, search, links,
// forms — but the picture of each page (the slow part: big images, complex
// vector art) comes from the native renderer, which is several times faster and
// uses all CPU cores. If the native side can't open a file, pdf.js paints as usual.
import * as pdfjsLib from "pdfjs-dist";
import { invoke } from "@tauri-apps/api/core";
import { isTauri, trace } from "./native";

type Matrix = [number, number, number, number, number, number];

interface RenderParams {
  canvas: HTMLCanvasElement;
  viewport: pdfjsLib.PageViewport;
  transform?: Matrix | null;
  intent?: string;
}

/** The subset of pdf.js's RenderTask that the viewer uses. */
interface NativeRenderTask {
  promise: Promise<void>;
  cancel(): void;
  onContinue: unknown;
  onError: ((e: unknown) => void) | null;
  onFrame: unknown;
  separateAnnots: boolean;
  imageCoordinates: null;
  isWorkerRendering: boolean;
}

export interface NativeDoc {
  id: number;
  close(): void;
}

let firstRenderLogged = false;

/**
 * Opens `path` in the native renderer and makes every page of `doc` paint through it.
 * Returns null (and changes nothing) when the native renderer isn't available.
 */
export async function attachNativeRenderer(
  doc: pdfjsLib.PDFDocumentProxy,
  path: string,
  password: string | null,
): Promise<NativeDoc | null> {
  if (!isTauri) return null;
  let info: { id: number; pages: number };
  try {
    info = await invoke("native_open", { path, password });
  } catch (err) {
    console.warn("[native] falling back to pdf.js:", err);
    return null;
  }
  if (info.pages !== doc.numPages) {
    console.warn("[native] page count differs from pdf.js, falling back");
    invoke("native_close", { id: info.id });
    return null;
  }

  const { id } = info;
  let closed = false;
  const patched = new WeakSet<object>();

  const origGetPage = doc.getPage.bind(doc);
  doc.getPage = async (n: number) => {
    const page = await origGetPage(n);
    if (!patched.has(page)) {
      patched.add(page);
      const origRender = page.render.bind(page);
      page.render = ((params: RenderParams) => {
        if (closed || !params.canvas || (params.intent && params.intent !== "display")) {
          return origRender(params as never);
        }
        return renderNative(id, page, params);
      }) as typeof page.render;
    }
    return page;
  };

  return {
    id,
    close() {
      closed = true;
      invoke("native_close", { id });
    },
  };
}

function renderNative(id: number, page: pdfjsLib.PDFPageProxy, params: RenderParams): NativeRenderTask {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let cancelled = false;

  const task: NativeRenderTask = {
    promise,
    onContinue: null,
    onError: null,
    onFrame: null,
    separateAnnots: false,
    imageCoordinates: null,
    isWorkerRendering: false,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      const e = new pdfjsLib.RenderingCancelledException("Rendering cancelled");
      task.onError?.(e);
      reject(e);
    },
  };

  const { canvas, viewport } = params;
  const t = params.transform ?? [1, 0, 0, 1, 0, 0];
  const width = canvas.width;
  const height = canvas.height;
  // pdf.js's viewport rotation already includes the page's own /Rotate, which MuPDF
  // applies by itself — only the extra rotation chosen in the viewer is passed on.
  const rotation = (((viewport.rotation - page.rotate) % 360) + 360) % 360;

  invoke<ArrayBuffer>("native_render", {
    id,
    page: page.pageNumber - 1,
    scaleX: viewport.scale * t[0],
    scaleY: viewport.scale * t[3],
    rotation,
    offsetX: t[4],
    offsetY: t[5],
    width,
    height,
  }).then(
    (buf) => {
      if (cancelled) return;
      const ctx = canvas.getContext("2d", { alpha: false })!;
      ctx.putImageData(new ImageData(new Uint8ClampedArray(buf), width, height), 0, 0);
      if (!firstRenderLogged) {
        firstRenderLogged = true;
        trace(`native first page painted (${width}x${height})`);
      }
      resolve();
    },
    (err) => {
      if (cancelled) return;
      task.onError?.(err);
      reject(err instanceof Error ? err : new Error(String(err)));
    },
  );

  return task;
}
