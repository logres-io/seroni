package io.logres.seroni.config;

import java.util.List;

/**
 * The checks {@link Config#load(java.nio.file.Path, java.util.Map, List, KeyRules)} applies to the
 * names found in files and the environment (config-and-code contract, section 5; env-files
 * contract, section 5).
 *
 * @param removed keys whose behaviour moved to code; giving one fails start-up
 * @param claims components whose keys must all be declared
 * @param legacyClaims components whose keys must all be legacy keys of declared settings
 *     (config-and-code contract, section 8a, item 9)
 */
public record KeyRules(
    List<RemovedKey> removed, List<ComponentClaim> claims, List<ComponentClaim> legacyClaims) {

  /** Copies the lists. */
  public KeyRules {
    removed = List.copyOf(removed);
    claims = List.copyOf(claims);
    legacyClaims = List.copyOf(legacyClaims);
  }

  /**
   * Rules without legacy components.
   *
   * @param removed keys whose behaviour moved to code
   * @param claims components whose keys must all be declared
   */
  public KeyRules(List<RemovedKey> removed, List<ComponentClaim> claims) {
    this(removed, claims, List.of());
  }

  /**
   * No checks: the loader alone, as the conformance vectors exercise it.
   *
   * @return empty rules
   */
  public static KeyRules none() {
    return new KeyRules(List.of(), List.of(), List.of());
  }

  /**
   * The framework's removed keys, whatever modules are listed, with the given claims. This is
   * what the application builder applies.
   *
   * @param claims the components modules claimed
   * @return the rules
   */
  public static KeyRules framework(List<ComponentClaim> claims) {
    return new KeyRules(FrameworkKeys.REMOVED, claims, List.of());
  }

  /**
   * The framework's removed keys, with the given claims and legacy claims.
   *
   * @param claims the components modules claimed
   * @param legacyClaims the legacy components modules claimed
   * @return the rules
   */
  public static KeyRules framework(List<ComponentClaim> claims, List<ComponentClaim> legacyClaims) {
    return new KeyRules(FrameworkKeys.REMOVED, claims, legacyClaims);
  }

  /**
   * The framework's removed keys (config-and-code contract, section 8).
   *
   * @return the list, most specific patterns first
   */
  public static List<RemovedKey> frameworkRemovedKeys() {
    return FrameworkKeys.REMOVED;
  }
}
