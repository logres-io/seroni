import { h, id, type Child, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { cls, pick } from "./kit.ts";

const ACCORDION_ROOT = "w-full";
const ACCORDION_ITEM =
  "group border-b border-border last:border-b-0 [interpolate-size:allow-keywords] [&::details-content]:h-0 [&::details-content]:overflow-hidden [&::details-content]:[transition:height_200ms_ease-out,content-visibility_200ms_allow-discrete] [&[open]::details-content]:h-auto";
const ACCORDION_TRIGGER =
  "flex w-full cursor-pointer list-none items-center justify-between gap-4 py-4 text-left text-sm font-medium outline-none transition-colors hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background [&::-webkit-details-marker]:hidden";
const ACCORDION_CHEVRON = "size-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-out group-open:rotate-180";
const ACCORDION_CONTENT = "pb-4 text-sm text-muted-foreground";

const TOOLTIP_WRAP = "group relative inline-flex";
const TOOLTIP_BUBBLE =
  "pointer-events-none invisible absolute bottom-full left-1/2 z-50 mb-2 -translate-x-1/2 rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-background opacity-0 shadow-sm whitespace-nowrap [transition:opacity_150ms_ease-out,visibility_150ms_allow-discrete] group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100";

const HOVER_CARD_CONTENT =
  "flex flex-col gap-2 invisible absolute top-full left-0 z-50 mt-2 w-64 rounded-lg border border-border bg-popover p-4 text-popover-foreground opacity-0 shadow-sm [transition:opacity_150ms_ease-out_300ms,visibility_150ms_allow-discrete_300ms] group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100";

const DROPDOWN_ROOT = "group relative inline-block";
const DROPDOWN_SUMMARY = "cursor-pointer list-none [&::-webkit-details-marker]:hidden";
const DROPDOWN_PANEL = "absolute z-50 min-w-40 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-sm";

// dropdown-menu.md's dismiss attributes: code, no request data enters them
const DROPDOWN_OUTSIDE_CLICK = "el.open && !el.contains(evt.target) && (el.open = false)";
const DROPDOWN_ESCAPE = "evt.key === 'Escape' && el.open && (el.open = false, el.querySelector('summary').focus())";

/** One section of an {@link Accordion}. */
export interface AccordionItem {
  /** Names the item's slot (`[A-Za-z][A-Za-z0-9_-]*`). */
  readonly value: string;
  /** The summary text. */
  readonly title: string;
}

/** accordion.md's props; each item's content is a slot, in `panels` by `value`. */
export interface AccordionProps {
  /** Makes the items exclusive (the native details name); empty = independent. */
  readonly name?: string;
  readonly items?: readonly AccordionItem[];
  /** The `value` of the initially open item; empty = all closed. */
  readonly open?: string;
  readonly class?: string;
  readonly panels?: Readonly<Record<string, Child>>;
}

/** accordion.md: native `<details>` sections. */
export function Accordion(p: AccordionProps): Html {
  return h(
    "div",
    { class: cls(ACCORDION_ROOT, p.class) },
    (p.items ?? []).map((it) => {
      const value = id(it.value);
      return h(
        "details",
        { class: ACCORDION_ITEM, name: p.name ? p.name : undefined, open: !!p.open && value === p.open },
        h("summary", { class: ACCORDION_TRIGGER }, it.title, Icon({ name: "chevron-down", class: ACCORDION_CHEVRON })),
        h("div", { class: ACCORDION_CONTENT }, p.panels?.[value]),
      );
    }),
  );
}

/** tooltip.md's props; the trigger slot must carry `aria-describedby="{id}"`. */
export interface TooltipProps {
  readonly id: string;
  readonly text?: string;
  readonly class?: string;
  readonly trigger?: Child;
}

/** tooltip.md: a CSS-only label above its trigger. */
export function Tooltip(p: TooltipProps): Html {
  return h(
    "span",
    { class: cls(TOOLTIP_WRAP, p.class) },
    p.trigger,
    h("span", { id: id(p.id), role: "tooltip", class: TOOLTIP_BUBBLE }, p.text ?? ""),
  );
}

/** hover-card.md's props; the trigger slot must carry `aria-describedby="{id}"`. */
export interface HoverCardProps {
  readonly id: string;
  readonly class?: string;
  readonly trigger?: Child;
}

/** hover-card.md: richer content below its trigger after a 300ms delay, CSS only. The children are the content. */
export function HoverCard(p: HoverCardProps, ...children: Child[]): Html {
  return h(
    "span",
    { class: cls("group relative inline-flex", p.class) },
    p.trigger,
    h("span", { id: id(p.id), class: HOVER_CARD_CONTENT }, children),
  );
}

/** dropdown-menu.md's `align`. */
export type DropdownAlign = "left" | "right";

const DROPDOWN_ALIGNS: Readonly<Record<DropdownAlign, string>> = {
  left: "top-full left-0 mt-1",
  right: "top-full right-0 mt-1",
};

/** dropdown-menu.md's props; the trigger is the whole `<summary>` content, the items the whole panel content. */
export interface DropdownMenuProps {
  readonly id: string;
  readonly align?: DropdownAlign;
  readonly class?: string;
  readonly trigger?: Child;
  readonly items?: Child;
}

/** dropdown-menu.md: a native `<details>` menu with Datastar outside-click and Escape dismissal. */
export function DropdownMenu(p: DropdownMenuProps): Html {
  return h(
    "details",
    {
      id: id(p.id),
      class: cls(DROPDOWN_ROOT, p.class),
      "data-on:click__window": DROPDOWN_OUTSIDE_CLICK,
      "data-on:keydown__window": DROPDOWN_ESCAPE,
    },
    h("summary", { class: DROPDOWN_SUMMARY }, p.trigger),
    h("div", { class: cls(DROPDOWN_PANEL, pick("dropdown align", DROPDOWN_ALIGNS, p.align, "left")) }, p.items),
  );
}
