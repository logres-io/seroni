import { fragment, h, id, refuse, signal, signalAttr, withContext, type Attrs, type Child, type Html, type RenderContext } from "@seroni/views";
import { buttonClasses } from "./button.ts";
import { INPUT_CLASSES, type Option } from "./forms.ts";
import { Icon } from "./icon.ts";
import { cls, jsMessage, orDefault, spread } from "./kit.ts";

// The three selects of the kit: search-select.md (a disclosure of links or radios), multi-select.md (a disclosure of
// checkboxes) and pick-list.md (the dual-pane picker). Every expression below is a constant of the kit; only
// validated ids and signal names (id(), signal()) and catalog text (jsMessage) are ever put into one. Option and
// item values and labels are data: they go into plain attributes and text only.

/** The expression that filters an option by the search signal (the same in the three selects). */
function filterExpr(signalName: string): string {
  const s = `$${signal(signalName)}`;
  return `!${s}.trim() || el.dataset.filterText.includes(${s}.trim().toLowerCase())`;
}

/** What an option's filter matches: its label and value, lower-cased (the value left out when equal to the label). */
export function multiSelectFilterText(o: Option): string {
  return o.label === o.value ? o.label.toLowerCase() : `${o.label} ${o.value}`.toLowerCase();
}

// Class lists the controls of forms.ts (checkbox.md) use; forms.ts keeps them module-private and a pick-list row
// wraps its checkbox itself (the locked row carries a hidden input inside the wrapper), so they are written here
// as Go's pick-list does by name.
const CONTROL_WRAP = "peer relative inline-flex shrink-0 has-[:disabled]:opacity-50";
const CHECKBOX = "peer size-4 shrink-0 appearance-none rounded-[4px] border border-input bg-background transition-colors outline-none checked:border-primary checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none";
const CHECKBOX_MARK = "pointer-events-none absolute inset-0 m-auto size-3.5 text-primary-foreground opacity-0 peer-checked:opacity-100";

// ---------------------------------------------------------------------------------------------------------------
// search-select.md

/** search-select.md's props. */
export interface SearchSelectProps {
  /** Derives the parts: `{id}-field`, `{id}-label`, `{id}-summary`, `{id}-options`. */
  readonly id: string;
  readonly label: string;
  readonly options?: readonly Option[];
  readonly selected?: string;
  /** The address an option links to, from its value (link mode; unused in form mode). */
  readonly href?: (value: string) => string;
  /** Selects form mode: the options are radios of this name. */
  readonly name?: string;
  /** Form mode only. */
  readonly required?: boolean;
  /** Form mode only. */
  readonly disabled?: boolean;
  /** Form mode only. */
  readonly invalid?: boolean;
  /** Form mode only. */
  readonly describedBy?: string;
  /** The trigger's text when nothing is chosen. */
  readonly placeholder?: string;
  /** Holds the search text. */
  readonly signal: string;
  readonly emptyText?: string;
  /** Drops the root and the visible label (a Field supplies them); `class` then goes on the details. */
  readonly embedded?: boolean;
  /** On every option link (a live link's `@get` on click), or in form mode on every radio. */
  readonly optionAttrs?: Attrs;
  readonly class?: string;
}

/** The id of a search select's trigger text. */
export function searchSelectSummaryId(idValue: string): string {
  return `${id(idValue)}-summary`;
}

/** The trigger's text: the chosen option's label, else the placeholder. */
export function searchSelectSummary(p: Pick<SearchSelectProps, "options" | "selected" | "placeholder">): string {
  const placeholder = p.placeholder ?? "";
  const chosen = (p.options ?? []).find((o) => o.value === (p.selected ?? ""));
  return chosen !== undefined ? chosen.label : placeholder;
}

// Runs when an option is clicked: the trigger shows the choice and the list closes.
const CHOOSE_EXPR =
  "const d = el.closest('details'); d.querySelector('.fc-multiselect-summary').textContent = el.textContent; d.querySelectorAll('[role=option]').forEach(o => o.setAttribute('aria-selected', o === el)); d.open = false";
