import { fragment, h, id, refuse, withContext, type Attrs, type Html } from "@seroni/views";
import { orDefault, spread } from "./kit.ts";

// The Local* components share one structure (local-time.md, Behaviour): the text sits in a data-ignore-morph span,
// and data-init names the value itself. Every value put into an expression is checked first (an RFC 3339 instant,
// a plain decimal, a currency code), so it needs no escaping inside the quotes.

const LOCALE_EXPR = "document.documentElement.lang || undefined";
const TEXT_TARGET = "el.firstElementChild.textContent = ";
const ZERO_TIME_MS = -62135596800000; // Go's zero time, 0001-01-01T00:00:00Z

/** local-time.md's props. */
export interface LocalTimeProps {
  /** The instant, RFC 3339 text (or a Date); absent or the zero time renders `empty`. */
  readonly at?: string | Date | undefined;
  readonly dateOnly?: boolean | undefined;
  /** The text for a missing `at` (default "-"). */
  readonly empty?: string;
}

/** The instant in whole seconds as UTC RFC 3339 text, or undefined for no instant. */
function instant(at: string | Date | undefined): string | undefined {
  if (at === undefined || at === "") return undefined;
  const ms = at instanceof Date ? at.getTime() : Date.parse(at);
  if (!Number.isFinite(ms)) refuse(`kit: LocalTime: ${JSON.stringify(String(at))} is not an RFC 3339 instant`);
  if (ms === ZERO_TIME_MS) return undefined;
  const d = new Date(Math.floor(ms / 1000) * 1000);
  const year = d.getUTCFullYear();
  if (year < 0 || year > 9999) refuse("kit: LocalTime: the year must be 0000 to 9999");
  return d.toISOString().replace(".000Z", "Z");
}

/** local-time.md: a UTC instant the browser rewrites in the viewer's locale and time zone. */
export function LocalTime(p: LocalTimeProps): Html {
  const dt = instant(p.at);
  if (dt === undefined) return fragment(orDefault(p.empty, "-"));
  const dateOnly = p.dateOnly === true;
  const fn = dateOnly ? "toLocaleDateString" : "toLocaleString";
  const fallback = dateOnly ? dt.slice(0, 10) : `${dt.slice(0, 10)} ${dt.slice(11, 19)} UTC`;
  return h("time", { datetime: dt, "data-init": `${TEXT_TARGET}new Date('${dt}').${fn}(${LOCALE_EXPR})` }, h("span", { "data-ignore-morph": true }, fallback));
}

/** date-range.md's props. */
export interface DateRangeProps {
  /** Derives the parts: {id}-label, {id}-from, {id}-to. */
  readonly id: string;
  readonly label?: string;
  readonly fromName?: string;
  readonly toName?: string;
  readonly from?: string;
  readonly to?: string;
  readonly fromLabel?: string;
  readonly toLabel?: string;
  readonly attrs?: Attrs;
}

/** Re-reads the other input's value into this one's bound on focus (date-range.md, Behaviour b). */
function boundExpr(bound: string, otherId: string): string {
  return `el.${bound} = document.getElementById('${id(otherId)}').value`;
}

/** date-range.md: a whole-day range as two native date inputs. */
export function DateRange(p: DateRangeProps): Html {
  const root = id(p.id);
  return withContext((cx) =>
    h(
      "div",
      { id: root, class: "fc-form-field", role: "group", "aria-labelledby": `${p.id}-label` },
      h("span", { id: `${p.id}-label`, class: "fc-field-label" }, p.label),
      h(
        "div",
        { class: "flex items-center gap-2" },
        h(
          "input",
          spread(
            {
              type: "date",
              id: `${p.id}-from`,
              name: orDefault(p.fromName, "from"),
              class: "fc-input min-w-0 flex-1",
              "aria-label": orDefault(p.fromLabel, cx.messages.t("kit.date_range.from")),
              value: p.from ? p.from : undefined,
              max: p.to ? p.to : undefined,
              "data-on:focus": boundExpr("max", `${p.id}-to`),
            },
            p.attrs,
          ),
        ),
        h("span", { class: "text-muted-foreground", "aria-hidden": "true" }, "\u2013"),
        h(
          "input",
          spread(
            {
              type: "date",
              id: `${p.id}-to`,
              name: orDefault(p.toName, "to"),
              class: "fc-input min-w-0 flex-1",
              "aria-label": orDefault(p.toLabel, cx.messages.t("kit.date_range.to")),
              value: p.to ? p.to : undefined,
              min: p.from ? p.from : undefined,
              "data-on:focus": boundExpr("min", `${p.id}-from`),
            },
            p.attrs,
          ),
        ),
      ),
    ),
  );
}

