/**
 * The design tokens of the server-rendered UI (server-rendered UI contract section 18): the stable list of the
 * kit's CSS custom properties, the check of an application's theme file, and a client's override of token
 * values and logo, with its strict validation and the small stylesheet it renders.
 *
 * ```ts
 * const problem = checkThemeFile(css);                         // the application's theme, at build
 * const theme = { tokens: { root: { "--primary": "#1d4ed8" }, dark: { "--primary": "#60a5fa" } } };
 * clientThemeProblem(theme);                                   // undefined: accepted
 * tokenValuesCss(theme.tokens);                                // ":root{--primary:#1d4ed8}\n.dark{--primary:#60a5fa}\n"
 * ```
 */
export * from "./tokens.ts";
export * from "./values.ts";
export * from "./file.ts";
export * from "./client-theme.ts";
