package io.logres.seroni.longrun;

import org.jspecify.annotations.Nullable;

/**
 * What narrows a list of runs ({@link LongRuns#list}).
 *
 * @param kind the runs of one kind; null for every kind
 * @param state the runs in one state; null for every state
 * @param all every run of the client, for a holder of the read-all permission (403 otherwise);
 *     false lists the runs the caller's principal started
 * @param limit the page size, 1 to 100; {@code 0} means 20
 * @param after the id the page before ended with; null for the first page
 */
public record ListOptions(@Nullable String kind, @Nullable State state, boolean all, int limit, @Nullable String after) {

  /** The caller's own runs, the first page of 20. */
  public static final ListOptions DEFAULT = new ListOptions(null, null, false, 0, null);

  /**
   * A copy for one kind.
   *
   * @param value the kind's name
   * @return the options
   */
  public ListOptions withKind(String value) {
    return new ListOptions(value, state, all, limit, after);
  }

  /**
   * A copy for one state.
   *
   * @param value the state
   * @return the options
   */
  public ListOptions withState(State value) {
    return new ListOptions(kind, value, all, limit, after);
  }

  /**
   * A copy that lists every run of the client.
   *
   * @return the options
   */
  public ListOptions withAll() {
    return new ListOptions(kind, state, true, limit, after);
  }

  /**
   * A copy with another page size.
   *
   * @param value 1 to 100
   * @return the options
   */
  public ListOptions withLimit(int value) {
    return new ListOptions(kind, state, all, value, after);
  }

  /**
   * A copy for the page after an id.
   *
   * @param value the {@code nextCursor} of the page before
   * @return the options
   */
  public ListOptions withAfter(String value) {
    return new ListOptions(kind, state, all, limit, value);
  }
}
