// The "Инструменты" tab: merge, split, two kinds of compression and rasterizing.
// Each tool opens one dialog that goes options → progress → result. The work runs
// natively (src-tauri/native/*.c); originals are never modified.
import * as native from "./native";

export interface CurrentDoc {
  path: string;
  password: string | null;
  pages: number;
}

interface ToolsHost {
  current(): CurrentDoc | null;
  openPath(path: string): void;
}

let host: ToolsHost;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const dlg = $<HTMLDialogElement>("tool-dialog");
const titleEl = $("tool-title");
const bodyEl = $("tool-body");
const progressEl = $("tool-progress");
const progressBar = $("tool-progress-bar");
const progressText = $("tool-progress-text");
const errorEl = $("tool-error");
const runBtn = $<HTMLButtonElement>("tool-run");
const cancelBtn = $<HTMLButtonElement>("tool-cancel");
const secondaryBtn = $<HTMLButtonElement>("tool-secondary");

let running: { cancel: () => void } | null = null;
let onRun: (() => void) | null = null;
let onSecondary: (() => void) | null = null;
/** Set while the merge dialog is open: dropped files go into its list. */
let dropHandler: ((paths: string[]) => void) | null = null;

// ---------------------------------------------------------------- dialog plumbing

type Props = Record<string, string | number | boolean | undefined>;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "style") el.setAttribute("style", String(v));
    else (el as unknown as Record<string, unknown>)[k] = v;
  }
  el.append(...kids);
  return el;
}

function showDialog(title: string, content: Node[], runLabel: string, run: () => void) {
  titleEl.textContent = title;
  bodyEl.replaceChildren(...content);
  bodyEl.hidden = false;
  progressEl.hidden = true;
  errorEl.hidden = true;
  runBtn.hidden = false;
  runBtn.disabled = false;
  runBtn.textContent = runLabel;
  cancelBtn.textContent = "Отмена";
  secondaryBtn.hidden = true;
  onRun = run;
  onSecondary = null;
  if (!dlg.open) dlg.showModal();
}

function setRunEnabled(on: boolean) {
  runBtn.disabled = !on;
}

function showError(text: string) {
  errorEl.textContent = text;
  errorEl.hidden = false;
}

function closeDialog() {
  if (running) return;
  dropHandler = null;
  dlg.classList.remove("drop-target");
  dlg.close();
}

runBtn.addEventListener("click", () => onRun?.());
secondaryBtn.addEventListener("click", () => onSecondary?.());
cancelBtn.addEventListener("click", () => {
  if (running) {
    running.cancel();
    cancelBtn.disabled = true;
    progressText.textContent = "Останавливаю…";
  } else closeDialog();
});
dlg.addEventListener("cancel", (e) => {
  e.preventDefault(); // Esc: same as the Cancel button
  cancelBtn.click();
});

const fmtBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2).replace(".", ",")} ГБ`
  : n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(".", ",")} МБ`
  : `${Math.max(1, Math.round(n / 1e3))} КБ`;

const stem = (path: string) => native.basename(path).replace(/\.pdf$/i, "");

function friendlyError(raw: string): string {
  if (/password required/i.test(raw))
    return "Файл защищён паролем. Открой его в программе (введя пароль) и запусти операцию оттуда.";
  if (/JPEG allows at most/i.test(raw))
    return "Страница слишком большая для JPEG при таком разрешении (максимум 65 500 точек по стороне). Выбери меньше dpi или сжатие «Без потерь».";
  if (/out of memory|malloc|too large/i.test(raw))
    return "Не хватило памяти для такой большой страницы. Попробуй меньшее разрешение.";
  if (/cannot open|No such file/i.test(raw)) return `Не удалось открыть файл.\n${raw}`;
  return raw;
}

/**
 * Runs a native operation with a progress bar and then shows the result.
 * `describe` turns the result into the summary line(s). Resolves true on success.
 */
