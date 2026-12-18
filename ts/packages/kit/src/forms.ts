import { h, type Attrs, type Child, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { cls, oneOf, orDefault, pick, spread } from "./kit.ts";

// Class lists from the specs (input.md, textarea.md, select.md, checkbox.md, switch.md, label.md, field.md).
/** input.md's classes (password and secret-reference inputs use them too). */
export const INPUT_CLASSES = "h-9 w-full min-w-0 rounded-lg border border-input bg-card px-3 text-sm transition-colors outline-none placeholder:text-muted-foreground file:mr-3 file:h-full file:border-0 file:bg-transparent file:text-sm file:font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";
/** textarea.md's classes (the code editor uses them too). */
export const TEXTAREA_CLASSES = "field-sizing-content min-h-16 w-full rounded-lg border border-input bg-card px-3 py-2 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";
const SELECT_WRAP = "relative block has-[:disabled]:opacity-50 [&>select]:[appearance:base-select] [&:has(select:open)>svg]:rotate-180";
const SELECT = "h-9 w-full appearance-none items-center overflow-clip whitespace-nowrap [overflow-clip-margin:content-box] rounded-lg border border-input bg-card pr-8 pl-3 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive focus-visible:ring-offset-background disabled:pointer-events-none [&::picker(select)]:[appearance:base-select] [&::picker(select)]:mt-1 [&::picker(select)]:rounded-lg [&::picker(select)]:border [&::picker(select)]:border-border [&::picker(select)]:bg-popover [&::picker(select)]:p-1 [&::picker(select)]:text-popover-foreground [&::picker(select)]:shadow-sm [&::picker-icon]:hidden [&_optgroup>legend]:px-2 [&_optgroup>legend]:py-1.5 [&_optgroup>legend]:text-xs [&_optgroup>legend]:font-medium [&_optgroup>legend]:text-muted-foreground [&_optgroup>legend]:cursor-default [&_optgroup>legend]:select-none [&_option]:flex [&_option]:items-center [&_option]:gap-2 [&_option]:rounded-md [&_option]:px-2 [&_option]:py-1.5 [&_option]:text-sm [&_option]:outline-none [&_option:hover]:bg-foreground/5 [&_option:focus]:bg-foreground/5 [&_option:checked]:font-medium [&_option::checkmark]:order-1 [&_option::checkmark]:ml-auto [&_option::checkmark]:size-4 [&_option::checkmark]:shrink-0 [&_option::checkmark]:content-[''] [&_option::checkmark]:bg-muted-foreground [&_option::checkmark]:[mask-size:100%_100%] [&_option::checkmark]:[mask-image:var(--select-checkmark)]";
const SELECT_CHEVRON = "pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground transition-transform";
const CONTROL_WRAP = "peer relative inline-flex shrink-0 has-[:disabled]:opacity-50";
const CHECKBOX = "peer size-4 shrink-0 appearance-none rounded-[4px] border border-input bg-background transition-colors outline-none checked:border-primary checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";
const CHECKBOX_MARK = "pointer-events-none absolute inset-0 m-auto size-3.5 text-primary-foreground opacity-0 peer-checked:opacity-100";
const SWITCH = "peer h-4.5 w-8 shrink-0 appearance-none rounded-full bg-foreground/20 shadow-xs transition-colors outline-none checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";
const SWITCH_THUMB = "pointer-events-none absolute top-1/2 left-0.5 size-3.5 -translate-y-1/2 rounded-full bg-background shadow-xs transition-transform peer-checked:translate-x-3.5";
const LABEL = "flex items-center gap-2 text-sm leading-none font-medium select-none peer-disabled:pointer-events-none peer-disabled:opacity-50 peer-has-[:disabled]:pointer-events-none peer-has-[:disabled]:opacity-50 has-[+:disabled]:pointer-events-none has-[+:disabled]:opacity-50 has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50";
const FIELD_LABEL_EXTRA = "leading-snug group-has-[:disabled]/field:opacity-50 group-has-[[aria-invalid=true]]/field:text-destructive group-data-[invalid=true]/field:text-destructive";
/** field.md's description classes. */
export const FIELD_DESC_CLASSES = "text-sm leading-relaxed text-muted-foreground [&_a]:underline [&_a]:underline-offset-4";
const FIELD_ERROR = "text-sm text-destructive";
const FIELD_GROUP = "@container/field-group flex flex-col gap-5";
const FIELD_BASE = "group/field flex min-w-0";
const SEARCH_INPUT = "fc-input-icon w-80 max-w-full";
const SUBMIT_ON_CHANGE = "el.form.requestSubmit()";

/** The `--select-checkmark` custom property of select.md's wrapper. */
const SELECT_CHECKMARK_STYLE =
  "--select-checkmark: url(\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path fill='none' stroke='currentColor' stroke-linecap='round' stroke-linejoin='round' stroke-width='2' d='M20 6L9 17l-5-5'/></svg>\")";

/** One (value, label) pair of a select, filter select, toggle group and the later option lists. */
export interface Option {
  readonly value: string;
  readonly label: string;
}

/** An attribute's value when it is not empty (Go's `if p.X != ""`). */
function some(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

/** input.md's props. */
export interface InputProps {
  readonly id?: string;
  readonly name?: string;
  /** Default `"text"`. */
  readonly type?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  /** Sets `aria-invalid="true"` (the field label turns red). */
  readonly invalid?: boolean;
  /** The id of the error/help text (`aria-describedby`). */
  readonly describedBy?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** input.md. */
export function Input(p: InputProps): Html {
  return h(
    "input",
    spread(
      {
        type: orDefault(p.type, "text"),
        class: cls(INPUT_CLASSES, p.class),
        id: some(p.id),
        name: some(p.name),
        value: some(p.value),
        placeholder: some(p.placeholder),
        required: p.required === true,
        disabled: p.disabled === true,
        "aria-invalid": p.invalid ? "true" : undefined,
        "aria-describedby": some(p.describedBy),
      },
      p.attrs,
    ),
  );
}

/** textarea.md's props. */
export interface TextareaProps {
  readonly id?: string;
  readonly name?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly rows?: number;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly describedBy?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** textarea.md. */
export function Textarea(p: TextareaProps): Html {
  return h(
    "textarea",
    spread(
      {
        class: cls(TEXTAREA_CLASSES, p.class),
        id: some(p.id),
        name: some(p.name),
        placeholder: some(p.placeholder),
        rows: p.rows !== undefined && p.rows > 0 ? String(p.rows) : undefined,
        required: p.required === true,
        disabled: p.disabled === true,
        "aria-invalid": p.invalid ? "true" : undefined,
        "aria-describedby": some(p.describedBy),
      },
      p.attrs,
    ),
    p.value ?? "",
  );
}

/** select.md's props. */
export interface SelectProps {
  readonly id?: string;
  readonly name?: string;
  readonly options?: readonly Option[];
  readonly selected?: string;
  /** Adds a first option with an empty value. */
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  readonly describedBy?: string;
  /** Goes on the wrapper `<span>` (width, layout); `attrs` go on the `<select>`. */
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** select.md: a native `<select>` with the base-select picker styling. */
export function Select(p: SelectProps): Html {
  const selected = p.selected ?? "";
  return h(
    "span",
    { class: cls(SELECT_WRAP, p.class), style: SELECT_CHECKMARK_STYLE },
    h(
      "select",
      spread(
        {
          class: SELECT,
          id: some(p.id),
          name: some(p.name),
          required: p.required === true,
          disabled: p.disabled === true,
          "aria-invalid": p.invalid ? "true" : undefined,
          "aria-describedby": some(p.describedBy),
        },
        p.attrs,
      ),
      some(p.placeholder) !== undefined ? h("option", { value: "" }, p.placeholder) : null,
      ...(p.options ?? []).map((o) => h("option", { value: o.value, selected: o.value === selected }, o.label)),
    ),
    Icon({ name: "chevron-down", class: SELECT_CHEVRON }),
  );
}

/** checkbox.md's props. */
export interface CheckboxProps {
  readonly id?: string;
  readonly name?: string;
  readonly value?: string;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  /** Renders the sibling `<label for={id}>`. */
  readonly label?: string;
  /** Goes on the wrapper `<span>`; `attrs` go on the `<input>`. */
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** checkbox.md: wrapper span (peer) + native checkbox + check icon, then the label. */
export function Checkbox(p: CheckboxProps): Child {
  return [
    h(
      "span",
      { class: cls(CONTROL_WRAP, p.class) },
      h(
        "input",
        spread(
          { type: "checkbox", class: CHECKBOX, id: some(p.id), name: some(p.name), value: some(p.value), checked: p.checked === true, disabled: p.disabled === true },
          p.attrs,
        ),
      ),
      Icon({ name: "check", class: CHECKBOX_MARK }),
    ),
    some(p.label) !== undefined ? h("label", { class: LABEL, for: p.id ?? "" }, p.label) : null,
  ];
}

/** switch.md's props. */
export interface SwitchProps {
  readonly id?: string;
  readonly name?: string;
  readonly value?: string;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  /** A sibling `<label for={id}>`; without one, give the input an `aria-label` in `attrs`. */
  readonly label?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** switch.md: a native checkbox with `role="switch"`. */
export function Switch(p: SwitchProps): Child {
  return [
    h(
      "span",
      { class: cls(CONTROL_WRAP, p.class) },
      h(
        "input",
        spread(
          { type: "checkbox", role: "switch", class: SWITCH, id: some(p.id), name: some(p.name), value: some(p.value), checked: p.checked === true, disabled: p.disabled === true },
          p.attrs,
        ),
      ),
      h("span", { class: SWITCH_THUMB }),
    ),
    some(p.label) !== undefined ? h("label", { class: LABEL, for: p.id ?? "" }, p.label) : null,
  ];
}

/** label.md's props. */
export interface LabelProps {
  readonly for?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** label.md. The children are the label text. */
export function Label(p: LabelProps, ...children: Child[]): Html {
  return h("label", spread({ class: cls(LABEL, p.class), for: p.for ?? "" }, p.attrs), ...children);
}

/** field.md's `orientation`. */
export type FieldOrientation = "vertical" | "horizontal" | "responsive";

const FIELD_ORIENTATIONS: Readonly<Record<FieldOrientation, string>> = {
  vertical: "flex-col gap-2",
  horizontal: "flex-row items-center gap-3 [&>[data-slot=field-label]]:flex-1",
  responsive:
    "flex-col gap-2 @md/field-group:flex-row @md/field-group:items-start @md/field-group:gap-4 @md/field-group:[&>[data-slot=field-label]]:w-1/3 @md/field-group:[&>[data-slot=field-label]]:shrink-0",
};

/** field.md's props (the `field` part with its label, description and error; the control is the children). */
export interface FieldProps {
  /** The `field_label` text. */
  readonly label?: string;
  /** The control's id. */
  readonly for?: string;
  readonly orientation?: FieldOrientation;
  /** Help text under the control. */
  readonly description?: string;
  /** Rendered as `field_error` (`role="alert"`) only when not empty. */
  readonly error?: string;
  /** The error element's id the control's `aria-describedby` points at; default `for` + `-err`. */
  readonly errorId?: string;
  /** Adds the red `*` marker (aria-hidden) to the label; the control itself carries `required`. */
  readonly required?: boolean;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** field.md's `field`: label, control (children), description, error. */
export function Field(p: FieldProps, ...children: Child[]): Html {
  const errorId = some(p.errorId) ?? `${p.for ?? ""}-err`;
  return h(
    "div",
    spread(
      { role: "group", "data-slot": "field", class: cls(FIELD_BASE, pick("field orientation", FIELD_ORIENTATIONS, p.orientation, "vertical"), p.class) },
      p.attrs,
    ),
    some(p.label) !== undefined
      ? h(
          "label",
          { class: cls(LABEL, FIELD_LABEL_EXTRA), for: p.for ?? "", "data-slot": "field-label" },
          p.label,
          p.required ? h("span", { class: "text-destructive", "aria-hidden": "true" }, "*") : null,
        )
      : null,
    ...children,
    some(p.description) !== undefined ? h("p", { class: FIELD_DESC_CLASSES }, p.description) : null,
    some(p.error) !== undefined ? h("div", { id: errorId, role: "alert", class: FIELD_ERROR }, p.error) : null,
  );
}

/** field.md's field_group props. */
export interface FieldGroupProps {
  readonly class?: string;
}

/** field.md's field_group (container for responsive fields). */
export function FieldGroup(p: FieldGroupProps, ...children: Child[]): Html {
  return h("div", { class: cls(FIELD_GROUP, p.class) }, ...children);
}

/** form-field.md's props (the hand-built FcFormField). */
export interface FormFieldProps {
  readonly label?: string;
  readonly for?: string;
  readonly required?: boolean;
  /** Spans both columns of `.fc-form-grid` (`fc-span-2`). */
  readonly span?: boolean;
  readonly help?: string;
  /** Replaces `help`; it is `<small id="{for}-msg" class="fc-field-error">`. */
  readonly error?: string;
}

/** form-field.md. The children are the control. */
export function FormField(p: FormFieldProps, ...children: Child[]): Html {
  const forId = p.for ?? "";
  return h(
    "div",
    { class: p.span ? "fc-form-field fc-span-2" : "fc-form-field" },
    h("label", { for: forId, class: "fc-field-label" }, p.label ?? "", p.required ? h("span", { class: "fc-required" }, "*") : null),
    ...children,
    some(p.error) !== undefined
      ? h("small", { id: `${forId}-msg`, class: "fc-field-error" }, p.error)
      : some(p.help) !== undefined
        ? h("small", { class: "fc-field-help" }, p.help)
        : null,
  );
}

/** search-input.md's props. */
export interface SearchInputProps {
  /** Default `"q"`. */
  readonly name?: string;
  readonly placeholder?: string;
  readonly value?: string;
  /** Replaces the wrapper's width classes (default `w-80 max-w-full`). */
  readonly class?: string;
  /** Goes on the `<input>` (data-bind, live-search handlers). */
  readonly attrs?: Attrs;
}

/** search-input.md: a search box with a leading icon. */
export function SearchInput(p: SearchInputProps): Html {
  return h(
    "div",
    { class: some(p.class) !== undefined ? `fc-input-icon ${p.class}` : SEARCH_INPUT },
    Icon({ name: "search", class: "size-[1rem]" }),
    h(
      "input",
      spread(
        {
          type: "search",
          name: orDefault(p.name, "q"),
          class: "fc-input",
          placeholder: p.placeholder ?? "",
          "aria-label": p.placeholder ?? "",
          value: some(p.value),
        },
        p.attrs,
      ),
    ),
  );
}

/** filter-select.md's props. */
export interface FilterSelectProps {
  readonly name?: string;
  readonly label?: string;
  /** The empty option ("All statuses"): choosing it clears the filter. */
  readonly placeholder?: string;
  readonly options?: readonly Option[];
  readonly selected?: string;
  /** Adds `data-on:change="el.form.requestSubmit()"` (native GET form). */
  readonly autoSubmit?: boolean;
  /** Goes on the `<select>` (e.g. a Datastar live-filter handler instead of `autoSubmit`). */
  readonly attrs?: Attrs;
}

/** filter-select.md: a labelled `.fc-select` for a filter row; its id is `filter-{name}`. */
export function FilterSelect(p: FilterSelectProps): Html {
  const fieldId = `filter-${p.name ?? ""}`;
  const selected = p.selected ?? "";
  return h(
    "div",
    { class: "fc-form-field" },
    h("label", { class: "fc-field-label", for: fieldId }, p.label ?? ""),
    h(
      "select",
      spread({ id: fieldId, name: p.name ?? "", class: "fc-select", "data-on:change": p.autoSubmit ? SUBMIT_ON_CHANGE : undefined }, p.attrs),
      h("option", { value: "" }, p.placeholder ?? ""),
      ...(p.options ?? []).map((o) => h("option", { value: o.value, selected: o.value === selected }, o.label)),
    ),
  );
}

/** toggle.md's `kind`. */
export type ToggleKind = "independent" | "exclusive";

/** toggle.md's `size`. */
export type ToggleSize = "sm" | "md" | "lg";

const TOGGLE_KINDS: readonly ToggleKind[] = ["independent", "exclusive"];

const TOGGLE_BASE =
  "inline-flex shrink-0 cursor-pointer items-center justify-center border border-transparent text-sm font-medium whitespace-nowrap transition-colors select-none text-muted-foreground hover:bg-foreground/5 hover:text-foreground has-[:checked]:bg-foreground/10 has-[:checked]:text-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-background has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50";

const TOGGLE_SIZES: Readonly<Record<ToggleSize, string>> = {
  sm: "h-8 gap-1.5 rounded-md px-2",
  md: "h-9 gap-2 rounded-lg px-3",
  lg: "h-10 gap-2 rounded-lg px-4",
};

/** toggle.md's props. */
export interface ToggleGroupProps {
  readonly kind?: ToggleKind;
  readonly size?: ToggleSize;
  readonly name?: string;
  readonly options?: readonly Option[];
  readonly selected?: readonly string[];
  /** Goes on the group's `<div>`. */
  readonly attrs?: Attrs;
  /** Goes on each `<input>`. */
  readonly inputAttrs?: Attrs;
}

/**
 * toggle.md's group of toggles. The kind and the size are validated before anything renders, so a bad one is
 * refused for a group with no options too (contract section 3 rule 5).
 */
export function ToggleGroup(p: ToggleGroupProps): Html {
  const inputType = oneOf("toggle kind", p.kind, "independent", TOGGLE_KINDS) === "exclusive" ? "radio" : "checkbox";
  const sizeClass = pick("toggle size", TOGGLE_SIZES, p.size, "md");
  const selected = p.selected ?? [];
  return h(
    "div",
    spread({ class: "inline-flex w-fit items-center gap-1 rounded-lg border border-border p-1" }, p.attrs),
    ...(p.options ?? []).map((o) =>
      h(
        "label",
        { class: cls(TOGGLE_BASE, sizeClass) },
        h("input", spread({ type: inputType, name: p.name ?? "", value: o.value, class: "sr-only", checked: selected.includes(o.value) }, p.inputAttrs)),
        o.label,
      ),
    ),
  );
}
