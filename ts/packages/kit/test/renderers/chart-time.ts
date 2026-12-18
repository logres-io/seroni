import { BarChart, LineChart, Sparkline } from "../../src/chart.ts";
import { Calendar, type CalendarProps } from "../../src/calendar.ts";
import { DateRange, LocalMoney, LocalNumber, LocalQuantity, LocalTime } from "../../src/time.ts";
import { simple, type Renderer } from "../fixture.ts";

/** calendar.md's `href` is a function; the fixture gives a string in which {date} stands for the day. */
const calendar: Renderer = (f) => {
  const p = f.props<Omit<CalendarProps, "href"> & { href?: string }>();
  const template = p.href;
  // the component reads the other props through p (a prototype), so the strict-props check still sees them
  const props = Object.create(p, template === undefined || template === "" ? {} : { href: { value: (date: string) => template.replaceAll("{date}", date) } }) as CalendarProps;
  return Calendar(props);
};

export const renderers: Readonly<Record<string, Renderer>> = {
  "bar-chart": simple(BarChart),
  "line-chart": simple(LineChart),
  sparkline: simple(Sparkline),
  "local-time": simple(LocalTime),
  "local-number": simple(LocalNumber),
  "local-money": simple(LocalMoney),
  "local-quantity": simple(LocalQuantity),
  "date-range": simple(DateRange),
  calendar,
};
