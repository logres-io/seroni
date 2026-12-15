package io.logres.seroni.trace;

import java.util.ArrayList;
import java.util.List;

/**
 * One attribute of a span or of an event: a key and a value of one of four types.
 *
 * <p>Never pass a value bound to a statement, a body, a query string, a credential, an e-mail
 * address or a secret (tracing contract, section 6.3).
 */
public sealed interface Attr {

  /**
   * The one attribute allowed a longer value: a statement's text with its placeholders, never the
   * values bound to them.
   */
  String QUERY_TEXT = "db.query.text";

  /** The class of the exception a span failed with. */
  String ERROR_TYPE = "error.type";

  /** Marks a root whose part dropped spans over the limit. */
  String TRUNCATED = "fw.trace.truncated";

  /** The most attributes a span holds, and the most an event holds. */
  int MAX_ATTRS = 32;

  /** The longest string value, in UTF-8 bytes. */
  int MAX_VALUE = 200;

  /** The longest value of {@link #QUERY_TEXT}, in UTF-8 bytes. */
  int MAX_QUERY_TEXT = 4000;

  /**
   * The attribute's name.
   *
   * @return the key
   */
  String key();

  /**
   * A string attribute.
   *
   * @param key the key
   * @param value the value
   */
  record Str(String key, String value) implements Attr {}

  /**
   * An integer attribute.
   *
   * @param key the key
   * @param value the value
   */
  record Int(String key, long value) implements Attr {}

  /**
   * A boolean attribute.
   *
   * @param key the key
   * @param value the value
   */
  record Bool(String key, boolean value) implements Attr {}

  /**
   * A floating-point attribute.
   *
   * @param key the key
   * @param value the value
   */
  record Dbl(String key, double value) implements Attr {}

  /**
   * A string attribute. The value is cut to 200 bytes of UTF-8 when it is set on a span ({@link
   * #QUERY_TEXT} to 4000).
   *
   * @param key the key
   * @param value the value
   * @return the attribute
   */
  static Attr string(String key, String value) {
    return new Str(key, value);
  }

  /**
   * An integer attribute.
   *
   * @param key the key
   * @param value the value
   * @return the attribute
   */
  static Attr integer(String key, long value) {
    return new Int(key, value);
  }

  /**
   * A boolean attribute.
   *
   * @param key the key
   * @param value the value
   * @return the attribute
   */
  static Attr bool(String key, boolean value) {
    return new Bool(key, value);
  }

  /**
   * A floating-point attribute.
   *
   * @param key the key
   * @param value the value
   * @return the attribute
   */
  static Attr floating(String key, double value) {
    return new Dbl(key, value);
  }

  /**
   * Cuts text to at most {@code limit} bytes of UTF-8, on a character boundary.
   *
   * @param text the text
   * @param limit the most bytes
   * @return the text, or its longest beginning that fits
   */
  static String cut(String text, int limit) {
    if (text.length() * 3L <= limit) {
      return text;
    }
    int bytes = 0;
    int i = 0;
    while (i < text.length()) {
      int cp = text.codePointAt(i);
      int size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (bytes + size > limit) {
        return text.substring(0, i);
      }
      bytes += size;
      i += Character.charCount(cp);
    }
    return text;
  }

  /** The attribute with its string value cut to the limit of its key. */
  private static Attr limited(Attr attr) {
    if (attr instanceof Str s) {
      String cut = cut(s.value(), s.key().equals(QUERY_TEXT) ? MAX_QUERY_TEXT : MAX_VALUE);
      return cut.length() == s.value().length() ? attr : new Str(s.key(), cut);
    }
    return attr;
  }

  /**
   * Adds attributes to a list, replacing a key already there, up to the limit. An attribute
   * without a key is ignored.
   *
   * @param list the span's or event's attributes, changed in place
   * @param attrs what to add
   * @return how many were dropped because the list was full
   */
  static int addTo(List<Attr> list, List<Attr> attrs) {
    int dropped = 0;
    next:
    for (Attr given : attrs) {
      if (given.key().isEmpty()) {
        continue;
      }
      Attr attr = limited(given);
      for (int i = 0; i < list.size(); i++) {
        if (list.get(i).key().equals(attr.key())) {
          list.set(i, attr);
          continue next;
        }
      }
      if (list.size() >= MAX_ATTRS) {
        dropped++;
        continue;
      }
      list.add(attr);
    }
    return dropped;
  }

  /**
   * The attributes of an event: limited as a span's are.
   *
   * @param attrs what was given
   * @return the list an event holds
   */
  static List<Attr> limitedList(List<Attr> attrs) {
    List<Attr> out = new ArrayList<>(attrs.size());
    addTo(out, attrs);
    return List.copyOf(out);
  }
}
