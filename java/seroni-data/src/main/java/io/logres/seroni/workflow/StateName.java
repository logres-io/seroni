package io.logres.seroni.workflow;

import java.util.regex.Pattern;

/**
 * A validated kebab-case state name ({@code [a-z][a-z0-9-]{0,62}}) in a durable workflow state
 * machine.
 *
 * @param value the state identifier
 */
public record StateName(String value) {

  private static final Pattern VALID = Pattern.compile("^[a-z][a-z0-9-]{0,62}$");

  /** Validates {@code value}. */
  public StateName {
    if (!VALID.matcher(value).matches()) {
      throw new IllegalArgumentException(
          "workflow state name must match [a-z][a-z0-9-]{0,62}: " + value);
    }
  }

  /** Parses and validates a state name. */
  public static StateName of(String value) {
    return new StateName(value);
  }

  @Override
  public String toString() {
    return value;
  }
}
