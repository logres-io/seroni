package io.logres.seroni.longrun;

import io.logres.seroni.usecase.AggregateId;

/**
 * A run's id, {@code run_<TSID>}, as the subject of an event: the starting use case's event names the
 * run it starts ({@code events.metadata(context, type, started.runId())}), and the run's end event is
 * about it.
 *
 * @param value the id
 */
public record RunId(String value) implements AggregateId {

  /**
   * Requires an id.
   *
   * @throws IllegalArgumentException when the id is blank
   */
  public RunId {
    if (value.isBlank()) {
      throw new IllegalArgumentException("a run's id must not be blank");
    }
  }
}