// Focuses the search box when the disclosure opens.
const TOGGLE_EXPR = "el.open && el.querySelector('.fc-multiselect-search').focus()";
// Form mode, on a radio change: the trigger shows the chosen label (the placeholder for the none-radio).
const FORM_CHANGE_EXPR =
  "if (evt.target.matches('input[type=radio]')) { const r = el.querySelector('.fc-multiselect-options input:checked'); el.querySelector('.fc-multiselect-summary').textContent = r && r.value ? r.nextElementSibling.textContent : el.dataset.placeholder; if (!evt.target.matches(':focus-visible')) el.open = false }";
// Opens the list when a required field is refused on submit.
const INVALID_EXPR = "el.open = true";

function searchEmptyExpr(signalName: string): string {
  const s = `$${signal(signalName)}`;
  return `${s}.trim() && ![...el.parentElement.querySelectorAll('[data-filter-text]')].some(o => o.dataset.filterText.includes(${s}.trim().toLowerCase()))`;
}

function searchDetailsAttrs(p: SearchSelectProps, form: boolean): Attrs {
  const a: Record<string, Attrs[string]> = { "data-on:toggle": TOGGLE_EXPR };
  if (form) {
    a["data-placeholder"] = p.placeholder ?? "";
    a["data-on:change"] = FORM_CHANGE_EXPR;
    if (p.required === true) a["data-on:invalid__capture"] = INVALID_EXPR;
  }
  return a;
}

function searchSummaryAttrs(p: SearchSelectProps, form: boolean): Attrs {
  if (!form) return {};
  const a: Record<string, Attrs[string]> = {};
  if (p.disabled === true) {
    a["aria-disabled"] = "true";
    a["tabindex"] = "-1";
  }
  if (p.invalid === true) a["aria-invalid"] = "true";
  if ((p.describedBy ?? "") !== "") a["aria-describedby"] = p.describedBy;
  return a;
}

function searchOptionAttrs(p: SearchSelectProps, o: Option): Attrs {
  const attrs: Record<string, Attrs[string]> = {
    "data-filter-text": multiSelectFilterText(o),
    "data-show": filterExpr(p.signal),
    "data-on:click": CHOOSE_EXPR,
  };
  for (const [k, v] of Object.entries(p.optionAttrs ?? {})) {
    if (k === "data-on:click__prevent") {
      // A live link must not navigate; the choice is made first.
      if (typeof v !== "string") refuse(`kit: search-select optionAttrs ${JSON.stringify(k)} must be an expression text`);
      attrs[k] = `${CHOOSE_EXPR}; ${v}`;
      delete attrs["data-on:click"];
      continue;
    }
    attrs[k] = v;
  }
  return attrs;
}

