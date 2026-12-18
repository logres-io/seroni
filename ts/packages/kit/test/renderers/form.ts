import { Autocomplete, AutocompleteOptions, DetailField, FormDialog, FormSection, type AutocompleteOptionsProps, type AutocompleteProps, type DetailFieldProps, type FormDialogProps, type FormSectionProps } from "../../src/form.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  "form-dialog": simple<FormDialogProps>(FormDialog),
  "detail-field": simple<DetailFieldProps>(DetailField),
  autocomplete: simple<AutocompleteProps>(Autocomplete),
  "autocomplete-options": simple<AutocompleteOptionsProps>(AutocompleteOptions),
  "form-section": (f) => FormSection(f.props<FormSectionProps>({ actions: f.slot("actions") }), ...f.children()),
};