const PLAIN_DECIMAL = /^-?[0-9]+(\.[0-9]+)?$/;
const MAX_FRACTION_DIGITS = 20;

/** The number of fraction digits of a plain decimal; text that is not one, or with too many digits, is refused. */
function fractionDigits(component: string, value: string): number {
  if (!PLAIN_DECIMAL.test(value)) refuse(`kit: ${component}: ${JSON.stringify(value)} is not a plain decimal (-?[0-9]+(.[0-9]+)?)`);
  const frac = value.includes(".") ? value.slice(value.indexOf(".") + 1) : "";
  if (frac.length > MAX_FRACTION_DIGITS) refuse(`kit: ${component}: more than ${MAX_FRACTION_DIGITS} fraction digits`);
  return frac.length;
}

const digitsOptions = (n: number): string => `minimumFractionDigits: ${n}, maximumFractionDigits: ${n}`;

/** The data-init expression around an Intl.NumberFormat call; `value` is a checked plain decimal. */
function numberFormatExpr(options: string, value: string): string {
  return `${TEXT_TARGET}new Intl.NumberFormat(${LOCALE_EXPR}, {${options}}).format('${value}')`;
}

/** local-number.md's props. */
export interface LocalNumberProps {
  /** Plain decimal text; empty renders `empty`. */
  readonly value?: string;
  readonly empty?: string;
}

/** local-number.md: a decimal the browser writes in the page's language; the server text is the plain value. */
export function LocalNumber(p: LocalNumberProps): Html {
  if (p.value === undefined || p.value === "") return fragment(orDefault(p.empty, "-"));
  return h("data", { value: p.value, "data-init": numberFormatExpr(digitsOptions(fractionDigits("LocalNumber", p.value)), p.value) }, h("span", { "data-ignore-morph": true }, p.value));
}

/** local-money.md's props. */
export interface LocalMoneyProps {
  /** Plain decimal text; empty renders `empty`. */
  readonly amount?: string;
  /** The ISO 4217 code, three capital letters. */
  readonly currency?: string;
  /** The fraction digits shown; absent, the currency's own minor units. */
  readonly digits?: number | null;
  readonly empty?: string;
}

const CURRENCY_CODE = /^[A-Z]{3}$/;

function checkedCurrency(c: string | undefined): string {
  if (c === undefined || !CURRENCY_CODE.test(c)) refuse(`kit: LocalMoney: ${JSON.stringify(c ?? "")} is not a currency code (three capital letters)`);
  return c;
}

/** local-money.md: an amount in a currency, written by the browser in currency style; the server text is "amount CODE". */
export function LocalMoney(p: LocalMoneyProps): Html {
  if (p.amount === undefined || p.amount === "") return fragment(orDefault(p.empty, "-"));
  fractionDigits("LocalMoney", p.amount);
  const currency = checkedCurrency(p.currency);
  let opts = `style: 'currency', currency: '${currency}'`;
  if (p.digits !== undefined && p.digits !== null) {
    if (!Number.isInteger(p.digits) || p.digits < 0 || p.digits > MAX_FRACTION_DIGITS) refuse(`kit: LocalMoney: digits must be 0 to ${MAX_FRACTION_DIGITS}`);
    opts += `, ${digitsOptions(p.digits)}`;
  }
  return h(
    "data",
    { value: p.amount, "data-currency": currency, "data-init": numberFormatExpr(opts, p.amount) },
    h("span", { "data-ignore-morph": true }, `${p.amount} ${currency}`),
  );
}

/** local-quantity.md's props. */
export interface LocalQuantityProps {
  /** Plain decimal text; empty renders `empty`. */
  readonly value?: string;
  /** The unit symbol, shown after the number. */
  readonly unit?: string;
  readonly empty?: string;
}

/** local-quantity.md: a measured value and its unit symbol; the browser writes the number, the symbol follows. */
export function LocalQuantity(p: LocalQuantityProps): Html {
  if (p.value === undefined || p.value === "") return fragment(orDefault(p.empty, "-"));
  const init = numberFormatExpr(digitsOptions(fractionDigits("LocalQuantity", p.value)), p.value);
  if (p.unit === undefined || p.unit === "") {
    return h("data", { value: p.value, "data-init": init }, h("span", { "data-ignore-morph": true }, p.value));
  }
  return h("data", { value: p.value, "data-unit": p.unit, "data-init": init }, h("span", { "data-ignore-morph": true }, p.value), ` ${p.unit}`);
}
