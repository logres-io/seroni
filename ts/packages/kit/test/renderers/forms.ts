import { Checkbox, Field, FieldGroup, FilterSelect, FormField, Input, Label, SearchInput, Select, Switch, Textarea, ToggleGroup } from "../../src/forms.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  input: simple(Input),
  textarea: simple(Textarea),
  select: simple(Select),
  checkbox: simple(Checkbox),
  switch: simple(Switch),
  label: simple(Label),
  field: simple(Field),
  "field-group": simple(FieldGroup),
  "form-field": simple(FormField),
  "search-input": simple(SearchInput),
  "filter-select": simple(FilterSelect),
  "toggle-group": simple(ToggleGroup),
};
