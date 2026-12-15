package io.logres.seroni.objectstore;

/**
 * The options of {@link ObjectStoreCapabilities#list}.
 *
 * @param prefix only keys that start with it: {@code ""} (every key), or a key optionally followed
 *     by one {@code /}; a prefix of the text, so end it with {@code /} to list one "folder"
 * @param after only keys greater than it: {@code ""} or a key; pass a page's {@link Page#next()}
 * @param limit the most entries wanted: 1 to {@link ObjectStoreCapabilities#MAX_LIST_LIMIT}; {@code
 *     0} means the most
 */
public record ListOptions(String prefix, String after, int limit) {

  /**
   * Every key, from the start, up to the most per page.
   *
   * @return the options
   */
  public static ListOptions all() {
    return new ListOptions("", "", 0);
  }

  /**
   * The keys that start with a prefix.
   *
   * @param prefix a key, optionally followed by one {@code /}
   * @return the options
   */
  public static ListOptions under(String prefix) {
    return new ListOptions(prefix, "", 0);
  }

  /**
   * A copy that starts after a key.
   *
   * @param value a key, usually the previous page's {@link Page#next()}
   * @return the copy
   */
  public ListOptions withAfter(String value) {
    return new ListOptions(prefix, value, limit);
  }

  /**
   * A copy with another page size.
   *
   * @param value 1 to 1,000
   * @return the copy
   */
  public ListOptions withLimit(int value) {
    return new ListOptions(prefix, after, value);
  }
}
