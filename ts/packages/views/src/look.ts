import type { Assets } from "./assets.ts";
import type { Attrs, Html, RenderContext } from "./html.ts";

/** The kind of a flash message. */
export const FlashKind = {
  SUCCESS: "success",
  INFO: "info",
  WARN: "warn",
  ERROR: "error",
} as const;
export type FlashKind = (typeof FlashKind)[keyof typeof FlashKind];

/** A flash message: shared by the module's kit and an application's own copy of it. */
export interface Flash {
  /** Default `success` (the kit's flash-message, as Go). */
  readonly kind?: FlashKind;
  readonly summary: string;
  readonly detail?: string;
  /** Stays until dismissed, rather than fading. */
  readonly persistent?: boolean;
  readonly attrs?: Attrs;
}

/**
 * What a component kit supplies to the documents (server-rendered UI contract section 5 rule 7): its stylesheet,
 * what its components read from the render context, the `<html>` attributes of a request, the wrapper of a
 * document without a shell, the flash stack and one flash message. The module's kit is one look (`kitLook` in
 * `@seroni/kit`); an application may render with its own copy of the kit through another.
 */
export interface Look {
  /** The asset name of the look's stylesheet, linked first. */
  stylesheet(): string;
  /** The render context with what the look's components read (the icon sprite's URL, for the module's kit). */
  context(cx: RenderContext, assets: Assets): RenderContext;
  /** The theme's `<html>` attributes for the request and, with a shell, the shell's. */
  htmlAttrs(req: Request, shell: boolean): Attrs;
  /** The wrapper of a document without a shell. */
  main(children: Html): Html;
  /** The flash stack, with the id `flash-stack`. */
  flashStack(id: string, children: Html): Html;
  /** One flash message. */
  flashMessage(flash: Flash): Html;
}
