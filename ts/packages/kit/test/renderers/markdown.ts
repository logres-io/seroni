import { Markdown } from "../../src/markdown.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  markdown: simple(Markdown),
};
