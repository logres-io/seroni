package io.logres.seroni.clientlifecycle;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * What one hook (or one unit of the framework's own work) did in a transition, as the run's result
 * and the proof record it. The JSON is Go's {@code HookCount}: {@code kept} and {@code remaining}
 * are left out when 0.
 *
 * @param name the hook's name ({@code data-key}, a table's name, {@code objects:{store}} for the
 *     framework's own units)
 * @param point the hook point ({@code on-purge}, {@code key}, {@code framework}, {@code objects}, ...)
 * @param count what the hook counted: for a purge hook, the rows it deleted
 * @param kept rows kept for a legal basis
 * @param basis the label of that basis
 * @param until until when they are kept
 * @param remaining what the hook counted after deleting
 */
public record HookCount(
    String name,
    String point,
    long count,
    @JsonInclude(JsonInclude.Include.NON_DEFAULT) long kept,
    @Nullable String basis,
    @Nullable Instant until,
    @JsonInclude(JsonInclude.Include.NON_DEFAULT) long remaining) {

  static HookCount of(String name, String point, long count) {
    return new HookCount(name, point, count, 0, null, null, 0);
  }

  HookCount named(String value, String pointValue) {
    return new HookCount(value, pointValue, count, kept, basis, until, remaining);
  }
}
