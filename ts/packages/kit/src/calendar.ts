import { h, id, refuse, withContext, type Attrs, type Html } from "@seroni/views";
import { Icon } from "./icon.ts";
import { cls, oneOf, orDefault, spread } from "./kit.ts";

/** calendar.md's `weekStart`: the first column. */
export type WeekStart = "monday" | "sunday" | "saturday";

const WEEK_STARTS: Readonly<Record<WeekStart, number>> = { monday: 1, sunday: 0, saturday: 6 };

/** calendar.md's mark: a dot on a day; `label` is read with the day ("3 deliveries"). */
export interface CalendarMark {
  /** YYYY-MM-DD. */
  readonly date?: string;
  readonly label?: string;
}

/** calendar.md's props: one month as a grid. With `name` the days are radios (form mode); else links built by `href`. */
export interface CalendarProps {
  /** Required: the root's id and the base of {id}-caption. */
  readonly id: string;
  /** YYYY-MM, required (check a request's value with {@link validMonth}). */
  readonly month: string;
  readonly selected?: string;
  readonly today?: string;
  readonly min?: string;
  readonly max?: string;
  readonly disabledDates?: readonly string[];
  readonly marks?: readonly CalendarMark[];
  readonly weekStart?: WeekStart;
  /** Selects form mode: the days are radios of this name whose value is the date. */
  readonly name?: string;
  /** The address of a day in link mode, from its YYYY-MM-DD; required unless `name` is set. */
  readonly href?: (date: string) => string;
  /** The month before and after; an empty one renders its button disabled. */
  readonly prevHref?: string;
  readonly nextHref?: string;
  /** On both month links. */
  readonly navAttrs?: Attrs;
  /** On every day link (link mode) or every radio (form mode). */
  readonly dayAttrs?: Attrs;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly class?: string;
}

const MONTH_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

/** Whether `s` is a month a calendar can draw: YYYY-MM, year 0001 to 9999. */
export function validMonth(s: string): boolean {
  return MONTH_PATTERN.test(s) && s.slice(0, 4) !== "0000";
}

/** The month `by` months after (negative: before) `month`, as YYYY-MM; "" for an invalid month or a result outside years 0001 to 9999. */
export function shiftMonth(month: string, by: number): string {
  if (!validMonth(month)) return "";
  const year = Number(month.slice(0, 4));
  const m = Number(month.slice(5));
  const n = year * 12 + (m - 1) + by;
  if (n < 12 || n >= 10000 * 12) return "";
  return `${String(Math.floor(n / 12)).padStart(4, "0")}-${String((n % 12) + 1).padStart(2, "0")}`;
}

const MONTH_KEYS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

interface Day {
  readonly day: number;
  readonly date: string;
  readonly name: string;
  readonly classes: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly marked: boolean;
}

/** A UTC date at a year that may be below 100 (Date.UTC would map it to 19xx). */
function utc(year: number, month0: number, day: number): Date {
  const d = new Date(0);
  d.setUTCFullYear(year, month0, day);
  return d;
}

const pad = (n: number, w: number): string => String(n).padStart(w, "0");

function dayBody(d: Day): Html[] {
  return [
    h("span", { "aria-hidden": "true" }, String(d.day)),
    h("span", { class: "fc-sr-only" }, d.name),
    ...(d.marked ? [h("span", { class: "fc-calendar-mark", "aria-hidden": "true" })] : []),
  ];
}

function nav(href: string | undefined, label: string, icon: string, attrs: Attrs | undefined): Html {
  if (href !== undefined && href !== "") {
    return h("a", spread({ class: "fc-icon-btn", href, "aria-label": label }, attrs), Icon({ name: icon, class: "size-4" }));
  }
  return h("button", { type: "button", class: "fc-icon-btn", "aria-disabled": "true", "aria-label": label }, Icon({ name: icon, class: "size-4" }));
}

