import { Button, IconButton, LegacyButton } from "../../src/button.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  button: simple(Button),
  "legacy-button": simple(LegacyButton),
  "icon-button": simple(IconButton),
};
