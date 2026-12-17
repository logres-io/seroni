package io.logres.seroni.workflow;

/**
 * A coarse business milestone displayed to end users in workflow progress steppers.
 *
 * @param key stable stage key referenced by {@link StateOptions.Builder#stage(String)}
 * @param label human-readable label
 */
public record Stage(String key, String label) {

  /** Validates that key and label are non-blank. */
  public Stage {
    if (key.isBlank() || label.isBlank()) {
      throw new IllegalArgumentException("workflow stage key and label must be non-blank");
    }
  }
}