/** calendar.md: a month grid of links, or of radios in form mode. */
export function Calendar(p: CalendarProps): Html {
  if (!validMonth(p.month)) refuse(`kit: calendar: invalid month ${JSON.stringify(p.month)} (want YYYY-MM, year 0001 to 9999; check a request's value with validMonth)`);
  const weekStart = oneOf("week start", p.weekStart, "monday", ["monday", "sunday", "saturday"]);
  const start = WEEK_STARTS[weekStart];
  const form = p.name !== undefined && p.name !== "";
  if (!form && p.href === undefined) refuse("kit: calendar: Href is required in link mode (set Name for form mode) (calendar.md)");
  const rootId = id(p.id);
  const year = Number(p.month.slice(0, 4));
  const mon = Number(p.month.slice(5));
  const days = utc(year, mon, 0).getUTCDate();
  const lead = (utc(year, mon - 1, 1).getUTCDay() - start + 7) % 7;

  return withContext((cx) => {
    const t = (key: string, args?: Record<string, string>): string => cx.messages.t(key, args);
    const monthName = t(`kit.calendar.month.${MONTH_KEYS[mon - 1]}`);
    const yearText = String(year);
    const caption = t("kit.calendar.caption", { month: monthName, year: yearText });
    const heads = Array.from({ length: 7 }, (_, i) => {
      const wd = WEEKDAYS[(start + i) % 7]!;
      return { long: t(`kit.calendar.weekday.${wd}`), short: t(`kit.calendar.weekday_short.${wd}`) };
    });
    const marks = new Map<string, string>();
    for (const mk of p.marks ?? []) marks.set(mk.date ?? "", mk.label ?? "");
    const disabledDates = p.disabledDates ?? [];

    const weeks: (Day | null)[][] = [];
    let week: (Day | null)[] = Array.from({ length: 7 }, () => null);
    for (let d = 1; d <= days; d++) {
      const col = (lead + d - 1) % 7;
      const date = `${pad(year, 4)}-${pad(mon, 2)}-${pad(d, 2)}`;
      const disabled = (!!p.min && date < p.min) || (!!p.max && date > p.max) || disabledDates.includes(date);
      let name = t("kit.calendar.day", { weekday: heads[col]!.long, day: String(d), month: monthName, year: yearText });
      let classes = "fc-calendar-day";
      if (date === p.today) {
        classes = "fc-calendar-day fc-calendar-today";
        name += `, ${t("kit.calendar.today")}`;
      }
      const label = marks.get(date);
      if (label !== undefined) name += `, ${label}`;
      if (disabled && !form) name += `, ${t("kit.calendar.unavailable")}`;
      week[col] = { day: d, date, name, classes, selected: date === p.selected, disabled, marked: label !== undefined };
      if (col === 6 || d === days) {
        weeks.push(week);
        week = Array.from({ length: 7 }, () => null);
      }
    }

    const cell = (d: Day): Html => {
      if (form) {
        return h(
          "label",
          { class: d.classes },
          h(
            "input",
            spread(
              { type: "radio", class: "fc-calendar-radio", name: p.name, value: d.date, checked: d.selected, disabled: d.disabled || p.disabled === true, required: p.required === true },
              p.dayAttrs,
            ),
          ),
          ...dayBody(d),
        );
      }
      if (d.disabled) return h("span", { class: d.classes, "aria-disabled": "true" }, ...dayBody(d));
      return h("a", spread({ class: d.classes, href: p.href!(d.date), "aria-current": d.selected ? "date" : undefined }, p.dayAttrs), ...dayBody(d));
    };

    return h(
      "div",
      { id: rootId, class: cls("fc-calendar", p.class), role: "group", "aria-labelledby": `${rootId}-caption` },
      h(
        "div",
        { class: "fc-calendar-header" },
        nav(p.prevHref, t("kit.calendar.previous"), "chevron-left", p.navAttrs),
        h("span", { id: `${rootId}-caption`, class: "fc-calendar-caption", "aria-live": "polite" }, caption),
        nav(p.nextHref, t("kit.calendar.next"), "chevron-right", p.navAttrs),
      ),
      h(
        "table",
        { class: "fc-calendar-grid" },
        h("thead", null, h("tr", null, ...heads.map((hd) => h("th", { scope: "col", abbr: hd.long }, hd.short)))),
        h("tbody", null, ...weeks.map((wk) => h("tr", null, ...wk.map((d) => h("td", null, d === null ? null : cell(d)))))),
      ),
    );
  });
}
