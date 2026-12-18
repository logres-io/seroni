import { fragment, h, id, signal, withContext, type Attrs, type Child, type Html } from "@seroni/views";
import { buttonClasses } from "./button.ts";
import { Icon } from "./icon.ts";
import { CLOSE_DIALOG, LIGHT_DISMISS, cls, oneOf, pick, spread } from "./kit.ts";

const DIALOG_OVERLAY =
  "fixed inset-0 z-50 size-full max-h-none max-w-none items-start justify-center overflow-y-auto bg-background/80 p-4 text-foreground backdrop-blur-sm open:flex opacity-0 open:opacity-100 starting:open:opacity-0 [transition:opacity_200ms_ease-out,display_200ms_allow-discrete]";
const DIALOG_DARK_MASK = "[&]:w-screen [&]:bg-[rgb(15_23_42/0.4)] [&]:backdrop-blur-none backdrop:bg-transparent";
const DIALOG_CONTENT =
  "relative my-auto flex w-full max-w-lg flex-col gap-4 rounded-xl border border-border bg-card p-6 text-card-foreground shadow-sm scale-95 opacity-0 in-[[open]]:scale-100 in-[[open]]:opacity-100 starting:in-[[open]]:scale-95 starting:in-[[open]]:opacity-0 [transition:scale_200ms_ease-out,opacity_200ms_ease-out]";
const DIALOG_HEADER = "flex flex-col gap-1.5";
const DIALOG_TITLE = "text-lg leading-none font-semibold";
const DIALOG_DESCRIPTION = "text-sm text-muted-foreground";
const DIALOG_FOOTER = "flex flex-wrap items-center justify-end gap-2";
const DIALOG_CLOSE_EXTRA = "absolute top-3 right-3 [&]:size-8 [&]:rounded-full text-muted-foreground";
const SHEET_OVERLAY =
  "fixed inset-0 z-50 size-full max-h-none max-w-none overflow-hidden bg-background/80 text-foreground backdrop-blur-sm open:flex opacity-0 open:opacity-100 starting:open:opacity-0 [transition:opacity_200ms_ease-out,display_200ms_allow-discrete]";
const SHEET_CONTENT = "flex flex-col gap-4 overflow-y-auto border-border bg-card p-6 text-card-foreground shadow-sm [transition:translate_200ms_ease-out]";

/** dialog.md's `mask`. */
export type DialogMask = "frosted" | "dark";

/** dialog.md's `width`. */
export type DialogWidth = "default" | "narrow" | "wide";

const DIALOG_WIDTHS: Readonly<Record<DialogWidth, string>> = {
  default: "",
  narrow: "[&]:max-w-[450px]",
  wide: "[&]:max-w-[700px]",
};

/** dialog.md's props. */
export interface DialogProps {
  /** Required: the trigger (`openModal(id)`) and the aria ids use it. */
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly mask?: DialogMask;
  readonly width?: DialogWidth;
  /** Turns light dismiss (mask click closes) off. */
  readonly persistent?: boolean;
  /** Renders the X button. */
  readonly closable?: boolean;
  /** `"alertdialog"` for alert-dialog.md (which is also persistent). */
  readonly role?: string;
  /** The actions slot; the body is the children. */
  readonly footer?: Child;
  readonly attrs?: Attrs;
}

/** dialog.md: a full-viewport modal `<dialog>` opened with `showModal()` from a Datastar handler. */
export function Dialog(p: DialogProps, ...children: Child[]): Html {
  const overlay = oneOf<DialogMask>("dialog mask", p.mask, "frosted", ["frosted", "dark"]) === "dark" ? cls(DIALOG_OVERLAY, DIALOG_DARK_MASK) : DIALOG_OVERLAY;
  const desc = p.description ?? "";
  return withContext((cx) =>
    h(
      "dialog",
      spread(
        {
          id: id(p.id),
          role: p.role ? p.role : undefined,
          "aria-labelledby": `${p.id}-title`,
          "aria-describedby": desc !== "" ? `${p.id}-desc` : undefined,
          "data-on:click": p.persistent ? undefined : LIGHT_DISMISS,
          class: overlay,
        },
        p.attrs,
      ),
      h(
        "div",
        { class: cls(DIALOG_CONTENT, pick("dialog width", DIALOG_WIDTHS, p.width, "default")) },
        h(
          "div",
          { class: DIALOG_HEADER },
          h("h2", { id: `${p.id}-title`, class: DIALOG_TITLE }, p.title ?? ""),
          desc !== "" ? h("p", { id: `${p.id}-desc`, class: DIALOG_DESCRIPTION }, desc) : null,
        ),
        p.closable
          ? h(
              "button",
              {
                type: "button",
                class: cls(buttonClasses("ghost", "icon"), DIALOG_CLOSE_EXTRA),
                "aria-label": cx.messages.t("kit.dialog.close"),
                "data-on:click": CLOSE_DIALOG,
              },
              Icon({ name: "x", class: "size-[1.1rem]" }),
            )
          : null,
        ...children,
        p.footer != null ? h("div", { class: DIALOG_FOOTER }, p.footer) : null,
      ),
    ),
  );
}