async function execute(
  command: string,
  args: Record<string, unknown>,
  describe: (r: native.OpResult) => Node[],
  opts: { openable: boolean },
): Promise<boolean> {
  bodyEl.hidden = true;
  errorEl.hidden = true;
  progressEl.hidden = false;
  progressBar.style.width = "0";
  progressBar.classList.add("indeterminate");
  progressText.textContent = "Работаю…";
  runBtn.hidden = true;
  cancelBtn.textContent = "Остановить";
  cancelBtn.disabled = false;
  secondaryBtn.hidden = true;

  const started = performance.now();
  const op = native.runOperation(command, args, (done, total) => {
    if (total > 0) {
      progressBar.classList.remove("indeterminate");
      progressBar.style.width = `${Math.min(100, (done / total) * 100)}%`;
      progressText.textContent = total > 1 ? `${Math.min(done + 1, total)} из ${total}` : "Работаю…";
    }
  });
  running = op;
  let result: native.OpResult;
  try {
    result = await op.result;
  } catch (err) {
    running = null;
    cancelBtn.disabled = false;
    progressEl.hidden = true;
    const msg = String(err);
    if (msg === "cancelled") {
      closeDialog();
      return false;
    }
    bodyEl.hidden = false;
    runBtn.hidden = false;
    cancelBtn.textContent = "Закрыть";
    showError(friendlyError(msg));
    return false;
  }
  running = null;
  cancelBtn.disabled = false;

  const secs = (performance.now() - started) / 1000;
  progressEl.hidden = true;
  bodyEl.hidden = false;
  bodyEl.replaceChildren(
    ...describe(result),
    h("p", { className: "note" }, `Заняло ${secs < 1 ? "меньше секунды" : `${secs.toFixed(1).replace(".", ",")} с`}. Исходные файлы не изменились.`),
  );
  titleEl.textContent = "Готово";
  cancelBtn.textContent = "Закрыть";

  const first = result.outputs[0];
  secondaryBtn.hidden = false;
  secondaryBtn.textContent = "Показать в папке";
  onSecondary = () => native.revealInFolder(first);
  if (opts.openable && result.outputs.length === 1) {
    runBtn.hidden = false;
    runBtn.disabled = false;
    runBtn.textContent = "Открыть результат";
    onRun = () => {
      closeDialog();
      host.openPath(first);
    };
  }
  return true;
}

/** A question with three answers: the main button, the secondary one, or Cancel / Esc. */
function ask(title: string, text: string, yes: string, no: string): Promise<"yes" | "no" | "cancel"> {
  return new Promise((resolve) => {
    let answer: "yes" | "no" | "cancel" = "cancel";
    showDialog(title, [h("p", {}, text)], yes, () => {
      answer = "yes";
      closeDialog();
    });
    secondaryBtn.hidden = false;
    secondaryBtn.textContent = no;
    onSecondary = () => {
      answer = "no";
      closeDialog();
    };
    dlg.addEventListener("close", () => resolve(answer), { once: true });
    runBtn.focus();
  });
}

function sizeSummary(r: native.OpResult): Node[] {
  const saved = r.bytes_in > 0 ? Math.round((1 - r.bytes_out / r.bytes_in) * 100) : 0;
  const delta = saved > 0 ? ` (−${saved} %)` : saved < 0 ? ` (+${-saved} %)` : "";
  return [
    h("p", { className: "result-big" }, `${fmtBytes(r.bytes_in)} → ${fmtBytes(r.bytes_out)}${delta}`),
    h("p", { className: "path", title: r.outputs[0] }, native.basename(r.outputs[0])),
  ];
}

/** The open document, or a PDF the user picks now. */
async function chooseSource(): Promise<CurrentDoc | null> {
  const cur = host.current();
  if (cur) return cur;
  const [path] = await native.pickPdfs();
  if (!path) return null;
  const pages = (await native.pageSizes(path).catch(() => [])).length;
  return { path, password: null, pages };
}

function radio(name: string, value: string, label: string, hint: string, checked = false) {
  const input = h("input", { type: "radio", name, value, checked });
  return h("label", { className: "opt" }, input, h("span", {}, label, hint ? h("small", {}, hint) : ""));
}

function checkedValue(name: string): string {
  return (bodyEl.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value) ?? "";
}

// ---------------------------------------------------------------- merge

