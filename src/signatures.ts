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

/** A stamp on a page. Centre and size in PDF points; `rot` = counter-clockwise degrees in PDF space. */
interface Placed {
  id: number;
  sigId: string;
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
let armed: SigItem | null = null;

const gallery = document.getElementById("sig-gallery")!;
const btnAll = document.getElementById("btn-sig-all-pages") as HTMLButtonElement;
const btnClear = document.getElementById("btn-sig-clear") as HTMLButtonElement;
const btnSave = document.getElementById("btn-sig-save") as HTMLButtonElement;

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
  document.body.classList.toggle("sig-placing", !!armed);
  for (const b of gallery.querySelectorAll<HTMLElement>(".sig-thumb")) b.classList.toggle("armed", b.dataset.id === armed?.id);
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
  btnClear.disabled = btnSave.disabled = placed.length === 0;
}

function select(p: Placed | null) {
  selected = p;
  for (const q of placed) q.el?.classList.toggle("selected", q === p);
  updateButtons();
}

function remove(p: Placed) {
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
}

function drawAll() {
  for (const p of placed) draw(p);
}

function makeElement(p: Placed): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "sig-item";
  const img = document.createElement("img");
  imageUrl(p.sigId).then((u) => (img.src = u));
  const del = D.h("button", { className: "h h-del", title: "Убрать (Delete)", type: "button" }, "×");
  const rot = D.h("span", { className: "h h-rotate", title: "Повернуть (Shift — шагами по 15°)" });
  const res = D.h("span", { className: "h h-resize", title: "Размер" });
  el.append(img, del, rot, res);

  del.addEventListener("pointerdown", (e) => e.stopPropagation());
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    remove(p);
  });

  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target === del) return;
    e.preventDefault();
    e.stopPropagation();
    select(p);
    const pv = pageView(p.page);
    if (!pv) return;
    const vp = pv.viewport;
    const rect = pv.div.getBoundingClientRect();
    const [sx, sy] = vp.convertToViewportPoint(p.cx, p.cy);
    const mode = e.target === rot ? "rotate" : e.target === res ? "resize" : "move";
    const start = { x: e.clientX, y: e.clientY, cx: sx, cy: sy, w: p.w, h: p.h };
    const startDist = Math.hypot(e.clientX - (rect.left + sx), e.clientY - (rect.top + sy)) || 1;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events have no capturable pointer */
    }

    const move = (ev: PointerEvent) => {
      if (mode === "move") {
        const nx = Math.min(Math.max(start.cx + ev.clientX - start.x, 0), rect.width);
        const ny = Math.min(Math.max(start.cy + ev.clientY - start.y, 0), rect.height);
        [p.cx, p.cy] = vp.convertToPdfPoint(nx, ny);
      } else if (mode === "resize") {
        const d = Math.hypot(ev.clientX - (rect.left + sx), ev.clientY - (rect.top + sy));
        const k = Math.max(5 * MM / start.w, d / startDist);
        p.w = start.w * k;
        p.h = start.h * k;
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
      if (mode === "resize") {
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

function placeAt(pageIndex: number, clientX: number, clientY: number) {
  if (!armed) return;
  const pv = pageView(pageIndex);
  if (!pv) return;
  const rect = pv.div.getBoundingClientRect();
  const [cx, cy] = pv.viewport.convertToPdfPoint(clientX - rect.left, clientY - rect.top);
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
    if (i === src.page || placed.some((q) => q.page === i && q.sigId === src.sigId)) continue;
    const view = pageView(i)?.pdfPage?.view ?? from;
    placed.push({
      ...src,
      id: nextId++,
      el: undefined,
      page: i,
      cx: view[0] + rx * (view[2] - view[0]),
      cy: view[1] + ry * (view[3] - view[1]),
    });
    added++;
  }
  drawAll();
  updateButtons();
  host.toast(added ? `Добавлено на страниц: ${added}` : "На всех страницах уже есть эта подпись");
}

function clearAll() {
  for (const p of [...placed]) remove(p);
  arm(null);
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

function saveSigned() {
  const doc = host.current();
  if (!doc || !placed.length) return;
  const pages = new Set(placed.map((p) => p.page)).size;
  D.show(
    "Сохранить с подписями",
    [
      D.h("p", {}, `Подписей и печатей: ${placed.length} на ${pages} стр. Документ сохранится в новый файл, исходный не изменится.`),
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
      D.execute(
        "op_place",
        {
          input: doc.path,
          output: out,
          password: doc.password,
          placements: placed.map((p) => ({ page: p.page, sig_id: p.sigId, matrix: matrixOf(p) })),
          asAnnot,
        },
        (r) => [D.h("p", {}, `Вставлено: ${placed.length}.`), ...D.sizeSummary(r)],
        { openable: true },
      );
    },
  );
}

// ---------------------------------------------------------------- wiring

export function initSignatures(h: Host) {
  host = h;
  document.getElementById("btn-sig-library")!.addEventListener("click", libraryDialog);
  document.getElementById("btn-sig-add")!.addEventListener("click", importFlow);
  btnAll.addEventListener("click", toAllPages);
  btnClear.addEventListener("click", clearAll);
  btnSave.addEventListener("click", saveSigned);

  const container = document.getElementById("viewerContainer")!;
  container.addEventListener("click", (e) => {
    if (!armed) {
      if (!(e.target as HTMLElement).closest(".sig-item")) select(null);
      return;
    }
    const pageDiv = (e.target as HTMLElement).closest<HTMLElement>(".page");
    if (!pageDiv) return;
    placeAt(Number(pageDiv.dataset.pageNumber) - 1, e.clientX, e.clientY);
  });
  window.addEventListener("keydown", (e) => {
    const typing = e.target instanceof HTMLInputElement;
    if (e.key === "Escape" && armed) arm(null);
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
  arm(null);
  updateButtons();
  return n;
}
