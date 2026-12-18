import { fragment, h, id, signal, signalAttr, withContext, type Attrs, type Child, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { cls, oneOf, spread } from "./kit.ts";
import { some } from "./shared.ts";
import type { Orientation } from "./surface.ts";
import { LocalTime } from "./time.ts";

/** One step of a stepper (stepper.md, "step"). */
export interface Step {
  /** Names the step; `StepperProps.current` refers to it. */
  readonly value?: string;
  readonly title?: string;
  readonly description?: string;
  /** Where a completed step links to; the current and upcoming steps are never links. */
  readonly href?: string;
}

/** stepper.md's props. */
export interface StepperProps {
  /** The list's aria-label. */
  readonly label?: string;
  readonly steps?: readonly Step[];
  /** The `value` of the current step; empty, or a value no step has, leaves every step upcoming. */
  readonly current?: string;
  /** Marks every step complete. */
  readonly complete?: boolean;
  readonly orientation?: Orientation;
  readonly class?: string;
}

type StepState = "complete" | "current" | "upcoming";

function stepState(p: StepperProps, i: number, current: number): StepState {
  if (p.complete === true || (current >= 0 && i < current)) return "complete";
  if (i === current) return "current";
  return "upcoming";
}

function stepBody(i: number, s: Step, state: StepState): Html {
  return withContext((cx) =>
    fragment(
      h("span", { class: "fc-step-marker", "aria-hidden": "true" }, state === "complete" ? Icon({ name: "check", class: "size-4" }) : String(i + 1)),
      h(
        "span",
        { class: "fc-step-text" },
        h("span", { class: "fc-step-title" }, s.title ?? ""),
        some(s.description) !== undefined && h("span", { class: "fc-step-description" }, s.description),
      ),
      state === "complete" && h("span", { class: "fc-sr-only" }, cx.messages.t("kit.stepper.completed")),
    ),
  );
}

/** stepper.md: where the user is in a fixed sequence of steps. */
export function Stepper(p: StepperProps): Html {
  const steps = p.steps ?? [];
  const vertical = oneOf<Orientation>("orientation", p.orientation, "horizontal", ["horizontal", "vertical"]) === "vertical";
  const at = p.current === undefined || p.current === "" ? -1 : steps.findIndex((s) => s.value === p.current);
  return h(
    "ol",
    { class: vertical ? cls("fc-stepper", "fc-stepper-vertical", p.class) : cls("fc-stepper", p.class), "aria-label": some(p.label) },
    steps.map((s, i) => {
      const state = stepState(p, i, at);
      return h(
        "li",
        { class: "fc-step", "data-state": state, "aria-current": state === "current" ? "step" : undefined },
        state === "complete" && some(s.href) !== undefined
          ? h("a", { class: "fc-step-body", href: s.href }, stepBody(i, s, state))
          : h("span", { class: "fc-step-body" }, stepBody(i, s, state)),
      );
    }),
  );
}

/** One node of a tree (tree.md, "node"). */
export interface TreeNode {
  readonly label?: string;
  /** Makes the node's label a link. */
  readonly href?: string;
  /** A Lucide icon name, shown before the label. */
  readonly icon?: string;
  /** Marks the node of the page being shown; every branch above it renders open. */
  readonly current?: boolean;
  /** Renders the branch open. */
  readonly open?: boolean;
  readonly children?: readonly TreeNode[];
  /** Renders a branch although `children` is empty, for children the server sends when it is first opened. */
  readonly branch?: boolean;
  /** The id of the branch's group, a patch target. */
  readonly id?: string;
  /** Go on the `<details>` of a branch, and on the row of a leaf. */
  readonly attrs?: Attrs;
}

function isBranch(n: TreeNode): boolean {
  return (n.children?.length ?? 0) > 0 || n.branch === true;
}

function hasCurrent(n: TreeNode): boolean {
  return n.current === true || (n.children ?? []).some(hasCurrent);
}

/** Whether the branch starts open: asked for, or above the current page's node. */
function isOpen(n: TreeNode): boolean {
  return n.open === true || (n.children ?? []).some(hasCurrent);
}

/** tree.md's props. */
export interface TreeProps {
  readonly id?: string;
  /** The root's aria-label. */
  readonly label?: string;
  readonly nodes?: readonly TreeNode[];
  readonly class?: string;
}

function treeIcon(n: TreeNode): Child {
  return some(n.icon) !== undefined && Icon({ name: n.icon as string, class: "fc-tree-icon" });
}

/** tree.md: the `<li>` items of one level, also what the server sends to fill a branch it loads when first opened. */
export function TreeItems(nodes: readonly TreeNode[]): Html {
  return fragment(
    nodes.map((n) => {
      const current = n.current === true ? "page" : undefined;
      const href = some(n.href);
      if (isBranch(n)) {
        return h(
          "li",
          {},
          h(
            "details",
            spread({ class: "fc-tree-branch", open: isOpen(n) }, n.attrs),
            h(
              "summary",
              { class: "fc-tree-row" },
              Icon({ name: "chevron-right", class: "fc-tree-chevron" }),
              treeIcon(n),
              href !== undefined
                ? h("a", { class: "fc-tree-label", href, "aria-current": current }, n.label ?? "")
                : h("span", { class: "fc-tree-label", "aria-current": current }, n.label ?? ""),
            ),
            h("ul", { class: "fc-tree-group", id: some(n.id) === undefined ? undefined : id(n.id as string) }, TreeItems(n.children ?? [])),
          ),
        );
      }
      const body = [treeIcon(n), h("span", { class: "fc-tree-label" }, n.label ?? "")];
      return h(
        "li",
        {},
        href !== undefined
          ? h("a", spread({ class: "fc-tree-row fc-tree-leaf", href, "aria-current": current }, n.attrs), ...body)
          : h("span", spread({ class: "fc-tree-row fc-tree-leaf", "aria-current": current }, n.attrs), ...body),
      );
    }),
  );
}

/** tree.md: nested lists of native disclosures. */
export function Tree(p: TreeProps): Html {
  return h(
    "ul",
    { class: cls("fc-tree", p.class), id: some(p.id) === undefined ? undefined : id(p.id as string), "aria-label": some(p.label) },
    TreeItems(p.nodes ?? []),
  );
}

/**
 * One action of a row (row-actions.md, "action"), as the context menu takes it. The table batch's RowAction is the
 * same shape; this copy stays until table.ts exports it.
 */
export interface ContextMenuItem {
  readonly icon?: string;
  readonly label?: string;
  /** Makes the action a link; without it the action is a button and `attrs` carry its handler. */
  readonly href?: string;
  readonly attrs?: Attrs;
  /** Puts the item in red after a separator. */
  readonly destructive?: boolean;
  /** When set, renders the action disabled with this reason as its description. */
  readonly disabledReason?: string;
}

/** context-menu.md's props for the menu. */
export interface ContextMenuProps {
  /** Required; the region names it. */
  readonly id: string;
  /** The menu's accessible name. */
  readonly label?: string;
  readonly items?: readonly ContextMenuItem[];
}

/** Closes the popover menu containing the element (row-actions.md's CloseMenu); a capture listener runs it. */
const CLOSE_MENU = "el.closest('[popover]').hidePopover()";

function menuItemClasses(a: ContextMenuItem): string {
  return a.destructive === true ? "fc-menu-item danger" : "fc-menu-item";
}

/** Whether item `i` is the first destructive item with an item before it. */
function separatorBefore(items: readonly ContextMenuItem[], i: number): boolean {
  if (i === 0 || items[i]?.destructive !== true) return false;
  return !items.slice(0, i).some((m) => m.destructive === true);
}

/** context-menu.md's menu. Open it with {@link ContextRegion}, or {@link openContextMenu} on an element of your own. */
export function ContextMenu(p: ContextMenuProps): Html {
  const items = p.items ?? [];
  const label = some(p.label);
  const hintId = (i: number): string => `${id(p.id)}-m${i}`;
  return h(
    "div",
    { id: id(p.id), popover: true, class: "fc-row-menu", role: label === undefined ? undefined : "group", "aria-label": label },
    items.map((a, i) => {
      const icon = Icon({ name: a.icon ?? "", class: "size-[1rem]" });
      const sep = separatorBefore(items, i) && h("div", { role: "separator", class: "fc-menu-separator" });
      if (some(a.disabledReason) !== undefined) {
        return fragment(
          sep,
          h(
            "button",
            { type: "button", class: menuItemClasses(a), "aria-disabled": "true", "aria-label": a.label ?? "", "aria-describedby": hintId(i) },
            icon,
            h("span", {}, a.label ?? "", h("span", { id: hintId(i), class: "fc-menu-hint" }, a.disabledReason)),
          ),
        );
      }
      const own = { class: menuItemClasses(a), "data-on:click__capture": CLOSE_MENU };
      const body = [icon, h("span", {}, a.label ?? "")];
      return fragment(
        sep,
        some(a.href) !== undefined
          ? h("a", spread({ href: a.href, ...own }, a.attrs), ...body)
          : h("button", spread({ type: "button", ...own }, a.attrs), ...body),
      );
    }),
  );
}

/** The expression that opens the menu where the pointer is, kept 8px inside the viewport, and focuses its first item. */
function contextOpenExpr(menu: string): string {
  return `const m = document.getElementById('${id(menu)}'); const r = evt.target.getBoundingClientRect(); const x = evt.clientX || r.left; const y = evt.clientY || r.bottom; m.matches(':popover-open') || m.showPopover(); m.style.left = Math.max(8, Math.min(x, window.innerWidth - m.offsetWidth - 8)) + 'px'; m.style.top = Math.max(8, Math.min(y, window.innerHeight - m.offsetHeight - 8)) + 'px'; const f = m.querySelector('a, button'); f && f.focus()`;
}

/** The attribute that opens the context menu with this id on the element it is put on (a table row's `attrs`). */
export function openContextMenu(menu: string): Attrs {
  return { "data-on:contextmenu__prevent": contextOpenExpr(menu) };
}

/** context-menu.md's props for the region. */
export interface ContextRegionProps {
  /** The id of the ContextMenu to open. */
  readonly menu: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** context-menu.md's region: the children in a `<div>` on which the secondary button opens the menu. */
export function ContextRegion(p: ContextRegionProps, ...children: Child[]): Html {
  return h("div", spread({ class: some(p.class), ...openContextMenu(p.menu) }, p.attrs), ...children);
}

/** One item of a command palette (command-palette.md, "item"). */
export interface CommandItem {
  readonly label?: string;
  /** Makes the item a link; without it the item is a button whose action is in `attrs`. */
  readonly href?: string;
  readonly icon?: string;
  /** A short note at the right. */
  readonly hint?: string;
  /** Further words the item is found by. */
  readonly keywords?: string;
  readonly attrs?: Attrs;
}

/** A group of items; a group without a label has no heading. */
export interface CommandGroup {
  readonly label?: string;
  readonly items?: readonly CommandItem[];
}

/** command-palette.md's props. */
export interface CommandPaletteProps {
  /** Required; `{id}-list` and `{id}-g{n}` derive from it. */
  readonly id: string;
  /** Holds the search text (camelCase, unique per page). */
  readonly signal: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly groups?: readonly CommandGroup[];
  /** Shown when nothing matches (default from the catalog). */
  readonly emptyText?: string;
  /** Leaves out the Ctrl+K listener. */
  readonly noShortcut?: boolean;
  /** Go on the search input (a server search). */
  readonly inputAttrs?: Attrs;
}

const COMMAND_SHORTCUT = "if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === 'k') { evt.preventDefault(); el.open ? el.close() : el.showModal() }";
const COMMAND_KEY =
  "const items = [...el.querySelectorAll('.fc-command-item')].filter(i => i.style.display !== 'none'); const at = items.indexOf(document.activeElement); if (evt.key === 'ArrowDown') { evt.preventDefault(); (items[at + 1] || items[0])?.focus() } else if (evt.key === 'ArrowUp') { evt.preventDefault(); (at > 0 ? items[at - 1] : el.querySelector('.fc-command-input')).focus() } else if (evt.key === 'Enter' && evt.target.matches('.fc-command-input')) { evt.preventDefault(); items[0]?.click() }";
const COMMAND_CLICK = "(evt.target === el || evt.target.closest('.fc-command-item')) && el.close()";

const query = (p: CommandPaletteProps): string => `$${signal(p.signal)}.trim()`;
const anyMatch = (p: CommandPaletteProps): string =>
  `[...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes(${query(p)}.toLowerCase()))`;
const itemShow = (p: CommandPaletteProps): string => `!${query(p)} || el.dataset.filterText.includes(${query(p)}.toLowerCase())`;
const groupShow = (p: CommandPaletteProps): string => `!${query(p)} || ${anyMatch(p)}`;
const emptyShow = (p: CommandPaletteProps): string => `${query(p)} && !${anyMatch(p)}`;
const groupId = (p: CommandPaletteProps, i: number): string => `${id(p.id)}-g${i}`;

/** The palette's own `<dialog>` attributes (not form-dialog's: no dismissal logic, only the signal and the shortcut). */
function dialogAttrs(p: CommandPaletteProps): Attrs {
  return {
    [`data-signals:${signalAttr(p.signal)}`]: "''",
    "data-on:keydown__window": p.noShortcut === true ? undefined : COMMAND_SHORTCUT,
  };
}

function filterText(it: CommandItem): string {
  const label = (it.label ?? "").toLowerCase();
  return some(it.keywords) === undefined ? label : `${label} ${(it.keywords as string).toLowerCase()}`;
}

function commandItemBody(it: CommandItem): Html {
  return fragment(
    some(it.icon) !== undefined && Icon({ name: it.icon as string, class: "size-4" }),
    h("span", { class: "fc-command-label" }, it.label ?? ""),
    some(it.hint) !== undefined && h("span", { class: "fc-command-hint" }, it.hint),
  );
}

function commandItems(p: CommandPaletteProps, items: readonly CommandItem[]): Html {
  return fragment(
    items.map((it) => {
      const own = { class: "fc-command-item", "data-filter-text": filterText(it), "data-show": itemShow(p) };
      return some(it.href) !== undefined
        ? h("a", spread({ href: it.href, ...own }, it.attrs), commandItemBody(it))
        : h("button", spread({ type: "button", ...own }, it.attrs), commandItemBody(it));
    }),
  );
}

/**
 * command-palette.md: the palette's list (`{id}-list`) alone, what the palette renders and what the server sends to
 * patch a list it searches itself. Only id, signal, groups and emptyText are read.
 */
export function CommandPaletteList(p: CommandPaletteProps): Html {
  return withContext((cx) =>
    h(
      "div",
      { id: `${id(p.id)}-list`, class: "fc-command-list" },
      (p.groups ?? []).map((g, i) =>
        some(g.label) !== undefined
          ? h(
              "div",
              { role: "group", "aria-labelledby": groupId(p, i) },
              h("p", { id: groupId(p, i), class: "fc-command-heading", "data-show": groupShow(p) }, g.label),
              commandItems(p, g.items ?? []),
            )
          : h("div", {}, commandItems(p, g.items ?? [])),
      ),
      h("p", { class: "fc-command-empty", style: "display: none", "data-show": emptyShow(p) }, some(p.emptyText) ?? cx.messages.t("kit.command.no_matches")),
    ),
  );
}

/** command-palette.md: a modal `<dialog>` with a search box over the application's destinations and global actions. */
export function CommandPalette(p: CommandPaletteProps): Html {
  return withContext((cx) => {
    const placeholder = some(p.placeholder) ?? cx.messages.t("kit.command.placeholder");
    return h(
      "dialog",
      {
        id: id(p.id),
        class: "fc-command",
        "aria-label": some(p.label) ?? cx.messages.t("kit.command.label"),
        ...dialogAttrs(p),
        "data-on:keydown": COMMAND_KEY,
        "data-on:click": COMMAND_CLICK,
        "data-on:close": `$${signal(p.signal)} = ''`,
      },
      h(
        "div",
        { class: "fc-command-panel" },
        h(
          "div",
          { class: "fc-command-search" },
          Icon({ name: "search", class: "size-4" }),
          h(
            "input",
            spread(
              { type: "search", class: "fc-command-input", placeholder, "aria-label": placeholder, autocomplete: "off", autofocus: true, [`data-bind:${signalAttr(p.signal)}`]: true },
              p.inputAttrs,
            ),
          ),
        ),
        CommandPaletteList(p),
      ),
    );
  });
}

/** Colours a timeline entry's marker. */
export type TimelineTone = "default" | "success" | "info" | "warn" | "danger";

const TIMELINE_TONES: readonly TimelineTone[] = ["default", "success", "info", "warn", "danger"];

/** One entry of a timeline (timeline.md, "entry"). */
export interface TimelineItem {
  /** Names the entry's body in `TimelineProps.bodies`. */
  readonly value?: string;
  readonly title?: string;
  /** When it happened, RFC 3339; absent or the zero time shows no time. */
  readonly at?: string | Date;
  readonly dateOnly?: boolean;
  /** Who or what did it. */
  readonly meta?: string;
  readonly description?: string;
  readonly icon?: string;
  readonly tone?: TimelineTone;
}

/** timeline.md's props. The entries are rendered in the order given. */
export interface TimelineProps {
  readonly label?: string;
  readonly items?: readonly TimelineItem[];
  readonly class?: string;
  /** Further content per entry, by the entry's `value`. */
  readonly bodies?: Readonly<Record<string, Child>>;
}

// Go's zero time, 0001-01-01T00:00:00Z
const ZERO_TIME_MS = -62135596800000;

function hasTime(at: string | Date | undefined): boolean {
  if (at === undefined || at === "") return false;
  const ms = at instanceof Date ? at.getTime() : Date.parse(at);
  return ms !== ZERO_TIME_MS;
}

/** timeline.md: what happened to one record, in order. */
export function Timeline(p: TimelineProps): Html {
  const bodies = p.bodies ?? {};
  return h(
    "ol",
    { class: cls("fc-timeline", p.class), "aria-label": some(p.label) },
    (p.items ?? []).map((it) => {
      const tone = oneOf<TimelineTone>("tone", it.tone, "default", TIMELINE_TONES);
      const timed = hasTime(it.at);
      const meta = some(it.meta);
      const body = some(it.value) !== undefined && Object.hasOwn(bodies, it.value as string) ? bodies[it.value as string] : undefined;
      return h(
        "li",
        { class: "fc-timeline-item", "data-tone": tone === "default" ? undefined : tone },
        h("span", { class: "fc-timeline-marker", "aria-hidden": "true" }, some(it.icon) !== undefined && Icon({ name: it.icon as string, class: "size-4" })),
        h(
          "div",
          { class: "fc-timeline-content" },
          h("p", { class: "fc-timeline-title" }, it.title ?? ""),
          (timed || meta !== undefined) &&
            h("p", { class: "fc-timeline-meta" }, timed && LocalTime({ at: it.at as string | Date, dateOnly: it.dateOnly }), timed && meta !== undefined && " · ", meta),
          some(it.description) !== undefined && h("p", { class: "fc-timeline-description" }, it.description),
          body !== undefined && h("div", { class: "fc-timeline-body" }, body),
        ),
      );
    }),
  );
}