async function toolMerge() {
  const files: string[] = [];
  const cur = host.current();
  if (cur) files.push(cur.path);

  const list = h("ul", { className: "file-list" });
  const render = () => {
    list.replaceChildren();
    if (!files.length) {
      list.append(h("li", { className: "empty" }, "Добавь файлы кнопкой ниже или перетащи их в окно"));
    }
    files.forEach((f, i) => {
      const btn = (label: string, path: string, fn: () => void, disabled = false) => {
        const b = h("button", { className: "icon", title: label, type: "button", disabled });
        b.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}"/></svg>`;
        b.addEventListener("click", () => {
          fn();
          render();
        });
        return b;
      };
      list.append(
        h(
          "li",
          {},
          h("span", { className: "num" }, `${i + 1}.`),
          h("span", { className: "name", title: f }, native.basename(f)),
          btn("Выше", "M18 15l-6-6-6 6", () => files.splice(i - 1, 0, ...files.splice(i, 1)), i === 0),
          btn("Ниже", "M6 9l6 6 6-6", () => files.splice(i + 1, 0, ...files.splice(i, 1)), i === files.length - 1),
          btn("Убрать", "M6 6l12 12M18 6L6 18", () => files.splice(i, 1)),
        ),
      );
    });
    setRunEnabled(files.length >= 2);
  };

  const add = (paths: string[]) => {
    files.push(...paths);
    render();
  };
  const addBtn = h("button", { type: "button" }, "Добавить файлы…");
  addBtn.addEventListener("click", async () => add(await native.pickPdfs()));

  showDialog(
    "Объединить PDF",
    [
      h("p", {}, "Файлы склеятся по порядку списка. Порядок меняется стрелками."),
      list,
      h("div", { className: "row" }, addBtn),
    ],
    "Объединить…",
    async () => {
      const out = await native.pickSavePath(
        native.joinPath(native.dirname(files[0]), `${stem(files[0])}_объединено.pdf`),
      );
      if (!out) return;
      dropHandler = null;
      execute("op_merge", { inputs: files, output: out }, (r) => [
        h("p", {}, `Склеено файлов: ${files.length}.`),
        ...sizeSummary(r),
      ], { openable: true });
    },
  );
  dropHandler = add;
  dlg.classList.add("drop-target");
  render();
}

// ---------------------------------------------------------------- split

function parseRanges(text: string, pages: number): [number, number][] | string {
  const parts: [number, number][] = [];
  for (const raw of text.split(/[,;]/)) {
    const t = raw.trim();
    if (!t) continue;
    const m = /^(\d+)?\s*[-–—]\s*(\d+)?$/.exec(t) ?? /^(\d+)$/.exec(t);
    if (!m) return `Не понимаю «${t}». Пример: 1-3, 4, 5-`;
    let a: number, b: number;
    if (m.length === 2) a = b = Number(m[1]);
    else {
      a = m[1] ? Number(m[1]) : 1;
      b = m[2] ? Number(m[2]) : pages;
    }
    if (a < 1 || b > pages || a > b) return `Диапазон «${t}» вне документа (страниц: ${pages}).`;
    parts.push([a, b]);
  }
  return parts.length ? parts : "Укажи хотя бы один диапазон.";
}

async function toolSplit() {
  const src = await chooseSource();
  if (!src) return;
  const pages = src.pages;
  let outDir = native.dirname(src.path);

  const everyN = h("input", { type: "number", min: "1", max: String(pages), value: "1", style: "width:70px" });
  const ranges = h("input", { type: "text", placeholder: "1-3, 4, 5-", className: "grow" });
  const summary = h("p", { className: "note" });
  const dirLabel = h("span", { className: "grow path", title: outDir }, outDir);
  const dirBtn = h("button", { type: "button" }, "Изменить…");
  dirBtn.addEventListener("click", async () => {
    const d = await native.pickFolder(outDir);
    if (d) {
      outDir = d;
      dirLabel.textContent = d;
      dirLabel.title = d;
    }
  });

  const compute = (): [number, number][] | string => {
    const mode = checkedValue("split-mode");
    if (mode === "ranges") return parseRanges(ranges.value, pages);
    const n = mode === "each" ? 1 : Math.max(1, Math.floor(Number(everyN.value) || 1));
    const out: [number, number][] = [];
    for (let a = 1; a <= pages; a += n) out.push([a, Math.min(pages, a + n - 1)]);
    return out;
  };
  const update = () => {
    const r = compute();
    if (typeof r === "string") {
      summary.textContent = r;
      summary.className = "warn";
      setRunEnabled(false);
    } else {
      summary.textContent = `Получится файлов: ${r.length} (${stem(src.path)}_стр….pdf)`;
      summary.className = "note";
      setRunEnabled(r.length > 0);
    }
  };

  const modes = h(
    "fieldset",
    {},
    h("legend", {}, `Как делить (страниц в документе: ${pages})`),
    radio("split-mode", "each", "Каждая страница — отдельный файл", "", true),
    h("label", { className: "opt" }, h("input", { type: "radio", name: "split-mode", value: "every" }), h("span", {}, "По ", everyN, " стр. в файле")),
    h("label", { className: "opt" }, h("input", { type: "radio", name: "split-mode", value: "ranges" }), h("span", { className: "grow" }, "По диапазонам: ", ranges)),
  );
  modes.addEventListener("change", update);
  everyN.addEventListener("input", () => {
    (modes.querySelector('input[value="every"]') as HTMLInputElement).checked = true;
    update();
  });
  ranges.addEventListener("input", () => {
    (modes.querySelector('input[value="ranges"]') as HTMLInputElement).checked = true;
    update();
  });

  showDialog(
    "Разделить PDF",
    [
      h("p", { className: "path", title: src.path }, native.basename(src.path)),
      modes,
      h("div", { className: "row" }, h("span", {}, "Куда"), dirLabel, dirBtn),
      summary,
    ],
    "Разделить",
    () => {
      const parts = compute();
      if (typeof parts === "string") return;
      execute(
        "op_split",
        { input: src.path, password: src.password, parts, outDir, baseName: stem(src.path) },
        (r) => [
          h("p", { className: "result-big" }, `Файлов: ${r.outputs.length}`),
          h("p", { className: "path", title: outDir }, outDir),
        ],
        { openable: false },
      );
    },
  );
  update();
}

