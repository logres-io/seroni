import { fragment, h, id, path, signal, withContext, type Attrs, type Child, type Html } from "@seroni/views";
import { buttonClasses } from "./button.ts";
import { Alert } from "./display.ts";
import { INPUT_CLASSES, type Option } from "./forms.ts";
import { Icon } from "./icon.ts";
import { CLOSE_DIALOG, LIGHT_DISMISS, SUBMIT_FORM, blankSlot, cls, spread } from "./kit.ts";
import { Dialog, type DialogWidth, type HiddenField } from "./overlay.ts";

/** form-dialog.md's props: a create/edit form in a modal dialog that posts through Datastar. */
export interface FormDialogProps {
  /** The dialog id; the parts derive from it: `{id}-title`, `-desc`, `-form`, `-error`, `-discard`. */
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly width?: DialogWidth;
  /** The form's POST target. */
  readonly action?: string;
  readonly submitLabel?: string;
  /** Prefixes the form's two signals: `{signal}Dirty` and `{signal}Busy`. */
  readonly signal: string;
  /** Keeps Submit disabled until a value differs from the rendered one. */
  readonly requireChange?: boolean;
  /** Renders the dialog open and makes it modal on insert. */
  readonly open?: boolean;
  /** The form-level error. */
  readonly error?: string;
  readonly hidden?: readonly HiddenField[];
}

const SNAPSHOT_EXPR = "new URLSearchParams(new FormData(el)).toString()";

const dirty = (p: FormDialogProps): string => `$${signal(p.signal)}Dirty`;
const busy = (p: FormDialogProps): string => `$${signal(p.signal)}Busy`;

/** The id of a form dialog's form-level error region (form-dialog.md). */
export function formDialogErrorId(dialogId: string): string {
  return `${id(dialogId)}-error`;
}

/** The id of a form dialog's `<form>` (form-dialog.md). */
export function formDialogFormId(dialogId: string): string {
  return `${id(dialogId)}-form`;
}

/** Closes the dialog, or asks first when the form has changes (form-dialog.md). */
export function formDialogDismissExpr(p: Pick<FormDialogProps, "id" | "signal">): string {
  return `${dirty(p as FormDialogProps)} ? document.getElementById('${id(p.id)}-discard').showModal() : document.getElementById('${id(p.id)}').close()`;
}

/** The attributes form-dialog.md puts on the `<dialog>` (dismiss, cancel, and the reopen as modal when open). */
export function formDialogAttrs(p: Pick<FormDialogProps, "id" | "signal" | "open">): Attrs {
  const d = dirty(p as FormDialogProps);
  const a: Record<string, string | boolean> = {
    "data-on:click": `evt.target === el && (${formDialogDismissExpr(p)})`,
    "data-on:cancel": `${d} && (evt.preventDefault(), document.getElementById('${id(p.id)}-discard').showModal())`,
  };
  if (p.open) {
    a["open"] = true;
    // a dialog rendered open is non-modal; reopen it as a modal once Datastar processes it (removing the attribute
    // fires no close event)
    a["data-init"] = "el.removeAttribute('open'); el.showModal()";
  }
  return a;
}

function submitDisabledExpr(p: FormDialogProps): string {
  return p.requireChange ? `${busy(p)} || !${dirty(p)}` : busy(p);
}

