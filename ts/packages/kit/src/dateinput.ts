import { h, id, refuse, withContext, type Attrs, type Html } from "@seroni/views";
import { INPUT_CLASSES } from "./forms.ts";
import { Icon } from "./icon.ts";
import { cls, jsMessage, spread } from "./kit.ts";

const some = (v: string | undefined): string | undefined => (v === undefined || v === "" ? undefined : v);

/** date-input.md's props: Value, Min and Max are YYYY-MM-DD and are not checked. */
export interface DateInputProps {
  readonly id?: string;
  readonly name?: string;
  readonly value?: string;
  readonly min?: string;
  readonly max?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  /** Sets aria-invalid="true". */
  readonly invalid?: boolean;
  /** The id of the error or help text (aria-describedby). */
  readonly describedBy?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** time-input.md's props: Value, Min and Max are 24-hour HH:MM or HH:MM:SS. */
export interface TimeInputProps extends DateInputProps {
  /** Seconds between allowed values ("900" for quarter hours, "1" to show seconds); empty is whole minutes. */
  readonly step?: string;
}

/** The date and time inputs' shared markup: input.md's classes on the browser's control. */
function nativeInput(kind: "date" | "time", p: TimeInputProps): Html {
  return h(
    "input",
    spread(
      {
        type: kind,
        class: cls(INPUT_CLASSES, p.class),
        id: some(p.id),
        name: some(p.name),
        value: some(p.value),
        min: some(p.min),
        max: some(p.max),
        step: some(p.step),
        required: p.required === true,
        disabled: p.disabled === true,
        "aria-invalid": p.invalid ? "true" : undefined,
        "aria-describedby": some(p.describedBy),
      },
      p.attrs,
    ),
  );
}

/** date-input.md: the browser's own date input. */
export function DateInput(p: DateInputProps): Html {
  return nativeInput("date", p);
}

/** time-input.md: the browser's own time input. */
export function TimeInput(p: TimeInputProps): Html {
  return nativeInput("time", p);
}

/** number-input.md's props. The numbers are strings, so what the server wrote is what the browser reads. */
export interface NumberInputProps {
  /** Required. */
  readonly id: string;
  readonly name?: string;
  readonly value?: string;
  readonly min?: string;
  readonly max?: string;
  /** The browser's step ("0.5"); empty is 1. Never "any": the buttons cannot step it. */
  readonly step?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  /** Disables the input and both buttons. */
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly describedBy?: string;
  /** Goes on the root; attrs on the `<input>`. */
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** Calls the input's own stepDown or stepUp, then dispatches input and change from it, as typing would. */
function numberStepExpr(fn: "stepDown" | "stepUp"): string {
  return `const i = el.parentElement.querySelector('input'); i.${fn}(); i.dispatchEvent(new Event('input', {bubbles: true})); i.dispatchEvent(new Event('change', {bubbles: true}))`;
}

/** number-input.md: the native number input between a decrease and an increase button. */
export function NumberInput(p: NumberInputProps): Html {
  return withContext((cx) =>
    h(
      "div",
      { class: cls("fc-number", p.class) },
      h(
        "button",
        {
          type: "button",
          class: "fc-number-step",
          tabindex: "-1",
          "aria-label": cx.messages.t("kit.number.decrease"),
          disabled: p.disabled === true,
          "data-on:click": numberStepExpr("stepDown"),
        },
        Icon({ name: "minus", class: "size-4" }),
      ),
      h(
        "input",
        spread(
          {
            type: "number",
            class: `${INPUT_CLASSES} fc-number-input`,
            id: id(p.id),
            name: some(p.name),
            value: some(p.value),
            min: some(p.min),
            max: some(p.max),
            step: some(p.step),
            placeholder: some(p.placeholder),
            required: p.required === true,
            disabled: p.disabled === true,
            "aria-invalid": p.invalid ? "true" : undefined,
            "aria-describedby": some(p.describedBy),
          },
          p.attrs,
        ),
      ),
      h(
        "button",
        {
          type: "button",
          class: "fc-number-step",
          tabindex: "-1",
          "aria-label": cx.messages.t("kit.number.increase"),
          disabled: p.disabled === true,
          "data-on:click": numberStepExpr("stepUp"),
        },
        Icon({ name: "plus", class: "size-4" }),
      ),
    ),
  );
}

/** tag-input.md's props: free-text values under one name; the entry carries the same name. */
export interface TagInputProps {
  /** Required; the parts derive from it ({id}-list, {id}-entry). */
  readonly id: string;
  /** Required: every value posts under it. */
  readonly name: string;
  readonly values?: readonly string[];
  readonly placeholder?: string;
  /** The most tags the page will add; 0 is no limit. The server enforces the limit. */
  readonly max?: number;
  /** The entry's maxlength; 0 is none. */
  readonly maxLength?: number;
  /** Disables the entry, the hidden inputs and the remove buttons: nothing is posted. */
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly describedBy?: string;
  /** Goes on the root; attrs on the entry. */
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** Serves every remove button, also those of tags added in the page, and puts focus in the entry. */
const TAGS_CLICK_EXPR =
  "const b = evt.target.closest('.fc-tags-remove'); if (b) { b.closest('.fc-tags-item').remove(); el.dispatchEvent(new Event('input', {bubbles: true})) }; el.querySelector('.fc-tags-entry').focus()";
/** Turns Enter (with text) and a comma into a change event on the entry; Backspace in an empty entry removes the last tag. */
const TAGS_KEY_EXPR =
  "const t = evt.target; if (!evt.isComposing && t.matches('.fc-tags-entry')) { if (evt.key === ',' || (evt.key === 'Enter' && t.value.trim())) { evt.preventDefault(); t.dispatchEvent(new Event('change', {bubbles: true})) } else if (evt.key === 'Backspace' && !t.value) { const last = el.querySelector('.fc-tags-list > :last-child'); if (last) { last.remove(); el.dispatchEvent(new Event('input', {bubbles: true})) } } }";

/** Adds what the entry holds; the typed text reaches the page only through textContent, value and setAttribute. */
function tagsAddExpr(label: string): string {
  return `const t = evt.target; if (t.matches('.fc-tags-entry')) { const list = el.querySelector('.fc-tags-list'); t.value.split(',').map(v => v.trim()).filter(Boolean).forEach(v => { if ([...list.querySelectorAll('input')].some(i => i.value === v) || (el.dataset.max && list.children.length >= Number(el.dataset.max))) { return } const item = el.querySelector('.fc-tags-proto > li').cloneNode(true); item.querySelector('span').textContent = v; const i = item.querySelector('input'); i.disabled = false; i.value = v; item.querySelector('button').setAttribute('aria-label', ${label}); list.append(item) }); t.value = ''; el.dispatchEvent(new Event('input', {bubbles: true})) }`;
}

/**
 * The rule a server applies to what a tag input posts (tag-input.md): every value posted under the input's name is
 * split on commas, each part trimmed, and empty parts and repeats dropped.
 */
export function tagValues(posted: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of posted) {
    for (const raw of v.split(",")) {
      const part = raw.trim();
      if (part !== "" && !out.includes(part)) out.push(part);
    }
  }
  return out;
}

/** tag-input.md. */
export function TagInput(p: TagInputProps): Html {
  if (p.name === undefined || p.name === "") {
    refuse("kit: tag input: Name (name) is required: every value posts under it (tag-input.md)");
  }
  const name = p.name;
  return withContext((cx) =>
    h(
      "div",
      {
        id: id(p.id),
        class: cls("fc-tags", p.class),
        "data-max": p.max !== undefined && p.max > 0 ? String(p.max) : undefined,
        "data-on:click": TAGS_CLICK_EXPR,
        "data-on:keydown": TAGS_KEY_EXPR,
        "data-on:change": tagsAddExpr(jsMessage(cx, "kit.tags.remove", "label", "v")),
      },
      h(
        "ul",
        { id: `${id(p.id)}-list`, class: "fc-tags-list" },
        (p.values ?? []).map((v) =>
          h(
            "li",
            { class: "fc-tags-item" },
            h("span", {}, v),
            h("input", { type: "hidden", name, value: v, disabled: p.disabled === true }),
            h(
              "button",
              { type: "button", class: "fc-tags-remove", "aria-label": cx.messages.t("kit.tags.remove", { label: v }), disabled: p.disabled === true },
              Icon({ name: "x", class: "size-3" }),
            ),
          ),
        ),
      ),
      h(
        "input",
        spread(
          {
            type: "text",
            id: `${id(p.id)}-entry`,
            class: "fc-tags-entry",
            name,
            placeholder: some(p.placeholder),
            autocomplete: "off",
            maxlength: p.maxLength !== undefined && p.maxLength > 0 ? String(p.maxLength) : undefined,
            disabled: p.disabled === true,
            "aria-invalid": p.invalid ? "true" : undefined,
            "aria-describedby": some(p.describedBy),
          },
          p.attrs,
        ),
      ),
      h(
        "ul",
        { hidden: true, class: "fc-tags-proto" },
        h(
          "li",
          { class: "fc-tags-item" },
          h("span"),
          h("input", { type: "hidden", name, disabled: true }),
          h("button", { type: "button", class: "fc-tags-remove" }, Icon({ name: "x", class: "size-3" })),
        ),
      ),
    ),
  );
}

/** file-upload.md's props: a drop zone around the browser's file input. */
export interface FileUploadProps {
  /** Required. */
  readonly id: string;
  readonly name?: string;
  /** The zone's line of text (default from the catalog). */
  readonly title?: string;
  /** Says what is accepted, in words ("PDF, up to 10 MB"). */
  readonly hint?: string;
  readonly accept?: string;
  readonly multiple?: boolean;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  /** The id of the error text, after the hint. */
  readonly describedBy?: string;
  /** Adds the early size check; 0 is none. */
  readonly maxBytes?: number;
  /** Goes on the root; attrs on the `<input>`. */
  readonly class?: string;
  readonly attrs?: Attrs;
}

const UPLOAD_OVER_EXPR = "el.classList.add('fc-upload-over')";
const UPLOAD_LEAVE_EXPR = "el.contains(evt.relatedTarget) || el.classList.remove('fc-upload-over')";
/** Gives the dropped files to the input (the first one to a single-file input) and dispatches change from it. */
const UPLOAD_DROP_EXPR =
  "el.classList.remove('fc-upload-over'); const i = el.querySelector('.fc-upload-input'); const f = evt.dataTransfer.files; if (!i.disabled && f.length) { if (i.multiple) { i.files = f } else { const d = new DataTransfer(); d.items.add(f[0]); i.files = d.files }; i.dispatchEvent(new Event('change', {bubbles: true})) }";
/** Refuses a chosen file above data-max-bytes with the message in data-too-large. */
const UPLOAD_CHECK_EXPR = "const big = [...el.files].some(f => f.size > Number(el.dataset.maxBytes)); el.setCustomValidity(big ? el.dataset.tooLarge : ''); big && el.reportValidity()";

/** file-upload.md. */
export function FileUpload(p: FileUploadProps): Html {
  return withContext((cx) => {
    const title = p.title !== undefined && p.title !== "" ? p.title : cx.messages.t(p.multiple === true ? "kit.upload.title_multiple" : "kit.upload.title");
    const hint = p.hint !== undefined && p.hint !== "";
    const describedBy = hint ? cls(`${id(p.id)}-hint`, p.describedBy) : (p.describedBy ?? "");
    const limited = p.maxBytes !== undefined && p.maxBytes > 0;
    return h(
      "div",
      {
        class: cls("fc-upload", p.class),
        "data-on:dragover__prevent": UPLOAD_OVER_EXPR,
        "data-on:dragleave": UPLOAD_LEAVE_EXPR,
        "data-on:drop__prevent": UPLOAD_DROP_EXPR,
      },
      Icon({ name: "upload", class: "fc-upload-icon" }),
      h("p", { class: "fc-upload-title" }, title),
      hint ? h("p", { id: `${id(p.id)}-hint`, class: "fc-upload-hint" }, p.hint) : null,
      h(
        "input",
        spread(
          {
            type: "file",
            id: id(p.id),
            name: some(p.name),
            class: "fc-upload-input",
            accept: some(p.accept),
            multiple: p.multiple === true,
            required: p.required === true,
            disabled: p.disabled === true,
            "aria-invalid": p.invalid ? "true" : undefined,
            "aria-describedby": describedBy === "" ? undefined : describedBy,
            "data-max-bytes": limited ? String(p.maxBytes) : undefined,
            "data-too-large": limited ? cx.messages.t("kit.upload.too_large") : undefined,
            "data-on:change": limited ? UPLOAD_CHECK_EXPR : undefined,
          },
          p.attrs,
        ),
      ),
    );
  });
}