function searchSelectBody(p: SearchSelectProps): Html {
  return withContext((cx) => {
    const form = (p.name ?? "") !== "";
    const options = p.options ?? [];
    const selected = p.selected ?? "";
    const emptyText = (): Html =>
      h("p", { class: "fc-multiselect-empty" }, orDefault(p.emptyText, cx.messages.t("kit.search_select.no_options")));
    const noMatches = (): Html =>
      h("p", { class: "fc-multiselect-empty", style: "display: none", "data-show": searchEmptyExpr(p.signal) }, cx.messages.t("kit.search_select.no_matches"));
    const embedded = p.embedded === true;
    const detailsClass = cls("fc-multiselect", form && p.disabled === true && "fc-multiselect-disabled", embedded && p.class);

    let list: Html;
    if (form) {
      const showNone = (p.placeholder ?? "") !== "" && p.required !== true;
      const hasSelected = options.some((o) => o.value === selected);
      list = h(
        "div",
        { id: `${id(p.id)}-options`, class: "fc-multiselect-options", role: "radiogroup", "aria-labelledby": `${p.id}-label` },
        showNone
          ? h(
              "label",
              { class: "fc-multiselect-option" },
              h("input", spread({ type: "radio", class: "fc-multiselect-radio", name: p.name, value: "", checked: !hasSelected, disabled: p.disabled === true }, p.optionAttrs)),
              h("span", null, p.placeholder),
            )
          : null,
        options.length === 0 ? emptyText() : null,
        options.map((o) =>
          h(
            "label",
            { class: "fc-multiselect-option", "data-filter-text": multiSelectFilterText(o), "data-show": filterExpr(p.signal) },
            h(
              "input",
              spread(
                { type: "radio", class: "fc-multiselect-radio", name: p.name, value: o.value, checked: o.value === selected, required: p.required === true, disabled: p.disabled === true },
                p.optionAttrs,
              ),
            ),
            h("span", null, o.label),
          ),
        ),
        options.length > 0 ? noMatches() : null,
      );
    } else {
      if (p.href === undefined) refuse("kit: search-select in link mode needs href");
      const href = p.href;
      list = h(
        "div",
        { id: `${id(p.id)}-options`, class: "fc-multiselect-options", role: "listbox", "aria-labelledby": `${p.id}-label` },
        options.length === 0 ? emptyText() : null,
        options.map((o) =>
          h(
            "a",
            spread({ class: "fc-multiselect-option", role: "option", href: href(o.value), "aria-selected": String(o.value === selected) }, searchOptionAttrs(p, o)),
            o.label,
          ),
        ),
        options.length > 0 ? noMatches() : null,
      );
    }

    return fragment(
      h("span", { id: `${p.id}-label`, class: embedded ? "fc-sr-only" : "fc-field-label" }, p.label),
      h(
        "details",
        { class: detailsClass, ...searchDetailsAttrs(p, form) },
        h(
          "summary",
          { class: "fc-select fc-multiselect-trigger", "aria-labelledby": `${p.id}-label ${p.id}-summary`, ...searchSummaryAttrs(p, form) },
          h("span", { id: searchSelectSummaryId(p.id), class: "fc-multiselect-summary" }, searchSelectSummary(p)),
        ),
        h(
          "div",
          { class: "fc-multiselect-panel", [`data-signals:${signalAttr(p.signal)}`]: "''" },
          h("input", {
            type: "search",
            class: "fc-input fc-multiselect-search",
            placeholder: cx.messages.t("kit.search_select.search"),
            "aria-label": cx.messages.t("kit.search_select.search_for", { label: p.label }),
            autocomplete: "off",
            [`data-bind:${signalAttr(p.signal)}`]: true,
          }),
          list,
        ),
      ),
    );
  });
}

/** search-select.md: a searchable single-choice select (links, or radios in form mode). */
export function SearchSelect(p: SearchSelectProps): Html {
  if (p.embedded === true) return searchSelectBody(p);
  return h("div", { id: `${id(p.id)}-field`, class: cls("fc-form-field", p.class) }, searchSelectBody(p));
}

// ---------------------------------------------------------------------------------------------------------------
// multi-select.md

/** multi-select.md's props. */
export interface MultiSelectProps {
  /** Derives the parts: `{id}-field`, `{id}-label`, `{id}-summary`, `{id}-options`. */
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly options?: readonly Option[];
  readonly selected?: readonly string[];
  /** The summary when nothing is chosen. */
  readonly placeholder?: string;
  /** Chosen labels listed (default 2); above it, `manyLabel` with `{0}` replaced by the count. */
  readonly maxLabels?: number;
  readonly manyLabel?: string;
  /** Lists the chosen options as removable chips under the trigger. */
  readonly chips?: boolean;
  /** Adds a search box bound to `signal`. */
  readonly search?: boolean;
  readonly signal?: string;
  readonly emptyText?: string;
  readonly open?: boolean;
  /** On every checkbox (a live filter's `@get` on change). */
  readonly optionAttrs?: Attrs;
  readonly describedBy?: string;
  readonly class?: string;
}

/** The id of a multi-select's summary part. */
export function multiSelectSummaryId(idValue: string): string {
  return `${id(idValue)}-summary`;
}