/** form-dialog.md. Slot: the fields. */
export function FormDialog(p: FormDialogProps, ...children: Child[]): Html {
  const sig = signal(p.signal);
  return withContext((cx) =>
    Dialog(
      {
        id: p.id,
        title: p.title,
        description: p.description,
        width: p.width,
        persistent: true,
        attrs: sortedAttrs(formDialogAttrs(p)),
        footer: formDialogFooter(p),
      },
      h(
        "form",
        {
          id: formDialogFormId(p.id),
          method: "post",
          action: p.action ?? "",
          class: "flex flex-col gap-4",
          "data-signals": `{${sig}Dirty: false, ${sig}Busy: false}`,
          "data-indicator": `${sig}Busy`,
          "data-init": `el.dataset.snapshot = ${SNAPSHOT_EXPR}`,
          "data-on:input": `${dirty(p)} = ${SNAPSHOT_EXPR} !== el.dataset.snapshot`,
          "data-on:submit": SUBMIT_FORM,
          "data-attr:aria-busy": `${busy(p)} ? 'true' : 'false'`,
        },
        FormDialogError({ dialogId: p.id, message: p.error }),
        ...(p.hidden ?? []).map((f) => h("input", spread({ type: "hidden", name: f.name, value: f.value ?? "" }, f.attrs))),
        ...children,
      ),
      h(
        "dialog",
        {
          id: `${p.id}-discard`,
          "data-preserve-attr": "open",
          role: "alertdialog",
          class: "fc-dialog w-[28rem] max-w-[calc(100vw-2rem)]",
          "aria-labelledby": `${p.id}-discard-title`,
          "aria-describedby": `${p.id}-discard-desc`,
          "data-on:click": LIGHT_DISMISS,
        },
        h("div", { class: "fc-dialog-header" }, h("span", { id: `${p.id}-discard-title` }, cx.messages.t("kit.form_dialog.discard_title"))),
        h(
          "div",
          { class: "fc-dialog-body flex items-start gap-3 text-subtle-foreground" },
          Icon({ name: "triangle-alert", class: "size-6 mt-0.5 shrink-0 text-red-600" }),
          h("p", { id: `${p.id}-discard-desc` }, cx.messages.t("kit.form_dialog.discard_message")),
        ),
        h(
          "div",
          { class: "fc-dialog-footer" },
          h("button", { type: "button", class: "fc-btn fc-btn-text", autofocus: true, "data-on:click": CLOSE_DIALOG }, cx.messages.t("kit.form_dialog.keep_editing")),
          " ",
          h(
            "button",
            { type: "button", class: "fc-btn fc-btn-danger", "data-on:click": `el.closest('dialog').close(); document.getElementById('${id(p.id)}').close()` },
            cx.messages.t("kit.form_dialog.discard"),
          ),
        ),
      ),
    ),
  );
}

