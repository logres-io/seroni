import { h, id, signal, signalAttr, type Child, type Html } from "@seroni/views";
import { cls, orDefault } from "./kit.ts";

/** One trigger of a {@link Tabs} or {@link TabList}. */
export interface TabItem {
  /** An id fragment (`[A-Za-z][A-Za-z0-9_-]*`): part of the panel id and of the trigger's expression. */
  readonly value: string;
  readonly label: string;
}

const TAB_TRIGGER =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background text-muted-foreground hover:bg-foreground/5 hover:text-foreground aria-[current=page]:bg-foreground/10 aria-[current=page]:text-foreground aria-[current=page]:hover:bg-foreground/10";

// the same with the selected look on aria-selected (the ARIA pattern) instead of aria-current
const TAB_LIST_TRIGGER =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background text-muted-foreground hover:bg-foreground/5 hover:text-foreground aria-selected:bg-foreground/10 aria-selected:text-foreground aria-selected:hover:bg-foreground/10";

// moves focus and selection with the arrow keys, Home and End (automatic activation)
const TAB_LIST_KEYS =
  "const t = [...el.querySelectorAll('[role=tab]')]; const i = t.indexOf(document.activeElement); const k = evt.key; const n = k === 'ArrowRight' ? (i + 1) % t.length : k === 'ArrowLeft' ? (i - 1 + t.length) % t.length : k === 'Home' ? 0 : k === 'End' ? t.length - 1 : -1; if (i >= 0 && n >= 0) { evt.preventDefault(); t[n].focus(); t[n].click() }";

const LIST = "inline-flex w-fit items-center gap-1 rounded-lg border border-border p-1";

function selectedOf(selected: string | undefined, tabs: readonly TabItem[]): string {
  if (selected) return id(selected);
  const first = tabs[0];
  return first === undefined ? "" : id(first.value);
}

function isExpr(sig: string, value: string): string {
  return `$${signal(sig)} === '${id(value)}'`;
}

/** tabs.md's props (client tabs); one signal holds the selected value, the panels are slots by tab value. */
export interface TabsProps {
  readonly signal: string;
  readonly tabs?: readonly TabItem[];
  /** The initial tab (default: the first). */
  readonly selected?: string;
  readonly listClass?: string;
  readonly class?: string;
  readonly panels?: Readonly<Record<string, Child>>;
}

/** tabs.md (client tabs): a trigger row and one panel per tab. */
export function Tabs(p: TabsProps): Html {
  const tabs = p.tabs ?? [];
  const selected = selectedOf(p.selected, tabs);
  const panelId = (value: string): string => `${signal(p.signal)}-${id(value)}`;
  return h(
    "div",
    { class: cls("flex flex-col gap-4", p.class), [`data-signals:${signalAttr(p.signal)}`]: `'${selected}'` },
    h(
      "div",
      { class: cls(LIST, p.listClass) },
      tabs.map((t) =>
        h(
          "a",
          {
            href: `#${panelId(t.value)}`,
            class: TAB_TRIGGER,
            "data-attr:aria-current": `${isExpr(p.signal, t.value)} && 'page'`,
            "data-on:click__prevent": `$${signal(p.signal)} = '${id(t.value)}'`,
          },
          t.label,
        ),
      ),
    ),
    tabs.map((t) =>
      h(
        "div",
        { id: panelId(t.value), "data-show": isExpr(p.signal, t.value), style: id(t.value) === selected ? undefined : "display: none" },
        p.panels?.[id(t.value)],
      ),
    ),
  );
}

/** tab-list.md's props: the ARIA tab pattern with the selected tab kept in the URL. */
export interface TabListProps {
  /** Derives the tab and panel ids: `{id}-tab-{value}`, `{id}-panel-{value}`. */
  readonly id: string;
  /** Holds the selected value (camelCase, unique per page). */
  readonly signal: string;
  /** Names the tablist (`aria-label`). */
  readonly label?: string;
  readonly tabs?: readonly TabItem[];
  /** The initial tab (default: the first). */
  readonly selected?: string;
  /** The query parameter the active tab is written to (default `"tab"`). */
  readonly param?: string;
  readonly listClass?: string;
  readonly class?: string;
  readonly panels?: Readonly<Record<string, Child>>;
}

/** tab-list.md. */
export function TabList(p: TabListProps): Html {
  const tabs = p.tabs ?? [];
  const selected = selectedOf(p.selected, tabs);
  const param = id(orDefault(p.param, "tab"));
  const tabId = (value: string): string => `${id(p.id)}-tab-${id(value)}`;
  const panelId = (value: string): string => `${id(p.id)}-panel-${id(value)}`;
  const selectExpr = (value: string): string =>
    `$${signal(p.signal)} = '${id(value)}'; const u = new URL(location.href); u.searchParams.set('${param}', '${id(value)}'); history.replaceState(null, '', u)`;
  return h(
    "div",
    { class: cls("flex flex-col gap-4", p.class), [`data-signals:${signalAttr(p.signal)}`]: `'${selected}'` },
    h(
      "div",
      { role: "tablist", "aria-label": p.label, class: cls(LIST, p.listClass), "data-on:keydown": TAB_LIST_KEYS },
      tabs.map((t) => {
        const on = t.value === selected;
        return h(
          "a",
          {
            role: "tab",
            id: tabId(t.value),
            href: `?${param}=${id(t.value)}`,
            "aria-controls": panelId(t.value),
            "aria-selected": on ? "true" : "false",
            tabindex: on ? "0" : "-1",
            class: TAB_LIST_TRIGGER,
            "data-attr:aria-selected": `${isExpr(p.signal, t.value)} ? 'true' : 'false'`,
            "data-attr:tabindex": `${isExpr(p.signal, t.value)} ? 0 : -1`,
            "data-on:click__prevent": selectExpr(t.value),
          },
          t.label,
        );
      }),
    ),
    tabs.map((t) =>
      h(
        "div",
        {
          role: "tabpanel",
          id: panelId(t.value),
          "aria-labelledby": tabId(t.value),
          tabindex: "0",
          "data-show": isExpr(p.signal, t.value),
          style: t.value === selected ? undefined : "display: none",
        },
        p.panels?.[id(t.value)],
      ),
    ),
  );
}
