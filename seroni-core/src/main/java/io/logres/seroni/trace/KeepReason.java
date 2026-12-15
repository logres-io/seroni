package io.logres.seroni.trace;

/**
 * Why a local part was kept, or that it was not, weakest first (tracing contract, section 7). The
 * first four reasons after {@link #NO} are known while the part runs and set the sampled flag it
 * writes; {@link #SLOW} and {@link #ERROR} are known only when it ends.
 */
public enum KeepReason {
  /** Not kept. */
  NO("no"),
  /** The trace id falls inside the share. */
  SHARE("share"),
  /** A verified caller is keeping the trace. */
  CALLER("caller"),
  /** The caller asked and holds the permission. */
  ASKED("asked"),
  /** An operator switched capturing on for the client. */
  CAPTURE("capture"),
  /** The root lasted at least the slow threshold. */
  SLOW("slow"),
  /** A span in the part is an error. */
  ERROR("error");

  private final String label;

  KeepReason(String label) {
    this.label = label;
  }

  /**
   * The reason as the label of {@code fw_tracing_parts_total}.
   *
   * @return the label value
   */
  public String label() {
    return label;
  }
}
