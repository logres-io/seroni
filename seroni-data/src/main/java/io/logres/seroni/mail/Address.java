package io.logres.seroni.mail;

import org.jspecify.annotations.Nullable;

/**
 * A recipient or the reply-to address, with an optional display name. Checked when the message is
 * built ({@link Mail.Builder#build}), not here.
 *
 * @param address the address
 * @param name the display name, or null for none
 */
public record Address(String address, @Nullable String name) {

  /**
   * An address without a display name.
   *
   * @param address the address
   * @return the address
   */
  public static Address of(String address) {
    return new Address(address, null);
  }

  /**
   * An address with a display name.
   *
   * @param address the address
   * @param name the display name
   * @return the address
   */
  public static Address named(String address, String name) {
    return new Address(address, name);
  }
}