/** confirm-dialog.md's `tone`. */
export type ConfirmTone = "default" | "danger" | "warn";

const CONFIRM_TONES: readonly ConfirmTone[] = ["default", "danger", "warn"];

/** A hidden `<input>` carried by a form. */
export interface HiddenField {
  readonly name: string;
  readonly value?: string;
  /** Attributes on the `<input>` (e.g. `data-attr:value` bound to a signal). */
  readonly attrs?: Attrs;
}

/** confirm-dialog.md's props. */
export interface ConfirmDialogProps {
  readonly id: string;
  readonly action: string;
  readonly title?: string;
  readonly message?: string;
  /** The submit button's text. */
  readonly confirmLabel?: string;
  readonly tone?: ConfirmTone;
  /** Hidden fields posted with the form (record id, CSRF token if any). */
  readonly hidden?: readonly HiddenField[];
  /** Attributes on the `<form>`, e.g. `data-on:submit` for a Datastar `@post`. */
  readonly formAttrs?: Attrs;
}

/** confirm-dialog.md: confirm-then-POST in a native modal. */
export function ConfirmDialog(p: ConfirmDialogProps): Html {
  const tone = oneOf("confirm tone", p.tone, "default", CONFIRM_TONES);
  const confirmClass = tone === "danger" ? "fc-btn fc-btn-danger" : tone === "warn" ? "fc-btn fc-btn-warn" : "fc-btn fc-btn-primary";
  const iconClass = tone === "danger" ? "size-6 mt-0.5 shrink-0 text-red-600" : "size-6 mt-0.5 shrink-0 text-amber-600";
  return withContext((cx) =>
    h(
      "dialog",
      {
        id: id(p.id),
        class: "fc-dialog w-[28rem] max-w-[calc(100vw-2rem)]",
        closedby: "any",
        "aria-labelledby": `${p.id}-title`,
        "data-on:click": LIGHT_DISMISS,
      },
      h(
        "form",
        spread({ method: "post", action: p.action }, p.formAttrs),
        h("div", { class: "fc-dialog-header" }, h("span", { id: `${p.id}-title` }, p.title ?? "")),
        h("div", { class: "fc-dialog-body flex items-start gap-3 text-subtle-foreground" }, Icon({ name: "triangle-alert", class: iconClass }), h("p", {}, p.message ?? "")),
        ...(p.hidden ?? []).map((f) => h("input", spread({ type: "hidden", name: f.name, value: f.value ?? "" }, f.attrs))),
        h(
          "div",
          { class: "fc-dialog-footer" },
          h("button", { type: "button", class: "fc-btn fc-btn-text", autofocus: true, "data-on:click": CLOSE_DIALOG }, cx.messages.t("kit.dialog.cancel")),
          h("button", { type: "submit", class: confirmClass }, p.confirmLabel ?? ""),
        ),
      ),
    ),
  );
}

/** sheet.md's `side`. */
export type SheetSide = "right" | "left" | "top" | "bottom";

const SHEET_SIDES: Readonly<Record<SheetSide, string>> = {
  left: "mr-auto h-full w-full max-w-sm border-r -translate-x-full in-[[open]]:translate-x-0 starting:in-[[open]]:-translate-x-full",
  right: "ml-auto h-full w-full max-w-sm border-l translate-x-full in-[[open]]:translate-x-0 starting:in-[[open]]:translate-x-full",
  top: "mb-auto max-h-full w-full border-b -translate-y-full in-[[open]]:translate-y-0 starting:in-[[open]]:-translate-y-full",
  bottom: "mt-auto max-h-full w-full border-t translate-y-full in-[[open]]:translate-y-0 starting:in-[[open]]:translate-y-full",
};

/** sheet.md's props. */
export interface SheetProps {
  readonly id: string;
  readonly side?: SheetSide;
  readonly title?: string;
  readonly description?: string;
  /** Added to the panel (the width overrides in sheet.md). */
  readonly class?: string;
  readonly footer?: Child;
}

