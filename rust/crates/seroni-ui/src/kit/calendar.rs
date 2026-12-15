//! Month grid of links, or of radios in form mode (`ui-kit/components/calendar.md`).

use std::collections::BTreeMap;

use jiff::civil::Date;
use serde::Deserialize;
use seroni_i18n::args;

use crate::html::{Attrs, Html, HtmlBuf, RenderCtx, cx, one_of, validate_id};
use crate::kit::icon::icon_named;

/// Puts a dot on a day of a [`calendar`]; `label` is read with the day (`"3 deliveries"`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalendarMark {
    /// The day (`YYYY-MM-DD`).
    #[serde(default)]
    pub date: String,
    /// Text read with the day.
    #[serde(default)]
    pub label: String,
}

/// Props for [`calendar`] (`calendar.md`): one month as a grid the server renders. With `name`
/// the days are radios of a form (form mode); without it they are links built from `href` (link
/// mode). Every date is `YYYY-MM-DD` text; the kit reads no clock.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalendarProps {
    /// Root id (required, id-safe): the patch target of a month change and the base of
    /// `{id}-caption`.
    #[serde(default)]
    pub id: String,
    /// The month to draw (`YYYY-MM`, required); anything else is refused. Check a month taken
    /// from a request with [`valid_month`] first.
    #[serde(default)]
    pub month: String,
    /// The chosen day.
    #[serde(default)]
    pub selected: String,
    /// Today for the viewer.
    #[serde(default)]
    pub today: String,
    /// The first day that can be chosen.
    #[serde(default)]
    pub min: String,
    /// The last day that can be chosen.
    #[serde(default)]
    pub max: String,
    /// Further days that cannot be chosen.
    #[serde(default)]
    pub disabled_dates: Vec<String>,
    /// Days with a dot.
    #[serde(default)]
    pub marks: Vec<CalendarMark>,
    /// The first column (`monday`, `sunday` or `saturday`; defaults to `monday`).
    #[serde(default)]
    pub week_start: String,
    /// Selects form mode: the days are radios of this name whose value is the date.
    #[serde(default)]
    pub name: String,
    /// URL template of a day in link mode, where `{date}` is replaced with the day's
    /// `YYYY-MM-DD`. Required unless `name` is set.
    #[serde(default)]
    pub href: String,
    /// The same page for the month before; empty renders the button disabled.
    #[serde(default)]
    pub prev_href: String,
    /// The same page for the month after; empty renders the button disabled.
    #[serde(default)]
    pub next_href: String,
    /// Extra attributes on both month links.
    #[serde(default)]
    pub nav_attrs: Attrs,
    /// Extra attributes on every day link (link mode) or every radio (form mode).
    #[serde(default)]
    pub day_attrs: Attrs,
    /// Form mode: `required` on every radio.
    #[serde(default)]
    pub required: bool,
    /// Form mode: every radio disabled.
    #[serde(default)]
    pub disabled: bool,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
}

/// Splits `s` into year and month when it is `YYYY-MM` with year 0001 to 9999.
fn parse_month(s: &str) -> Option<(i16, i8)> {
    let b = s.as_bytes();
    if b.len() != 7 || b[4] != b'-' {
        return None;
    }
    if !b[..4].iter().chain(&b[5..]).all(u8::is_ascii_digit) {
        return None;
    }
    let year = b[..4]
        .iter()
        .fold(0_i16, |n, d| n * 10 + i16::from(d - b'0'));
    let month = i8::try_from((b[5] - b'0') * 10 + (b[6] - b'0')).ok()?;
    if year == 0 || !(1..=12).contains(&month) {
        return None;
    }
    Some((year, month))
}

/// Reports whether `s` is a month a calendar can draw: `YYYY-MM`, year 0001 to 9999. Check a
/// month that comes from a request with it, and answer 400 (or show the current month) when it
/// is false.
#[must_use]
pub fn valid_month(s: &str) -> bool {
    parse_month(s).is_some()
}

/// Returns the month `by` months after (or, negative, before) `month`, as `YYYY-MM`: the month a
/// calendar's `prev_href` and `next_href` name. Returns `None` when `month` is not valid or the
/// result is outside years 0001 to 9999.
#[must_use]
pub fn shift_month(month: &str, by: i32) -> Option<String> {
    let (year, m) = parse_month(month)?;
    let n = i64::from(year) * 12 + i64::from(m) - 1 + i64::from(by);
    if !(12..10_000 * 12).contains(&n) {
        return None;
    }
    Some(format!("{:04}-{:02}", n / 12, n % 12 + 1))
}

