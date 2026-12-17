package io.logres.seroni.ui.admin;

import gg.jte.Content;
import io.logres.seroni.ui.kit.Markup;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * The few elements the pages write around the kit's components. Text is always escaped ({@link
 * Markup#text}); attributes go through {@link Markup#attrs}, which escapes values, checks URLs and
 * refuses {@code on*} names. Tags are constants of the pages, never data.
 */
final class Html {

  private Html() {}

  /** Nothing. */
  static final Content EMPTY = out -> {};

  /**
   * An element.
   *
   * @param tag the tag, a constant
   * @param attrs the attributes, or null
   * @param body the children
   * @return the element
   */
  static Content el(String tag, @Nullable Map<String, Object> attrs, Content... body) {
    String open = "<" + tag + Markup.attrs(attrs) + ">";
    String close = "</" + tag + ">";
    return out -> {
      out.writeContent(open);
      for (Content c : body) {
        c.writeTo(out);
      }
      out.writeContent(close);
    };
  }

  /**
   * An element without children or end tag ({@code input}).
   *
   * @param tag the tag, a constant
   * @param attrs the attributes
   * @return the element
   */
  static Content voidEl(String tag, Map<String, Object> attrs) {
    String markup = "<" + tag + Markup.attrs(attrs) + ">";
    return out -> out.writeContent(markup);
  }

  /**
   * Text, escaped; null is nothing.
   *
   * @param text the text
   * @return the content
   */
  static Content text(@Nullable String text) {
    return text == null ? EMPTY : Markup.text(text);
  }

  /**
   * Contents one after the other.
   *
   * @param parts the parts
   * @return the content
   */
  static Content seq(Content... parts) {
    return seq(List.of(parts));
  }

  /**
   * Contents one after the other.
   *
   * @param parts the parts
   * @return the content
   */
  static Content seq(List<Content> parts) {
    List<Content> copy = List.copyOf(parts);
    return out -> {
      for (Content c : copy) {
        c.writeTo(out);
      }
    };
  }

  /**
   * Attributes from name, value pairs; a null value is left out.
   *
   * @param pairs names and values
   * @return the attributes, in order
   */
  static Map<String, Object> attrs(@Nullable Object... pairs) {
    Map<String, Object> out = new LinkedHashMap<>();
    for (int i = 0; i + 1 < pairs.length; i += 2) {
      Object name = pairs[i];
      Object value = pairs[i + 1];
      if (name != null && value != null) {
        out.put(name.toString(), value);
      }
    }
    return out;
  }

  /**
   * A class attribute alone.
   *
   * @param cls the classes
   * @return the attributes
   */
  static Map<String, Object> cls(String cls) {
    return attrs("class", cls);
  }
}
