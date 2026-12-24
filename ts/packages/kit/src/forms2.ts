import { fragment, h, id, signal, signalAttr, withContext, type Attrs, type Child, type Html } from "@seroni/views";
import { buttonClasses, type ButtonVariant } from "./button.ts";
import { CLOSE_DIALOG, cls, oneOf, orDefault, spread } from "./kit.ts";
import type { HiddenField } from "./overlay.ts";
import { DIALOG_OVERLAY, DIALOG_CONTENT, DIALOG_HEADER, DIALOG_TITLE, DIALOG_DESCRIPTION, DIALOG_FOOTER, CONTROL_WRAP, LABEL } from "./shared.ts";

// Class lists of radio-group.md and dirty-form.md (the dialog ones are shared.ts').
const RADIO_INPUT =
  "peer size-4 shrink-0 appearance-none rounded-full border border-input bg-background transition-colors outline-none checked:border-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";
const RADIO_DOT = "pointer-events-none absolute inset-0 m-auto size-2 rounded-full bg-primary opacity-0 transition-opacity peer-checked:opacity-100";
const DIRTY_INIT = "el.dataset.snapshot = new URLSearchParams(new FormData(el)).toString()";
const DIRTY_CLASS = "flex flex-col gap-3";

const CONFIRM_VARIANTS: readonly ButtonVariant[] = ["destructive", "primary"];

/** alert-dialog.md's props. */
export interface AlertDialogProps {
  /** Required: the dialog id; `{id}-title` and `{id}-desc` derive from it. */
  readonly id: string;
  readonly title?: string;
  readonly message?: string;
  /** Defaults to Cancel. */
  readonly cancelLabel?: string;
  /** Defaults to Confirm. */
  readonly confirmLabel?: string;
  /** `destructive` (default) or `primary`. */
  readonly confirmVariant?: ButtonVariant;
  /** When set, the footer sits in `<form method="post" action>` with the hidden fields before it. */
  readonly action?: string;
  readonly hiddenFields?: readonly HiddenField[];
  readonly class?: string;
}

function alertDialogFooter(p: AlertDialogProps): Html {
  const variant = oneOf<ButtonVariant>("alert dialog confirm variant", p.confirmVariant, "destructive", CONFIRM_VARIANTS);
  return withContext((cx) =>
    h(
      "div",
      { class: DIALOG_FOOTER },
      h(
        "button",
        { class: buttonClasses("ghost", "md"), type: "button", autofocus: true, "data-on:click": CLOSE_DIALOG },
        orDefault(p.cancelLabel, cx.messages.t("kit.dialog.cancel")),
      ),
      h("button", { class: buttonClasses(variant, "md"), type: "submit" }, orDefault(p.confirmLabel, cx.messages.t("kit.dialog.confirm"))),
    ),
  );
}

/** alert-dialog.md: a modal `role="alertdialog"` without light dismiss, Cancel focused first. */
export function AlertDialog(p: AlertDialogProps): Html {
  return h(
    "dialog",
    {
      role: "alertdialog",
      id: id(p.id),
      "data-preserve-attr": "open",
      "aria-labelledby": `${p.id}-title`,
      "aria-describedby": `${p.id}-desc`,
      class: cls(DIALOG_OVERLAY, p.class),
    },
    h(
      "div",
      { class: DIALOG_CONTENT },
      h(
        "div",
        { class: DIALOG_HEADER },
        h("h2", { id: `${p.id}-title`, class: DIALOG_TITLE }, p.title ?? ""),
        h("p", { id: `${p.id}-desc`, class: DIALOG_DESCRIPTION }, p.message ?? ""),
      ),
      p.action !== undefined && p.action !== ""
        ? h(
            "form",
            { method: "post", action: p.action },
            ...(p.hiddenFields ?? []).map((f) => h("input", { type: "hidden", name: f.name, value: f.value ?? "" })),
            alertDialogFooter(p),
          )
        : alertDialogFooter(p),
    ),
  );
}

/** One radio of a {@link RadioGroup}. */
export interface RadioOption {
  /** Ties the radio to its `<label for>`. */
  readonly id: string;
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

/** radio-group.md's props. */
export interface RadioGroupProps {
  /** Required and shared by all radios. */
  readonly name: string;
  /** The group's `aria-label`. */
  readonly label?: string;
  /** The group's `aria-labelledby`. */
  readonly labelledBy?: string;
  /** The selected value; empty checks nothing. */
  readonly value?: string;
  readonly options?: readonly RadioOption[];
  readonly class?: string;
}

/** radio-group.md: native radio buttons sharing a name. */
export function RadioGroup(p: RadioGroupProps): Html {
  const label = p.label ?? "";
  const labelledBy = p.labelledBy ?? "";
  const value = p.value ?? "";
  return h(
    "div",
    {
      role: "radiogroup",
      "aria-label": label !== "" ? label : undefined,
      "aria-labelledby": labelledBy !== "" ? id(labelledBy) : undefined,
      class: cls("grid gap-3", p.class),
    },
    ...(p.options ?? []).map((o) =>
      h(
        "div",
        { class: "flex items-center gap-2" },
        h(
          "span",
          { class: CONTROL_WRAP },
          h("input", {
            type: "radio",
            class: RADIO_INPUT,
            id: o.id,
            name: p.name,
            value: o.value,
            checked: value !== "" && o.value === value,
            disabled: o.disabled === true,
          }),
          h("span", { class: RADIO_DOT }),
        ),
        h("label", { class: LABEL, for: o.id }, o.label),
      ),
    ),
  );
}

/** dirty-form.md's props. The fields are the children. */
export interface DirtyFormProps {
  /** The form id (required). */
  readonly id: string;
  /** The camelCase signal name, unique per page (required). */
  readonly signal: string;
  /** Defaults to Save. */
  readonly saveLabel?: string;
  /** Defaults to Discard. */
  readonly discardLabel?: string;
  readonly attrs?: Attrs;
  readonly class?: string;
}

/** dirty-form.md: Save stays disabled and Discard hidden until a value differs from what the form was rendered with. */
export function DirtyForm(p: DirtyFormProps, ...children: Child[]): Html {
  const s = `$${signal(p.signal)}`;
  return withContext((cx) =>
    h(
      "form",
      spread(
        {
          id: id(p.id),
          class: cls(DIRTY_CLASS, p.class),
          [`data-signals:${signalAttr(p.signal)}`]: "false",
          "data-init": DIRTY_INIT,
          "data-on:input": `${s} = new URLSearchParams(new FormData(el)).toString() !== el.dataset.snapshot`,
          "data-on:reset": `setTimeout(() => ${s} = false)`,
          "data-on:submit": "void 0",
        },
        p.attrs,
      ),
      fragment(...children),
      h(
        "div",
        { class: "flex gap-2" },
        h(
          "button",
          { type: "submit", class: buttonClasses("primary", "md"), "data-attr:disabled": `!${s}`, disabled: true },
          orDefault(p.saveLabel, cx.messages.t("kit.dirty_form.save")),
        ),
        h(
          "button",
          { type: "reset", class: buttonClasses("ghost", "md"), "data-show": s, style: "display: none" },
          orDefault(p.discardLabel, cx.messages.t("kit.dirty_form.discard")),
        ),
      ),
    ),
  );
}