/// Catalog keys of the month names, by month number minus one.
const MONTH_KEYS: [&str; 12] = [
    "kit.calendar.month.january",
    "kit.calendar.month.february",
    "kit.calendar.month.march",
    "kit.calendar.month.april",
    "kit.calendar.month.may",
    "kit.calendar.month.june",
    "kit.calendar.month.july",
    "kit.calendar.month.august",
    "kit.calendar.month.september",
    "kit.calendar.month.october",
    "kit.calendar.month.november",
    "kit.calendar.month.december",
];

/// Catalog keys of the weekday names, Sunday first.
const WEEKDAY_KEYS: [&str; 7] = [
    "kit.calendar.weekday.sunday",
    "kit.calendar.weekday.monday",
    "kit.calendar.weekday.tuesday",
    "kit.calendar.weekday.wednesday",
    "kit.calendar.weekday.thursday",
    "kit.calendar.weekday.friday",
    "kit.calendar.weekday.saturday",
];

/// Catalog keys of the two-letter weekday names, Sunday first.
const WEEKDAY_SHORT_KEYS: [&str; 7] = [
    "kit.calendar.weekday_short.sunday",
    "kit.calendar.weekday_short.monday",
    "kit.calendar.weekday_short.tuesday",
    "kit.calendar.weekday_short.wednesday",
    "kit.calendar.weekday_short.thursday",
    "kit.calendar.weekday_short.friday",
    "kit.calendar.weekday_short.saturday",
];

const WEEK_STARTS: [&str; 3] = ["monday", "sunday", "saturday"];

/// One cell of the grid.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct CalendarDay {
    day: u32,
    /// `YYYY-MM-DD`.
    date: String,
    /// The day's accessible name.
    name: String,
    classes: &'static str,
    selected: bool,
    disabled: bool,
    marked: bool,
}

/// One weekday column: the long and the two-letter name.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct CalendarHead {
    long: String,
    short: String,
}

/// What the renderer draws; an empty cell of a week is `None`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct CalendarModel {
    caption: String,
    heads: Vec<CalendarHead>,
    weeks: Vec<[Option<CalendarDay>; 7]>,
}

/// Lays the month out. Refuses a month that is not `YYYY-MM`, an unknown week start, and link
/// mode without `href`.
#[expect(
    clippy::panic,
    reason = "contract section 3: an invalid month or link mode without href is a programming error and must panic"
)]
fn calendar_model(ctx: &RenderCtx, p: &CalendarProps) -> CalendarModel {
    let first = parse_month(&p.month).and_then(|(y, m)| Date::new(y, m, 1).ok());
    let Some(first) = first else {
        panic!(
            "kit: calendar: invalid month {:?} (want YYYY-MM, year 0001 to 9999; check a request's value with valid_month)",
            p.month
        );
    };
    let start: u32 = match one_of("week start", &p.week_start, "monday", &WEEK_STARTS) {
        "sunday" => 0,
        "saturday" => 6,
        _ => 1,
    };
    let form = !p.name.is_empty();
    if !form && p.href.is_empty() {
        panic!(
            "kit: calendar: href is required in link mode (set name for form mode) (calendar.md)"
        );
    }
    let (year, mon) = (first.year(), u32::from(first.month().unsigned_abs()));
    let days = u32::from(first.days_in_month().unsigned_abs());
    let lead = (u32::from(first.weekday().to_sunday_zero_offset().unsigned_abs()) + 7 - start) % 7;
    let month_name = ctx.t(MONTH_KEYS[(mon - 1) as usize]);
    let year_text = year.to_string();

    let mut m = CalendarModel {
        caption: ctx.t_args(
            "kit.calendar.caption",
            &args([("month", &month_name), ("year", &year_text)]),
        ),
        ..CalendarModel::default()
    };
    for i in 0..7 {
        let wd = ((start + i) % 7) as usize;
        m.heads.push(CalendarHead {
            long: ctx.t(WEEKDAY_KEYS[wd]),
            short: ctx.t(WEEKDAY_SHORT_KEYS[wd]),
        });
    }
    let marks: BTreeMap<&str, &str> = p
        .marks
        .iter()
        .map(|mk| (mk.date.as_str(), mk.label.as_str()))
        .collect();
    let mut week: [Option<CalendarDay>; 7] = Default::default();
    for d in 1..=days {
        let col = ((lead + d - 1) % 7) as usize;
        let date = format!("{year:04}-{mon:02}-{d:02}");
        let disabled = (!p.min.is_empty() && date < p.min)
            || (!p.max.is_empty() && date > p.max)
            || p.disabled_dates.contains(&date);
        let mut name = ctx.t_args(
            "kit.calendar.day",
            &args([
                ("weekday", m.heads[col].long.clone()),
                ("day", d.to_string()),
                ("month", month_name.clone()),
                ("year", year_text.clone()),
            ]),
        );
        let mut classes = "fc-calendar-day";
        if date == p.today {
            classes = "fc-calendar-day fc-calendar-today";
            name.push_str(", ");
            name.push_str(&ctx.t("kit.calendar.today"));
        }
        let mark = marks.get(date.as_str());
        if let Some(label) = mark {
            name.push_str(", ");
            name.push_str(label);
        }
        if disabled && !form {
            name.push_str(", ");
            name.push_str(&ctx.t("kit.calendar.unavailable"));
        }
        week[col] = Some(CalendarDay {
            day: d,
            selected: date == p.selected,
            date,
            name,
            classes,
            disabled,
            marked: mark.is_some(),
        });
        if col == 6 || d == days {
            m.weeks.push(week);
            week = Default::default();
        }
    }
    m
}

