/**
 * The server-rendered UI's pages (server-rendered UI contract): the HTML runtime ({@link h}, escaping, {@link raw}),
 * the values that enter Datastar expressions, the Datastar wire, the page policy, the static files, compression,
 * the flash cookie, and {@link Views}: one template answered as a document or as a Datastar patch.
 *
 * ```ts
 * const assets = must(Assets.load());
 * const views = must(Views.create(assets, { look: kitLook }));
 * const page = (name: string): Html => h("p", { class: "fc-text" }, `Hello ${name}`);
 * return views.page(req, "Orders", page(name));
 * ```
 */
export * from "./html.ts";
export * from "./markup.ts";
export * from "./ds.ts";
export * from "./csp.ts";
export * from "./compress.ts";
export * from "./assets.ts";
export * from "./look.ts";
export * from "./views.ts";
