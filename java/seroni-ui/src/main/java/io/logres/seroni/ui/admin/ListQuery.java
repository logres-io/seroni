package io.logres.seroni.ui.admin;

import io.logres.seroni.http.Request;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.StringJoiner;
import org.jspecify.annotations.Nullable;

/**
 * A list page's filters as they came in the query string (the active ones, in the order the page
 * names them), and the cursor.
 *
 * @param path the page's path
 * @param filters the active filters
 * @param after the cursor, empty for the first page
 */
record ListQuery(String path, Map<String, String> filters, String after) {

  ListQuery {
    filters = Collections.unmodifiableMap(new LinkedHashMap<>(filters));
  }

  static ListQuery read(Request request, String path, String... names) {
    Map<String, String> filters = new LinkedHashMap<>();
    for (String n : names) {
      String v = request.query(n);
      if (v != null && !v.isBlank()) {
        filters.put(n, v.strip());
      }
    }
    String after = request.query("after");
    return new ListQuery(path, filters, after == null ? "" : after);
  }

  static ListQuery empty(String path) {
    return new ListQuery(path, Map.of(), "");
  }

  ListQuery without(String name) {
    Map<String, String> copy = new LinkedHashMap<>(filters);
    copy.remove(name);
    return new ListQuery(path, copy, after);
  }

  String get(String name) {
    String v = filters.get(name);
    return v == null ? "" : v;
  }

  /** The page's address with the filters and, when given, a cursor. */
  String url(@Nullable String cursor) {
    StringJoiner q = new StringJoiner("&");
    filters.forEach((k, v) -> q.add(enc(k) + "=" + enc(v)));
    if (cursor != null && !cursor.isEmpty()) {
      q.add("after=" + enc(cursor));
    }
    return q.length() == 0 ? path : path + "?" + q;
  }

  /** The page without filters, when a filter is active. */
  @Nullable String clearHref() {
    return filters.isEmpty() ? null : path;
  }

  static String enc(String s) {
    return URLEncoder.encode(s, StandardCharsets.UTF_8);
  }
}
