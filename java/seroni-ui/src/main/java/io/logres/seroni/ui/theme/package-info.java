/**
 * The server-rendered UI's design tokens (contract server-rendered-ui.md section 18): the stable
 * list of the kit's CSS custom properties ({@link io.logres.seroni.ui.theme.ThemeTokens},
 * read from {@code ui-kit/theme/tokens.json}), the check of an application's theme file ({@link
 * io.logres.seroni.ui.theme.ThemeFile}) and a client's override of token values ({@link
 * io.logres.seroni.ui.theme.ThemeValues}): its strict validation and the small stylesheet
 * it renders.
 *
 * <pre>{@code
 * ThemeFile.check(css);                    // the application's theme, at build: throws naming the line
 * ThemeValues v = new ThemeValues(Map.of("--primary", "#1d4ed8"), Map.of("--primary", "#60a5fa"));
 * v.problem();                             // empty, or why the whole override is refused
 * v.css();                                 // ":root{--primary:#1d4ed8}\n.dark{--primary:#60a5fa}\n"
 * }</pre>
 */
@NullMarked
package io.logres.seroni.ui.theme;

import org.jspecify.annotations.NullMarked;
