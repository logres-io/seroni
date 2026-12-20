import { h, raw, render, type Html } from "@seroni/views";
import * as views from "@seroni/views";

declare const comment: string;

export const bad: readonly Html[] = [
  raw(comment), // want: raw-html
  views.raw("<b>bold</b>"), // want: raw-html
  h("div", null, raw(`<p>${comment}</p>`)), // want: raw-html
];

const rawText = (s: string): string => s;

export const good = [
  h("p", null, comment),
  render(h("b", null, "bold")),
  rawText(comment),
  // seroni-lint-ignore raw-html: the markup is the application's own constant
  raw("<hr>"),
];