/** The id of a multi-select's options part. */
export function multiSelectOptionsId(idValue: string): string {
  return `${id(idValue)}-options`;
}

function maxLabels(p: MultiSelectProps): number {
  const n = p.maxLabels ?? 0;
  return n <= 0 ? 2 : n;
}

function manyLabel(cx: RenderContext, p: MultiSelectProps): string {
  return orDefault(p.manyLabel, cx.messages.t("kit.multiselect.selected", { count: "{0}" }));
}

function isChecked(p: MultiSelectProps, value: string): boolean {
  return (p.selected ?? []).includes(value);
}

/** The trigger's text: the placeholder, the chosen labels in option order (up to `maxLabels`), or `manyLabel` with the count. */
export function multiSelectSummary(cx: RenderContext, p: MultiSelectProps): string {
  const labels = (p.options ?? []).filter((o) => isChecked(p, o.value)).map((o) => o.label);
  if (labels.length === 0) return p.placeholder ?? "";
  if (labels.length <= maxLabels(p)) return labels.join(", ");
  return manyLabel(cx, p).replaceAll("{0}", String(labels.length));
}

// Recomputes the summary in the browser after any change: the rule of multiSelectSummary.
const SUMMARY_EXPR =
  "const c = [...el.querySelectorAll('.fc-multiselect-option input:checked')].map(i => i.nextElementSibling.textContent); el.querySelector('.fc-multiselect-summary').textContent = c.length === 0 ? el.dataset.placeholder : c.length <= +el.dataset.maxLabels ? c.join(', ') : el.dataset.manyLabel.replace('{0}', c.length)";

// Rebuilds the chips from the checked options after any change (text through textContent, never markup).
function chipsExpr(cx: RenderContext): string {
  return `; const ch = el.closest('.fc-form-field').querySelector('.fc-multiselect-chips'); ch.replaceChildren(...[...el.querySelectorAll('.fc-multiselect-option input:checked')].map(i => { const s = document.createElement('span'); s.className = 'fc-multiselect-chip'; s.dataset.value = i.value; const t = document.createElement('span'); t.textContent = i.nextElementSibling.textContent; const b = document.createElement('button'); b.type = 'button'; b.className = 'fc-multiselect-chip-remove'; b.setAttribute('aria-label', ${jsMessage(cx, "kit.multiselect.remove", "label", "t.textContent")}); b.textContent = '\u00d7'; s.append(t, b); return s }))`;
}

// Unchecks the option behind the clicked chip's button and lets the disclosure's change handler refresh.
const REMOVE_CHIP_EXPR =
  "const b = evt.target.closest('button'); if (b) { const d = el.closest('.fc-form-field').querySelector('details'); const i = [...d.querySelectorAll('input')].find(i => i.value === b.parentElement.dataset.value); i.checked = false; i.dispatchEvent(new Event('change', {bubbles: true})) }";

/** multi-select.md's summary part (a live list patches it by id). */
export function MultiSelectSummary(p: MultiSelectProps): Html {
  return withContext((cx) => h("span", { id: multiSelectSummaryId(p.id), class: "fc-multiselect-summary" }, multiSelectSummary(cx, p)));
}

/** multi-select.md's options part (a dependent list is patched by id). */
export function MultiSelectOptions(p: MultiSelectProps): Html {
  return withContext((cx) => {
    const options = p.options ?? [];
    const search = p.search === true;
    const name = p.name;
    return h(
      "div",
      {
        id: multiSelectOptionsId(p.id),
        class: "fc-multiselect-options",
        role: "group",
        "aria-labelledby": `${p.id}-label`,
        "aria-describedby": (p.describedBy ?? "") !== "" ? p.describedBy : undefined,
      },
      options.length === 0 ? h("p", { class: "fc-multiselect-empty" }, orDefault(p.emptyText, cx.messages.t("kit.multiselect.no_options"))) : null,
      options.map((o) =>
        h(
          "label",
          search ? { class: "fc-multiselect-option", "data-filter-text": multiSelectFilterText(o), "data-show": filterExpr(p.signal ?? "") } : { class: "fc-multiselect-option" },
          h("input", spread({ type: "checkbox", name, value: o.value, checked: isChecked(p, o.value) }, p.optionAttrs)),
          h("span", null, o.label),
        ),
      ),
    );
  });
}

