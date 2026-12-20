/**
 * Languages for the server-rendered UI (i18n contract, docs/contracts/i18n.md): flat JSON catalogs of message
 * key to message, layered lookup with fallback (the tag, its language, then English), named placeholders, CLDR
 * plural categories for en, af and zu, and the resolution of one locale per request.
 *
 * ```ts
 * const layer = must(await loadCatalogs("i18n"));
 * const bundle = kitBundle().with(layer);
 * const locales = new LocaleResolver({ supported: ["en", "af"] });
 * const m = bundle.messages(locales.resolve(request));
 * m.t("kit.list.rows", { count: 3 });
 * ```
 */
export * from "./catalog.ts";
export * from "./tags.ts";
export * from "./bundle.ts";
export * from "./resolve.ts";