/** sheet.md: a modal `<dialog>` with an edge panel. */
export function Sheet(p: SheetProps, ...children: Child[]): Html {
  const desc = p.description ?? "";
  return h(
    "dialog",
    { id: id(p.id), "aria-labelledby": `${p.id}-title`, "data-on:click": LIGHT_DISMISS, class: SHEET_OVERLAY },
    h(
      "div",
      { class: cls(SHEET_CONTENT, pick("sheet side", SHEET_SIDES, p.side, "right"), p.class) },
      h(
        "div",
        { class: DIALOG_HEADER },
        h("h2", { id: `${p.id}-title`, class: DIALOG_TITLE }, p.title ?? ""),
        desc !== "" ? h("p", { class: DIALOG_DESCRIPTION }, desc) : null,
      ),
      h("div", { class: "flex-1" }, ...children),
      p.footer != null ? h("div", { class: DIALOG_FOOTER }, p.footer) : null,
    ),
  );
}

/** drawer.md's `size`. */
export type DrawerSize = "default" | "wide" | "two-thirds";

const DRAWER_SIZES: Readonly<Record<DrawerSize, string>> = {
  default: "",
  wide: "fc-drawer-wide",
  "two-thirds": "fc-drawer-two-thirds",
};

/** drawer.md's props. */
export interface DrawerProps {
  /** On the frame; with it the title is focusable (`{id}-title`, tabindex -1). */
  readonly id?: string;
  /** Holds the selected record id; empty = closed. Required, unique per drawer. */
  readonly signal: string;
  readonly label?: string;
  readonly size?: DrawerSize;
  readonly title?: string;
  readonly subtitle?: string;
  /** Bind the title / subtitle to a signal (`data-text`) instead of static text. */
  readonly titleSignal?: string;
  readonly subtitleSignal?: string;
  /** The body's patch target for server-loaded content. */
  readonly bodyId?: string;
  /** Status tags beside the titles. */
  readonly extras?: Child;
  /** The actions slot; the body is the children. */
  readonly footer?: Child;
}

/** drawer.md: the non-modal record drawer over a list. */
export function Drawer(p: DrawerProps, ...children: Child[]): Html {
  const s = `$${signal(p.signal)}`;
  const escape = `evt.key === 'Escape' && ${s} !== '' && !document.querySelector('dialog[open]:not([data-drawer]), [popover]:popover-open') && (${s} = '')`;
  return h(
    "aside",
    {
      id: p.id ? id(p.id) : undefined,
      class: cls("fc-drawer", pick("drawer size", DRAWER_SIZES, p.size, "default")),
      role: "complementary",
      "aria-label": p.label ?? "",
      "data-drawer": true,
      style: "display: none",
      "data-show": `${s} !== ''`,
      "data-on:keydown__window": escape,
    },
    DrawerContent(p, ...children),
  );
}

/** drawer.md (part drawer-content): everything inside the drawer frame, for a server-loaded patch. */
export function DrawerContent(p: DrawerProps, ...children: Child[]): Html {
  const titleAttrs: Attrs = p.id ? { id: `${id(p.id)}-title`, tabindex: "-1" } : {};
  const title = p.titleSignal
    ? h("h2", { ...titleAttrs, class: "fc-drawer-title", "data-text": `$${signal(p.titleSignal)}` })
    : h("h2", { ...titleAttrs, class: "fc-drawer-title" }, p.title ?? "");
  const subtitle = p.subtitleSignal
    ? h("p", { class: "fc-drawer-subtitle", "data-text": `$${signal(p.subtitleSignal)}` })
    : p.subtitle
      ? h("p", { class: "fc-drawer-subtitle" }, p.subtitle)
      : null;
  return withContext((cx) =>
    fragment(
      h(
        "button",
        {
          type: "button",
          class: "fc-icon-btn absolute top-[1.1rem] right-[1.1rem] z-10",
          "aria-label": cx.messages.t("kit.dialog.close"),
          "data-on:click": `$${signal(p.signal)} = ''`,
        },
        Icon({ name: "x", class: "size-[1.2rem]" }),
      ),
      h(
        "header",
        { class: "fc-drawer-header pr-14" },
        h(
          "div",
          { class: "fc-drawer-titles" },
          h("div", { class: "min-w-0" }, title, subtitle),
          p.extras != null ? h("div", { class: "flex shrink-0 items-center gap-2" }, p.extras) : null,
        ),
      ),
      h("div", { id: p.bodyId ? p.bodyId : undefined, class: "fc-drawer-body" }, ...children),
      p.footer != null ? h("div", { class: "fc-drawer-footer" }, p.footer) : null,
    ),
  );
}