/** multi-select.md: a checklist in a `<details>` whose checkboxes share one name. */
export function MultiSelect(p: MultiSelectProps): Html {
  return withContext((cx) => {
    let change = SUMMARY_EXPR;
    if (p.chips === true) change += chipsExpr(cx);
    const panel =
      p.search === true
        ? h(
            "div",
            { class: "fc-multiselect-panel", [`data-signals:${signalAttr(p.signal ?? "")}`]: "''" },
            h("input", {
              type: "search",
              class: "fc-input fc-multiselect-search",
              placeholder: cx.messages.t("kit.multiselect.search"),
              "aria-label": cx.messages.t("kit.multiselect.search_for", { label: p.label }),
              autocomplete: "off",
              [`data-bind:${signalAttr(p.signal ?? "")}`]: true,
            }),
            MultiSelectOptions(p),
          )
        : h("div", { class: "fc-multiselect-panel" }, MultiSelectOptions(p));
    return h(
      "div",
      { id: `${id(p.id)}-field`, class: cls("fc-form-field", p.class) },
      h("span", { id: `${p.id}-label`, class: "fc-field-label" }, p.label),
      h(
        "details",
        {
          class: "fc-multiselect",
          open: p.open === true,
          "data-placeholder": p.placeholder ?? "",
          "data-max-labels": String(maxLabels(p)),
          "data-many-label": manyLabel(cx, p),
          "data-on:change": change,
        },
        h("summary", { class: "fc-select fc-multiselect-trigger", "aria-labelledby": `${p.id}-label ${p.id}-summary` }, MultiSelectSummary(p)),
        panel,
      ),
      p.chips === true
        ? h(
            "div",
            { id: `${p.id}-chips`, class: "fc-multiselect-chips", "data-on:click": REMOVE_CHIP_EXPR },
            (p.options ?? [])
              .filter((o) => isChecked(p, o.value))
              .map((o) =>
                h(
                  "span",
                  { class: "fc-multiselect-chip", "data-value": o.value },
                  h("span", null, o.label),
                  h("button", { type: "button", class: "fc-multiselect-chip-remove", "aria-label": cx.messages.t("kit.multiselect.remove", { label: o.label }) }, "\u00d7"),
                ),
              ),
          )
        : null,
    );
  });
}

// ---------------------------------------------------------------------------------------------------------------
// pick-list.md

/** One entry of a pick list. */
export interface PickItem {
  /** Submitted, and data everywhere else; id-safe only when `key` is empty (then it is the checkbox id's token). */
  readonly value: string;
  /** The id-safe token of the checkbox id, for a value that is not (a role name such as `"yard:dispatcher"`). */
  readonly key?: string;
  readonly name: string;
  readonly code?: string;
  readonly note?: string;
  readonly checked?: boolean;
  /** A heading over a run of items; give the items sorted so each group is contiguous. */
  readonly group?: string;
  /** A one-line explanation under the code (truncated, the full text in its title); the filter matches it. */
  readonly description?: string;
  /** A pick the user may see but not change: always selected, not removable, still submitted under `name`. */
  readonly locked?: boolean;
}

/** pick-list.md's props. */
export interface PickListProps {
  readonly id: string;
  readonly signal: string;
  readonly filterSignal: string;
  readonly name: string;
  readonly itemIdPrefix?: string;
  readonly items?: readonly PickItem[];
  readonly availableTitle?: string;
  readonly selectedTitle?: string;
  readonly filterPlaceholder?: string;
  /** Adds "Select shown" and "Clear" to the left pane. */
  readonly bulk?: boolean;
  /** Renders the panes only (PickListFields): no form, no Save. */
  readonly embedded?: boolean;
  readonly emptyText?: string;
  readonly saveLabel?: string;
  readonly action?: string;
  readonly formAttrs?: Attrs;
}