fn calendar_nav(
    b: &mut HtmlBuf,
    ctx: &RenderCtx,
    href: &str,
    label_key: &str,
    icon: &str,
    attrs: &Attrs,
) {
    let label = ctx.t(label_key);
    if href.is_empty() {
        b.open("button")
            .attr("type", "button")
            .attr("class", "fc-icon-btn")
            .attr("aria-disabled", "true")
            .attr("aria-label", &label)
            .gt()
            .push(&icon_named(ctx, icon, "size-4"))
            .close("button");
    } else {
        b.open("a")
            .attr("class", "fc-icon-btn")
            .url_attr("href", href)
            .attr("aria-label", &label)
            .spread_attrs(attrs)
            .gt()
            .push(&icon_named(ctx, icon, "size-4"))
            .close("a");
    }
}

fn calendar_day_body(b: &mut HtmlBuf, d: &CalendarDay) {
    b.open("span")
        .attr("aria-hidden", "true")
        .gt()
        .text(&d.day.to_string())
        .close("span");
    b.open("span")
        .attr("class", "fc-sr-only")
        .gt()
        .text(&d.name)
        .close("span");
    if d.marked {
        b.open("span")
            .attr("class", "fc-calendar-mark")
            .attr("aria-hidden", "true")
            .gt()
            .close("span");
    }
}

/// Writes one day: a radio in form mode, a link in link mode, plain text for a day that cannot
/// be chosen.
fn calendar_cell(b: &mut HtmlBuf, p: &CalendarProps, d: &CalendarDay) {
    if !p.name.is_empty() {
        b.open("label").attr("class", d.classes).gt();
        b.open("input")
            .attr("type", "radio")
            .attr("class", "fc-calendar-radio")
            .attr("name", &p.name)
            .attr("value", &d.date)
            .bool_attr("checked", d.selected)
            .bool_attr("disabled", d.disabled || p.disabled)
            .bool_attr("required", p.required)
            .spread_attrs(&p.day_attrs)
            .gt();
        calendar_day_body(b, d);
        b.close("label");
    } else if d.disabled {
        b.open("span")
            .attr("class", d.classes)
            .attr("aria-disabled", "true")
            .gt();
        calendar_day_body(b, d);
        b.close("span");
    } else {
        b.open("a")
            .attr("class", d.classes)
            .url_attr("href", &p.href.replace("{date}", &d.date));
        if d.selected {
            b.attr("aria-current", "date");
        }
        b.spread_attrs(&p.day_attrs).gt();
        calendar_day_body(b, d);
        b.close("a");
    }
}

