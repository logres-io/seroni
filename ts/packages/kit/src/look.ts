import { h, type Assets, type Flash, type Html, type Look } from "@seroni/views";
import { htmlAttrs, shellHtmlAttrs, sidebarCollapsed } from "./appshell.ts";
import { FlashMessage, FlashStack } from "./display.ts";
import { SPRITE_URL } from "./kit.ts";
import { themeFromRequest, themeHtmlAttrs } from "./theme.ts";

/**
 * This kit as the component kit `Views` renders documents with (Go `kit.Look`; server-rendered-ui contract section
 * 5): the stylesheet `kit.css`, the served icon sprite's URL in the render context, the theme's `<html>` attributes
 * from the request's cookies (with a shell, the sidebar's collapsed state too), the bare `<main>` of a document
 * without a shell, and the flash stack and messages. An application with its own copy of the kit passes its own
 * `Look` instead.
 */
export const kitLook: Look = {
  stylesheet: () => "kit.css",
  context: (cx, assets: Assets) => cx.with(SPRITE_URL, assets.spriteUrl()),
  htmlAttrs: (req, shell) => {
    const { choice, dark } = themeFromRequest(req);
    const attrs = themeHtmlAttrs(choice, dark);
    return shell ? htmlAttrs(attrs, shellHtmlAttrs(sidebarCollapsed(req))) : attrs;
  },
  main: (children: Html) => h("main", { class: "mx-auto max-w-xl p-[24px]" }, children),
  flashStack: (id: string, children: Html) => FlashStack({ id }, children),
  flashMessage: (flash: Flash) => FlashMessage(flash),
};