const PICK_PANE = "flex min-w-0 flex-col overflow-hidden rounded-lg border border-border";
const PICK_HEADING = "text-[12px] font-semibold tracking-wider text-subtle-foreground uppercase";
const PICK_ROW_LEFT = "flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-foreground/5 has-[:checked]:bg-primary/10";
const PICK_ROW_RIGHT = "flex items-center justify-between gap-3 rounded-md px-2 py-1.5";
const PICK_REMOVE_EXT = "[&]:size-7 [&]:rounded-full cursor-pointer text-destructive";
const PICK_GROUP = "px-2 pt-2 pb-1 text-[11px] font-semibold tracking-wider text-subtle-foreground uppercase";

// Tells the surrounding form that its fields changed, so a dialog's dirty state sees a bulk change.
const PICK_NOTIFY_INPUT = "; const f = el.closest('form'); queueMicrotask(() => f && f.dispatchEvent(new Event('input', {bubbles: true})))";

function itemId(p: PickListProps, it: PickItem): string {
  return id((p.itemIdPrefix ?? "") + ((it.key ?? "") !== "" ? (it.key as string) : it.value));
}

/**
 * `v` as a single-quoted JavaScript string literal: backslash, quote, CR and LF are escaped, and `<` is written
 * `\x3c` so it can never be read as markup in whatever HTML context the literal is copied into (pick-list.md).
 */
function jsQuote(v: string): string {
  return `'${v.replace(/[\\'\n\r<]/g, (c) => (c === "\\" ? "\\\\" : c === "'" ? "\\'" : c === "\n" ? "\\n" : c === "\r" ? "\\r" : "\\x3c"))}'`;
}

