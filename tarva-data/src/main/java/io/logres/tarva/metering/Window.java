package io.logres.tarva.metering;

/** A quota's window, in UTC (metering contract section 5). */
public enum Window {
  /** The hour. */
  HOUR,
  /** The day. */
  DAY,
  /** The calendar month. */
  MONTH
}