// ---------------------------------------------------------------- compress

async function toolCompressLossless() {
  const src = await chooseSource();
  if (!src) return;
  showDialog(
    "Сжать без потерь",
    [
      h("p", { className: "path", title: src.path }, native.basename(src.path)),
      h("p", {}, "Удаляет неиспользуемые и повторяющиеся объекты и заново упаковывает данные. Ни одна картинка, буква или вектор не меняется."),
      h("p", { className: "note" }, "Обычно экономит 5–30 %. Если файл уже хорошо упакован, размер почти не изменится."),
    ],
    "Сжать…",
    async () => {
      const out = await native.pickSavePath(native.joinPath(native.dirname(src.path), `${stem(src.path)}_сжато.pdf`));
      if (!out) return;
      execute("op_compress", { input: src.path, output: out, password: src.password, imageDpi: 0, jpegQuality: 0 }, sizeSummary, { openable: true });
    },
  );
}

async function toolCompressLossy() {
  const src = await chooseSource();
  if (!src) return;
  const presets: Record<string, [number, number]> = { email: [96, 70], screen: [150, 80], print: [300, 90] };
  showDialog(
    "Уменьшить картинки",
    [
      h("p", { className: "path", title: src.path }, native.basename(src.path)),
      h(
        "fieldset",
        {},
        h("legend", {}, "Для чего файл"),
        radio("preset", "email", "Почта и мессенджеры", "96 dpi, JPEG 70: самый маленький файл"),
        radio("preset", "screen", "Экран и презентации", "150 dpi, JPEG 80: хорошо на любом мониторе", true),
        radio("preset", "print", "Офисная печать", "300 dpi, JPEG 90: печать без видимых потерь"),
      ),
      h("p", { className: "note" }, "Картинки, которые на странице чётче выбранного dpi, уменьшаются и пережимаются в JPEG. Текст и векторы не трогаются. Служебные данные Illustrator и Photoshop удаляются, поэтому в Illustrator файл откроется без слоёв."),
    ],
    "Сжать…",
    async () => {
      const key = checkedValue("preset") || "screen";
      const [dpi, q] = presets[key];
      const out = await native.pickSavePath(native.joinPath(native.dirname(src.path), `${stem(src.path)}_${dpi}dpi.pdf`));
      if (!out) return;
      execute("op_compress", { input: src.path, output: out, password: src.password, imageDpi: dpi, jpegQuality: q }, sizeSummary, { openable: true });
    },
  );
}

// ---------------------------------------------------------------- rasterize

