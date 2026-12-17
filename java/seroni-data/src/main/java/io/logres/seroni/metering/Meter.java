package io.logres.seroni.metering;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * A meter: a named quantity that adds up (metering contract section 2), declared once as a constant
 * and given to {@link MeteringModule.Builder#meter}. Its code and its unit never change once usage is
 * recorded on it: the platform refuses a sync that changes a unit ({@code METER_UNIT_CHANGED}), and
 * a new unit is a new meter.
 *
 * <pre>{@code
 * static final Meter SHIPMENTS_DISPATCHED =
 *     new Meter("orders:fulfilment:shipment:dispatched", "count", "Shipments dispatched", "One per shipment handed to a carrier.");
 * }</pre>
 *
 * <p>Making one never fails: a malformed meter, a code of another application and two meters with
 * one code are start-up problems of the module, reported together.
 *
 * @param code {@code {application}:{subdomain}:{aggregate}:{meter}}, each segment {@code
 *     [a-z][a-z0-9-]*}, at most 255 characters, the first segment the application's code on the
 *     platform
 * @param unit a label, {@code [a-z][a-z0-9-]{0,31}}, such as {@code count}, {@code bytes} or {@code
 *     pages}, shown on statements and never converted
 * @param name 1 to 100 characters, for the operator's pages and the statement
 * @param description at most 1000 characters
 */
public record Meter(String code, String unit, String name, String description) {

  /** The longest meter code, in characters. */
  public static final int MAX_CODE_LENGTH = 255;

  /** The longest name, in characters. */
  public static final int MAX_NAME_LENGTH = 100;

  /** The longest description, in characters. */
  public static final int MAX_DESCRIPTION_LENGTH = 1000;

  private static final Pattern CODE =
      Pattern.compile("[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*");
  private static final Pattern UNIT = Pattern.compile("[a-z][a-z0-9-]{0,31}");

  /**
   * What is wrong with the meter on its own.
   *
   * @param application the application's code, or null when it is not known
   * @return the problems, empty when there is none
   */
  List<String> problems(@Nullable String application) {
    List<String> out = new ArrayList<>();
    if (code.length() > MAX_CODE_LENGTH || !CODE.matcher(code).matches()) {
      out.add(
          "the code must be {application}:{subdomain}:{aggregate}:{meter}, each segment [a-z][a-z0-9-]*, at most "
              + MAX_CODE_LENGTH
              + " characters");
    } else {
      String first = code.substring(0, code.indexOf(':'));
      if (application != null && !application.isEmpty() && !first.equals(application)) {
        out.add(
            "the code names the application '"
                + first
                + "', not this application's '"
                + application
                + "': an application records only on its own meters");
      }
    }
    if (!UNIT.matcher(unit).matches()) {
      out.add("the unit \"" + unit + "\" must match [a-z][a-z0-9-]{0,31}, such as count, bytes or pages");
    }
    int nameLength = name.codePointCount(0, name.length());
    if (name.isBlank() || nameLength > MAX_NAME_LENGTH) {
      out.add("the name is 1 to " + MAX_NAME_LENGTH + " characters");
    }
    if (description.codePointCount(0, description.length()) > MAX_DESCRIPTION_LENGTH) {
      out.add("the description is at most " + MAX_DESCRIPTION_LENGTH + " characters");
    }
    return out;
  }
}
