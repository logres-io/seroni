package io.logres.seroni.longrun;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A page of a list of runs, newest first ({@link LongRuns#list}).
 *
 * @param items the runs
 * @param nextCursor the {@code after} of the next page; absent on the last one
 */
public record RunPage(List<RunView> items, @Nullable String nextCursor) {

  /** Copies the list. */
  public RunPage {
    items = List.copyOf(items);
  }
}