async function toolRasterize() {
  const src = await chooseSource();
  if (!src) return;
  const sizes = await native.pageSizes(src.path).catch(() => [] as [number, number][]);
  const largest = sizes.reduce<[number, number]>((m, s) => (s[0] * s[1] > m[0] * m[1] ? s : m), [0, 0]);

  const dpiSel = h("select", {});
  for (const d of [150, 200, 300, 400, 600]) dpiSel.append(h("option", { value: String(d), selected: d === 300 }, `${d} dpi`));
  const estimate = h("p", { className: "note" });

  const update = () => {
    const dpi = Number(dpiSel.value);
    const jpeg = checkedValue("compression") !== "zip";
    if (!largest[0]) {
      estimate.textContent = "";
      return;
    }
    const w = Math.round((largest[0] / 72) * dpi);
    const hgt = Math.round((largest[1] / 72) * dpi);
    const mm = (pt: number) => Math.round((pt / 72) * 25.4);
    estimate.textContent = `Самая большая страница: ${mm(largest[0])} × ${mm(largest[1])} мм → ${w.toLocaleString("ru")} × ${hgt.toLocaleString("ru")} точек.`;
    estimate.className = "note";
    if (jpeg && (w > 65500 || hgt > 65500)) {
      estimate.textContent += " Для JPEG это слишком много: выбери меньше dpi или «Без потерь».";
      estimate.className = "warn";
    }
  };

  const body = [
    h("p", { className: "path", title: src.path }, native.basename(src.path)),
    h("p", {}, "Каждая страница превратится в одну картинку: все слои, векторы, прозрачности и шрифты склеятся. Вылеты и обрезной формат (TrimBox/BleedBox) сохранятся."),
    h("div", { className: "row" }, h("span", {}, "Разрешение"), dpiSel),
    h(
      "fieldset",
      {},
      h("legend", {}, "Цвет"),
      radio("color", "cmyk", "CMYK — для типографии", "", true),
      radio("color", "rgb", "RGB — для экрана", ""),
    ),
    h(
      "fieldset",
      {},
      h("legend", {}, "Сжатие картинки"),
      radio("compression", "zip", "Без потерь (ZIP)", "как у «растрированных» файлов из Illustrator; файл больше", true),
      radio("compression", "95", "JPEG, максимальное качество", "в несколько раз меньше, на глаз не отличить"),
      radio("compression", "85", "JPEG, высокое качество", "для экрана и почты"),
    ),
    estimate,
    h("p", { className: "note" }, "Текст в результате перестанет выделяться и искаться. Плашечные цвета (Pantone) переведутся в CMYK. Большие баннеры обрабатываются полосами, поэтому памяти хватит, но это может занять до минуты."),
  ];

  const form = h("div", {}, ...body);
  form.addEventListener("change", update);
  showDialog("Растрировать", [form], "Растрировать…", async () => {
    const dpi = Number(dpiSel.value);
    const cmyk = checkedValue("color") !== "rgb";
    const comp = checkedValue("compression");
    const jpegQuality = comp === "zip" ? 0 : Number(comp);
    const out = await native.pickSavePath(
      native.joinPath(native.dirname(src.path), `${stem(src.path)}_растр_${dpi}dpi${cmyk ? "" : "_rgb"}.pdf`),
    );
    if (!out) return;
    execute(
      "op_rasterize",
      { input: src.path, output: out, password: src.password, dpi, cmyk, jpegQuality },
      sizeSummary,
      { openable: true },
    );
  });
  update();
}

// ---------------------------------------------------------------- wiring

const TOOLS: Record<string, () => void> = {
  merge: toolMerge,
  split: toolSplit,
  "compress-lossless": toolCompressLossless,
  "compress-lossy": toolCompressLossy,
  rasterize: toolRasterize,
};

export function initTools(toolsHost: ToolsHost) {
  host = toolsHost;
  for (const btn of document.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
    btn.addEventListener("click", () => {
      if (!native.isTauri) {
        alert("Инструменты работают только в приложении, не в браузере.");
        return;
      }
      TOOLS[btn.dataset.tool!]?.();
    });
  }
}

/** Files dropped while the merge dialog is open are added to it. Returns true if taken. */
export function takeDroppedFiles(paths: string[]): boolean {
  if (!dlg.open || !dropHandler) return false;
  dropHandler(paths);
  return true;
}

// ---------------------------------------------------------------- shared with signatures.ts

/** The tool dialog, for other modules that need the same options → progress → result flow. */
export const toolDialog = {
  h,
  show: showDialog,
  close: closeDialog,
  error: showError,
  setRunEnabled,
  setSecondary(label: string | null, fn: (() => void) | null = null) {
    secondaryBtn.hidden = !label;
    secondaryBtn.textContent = label ?? "";
    onSecondary = fn;
  },
  execute,
  ask,
  /** True while an operation runs or a dialog is open. */
  busy: () => dlg.open,
  dialog: dlg,
  sizeSummary,
  radio,
  checkedValue,
  stem,
};
