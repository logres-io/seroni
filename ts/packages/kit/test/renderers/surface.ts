import { Accordion, DropdownMenu, HoverCard, Tooltip, type AccordionProps, type DropdownMenuProps, type HoverCardProps, type TooltipProps } from "../../src/interactive.ts";
import { Avatar, Card, JSONBlock, Kbd, Progress, Separator, type CardProps } from "../../src/surface.ts";
import { TabList, Tabs, type TabListProps, type TabsProps } from "../../src/tabs.ts";
import { simple, type Fixture, type Renderer } from "../fixture.ts";
import type { Child } from "@seroni/views";

/** The panels of tabs or items, one slot per value (the fixture names them by value). */
function panels(f: Fixture, values: readonly { readonly value: string }[]): Record<string, Child> {
  const out: Record<string, Child> = {};
  for (const v of values) {
    const s = f.slot(v.value);
    if (s !== undefined) out[v.value] = s;
  }
  return out;
}

export const renderers: Readonly<Record<string, Renderer>> = {
  avatar: simple(Avatar),
  "json-block": simple(JSONBlock),
  kbd: simple(Kbd),
  progress: simple(Progress),
  separator: simple(Separator),
  card: (f) => Card(f.props<CardProps>({ footer: f.slot("footer") }), ...f.children()),
  accordion: (f) => {
    const given = f.props<AccordionProps>().items ?? [];
    return Accordion(f.props<AccordionProps>({ panels: panels(f, given) }));
  },
  tooltip: (f) => Tooltip(f.props<TooltipProps>({ trigger: f.slot("trigger") })),
  "hover-card": (f) => HoverCard(f.props<HoverCardProps>({ trigger: f.slot("trigger") }), ...f.children()),
  "dropdown-menu": (f) => DropdownMenu(f.props<DropdownMenuProps>({ trigger: f.slot("trigger"), items: f.slot("items") })),
  "tab-list": (f) => {
    const given = f.props<TabListProps>().tabs ?? [];
    return TabList(f.props<TabListProps>({ panels: panels(f, given) }));
  },
  tabs: (f) => {
    const given = f.props<TabsProps>().tabs ?? [];
    return Tabs(f.props<TabsProps>({ panels: panels(f, given) }));
  },
};
