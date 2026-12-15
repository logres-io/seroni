package io.logres.seroni.trace;

import java.util.Map;
import org.slf4j.MDC;

/**
 * Writes the active span's fields to SLF4J's {@code MDC}, so the logging backend puts them on
 * every line. The {@code MDC} is written and never read: what to restore is known from the span
 * that was active before.
 */
final class LogFields {

  private LogFields() {}

  /** Makes the thread's fields {@code to}, given that they were {@code from}. */
  static void replace(Map<String, String> from, Map<String, String> to) {
    for (String key : from.keySet()) {
      if (!to.containsKey(key)) {
        MDC.remove(key);
      }
    }
    for (Map.Entry<String, String> e : to.entrySet()) {
      MDC.put(e.getKey(), e.getValue());
    }
  }
}
