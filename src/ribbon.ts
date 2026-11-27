// Word-style ribbon: tabs with groups of big buttons. The ribbon can be collapsed
// to just the tab row (double-click a tab, the chevron, or Ctrl+F1); while collapsed,
// clicking a tab shows its panel over the page until a command runs or you click away.

const COLLAPSED_KEY = "pdf-manager:ribbon-collapsed";
const TAB_KEY = "pdf-manager:ribbon-tab";

const body = document.body;
const ribbon = document.getElementById("ribbon")!;
const tabs = [...document.querySelectorAll<HTMLButtonElement>(".tab")];
const panels = [...document.querySelectorAll<HTMLElement>(".panel")];
const toggleBtn = document.getElementById("btn-ribbon-toggle")!;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not critical */
  }
}

export function selectTab(name: string) {
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", String(on));
  }
  for (const p of panels) p.classList.toggle("active", p.dataset.panel === name);
  store(TAB_KEY, name);
}

function setCollapsed(collapsed: boolean) {
  body.classList.toggle("ribbon-collapsed", collapsed);
  body.classList.remove("ribbon-peek");
  toggleBtn.title = collapsed ? "Развернуть ленту (Ctrl+F1)" : "Свернуть ленту (Ctrl+F1)";
  store(COLLAPSED_KEY, collapsed ? "1" : "0");
}

export function toggleRibbon() {
  setCollapsed(!body.classList.contains("ribbon-collapsed"));
}

/** Hides a temporarily shown panel of a collapsed ribbon. */
export function closePeek() {
  body.classList.remove("ribbon-peek");
}

for (const t of tabs) {
  t.addEventListener("click", () => {
    const name = t.dataset.tab!;
    if (body.classList.contains("ribbon-collapsed")) {
      const sameOpen = body.classList.contains("ribbon-peek") && t.classList.contains("active");
      selectTab(name);
      body.classList.toggle("ribbon-peek", !sameOpen);
    } else {
      selectTab(name);
    }
  });
  t.addEventListener("dblclick", () => toggleRibbon());
}
toggleBtn.addEventListener("click", toggleRibbon);

// A command in a peeking panel closes it; so does clicking anywhere else.
ribbon.querySelector(".ribbon-body")!.addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("button")) closePeek();
});
document.addEventListener("mousedown", (e) => {
  if (!ribbon.contains(e.target as Node)) closePeek();
});

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "F1") {
    e.preventDefault();
    toggleRibbon();
  } else if (e.key === "Escape") {
    closePeek();
  }
});

selectTab(load(TAB_KEY) ?? "home");
setCollapsed(load(COLLAPSED_KEY) === "1");
