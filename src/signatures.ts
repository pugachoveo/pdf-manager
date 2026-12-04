// The "Подписи" tab: a local library of signatures and stamps, and placing them on
// pages. Placed items live in PDF coordinates (so they follow zoom and scrolling)
// and are only written into a PDF when the user saves - into a new file.
import { invoke } from "@tauri-apps/api/core";
import type { EventBus, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import * as native from "./native";
import { toolDialog as D, type CurrentDoc } from "./tools";
import { selectTab } from "./ribbon";

interface SigItem {
  id: string;
  name: string;
  kind: "signature" | "stamp";
  width_mm: number;
  aspect: number;
}

type TextColor = "black" | "blue";

/** Text on a page (a date, a name). Shown and saved in Arial. */
interface TextData {
  text: string;
  size: number; // points
  color: TextColor;
}

/** A stamp or text on a page. Centre and size in PDF points; `rot` = counter-clockwise degrees in PDF space.
 *  Exactly one of `sigId` and `text` is set. */
interface Placed {
  id: number;
  sigId?: string;
  text?: TextData;
  page: number; // 0-based
  cx: number;
  cy: number;
  w: number;
  h: number;
  rot: number;
  el?: HTMLDivElement;
}

interface Host {
  viewer: PDFViewer;
  eventBus: EventBus;
  current(): CurrentDoc | null;
  openPath(path: string): void;
  toast(text: string, error?: boolean): void;
}

const MM = 72 / 25.4;
let host: Host;
let library: SigItem[] = [];
const urls = new Map<string, string>();
let placed: Placed[] = [];
let nextId = 1;
let selected: Placed | null = null;
let editing: Placed | null = null;
/** Something was placed, moved or changed since the last save. */
let dirty = false;
const touch = () => (dirty = true);
/** What the next click on a page puts there: a library item, or text (empty = type it in). */
let armed: SigItem | null = null;
let armedText: string | null = null;

// Text layout - the same numbers are used on screen and in the saved PDF (native/sign.c).
const FONT = "Arial, 'Liberation Sans', Helvetica, sans-serif";
const LINE = 1.2; // line height, in font sizes
const PAD = 0.1; // left/right padding, in font sizes
const COLORS: Record<TextColor, { css: string; rgb: [number, number, number] }> = {
  black: { css: "#000000", rgb: [0, 0, 0] },
  blue: { css: "#1a3a9c", rgb: [0.1, 0.227, 0.612] },
};

const gallery = document.getElementById("sig-gallery")!;
const btnText = document.getElementById("btn-text-add") as HTMLButtonElement;
const btnDate = document.getElementById("btn-text-date") as HTMLButtonElement;
const sizeInput = document.getElementById("text-size") as HTMLSelectElement;
const colorInput = document.getElementById("text-color") as HTMLSelectElement;
const btnAll = document.getElementById("btn-sig-all-pages") as HTMLButtonElement;
const btnClear = document.getElementById("btn-sig-clear") as HTMLButtonElement;
const btnSave = document.getElementById("btn-sig-save") as HTMLButtonElement;
const btnSaveHome = document.getElementById("btn-save") as HTMLButtonElement;

// ---------------------------------------------------------------- library

async function imageUrl(id: string): Promise<string> {
  let url = urls.get(id);
  if (!url) {
    const buf = await invoke<ArrayBuffer>("sig_image", { id });
    url = URL.createObjectURL(new Blob([buf], { type: "image/png" }));
    urls.set(id, url);
  }
  return url;
}

async function refreshLibrary() {
  if (!native.isTauri) return;
  library = await invoke<SigItem[]>("sig_list");
  gallery.replaceChildren();
  if (!library.length) {
    gallery.append(D.h("div", { className: "empty-hint" }, "Библиотека пуста: нажми «Добавить» и выбери скан подписи или печати."));
    return;
  }
  for (const item of library) {
    const img = D.h("img", { alt: "" });
    imageUrl(item.id).then((u) => (img.src = u));
    const btn = D.h("button", { className: "big sig-thumb", title: `${item.name} — нажми и щёлкни по странице` }, img, D.h("span", {}, item.name));
    btn.dataset.id = item.id;
    btn.addEventListener("click", () => arm(item));
    gallery.append(btn);
  }
}

function arm(item: SigItem | null) {
  if (item && !host.current()) {
    host.toast("Сначала открой PDF, на который ставить подпись.");
    return;
  }
  armed = armed?.id === item?.id ? null : item;
  if (armed) armedText = null;
  showArmed();
}

/** Text mode: the next click on a page puts `text` there ("" = an empty box to type into). */
function armText(text: string | null) {
  if (text !== null && !host.current()) {
    host.toast("Сначала открой PDF, на который ставить текст.");
    return;
  }
  armedText = armedText !== null && text !== null && (armedText === "") === (text === "") ? null : text;
  if (armedText !== null) armed = null;
  showArmed();
}

function showArmed() {
  document.body.classList.toggle("sig-placing", !!armed || armedText !== null);
  for (const b of gallery.querySelectorAll<HTMLElement>(".sig-thumb")) b.classList.toggle("armed", b.dataset.id === armed?.id);
  btnText.classList.toggle("armed", armedText === "");
  btnDate.classList.toggle("armed", !!armedText);
}

function disarm() {
  armed = null;
  armedText = null;
  showArmed();
}

function today(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()}`;
}

// ---------------------------------------------------------------- import dialog

async function importFlow() {
  const path = await native.pickImage();
  if (!path) return;
  const base = native.basename(path).replace(/\.[^.]+$/, "");
  const preview = D.h("img", { alt: "" });
  const box = D.h("div", { className: "sig-preview checker" }, preview);
  const name = D.h("input", { type: "text", value: base, className: "grow" });
  const width = D.h("input", { type: "number", min: "5", max: "300", step: "1", value: "45", style: "width:70px" });
  const removeBg = D.h("input", { type: "checkbox", checked: true });
  const strength = D.h("input", { type: "range", min: "0", max: "1", step: "0.05", value: "0.35", className: "grow" });
  const status = D.h("p", { className: "note" }, "Обрабатываю…");

  const form = D.h(
    "div",
    {},
    box,
    status,
    D.h("div", { className: "row" }, D.h("span", {}, "Название"), name),
    D.h(
      "fieldset",
      {},
      D.h("legend", {}, "Что это"),
      D.radio("sig-kind", "signature", "Подпись", "", true),
      D.radio("sig-kind", "stamp", "Печать или штамп", ""),
    ),
    D.h("div", { className: "row" }, D.h("span", {}, "Ширина"), width, D.h("span", { className: "muted" }, "мм на документе (потом можно менять мышкой)")),
    D.h("label", { className: "opt" }, removeBg, D.h("span", {}, "Убрать фон бумаги", D.h("small", {}, "белое и серое станет прозрачным, чернила останутся"))),
    D.h("div", { className: "row" }, D.h("span", {}, "Сила очистки"), strength),
    D.h(
      "fieldset",
      {},
      D.h("legend", {}, "Цвет чернил"),
      D.radio("sig-tint", "keep", "Как на скане", "", true),
      D.radio("sig-tint", "blue", "Синий", "для бледных или серых сканов"),
      D.radio("sig-tint", "black", "Чёрный", ""),
    ),
  );

  const options = () => ({
    removeBg: removeBg.checked,
    strength: Number(strength.value),
    tint: D.checkedValue("sig-tint") || "keep",
  });

  let seq = 0;
  let timer = 0;
  const update = () => {
    clearTimeout(timer);
    timer = window.setTimeout(async () => {
      const my = ++seq;
      status.textContent = "Обрабатываю…";
      try {
        const buf = await invoke<ArrayBuffer>("sig_preview", { path, options: options() });
        if (my !== seq) return;
        const old = preview.src;
        preview.src = URL.createObjectURL(new Blob([buf], { type: "image/png" }));
        if (old.startsWith("blob:")) URL.revokeObjectURL(old);
        status.textContent = "Клетчатый фон — это прозрачность. Проверь, что бумага исчезла, а края чернил не съелись.";
        D.setRunEnabled(true);
      } catch (e) {
        if (my === seq) status.textContent = String(e);
      }
    }, 120);
  };
  form.addEventListener("input", update);
  form.addEventListener("change", (e) => {
    if ((e.target as HTMLInputElement).name === "sig-kind") {
      width.value = D.checkedValue("sig-kind") === "stamp" ? "40" : "45";
    }
    update();
  });

  D.show("Добавить в библиотеку", [form], "Добавить", async () => {
    try {
      const item = await invoke<SigItem>("sig_import", {
        path,
        name: name.value || base,
        kind: D.checkedValue("sig-kind") || "signature",
        widthMm: Number(width.value) || 40,
        options: options(),
      });
      D.close();
      await refreshLibrary();
      selectTab("sign");
      host.toast(`«${item.name}» добавлена в библиотеку`);
    } catch (e) {
      D.error(String(e));
    }
  });
  D.setRunEnabled(false);
  update();
}

// ---------------------------------------------------------------- library dialog

async function libraryDialog() {
  await refreshLibrary();
  const list = D.h("ul", { className: "lib-list" });
  const render = () => {
    list.replaceChildren();
    if (!library.length) list.append(D.h("li", { className: "muted" }, "Пока пусто."));
    for (const item of library) {
      const img = D.h("img", { className: "checker", alt: "" });
      imageUrl(item.id).then((u) => (img.src = u));
      const name = D.h("input", { type: "text", value: item.name });
      name.addEventListener("change", async () => {
        await invoke("sig_update", { id: item.id, name: name.value });
        refreshLibrary();
      });
      const width = D.h("input", { type: "number", min: "5", max: "300", value: String(Math.round(item.width_mm)) });
      width.addEventListener("change", async () => {
        await invoke("sig_update", { id: item.id, widthMm: Number(width.value) });
        refreshLibrary();
      });
      const del = D.h("button", { type: "button", title: "Удалить из библиотеки" }, "Удалить");
      let confirming = false;
      del.addEventListener("click", async () => {
        if (!confirming) {
          confirming = true;
          del.textContent = "Точно удалить?";
          del.classList.add("danger-confirm");
          setTimeout(() => {
            confirming = false;
            del.textContent = "Удалить";
            del.classList.remove("danger-confirm");
          }, 3000);
          return;
        }
        await invoke("sig_delete", { id: item.id });
        urls.delete(item.id);
        placed.filter((p) => p.sigId === item.id).forEach(remove);
        await refreshLibrary();
        render();
      });
      list.append(
        D.h(
          "li",
          {},
          img,
          D.h(
            "div",
            { className: "grow" },
            name,
            D.h("div", { className: "meta" }, item.kind === "stamp" ? "Печать · ширина" : "Подпись · ширина", width, "мм"),
          ),
          del,
        ),
      );
    }
  };
  render();
  D.show(
    "Библиотека подписей и печатей",
    [
      list,
      D.h("p", { className: "note" }, "Хранится только на этом компьютере, в папке программы. В документы попадает только то, что ты вставишь и сохранишь."),
    ],
    "Добавить…",
    () => importFlow(),
  );
}

// ---------------------------------------------------------------- placing on pages

function pageView(index: number) {
  return host.viewer.getPageView(index) as unknown as {
    div: HTMLDivElement;
    viewport: { rotation: number; scale: number; convertToViewportPoint(x: number, y: number): number[]; convertToPdfPoint(x: number, y: number): number[] };
    pdfPage?: { view: number[] };
  } | undefined;
}

function updateButtons() {
  btnAll.disabled = !selected;
  btnClear.disabled = btnSave.disabled = btnSaveHome.disabled = placed.length === 0;
}

function select(p: Placed | null) {
  if (editing && editing !== p) stopEdit();
  selected = p;
  for (const q of placed) q.el?.classList.toggle("selected", q === p);
  if (p?.text) {
    sizeInput.value = String(Math.round(p.text.size));
    colorInput.value = p.text.color;
  }
  updateButtons();
}

function remove(p: Placed) {
  if (editing === p) editing = null;
  touch();
  p.el?.remove();
  placed = placed.filter((q) => q !== p);
  if (selected === p) selected = null;
  updateButtons();
}

/** Positions one item's element over its page (creates it if needed). */
function draw(p: Placed) {
  const pv = pageView(p.page);
  if (!pv?.div || !pv.viewport) return;
  if (!p.el) p.el = makeElement(p);
  if (p.el.parentElement !== pv.div) pv.div.append(p.el);
  const vp = pv.viewport;
  const [x, y] = vp.convertToViewportPoint(p.cx, p.cy);
  const w = p.w * vp.scale;
  const h = p.h * vp.scale;
  const screenRot = vp.rotation - p.rot; // clockwise on screen
  Object.assign(p.el.style, {
    left: `${x - w / 2}px`,
    top: `${y - h / 2}px`,
    width: `${w}px`,
    height: `${h}px`,
    transform: `rotate(${screenRot}deg)`,
  });
  if (p.text) {
    const s = p.text.size * vp.scale;
    Object.assign((p.el.firstElementChild as HTMLElement).style, {
      fontSize: `${s}px`,
      lineHeight: `${s * LINE}px`,
      padding: `0 ${s * PAD}px`,
      color: COLORS[p.text.color].css,
    });
  }
}

// ---------------------------------------------------------------- text

let measureCtx: CanvasRenderingContext2D | null = null;

/** Box size in points for a text, measured with the same font the PDF gets. */
function measure(t: TextData): { w: number; h: number } {
  measureCtx ??= document.createElement("canvas").getContext("2d")!;
  measureCtx.font = `${t.size}px ${FONT}`;
  const lines = t.text.split("\n");
  const widest = Math.max(...lines.map((l) => measureCtx!.measureText(l).width));
  return { w: Math.max(widest, t.size * 0.5) + 2 * PAD * t.size, h: lines.length * LINE * t.size };
}

/** Resizes a text's box to its content, keeping the top-left corner where it is. */
function refit(p: Placed) {
  if (!p.text) return;
  const { w, h } = measure(p.text);
  const r = (p.rot * Math.PI) / 180;
  const dw = (w - p.w) / 2;
  const dh = (h - p.h) / 2;
  // Centre moves by dw along the text's x axis and -dh along its y axis (PDF y is up).
  p.cx += dw * Math.cos(r) + dh * Math.sin(r);
  p.cy += dw * Math.sin(r) - dh * Math.cos(r);
  p.w = w;
  p.h = h;
}

function textNode(p: Placed): HTMLElement {
  return p.el!.firstElementChild as HTMLElement;
}

/** Turns the text into an editable field. Enter finishes, Shift+Enter starts a new line. */
function startEdit(p: Placed) {
  if (!p.text || !p.el) return;
  if (editing && editing !== p) stopEdit();
  editing = p;
  select(p);
  const node = textNode(p);
  try {
    node.contentEditable = "plaintext-only";
  } catch {
    node.contentEditable = "true";
  }
  p.el.classList.add("editing");
  node.focus();
  const range = document.createRange();
  range.selectNodeContents(node);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function stopEdit() {
  const p = editing;
  if (!p?.el) return;
  editing = null;
  const node = textNode(p);
  node.contentEditable = "false";
  p.el.classList.remove("editing");
  window.getSelection()?.removeAllRanges();
  if (!p.text!.text.trim()) remove(p);
}

/** Applies the ribbon's size and colour to the selected text. */
function styleSelected() {
  const p = selected;
  if (!p?.text) return;
  p.text.size = Number(sizeInput.value) || p.text.size;
  p.text.color = colorInput.value as TextColor;
  touch();
  refit(p);
  draw(p);
}

function drawAll() {
  for (const p of placed) draw(p);
}

function makeElement(p: Placed): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "sig-item";
  let content: HTMLElement;
  if (p.text) {
    el.classList.add("sig-text");
    el.title = "Двойной щелчок — изменить текст";
    content = D.h("div", { className: "txt" }, p.text.text);
    content.style.fontFamily = FONT;
    content.addEventListener("input", () => {
      touch();
      p.text!.text = content.innerText.replace(/\r/g, "").replace(/\n+$/, "");
      refit(p);
      draw(p);
    });
    content.addEventListener("keydown", (e) => {
      // Keys belong to the text while typing: Home/End/arrows/Space must not page the document.
      // Shortcuts with Ctrl/Cmd (Ctrl+S) still reach the window.
      if (editing === p && !e.ctrlKey && !e.metaKey) e.stopPropagation();
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Escape") {
        e.preventDefault();
        stopEdit();
      }
    });
    content.addEventListener("blur", () => {
      if (editing === p) stopEdit();
    });
    el.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      startEdit(p);
    });
  } else {
    const img = document.createElement("img");
    imageUrl(p.sigId!).then((u) => (img.src = u));
    content = img;
  }
  const del = D.h("button", { className: "h h-del", title: "Убрать (Delete)", type: "button" }, "×");
  const rot = D.h("span", { className: "h h-rotate", title: "Повернуть (Shift — шагами по 15°)" });
  const res = D.h("span", { className: "h h-resize", title: p.text ? "Размер шрифта" : "Размер" });
  el.append(content, del, rot, res);

  del.addEventListener("pointerdown", (e) => e.stopPropagation());
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    remove(p);
  });

  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target === del) return;
    // While typing, clicks inside the text move the caret.
    if (editing === p && content.contains(e.target as Node)) return;
    e.preventDefault();
    e.stopPropagation();
    select(p);
    const pv = pageView(p.page);
    if (!pv) return;
    const vp = pv.viewport;
    const rect = pv.div.getBoundingClientRect();
    const [sx, sy] = vp.convertToViewportPoint(p.cx, p.cy);
    const mode = e.target === rot ? "rotate" : e.target === res ? "resize" : "move";
    const start = { x: e.clientX, y: e.clientY, cx: sx, cy: sy, w: p.w, h: p.h, size: p.text?.size ?? 0 };
    const startDist = Math.hypot(e.clientX - (rect.left + sx), e.clientY - (rect.top + sy)) || 1;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events have no capturable pointer */
    }

    const move = (ev: PointerEvent) => {
      touch();
      if (mode === "move") {
        const nx = Math.min(Math.max(start.cx + ev.clientX - start.x, 0), rect.width);
        const ny = Math.min(Math.max(start.cy + ev.clientY - start.y, 0), rect.height);
        [p.cx, p.cy] = vp.convertToPdfPoint(nx, ny);
      } else if (mode === "resize") {
        const d = Math.hypot(ev.clientX - (rect.left + sx), ev.clientY - (rect.top + sy));
        if (p.text) {
          // Scales the font about the centre; the box follows the text.
          p.text.size = Math.min(Math.max(start.size * (d / startDist), 4), 200);
          const { w, h } = measure(p.text);
          p.w = w;
          p.h = h;
          sizeInput.value = String(Math.round(p.text.size));
        } else {
          const k = Math.max(5 * MM / start.w, d / startDist);
          p.w = start.w * k;
          p.h = start.h * k;
        }
      } else {
        let deg = (Math.atan2(ev.clientY - (rect.top + sy), ev.clientX - (rect.left + sx)) * 180) / Math.PI + 90;
        if (ev.shiftKey) deg = Math.round(deg / 15) * 15;
        else if (Math.abs(((deg % 90) + 90) % 90) < 3 || Math.abs(((deg % 90) + 90) % 90) > 87) deg = Math.round(deg / 90) * 90;
        p.rot = vp.rotation - deg;
      }
      draw(p);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      if (mode === "resize" && p.sigId) {
        // Remember the size for next time.
        invoke("sig_update", { id: p.sigId, widthMm: p.w / MM }).then(() => refreshLibrary());
      }
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  });
  return el;
}

/** Puts text so the click lands at the start of its first line, upright as seen on screen. */
function placeTextAt(pageIndex: number, cx: number, cy: number, rot: number) {
  const text: TextData = {
    text: armedText ?? "",
    size: Number(sizeInput.value) || 12,
    color: (colorInput.value as TextColor) || "black",
  };
  const { w, h } = measure(text);
  const r = (rot * Math.PI) / 180;
  const along = w / 2; // along the text's x axis
  const up = (LINE * text.size) / 2 - h / 2; // along its y axis
  const p: Placed = {
    id: nextId++,
    text,
    page: pageIndex,
    cx: cx + along * Math.cos(r) - up * Math.sin(r),
    cy: cy + along * Math.sin(r) + up * Math.cos(r),
    w,
    h,
    rot,
  };
  placed.push(p);
  touch();
  draw(p);
  disarm();
  if (text.text) select(p);
  else startEdit(p);
}

function placeAt(pageIndex: number, clientX: number, clientY: number) {
  if (!armed && armedText === null) return;
  const pv = pageView(pageIndex);
  if (!pv) return;
  const rect = pv.div.getBoundingClientRect();
  const [cx, cy] = pv.viewport.convertToPdfPoint(clientX - rect.left, clientY - rect.top);
  if (!armed) {
    placeTextAt(pageIndex, cx, cy, pv.viewport.rotation);
    return;
  }
  const w = armed.width_mm * MM;
  const p: Placed = {
    id: nextId++,
    sigId: armed.id,
    page: pageIndex,
    cx,
    cy,
    w,
    h: w * armed.aspect,
    rot: pv.viewport.rotation, // upright as seen on screen
  };
  placed.push(p);
  touch();
  draw(p);
  select(p);
  arm(null);
}

/** Copies the selected item to every other page, at the same spot relative to the page. */
function toAllPages() {
  const src = selected;
  if (!src) return;
  const from = pageView(src.page)?.pdfPage?.view;
  if (!from) return;
  const rx = (src.cx - from[0]) / (from[2] - from[0]);
  const ry = (src.cy - from[1]) / (from[3] - from[1]);
  const count = host.viewer.pagesCount;
  let added = 0;
  for (let i = 0; i < count; i++) {
    const same = (q: Placed) => (src.text ? q.text?.text === src.text.text : q.sigId === src.sigId);
    if (i === src.page || placed.some((q) => q.page === i && same(q))) continue;
    const view = pageView(i)?.pdfPage?.view ?? from;
    placed.push({
      ...src,
      text: src.text && { ...src.text },
      id: nextId++,
      el: undefined,
      page: i,
      cx: view[0] + rx * (view[2] - view[0]),
      cy: view[1] + ry * (view[3] - view[1]),
    });
    added++;
  }
  if (added) touch();
  drawAll();
  updateButtons();
  host.toast(added ? `Добавлено на страниц: ${added}` : src.text ? "На всех страницах уже есть этот текст" : "На всех страницах уже есть эта подпись");
}

function clearAll() {
  for (const p of [...placed]) remove(p);
  disarm();
}

/** PDF matrix that maps the image's unit square to its place on the page. */
function matrixOf(p: Placed): number[] {
  const r = (p.rot * Math.PI) / 180;
  const a = p.w * Math.cos(r);
  const b = p.w * Math.sin(r);
  const c = -p.h * Math.sin(r);
  const d = p.h * Math.cos(r);
  return [a, b, c, d, p.cx - (a + c) / 2, p.cy - (b + d) / 2];
}

function placementOf(p: Placed) {
  const matrix = matrixOf(p);
  if (p.text) {
    const t = p.text;
    return {
      page: p.page,
      text: { text: t.text, size: t.size, w: p.w, h: p.h, pad: PAD * t.size, color: COLORS[t.color].rgb },
      matrix,
    };
  }
  return { page: p.page, sig_id: p.sigId, matrix };
}

/**
 * Saves the document with everything placed on it into a new file (the original is
 * never changed). Resolves true once the file is written, false if the user gave up.
 */
export function saveSigned(): Promise<boolean> {
  stopEdit();
  const doc = host.current();
  if (!placed.length) {
    host.toast("Пока нечего сохранять: поставь подпись, печать, текст или дату. Сохранение создаёт новый файл, оригинал не меняется.");
    return Promise.resolve(false);
  }
  if (!doc) {
    host.toast("Этот документ открыт не из файла, сохранить его с подписями нельзя.", true);
    return Promise.resolve(false);
  }
  if (D.busy()) return Promise.resolve(false);
  let resolveSaved!: (ok: boolean) => void;
  const result = new Promise<boolean>((r) => (resolveSaved = r));
  D.dialog.addEventListener("close", () => resolveSaved(false), { once: true });
  const pages = new Set(placed.map((p) => p.page)).size;
  const texts = placed.filter((p) => p.text).length;
  const stamps = placed.length - texts;
  const what = [stamps && `подписей и печатей: ${stamps}`, texts && `надписей: ${texts}`].filter(Boolean).join(", ");
  D.show(
    "Сохранить с подписями",
    [
      D.h("p", {}, `${what[0].toUpperCase()}${what.slice(1)} на ${pages} стр. Документ сохранится в новый файл, исходный не изменится.`),
      D.h(
        "fieldset",
        {},
        D.h("legend", {}, "Как вставить"),
        D.radio("sig-mode", "flat", "Впечатать в страницу", "как настоящая печать: в Acrobat её не сдвинуть и не удалить", true),
        D.radio("sig-mode", "annot", "Отдельным штампом", "можно двигать и удалять в Acrobat и других программах"),
      ),
    ],
    "Сохранить…",
    async () => {
      const asAnnot = D.checkedValue("sig-mode") === "annot";
      const out = await native.pickSavePath(native.joinPath(native.dirname(doc.path), `${D.stem(doc.path)}_подписано.pdf`));
      if (!out) return;
      const ok = await D.execute(
        "op_place",
        {
          input: doc.path,
          output: out,
          password: doc.password,
          placements: placed.map(placementOf),
          asAnnot,
        },
        (r) => [D.h("p", {}, `Вставлено: ${placed.length}.`), ...D.sizeSummary(r)],
        { openable: true },
      );
      if (ok) {
        dirty = false;
        resolveSaved(true);
      }
    },
  );
  return result;
}

/** Placed items that were not saved yet. */
export function hasUnsaved(): boolean {
  return dirty && placed.length > 0;
}

/**
 * Before the document goes away (window closes, another file opens): asks to save
 * unsaved placements. Resolves true when it is fine to go on.
 */
export async function confirmLeave(reason: "close" | "open"): Promise<boolean> {
  stopEdit();
  if (!hasUnsaved()) return true;
  if (D.busy()) {
    host.toast("Сначала закрой открытое окно.");
    return false;
  }
  const answer = await D.ask(
    "Сохранить изменения?",
    `Поставленные подписи и текст (${placed.length}) ещё не сохранены. Если не сохранить, они пропадут.`,
    "Сохранить…",
    reason === "close" ? "Закрыть без сохранения" : "Не сохранять",
  );
  if (answer === "cancel") return false;
  if (answer === "no") return true;
  const saved = await saveSigned();
  if (saved && reason === "open") D.close();
  return saved;
}

// ---------------------------------------------------------------- wiring

export function initSignatures(h: Host) {
  host = h;
  document.getElementById("btn-sig-library")!.addEventListener("click", libraryDialog);
  document.getElementById("btn-sig-add")!.addEventListener("click", importFlow);
  btnAll.addEventListener("click", toAllPages);
  btnClear.addEventListener("click", clearAll);
  btnSave.addEventListener("click", () => saveSigned());
  btnSaveHome.addEventListener("click", () => saveSigned());
  btnText.addEventListener("click", () => armText(""));
  btnDate.addEventListener("click", () => armText(today()));
  btnDate.title = `Поставить сегодняшнюю дату (${today()}): нажми и щёлкни по странице`;
  sizeInput.addEventListener("change", styleSelected);
  colorInput.addEventListener("change", styleSelected);

  const container = document.getElementById("viewerContainer")!;
  container.addEventListener("click", (e) => {
    if (!armed && armedText === null) {
      if (!(e.target as HTMLElement).closest(".sig-item")) select(null);
      return;
    }
    const pageDiv = (e.target as HTMLElement).closest<HTMLElement>(".page");
    if (!pageDiv) return;
    placeAt(Number(pageDiv.dataset.pageNumber) - 1, e.clientX, e.clientY);
  });
  window.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    const typing = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable;
    if (e.key === "Escape" && (armed || armedText !== null)) disarm();
    else if ((e.key === "Delete" || e.key === "Backspace") && selected && !typing) {
      e.preventDefault();
      remove(selected);
    }
  });

  for (const ev of ["pagerendered", "scalechanging", "rotationchanging", "pagesinit"]) {
    host.eventBus.on(ev, () => requestAnimationFrame(drawAll));
  }
  updateButtons();
  refreshLibrary().catch(() => {});
}

/** A new document was opened: stamps placed on the previous one are dropped. */
export function resetPlacements(): number {
  const n = placed.length;
  for (const p of placed) p.el?.remove();
  placed = [];
  selected = null;
  editing = null;
  dirty = false;
  disarm();
  updateButtons();
  return n;
}
