package io.logres.seroni.admin;

import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import java.time.Instant;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The wire types and operations of the skeleton (admin contract section 4). The operations are
 * built per application because their permission carries the application code.
 */
public final class AdminApi {

  private AdminApi() {}

  /**
   * A section in the navigation.
   *
   * @param id the section id
   * @param title the navigation label
   * @param path the SPA route
   * @param permission the permission that shows the section
   * @param icon a Lucide icon name, absent when none
   * @param description one sentence, absent when none
   */
  public record AdminSectionView(
      String id, String title, String path, String permission, @Nullable String icon, @Nullable String description) {}

  /**
   * The sections the caller may use.
   *
   * @param sections in registration order
   */
  public record AdminNavigation(List<AdminSectionView> sections) {}

  /** The state of one check. */
  public enum AdminCheckStatus {
    /** The check passed. */
    UP,
    /** The check failed. */
    DOWN,
    /** The check did not answer in time. */
    TIMED_OUT
  }

  /**
   * One health check; the failure message is deliberately not on the wire.
   *
   * @param name the check's name
   * @param status its state
   * @param critical whether it decides readiness
   */
  public record AdminCheck(String name, AdminCheckStatus status, boolean critical) {}

  /**
   * What the application is and whether it is healthy.
   *
   * @param application the application code
   * @param framework the framework version, absent when unknown
   * @param environment {@code APP_ENV}
   * @param startedAt when the admin module started
   * @param ready the decision {@code /health/ready} makes
   * @param checks every check
   */
  public record AdminAbout(
      String application,
      @Nullable String framework,
      String environment,
      Instant startedAt,
      boolean ready,
      List<AdminCheck> checks) {}

  /**
   * One page of a list, by cursor.
   *
   * @param <T> the item type
   * @param items the items
   * @param nextCursor pass it as {@code after} for the next page; absent on the last page
   */
  public record Page<T>(List<T> items, @Nullable String nextCursor) {}

  /**
   * Cuts one page out of a list sorted by key: the items after {@code after}, at most {@code limit}.
   * The cursor is the key of the last item (opaque to callers).
   *
   * @param <T> the item type
   * @param sorted the whole list, sorted ascending by {@code key}, keys unique
   * @param key the sort key of an item
   * @param after the previous page's {@code nextCursor}, or null for the first page
   * @param limit the page size; below 1 is 1, above 200 is 200
   * @return the page
   */
  public static <T> Page<T> page(List<T> sorted, java.util.function.Function<T, String> key, @Nullable String after, int limit) {
    int size = Math.max(1, Math.min(200, limit));
    int start = 0;
    if (after != null) {
      while (start < sorted.size() && key.apply(sorted.get(start)).compareTo(after) <= 0) {
        start++;
      }
    }
    int end = Math.min(sorted.size(), start + size);
    List<T> items = List.copyOf(sorted.subList(start, end));
    return new Page<>(items, end < sorted.size() ? key.apply(sorted.get(end - 1)) : null);
  }

  /**
   * The checks of a health report, without failure messages.
   *
   * @param report the report
   * @return one entry per check, in the report's order
   */
  static List<AdminCheck> checks(io.logres.seroni.core.HealthReport report) {
    List<AdminCheck> out = new java.util.ArrayList<>();
    report
        .results()
        .forEach(
            (name, result) ->
                out.add(new AdminCheck(name, status(result), !report.informational().contains(name))));
    return out;
  }

  private static AdminCheckStatus status(io.logres.seroni.core.HealthResult result) {
    return switch (result) {
      case io.logres.seroni.core.HealthResult.Up up -> AdminCheckStatus.UP;
      case io.logres.seroni.core.HealthResult.Down down -> AdminCheckStatus.DOWN;
      case io.logres.seroni.core.HealthResult.TimedOut timedOut -> AdminCheckStatus.TIMED_OUT;
    };
  }

  /** The skeleton's operations for one application. */
  static final class Operations {
    final Operation<NoBody, AdminNavigation> navigation;
    final Operation<NoBody, AdminAbout> about;

    Operations(String permission, boolean operatorsOnly) {
      Operation.Builder<NoBody, AdminNavigation> nav =
          Operation.get("/api/admin/navigation", AdminNavigation.class)
              .id("getAdminNavigation")
              .summary("The admin sections the caller may use")
              .tag("admin")
              .permission(permission);
      Operation.Builder<NoBody, AdminAbout> aboutBuilder =
          Operation.get("/api/admin/about", AdminAbout.class)
              .id("getAdminAbout")
              .summary("What the application is and whether it is healthy")
              .tag("admin")
              .permission(permission);
      if (operatorsOnly) {
        nav.operatorsOnly();
        aboutBuilder.operatorsOnly();
      }
      navigation = nav.build();
      about = aboutBuilder.build();
    }
  }
}
