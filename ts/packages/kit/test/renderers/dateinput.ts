import { DateInput, FileUpload, NumberInput, TagInput, TimeInput } from "../../src/dateinput.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  "date-input": simple(DateInput),
  "time-input": simple(TimeInput),
  "number-input": simple(NumberInput),
  "tag-input": simple(TagInput),
  "file-upload": simple(FileUpload),
};
