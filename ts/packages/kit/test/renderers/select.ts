import { MultiSelect, PickList, SearchSelect, type MultiSelectProps, type PickListProps, type SearchSelectProps } from "../../src/select.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  "multi-select": simple<MultiSelectProps>(MultiSelect),
  "pick-list": simple<PickListProps>(PickList),
  // the fixture's href is a string with {value} for the option's value (search-select.md, Props); the component's is a function
  "search-select": (f) => {
    const href = f.props<{ href?: string }>().href ?? "";
    return SearchSelect(f.props<SearchSelectProps>({ href: (value: string) => href.replaceAll("{value}", value) }));
  },
};
