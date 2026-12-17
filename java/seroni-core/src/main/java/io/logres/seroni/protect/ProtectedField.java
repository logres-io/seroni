package io.logres.seroni.protect;

import java.util.function.UnaryOperator;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * A protected field (data-protection contract section 3), declared once as a constant and given to
 * {@link ProtectModule.Builder#field}. Its label is bound into every sealed text and into the keys
 * derived for it, so the label never changes once data is stored under it: renaming a column does
 * not rename the field.
 *
 * <pre>{@code
 * static final ProtectedField IDENTITY_NUMBER = ProtectedField.of("customer.identity-number", String::strip);
 * }</pre>
 *
 * <p>A field is known by its identity, not by its label: a second field made with a declared label
 * is not the declared field and is refused. {@code of} never fails: a malformed label and a label
 * given twice are start-up problems of the module, reported together.
 */
public final class ProtectedField {

  /** The longest label a field may have. */
  public static final int MAX_LABEL_LENGTH = 100;

  private static final Pattern LABEL = Pattern.compile("[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+");

  private final String label;
  private final UnaryOperator<String> normalise;

  private ProtectedField(String label, UnaryOperator<String> normalise) {
    this.label = label;
    this.normalise = normalise;
  }

  /**
   * A field compared as it is for the equality index.
   *
   * @param label {@code [a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+}, at most {@link #MAX_LABEL_LENGTH}
   *     characters, unique in the application, such as {@code customer.identity-number}
   * @return the field
   */
  public static ProtectedField of(String label) {
    return new ProtectedField(label, UnaryOperator.identity());
  }

  /**
   * A field with the function that brings a value to the form it is compared in, for the equality
   * index ({@link Protector#index}, {@link Protector#searchValues}): trim, lower-case an e-mail
   * address, strip the spaces of an account number. It is as fixed as the label: change it and the
   * index values already stored no longer match. Sealing never applies it; the value that opens is
   * the value that was sealed.
   *
   * @param label as for {@link #of(String)}
   * @param normalise the function; it must return a value for every value
   * @return the field
   */
  public static ProtectedField of(String label, UnaryOperator<String> normalise) {
    return new ProtectedField(label, normalise);
  }

  /**
   * The label.
   *
   * @return the label as given
   */
  public String label() {
    return label;
  }

  /** The normalised form of a value, for the index. */
  String normalise(String value) {
    String out = normalise.apply(value);
    if (out == null) {
      throw new IllegalStateException("the normalising function of the protected field '" + label + "' returned null");
    }
    return out;
  }

  /** What is wrong with the label, or null for nothing. */
  @Nullable String problem() {
    if (label.length() > MAX_LABEL_LENGTH || !LABEL.matcher(label).matches()) {
      String shown = label.length() > 200 ? "(" + label.length() + " characters)" : "'" + label + "'";
      return "the label "
          + shown
          + " must match [a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+ and be at most "
          + MAX_LABEL_LENGTH
          + " characters, such as customer.identity-number";
    }
    return null;
  }

  @Override
  public String toString() {
    return "ProtectedField[" + label + "]";
  }
}
