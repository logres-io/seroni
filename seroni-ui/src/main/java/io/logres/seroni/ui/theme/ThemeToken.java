package io.logres.seroni.ui.theme;

/**
 * One design token of the list (contract server-rendered-ui.md section 18 rule 1).
 *
 * @param name the custom property's name, with its leading {@code --}
 * @param kind what its value is
 * @param group where the documentation lists it: semantic, components, shell, charts, shadows,
 *     shape, type, spacing or focus
 */
public record ThemeToken(String name, Kind kind, String group) {

  /** What a token's value is; its name in {@code tokens.json} is the lower-case constant name. */
  public enum Kind {
    /** A colour. */
    COLOR,
    /** A colour or a linear gradient. */
    BACKGROUND,
    /** A box shadow, or none. */
    SHADOW,
    /** A non-negative length in px, rem or em. */
    LENGTH,
    /** A line height. */
    NUMBER,
    /** A font-family list. */
    FONT;

    /**
     * Whether a token of this kind has a light and a dark value (colour, background and shadow).
     *
     * @return true for a mode kind
     */
    public boolean mode() {
      return this == COLOR || this == BACKGROUND || this == SHADOW;
    }
  }
}
