package io.logres.seroni.metrics;

import java.util.function.DoubleSupplier;

/** A gauge family: one value per combination of label values that can go up and down. */
public interface Gauge {

  /**
   * The series for these label values, created on first use.
   *
   * @param labelValues one per label name, in order; longer than 200 characters is cut
   * @return the series; a no-op series when the family is full
   * @throws IllegalArgumentException when the number of values differs from the label names
   */
  Series labels(String... labelValues);

  /**
   * Sets the value; only for a family without labels.
   *
   * @param value the value
   */
  default void set(double value) {
    labels().set(value);
  }

  /**
   * Removes every series whose value for the named label equals {@code labelValue}, so a label
   * value that will never be recorded again (a closed client) stops being exported and stops
   * counting against the family's series limit. A handle obtained earlier is detached: later
   * recordings on it are not exported; ask {@code labels} again to start a fresh series.
   *
   * @param labelName one of the family's label names
   * @param labelValue the value to remove
   * @return the number of series removed; zero when none matched or the driver keeps no series
   */
  default int removeSeries(String labelName, String labelValue) {
    return 0;
  }

  /** One gauge series. */
  interface Series {
    /**
     * Sets the value.
     *
     * @param value the value
     */
    void set(double value);

    /**
     * Adds to the value.
     *
     * @param delta the change
     */
    void inc(double delta);

    /**
     * Subtracts from the value.
     *
     * @param delta the change
     */
    default void dec(double delta) {
      inc(-delta);
    }

    /**
     * Reads this series's value lazily on export instead of pushing on every event.
     *
     * <p>Calling {@link #set} or {@link #inc} afterward reverts to the pushed value.
     *
     * @param value read on export; must be quick and must not throw
     */
    default void supplier(DoubleSupplier value) {
      set(value.getAsDouble());
    }
  }
}