/// Renders a month grid of links, or of radios in form mode (`calendar.md`).
#[must_use]
pub fn calendar(ctx: &RenderCtx, p: &CalendarProps) -> Html {
    let m = calendar_model(ctx, p);
    let id = validate_id(&p.id);
    let caption_id = format!("{id}-caption");

    let mut b = HtmlBuf::new();
    b.open("div")
        .attr("id", id)
        .attr("class", &cx(&["fc-calendar", &p.class]))
        .attr("role", "group")
        .attr("aria-labelledby", &caption_id)
        .gt();
    b.open("div").attr("class", "fc-calendar-header").gt();
    calendar_nav(
        &mut b,
        ctx,
        &p.prev_href,
        "kit.calendar.previous",
        "chevron-left",
        &p.nav_attrs,
    );
    b.open("span")
        .attr("id", &caption_id)
        .attr("class", "fc-calendar-caption")
        .attr("aria-live", "polite")
        .gt()
        .text(&m.caption)
        .close("span");
    calendar_nav(
        &mut b,
        ctx,
        &p.next_href,
        "kit.calendar.next",
        "chevron-right",
        &p.nav_attrs,
    );
    b.close("div");

    b.open("table").attr("class", "fc-calendar-grid").gt();
    b.open("thead").gt().open("tr").gt();
    for h in &m.heads {
        b.open("th")
            .attr("scope", "col")
            .attr("abbr", &h.long)
            .gt()
            .text(&h.short)
            .close("th");
    }
    b.close("tr").close("thead");
    b.open("tbody").gt();
    for week in &m.weeks {
        b.open("tr").gt();
        for cell in week {
            b.open("td").gt();
            if let Some(d) = cell {
                calendar_cell(&mut b, p, d);
            }
            b.close("td");
        }
        b.close("tr");
    }
    b.close("tbody").close("table");
    b.close("div");
    b.finish()
}

#[cfg(test)]
mod tests {
    use seroni_i18n::Localizer;

    use super::*;

    fn ctx() -> RenderCtx {
        RenderCtx::default()
    }

    fn link(month: &str) -> CalendarProps {
        CalendarProps {
            id: "cal".to_owned(),
            month: month.to_owned(),
            href: "/day/{date}".to_owned(),
            ..Default::default()
        }
    }

    #[test]
    fn valid_month_takes_yyyy_mm_of_years_1_to_9999() {
        for ok in ["2026-12", "0001-01", "9999-12", "2028-02"] {
            assert!(valid_month(ok), "{ok}");
        }
        for bad in [
            "",
            "2026",
            "2026-1",
            "2026-00",
            "2026-13",
            "0000-01",
            "2026-12-01",
            "2026/12",
            "26-12",
            "+026-12",
            "2026-1x",
            " 2026-12",
            "2026-12 ",
            "２０２６-12",
            "10000-01",
        ] {
            assert!(!valid_month(bad), "{bad:?}");
        }
    }

    #[test]
    fn shift_month_moves_by_months_within_years_1_to_9999() {
        assert_eq!(shift_month("2026-12", 1).as_deref(), Some("2027-01"));
        assert_eq!(shift_month("2026-12", -1).as_deref(), Some("2026-11"));
        assert_eq!(shift_month("2026-01", -1).as_deref(), Some("2025-12"));
        assert_eq!(shift_month("2026-05", 0).as_deref(), Some("2026-05"));
        assert_eq!(shift_month("2026-05", 20).as_deref(), Some("2028-01"));
        assert_eq!(shift_month("2026-05", -17).as_deref(), Some("2024-12"));
        assert_eq!(shift_month("0001-02", -1).as_deref(), Some("0001-01"));
        assert_eq!(shift_month("9999-11", 1).as_deref(), Some("9999-12"));
        assert_eq!(shift_month("0001-01", -1), None);
        assert_eq!(shift_month("9999-12", 1), None);
        assert_eq!(shift_month("2026-12", i32::MAX), None);
        assert_eq!(shift_month("2026-12", i32::MIN), None);
        assert_eq!(shift_month("2026-13", 1), None);
        assert_eq!(shift_month("", 0), None);
    }