/** Attributes in key order, as the Go templ attribute map writes them. */
function sortedAttrs(a: Attrs): Attrs {
  return Object.fromEntries(Object.entries(a).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

function formDialogFooter(p: FormDialogProps): Html {
  return withContext((cx) =>
    fragment(
      h("button", { type: "button", class: buttonClasses("ghost", "md"), "data-attr:disabled": busy(p), "data-on:click": formDialogDismissExpr(p) }, cx.messages.t("kit.dialog.cancel")),
      " ",
      h(
        "button",
        {
          type: "submit",
          form: formDialogFormId(p.id),
          class: buttonClasses("primary", "md"),
          disabled: p.requireChange === true,
          "data-attr:disabled": submitDisabledExpr(p),
        },
        p.submitLabel ?? "",
      ),
    ),
  );
}

/** form-dialog.md (part form-dialog-error) props. */
export interface FormDialogErrorProps {
  readonly dialogId: string;
  readonly message?: string | undefined;
}

/** The form-level error region: always present so a failed submit patches it by id; empty without a message. */
export function FormDialogError(p: FormDialogErrorProps): Html {
  const message = p.message ?? "";
  return h("div", { id: formDialogErrorId(p.dialogId) }, message !== "" ? Alert({ variant: "destructive", role: "alert", icon: "circle-x", title: message }) : null);
}

/** form-section.md's props. */
export interface FormSectionProps {
  readonly title?: string;
  readonly description?: string;
  /** Colours the title red (`fc-danger-zone`). */
  readonly danger?: boolean;
  /** Draws the section as a bordered panel (`fc-card`). */
  readonly card?: boolean;
  /** The header's right-hand slot; the body is the children. */
  readonly actions?: Child;
}

/** The classes of a form section's root (form-section.md). */
export function formSectionClasses(p: Pick<FormSectionProps, "danger" | "card">): string {
  return cls("fc-form-section", p.danger && "fc-danger-zone", p.card && "fc-card");
}

/** form-section.md: a titled block of a drawer or page. */
export function FormSection(p: FormSectionProps, ...children: Child[]): Html {
  const desc = p.description ?? "";
  return h(
    "section",
    { class: formSectionClasses(p) },
    h(
      "header",
      { class: "fc-section-header" },
      h("div", {}, h("h3", { class: "fc-section-title" }, p.title ?? ""), desc !== "" ? h("p", { class: "fc-section-description" }, desc) : null),
      p.actions != null ? p.actions : null,
    ),
    h("div", { class: "fc-section-body" }, ...children),
  );
}

/** detail-field.md's props. */
export interface DetailFieldProps {
  readonly label?: string;
  /** Escaped text; without it the children are the value; with neither the value is an em dash. */
  readonly value?: string;
  /** Spans both columns of `.fc-detail-grid`. */
  readonly span?: boolean;
}

/** detail-field.md: a read-only labelled value in `.fc-detail-grid`. */
export function DetailField(p: DetailFieldProps, ...children: Child[]): Html {
  const value = p.value ?? "";
  return withContext((cx) =>
    h(
      "div",
      { class: p.span ? "fc-detail-field fc-span-2" : "fc-detail-field" },
      h("span", { class: "fc-field-label" }, p.label ?? ""),
      h("div", { class: "fc-detail-value" }, value !== "" ? value : blankSlot(cx, fragment(...children)) ? "\u2014" : fragment(...children)),
    ),
  );
}

/** autocomplete.md's props: a text input with suggestions the server searches as the user types. */
export interface AutocompleteProps {
  readonly id: string;
  readonly name?: string;
  readonly value?: string;
  readonly placeholder?: string;
  /** The search endpoint, a local path without a query. */
  readonly source?: string;
  /** The suggestions rendered with the page. */
  readonly options?: readonly Option[];
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly describedBy?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** The datalist id of the autocomplete with this id (autocomplete.md). */
export function autocompleteListId(inputId: string): string {
  return `${id(inputId)}-options`;
}

const some = (v: string | undefined): string | undefined => (v === undefined || v === "" ? undefined : v);

/** autocomplete.md: `<input list>` + `<datalist>`; the browser filters, the server refreshes the suggestions. */
export function Autocomplete(p: AutocompleteProps): Html {
  const source = p.source ?? "";
  return fragment(
    h(
      "input",
      spread(
        {
          type: "text",
          class: cls(INPUT_CLASSES, p.class),
          id: id(p.id),
          name: some(p.name),
          value: some(p.value),
          placeholder: some(p.placeholder),
          list: autocompleteListId(p.id),
          autocomplete: "off",
          required: p.required === true,
          disabled: p.disabled === true,
          "aria-invalid": p.invalid ? "true" : undefined,
          "aria-describedby": some(p.describedBy),
          "data-on:input__debounce.300ms": !p.disabled && source !== "" ? `@get('${path(source)}?list=${autocompleteListId(p.id)}&q=' + encodeURIComponent(el.value))` : undefined,
        },
        p.attrs,
      ),
    ),
    AutocompleteOptions({ id: autocompleteListId(p.id), options: p.options }),
  );
}

/** autocomplete.md's autocomplete-options part props. */
export interface AutocompleteOptionsProps {
  /** The datalist id (`{input id}-options`). */
  readonly id: string;
  readonly options?: readonly Option[] | undefined;
}

/** The datalist; the search endpoint answers with it, patched by id. */
export function AutocompleteOptions(p: AutocompleteOptionsProps): Html {
  return h("datalist", { id: id(p.id) }, ...(p.options ?? []).map((o) => h("option", { value: o.value }, o.label)));
}
