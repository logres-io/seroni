import { BarChart, LineChart, Sparkline } from "../../src/chart.ts";
import { Calendar, type CalendarProps } from "../../src/calendar.ts";
import { DateRange, LocalMoney, LocalNumber, LocalQuantity, LocalTime } from "../../src/time.ts";
import { simple, type Renderer } from "../fixture.ts";

/** calendar.md's `href` is a function; the fixture gives a string in which {date} stands for the day. */
const calendar: Renderer = (f) => {
  const template = f.props<{ href?: string }>().href;
  const href = template === undefined || template === "" ? undefined : (date: string): string => template.replaceAll("{date}", date);
  return Calendar(f.props<CalendarProps>({ href }));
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