/** A JSON array of strings written as Go's `json.Marshal` does (`<`, `>`, `&`, U+2028 and U+2029 as `\u` escapes). */
function jsonStrings(vs: readonly string[]): string {
  return JSON.stringify(vs).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// The positional initial value of the picked signal: one slot per bound checkbox in DOM order.
function pickSignals(p: PickListProps): string {
  const slots = (p.items ?? []).filter((it) => it.locked !== true).map((it) => (it.checked === true ? jsQuote(it.value) : "''"));
  return `{${signal(p.signal)}: [${slots.join(", ")}], ${signal(p.filterSignal)}: ''}`;
}

function pickFilterText(it: PickItem): string {
  return `${it.name} ${it.code ?? ""} ${it.description ?? ""}`.toLowerCase();
}

function lockedCount(p: PickListProps): number {
  return (p.items ?? []).filter((it) => it.locked === true).length;
}

function pickedCount(p: PickListProps): number {
  return (p.items ?? []).filter((it) => it.checked === true || it.locked === true).length;
}

// The selected count's expression: the signal's picks plus the locked ones.
function pickCountExpr(p: PickListProps): string {
  const l = lockedCount(p);
  return `$${signal(p.signal)}.filter(Boolean).length${l > 0 ? ` + ${l}` : ""}`;
}

function startsGroup(items: readonly PickItem[], i: number): boolean {
  const g = items[i]!.group ?? "";
  return g !== "" && (i === 0 || (items[i - 1]!.group ?? "") !== g);
}

/** The items of the group that item `i` opens. */
function groupOf(items: readonly PickItem[], i: number): PickItem[] {
  const g = items[i]!.group ?? "";
  const out: PickItem[] = [];
  for (const it of items.slice(i)) {
    if ((it.group ?? "") !== g) break;
    out.push(it);
  }
  return out;
}

function selectShownExpr(p: PickListProps): string {
  const s = `$${signal(p.signal)}`;
  return `const c = [...document.getElementById('${id(p.id)}').querySelectorAll('input[type=checkbox]:not(:disabled)')]; ${s} = c.map((x, i) => x.closest('label').style.display === 'none' ? ${s}[i] : x.value)${PICK_NOTIFY_INPUT}`;
}

function clearExpr(p: PickListProps): string {
  const s = `$${signal(p.signal)}`;
  return `${s} = ${s}.map(() => '')${PICK_NOTIFY_INPUT}`;
}

function pickText(it: PickItem): Html {
  return h(
    "span",
    { class: "flex min-w-0 flex-col" },
    h("span", { class: "truncate font-medium" }, it.name),
    h("span", { class: "truncate font-mono text-[12px] text-muted-foreground" }, it.code ?? ""),
    (it.description ?? "") !== "" ? h("span", { class: "truncate text-[12px] text-muted-foreground", title: it.description }, it.description) : null,
    (it.note ?? "") !== "" ? h("span", { class: "text-[11px] font-semibold tracking-wide text-muted-foreground uppercase" }, it.note) : null,
  );
}

function pickPanes(p: PickListProps): Html {
  return withContext((cx) => {
    const items = p.items ?? [];
    const picked = pickedCount(p);
    const left = items.map((it, i) => {
      const heading = startsGroup(items, i)
        ? h("div", { "data-show": filterExpr(p.filterSignal), "data-filter-text": groupOf(items, i).map(pickFilterText).join(" "), class: PICK_GROUP }, it.group)
        : null;
      const row =
        it.locked === true
          ? h(
              "label",
              { for: itemId(p, it), "data-show": filterExpr(p.filterSignal), "data-filter-text": pickFilterText(it), class: `${PICK_ROW_LEFT} cursor-default opacity-70` },
              pickText(it),
              h(
                "span",
                { class: CONTROL_WRAP },
                h("input", { type: "checkbox", class: CHECKBOX, id: itemId(p, it), checked: true, disabled: true }),
                Icon({ name: "check", class: CHECKBOX_MARK }),
                h("input", { type: "hidden", name: p.name, value: it.value }),
              ),
            )
          : h(
              "label",
              { for: itemId(p, it), "data-show": filterExpr(p.filterSignal), "data-filter-text": pickFilterText(it), class: PICK_ROW_LEFT },
              pickText(it),
              h(
                "span",
                { class: CONTROL_WRAP },
                h("input", {
                  type: "checkbox",
                  class: CHECKBOX,
                  id: itemId(p, it),
                  name: p.name,
                  value: it.value,
                  checked: it.checked === true,
                  [`data-bind:${signalAttr(p.signal)}`]: true,
                }),
                Icon({ name: "check", class: CHECKBOX_MARK }),
              ),
            );
      return [heading, row];
    });

    const right = items.map((it, i) => {
      let heading: Child = null;
      if (startsGroup(items, i)) {
        const members = groupOf(items, i);
        if (members.some((m) => m.locked === true)) {
          heading = h("div", { class: PICK_GROUP }, it.group);
        } else {
          const pickedExpr = `JSON.parse(el.dataset.members).some(v => $${signal(p.signal)}.includes(v))`;
          const hasPick = members.some((m) => m.checked === true);
          heading = h(
            "div",
            {
              "data-members": jsonStrings(members.map((m) => m.value)),
              "data-show": pickedExpr,
              style: hasPick ? undefined : "display: none",
              class: PICK_GROUP,
            },
            it.group,
          );
        }
      }
      const row =
        it.locked === true
          ? h(
              "div",
              { class: PICK_ROW_RIGHT },
              pickText(it),
              h(
                "span",
                {
                  class: "inline-flex size-7 shrink-0 items-center justify-center text-muted-foreground",
                  role: "img",
                  title: cx.messages.t("kit.picklist.locked"),
                  "aria-label": cx.messages.t("kit.picklist.locked_named", { name: it.name }),
                },
                Icon({ name: "lock", class: "size-[0.9rem]" }),
              ),
            )
          : h(
              "div",
              {
                "data-value": it.value,
                "data-show": `$${signal(p.signal)}.includes(el.dataset.value)`,
                style: it.checked === true ? undefined : "display: none",
                class: PICK_ROW_RIGHT,
              },
              pickText(it),
              h(
                "label",
                {
                  for: itemId(p, it),
                  title: cx.messages.t("kit.picklist.remove"),
                  "aria-label": cx.messages.t("kit.picklist.remove_named", { name: it.name }),
                  class: cls(buttonClasses("ghost", "icon"), PICK_REMOVE_EXT),
                },
                Icon({ name: "x", class: "size-[0.9rem]" }),
              ),
            );
      return [heading, row];
    });

    return fragment(
      h(
        "div",
        { class: PICK_PANE },
        h(
          "div",
          { class: "flex flex-col gap-2 border-b border-border bg-subtle p-3" },
          h("h4", { class: PICK_HEADING }, p.availableTitle ?? ""),
          h("input", { class: INPUT_CLASSES, type: "search", placeholder: p.filterPlaceholder ?? "", "aria-label": p.filterPlaceholder ?? "", [`data-bind:${signalAttr(p.filterSignal)}`]: true }),
          p.bulk === true
            ? h(
                "div",
                { class: "flex gap-2" },
                h("button", { type: "button", class: buttonClasses("outline", "sm"), "data-on:click": selectShownExpr(p) }, cx.messages.t("kit.picklist.select_shown")),
                h("button", { type: "button", class: buttonClasses("ghost", "sm"), "data-on:click": clearExpr(p) }, cx.messages.t("kit.picklist.clear")),
              )
            : null,
        ),
        h("div", { class: "h-[200px] overflow-y-auto p-1" }, left),
      ),
      h(
        "div",
        { class: PICK_PANE },
        h(
          "div",
          { class: "border-b border-border bg-subtle p-3" },
          h("h4", { class: PICK_HEADING }, orDefault(p.selectedTitle, cx.messages.t("kit.picklist.selected")), " (", h("span", { "data-text": pickCountExpr(p) }, String(picked)), ")"),
        ),
        h(
          "div",
          { class: "h-[200px] overflow-y-auto p-1" },
          right,
          h("p", { "data-show": `${pickCountExpr(p)} === 0`, style: picked > 0 ? "display: none" : undefined, class: "p-3 text-center text-muted-foreground" }, p.emptyText ?? ""),
        ),
      ),
    );
  });
}

/** pick-list.md's PickListFields: the two panes in a `<div>`, for a picker inside a form that already submits. */
export function PickListFields(p: PickListProps): Html {
  return h("div", { id: id(p.id), class: "grid grid-cols-1 gap-4 sm:grid-cols-2", "data-signals": pickSignals(p) }, pickPanes(p));
}

function pickListForm(p: PickListProps): Html {
  // method and action first, then the caller's attributes over them; the component's own attributes win over both
  const extra: Record<string, Attrs[string]> = {};
  if ((p.action ?? "") !== "") {
    extra["method"] = "post";
    extra["action"] = p.action;
  }
  Object.assign(extra, p.formAttrs ?? {});
  return h(
    "form",
    spread(
      {
        id: id(p.id),
        class: "grid grid-cols-1 gap-4 sm:grid-cols-2",
        "data-signals": pickSignals(p),
        "data-init": `el.dataset.snapshot = JSON.stringify($${signal(p.signal)})`,
      },
      extra,
    ),
    pickPanes(p),
    h(
      "div",
      { class: "sm:col-span-2 flex justify-end gap-2" },
      h(
        "button",
        { type: "submit", disabled: true, "data-attr:disabled": `JSON.stringify($${signal(p.signal)}) === el.form.dataset.snapshot`, class: buttonClasses("primary", "md") },
        Icon({ name: "check" }),
        p.saveLabel ?? "",
      ),
    ),
  );
}

/** pick-list.md: the dual-pane picker that posts the picked values under one name (PickListFields when `embedded`). */
export function PickList(p: PickListProps): Html {
  return p.embedded === true ? PickListFields(p) : pickListForm(p);
}