    #[test]
    fn the_month_is_laid_out_from_the_week_start() {
        // 1 December 2026 is a Tuesday; December has 31 days.
        let m = calendar_model(&ctx(), &link("2026-12"));
        assert_eq!(m.caption, "December 2026");
        assert_eq!(m.heads[0].long, "Monday");
        assert_eq!(m.heads[6].short, "Su");
        assert_eq!(m.weeks.len(), 5);
        assert!(m.weeks[0][0].is_none());
        let first = m.weeks[0][1].as_ref().unwrap();
        assert_eq!((first.day, first.date.as_str()), (1, "2026-12-01"));
        assert_eq!(first.name, "Tuesday 1 December 2026");
        assert_eq!(m.weeks[4][3].as_ref().unwrap().day, 31);
        assert!(m.weeks[4][4].is_none());

        let sunday = calendar_model(
            &ctx(),
            &CalendarProps {
                week_start: "sunday".to_owned(),
                ..link("2026-12")
            },
        );
        assert_eq!(sunday.heads[0].long, "Sunday");
        assert_eq!(sunday.weeks[0][2].as_ref().unwrap().day, 1);

        let saturday = calendar_model(
            &ctx(),
            &CalendarProps {
                week_start: "saturday".to_owned(),
                ..link("2026-12")
            },
        );
        assert_eq!(saturday.heads[0].long, "Saturday");
        assert_eq!(saturday.weeks[0][3].as_ref().unwrap().day, 1);
    }

    #[test]
    fn names_come_from_the_catalog_of_the_locale() {
        let af = RenderCtx::with_localizer(Localizer::kit_for("af"));
        let m = calendar_model(
            &af,
            &CalendarProps {
                today: "2026-12-01".to_owned(),
                ..link("2026-12")
            },
        );
        assert_eq!(m.caption, "Desember 2026");
        assert_eq!(m.heads[0].long, "Maandag");
        assert_eq!(m.heads[0].short, "Ma");
        let first = m.weeks[0][1].as_ref().unwrap();
        assert_eq!(first.name, "Dinsdag 1 Desember 2026, Vandag");
        let html = calendar(&af, &link("2026-12")).into_string();
        assert!(html.contains("aria-label=\"Vorige maand\""), "{html}");
    }

    #[test]
    fn february_has_29_days_in_a_leap_year_only() {
        let days = |month: &str| -> usize {
            calendar_model(&ctx(), &link(month))
                .weeks
                .iter()
                .flatten()
                .filter(|d| d.is_some())
                .count()
        };
        assert_eq!(days("2028-02"), 29);
        assert_eq!(days("2026-02"), 28);
        assert_eq!(days("2000-02"), 29);
        assert_eq!(days("1900-02"), 28);
        assert_eq!(days("2026-04"), 30);
        assert_eq!(days("0001-01"), 31);
        assert_eq!(days("9999-12"), 31);
    }

    #[test]
    #[should_panic(expected = "invalid month \"2026-13\"")]
    fn a_month_that_is_not_a_month_is_refused() {
        let _html = calendar(&ctx(), &link("2026-13"));
    }

    #[test]
    #[should_panic(expected = "invalid month \"0000-01\"")]
    fn year_zero_is_refused() {
        let _html = calendar(&ctx(), &link("0000-01"));
    }

    #[test]
    #[should_panic(expected = "invalid month \"\"")]
    fn a_missing_month_is_refused() {
        let _html = calendar(&ctx(), &link(""));
    }

    #[test]
    #[should_panic(expected = "unknown week start \"tuesday\"")]
    fn an_unknown_week_start_is_refused() {
        let p = CalendarProps {
            week_start: "tuesday".to_owned(),
            ..link("2026-12")
        };
        let _html = calendar(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "href is required in link mode")]
    fn link_mode_without_href_is_refused() {
        let p = CalendarProps {
            href: String::new(),
            ..link("2026-12")
        };
        let _html = calendar(&ctx(), &p);
    }

    #[test]
    fn form_mode_needs_no_href() {
        let p = CalendarProps {
            href: String::new(),
            name: "pickupDate".to_owned(),
            ..link("2026-12")
        };
        let html = calendar(&ctx(), &p).into_string();
        assert!(html.contains("name=\"pickupDate\" value=\"2026-12-31\""));
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn a_calendar_without_an_id_is_refused() {
        let p = CalendarProps {
            id: String::new(),
            ..link("2026-12")
        };
        let _html = calendar(&ctx(), &p);
    }

    #[test]
    fn a_day_link_is_checked_like_any_url() {
        let p = CalendarProps {
            href: "javascript:pick('{date}')".to_owned(),
            ..link("2026-12")
        };
        let html = calendar(&ctx(), &p).into_string();
        assert!(!html.contains("javascript:"), "{html}");
        assert!(html.contains("about:invalid#blocked"));
    }
}
