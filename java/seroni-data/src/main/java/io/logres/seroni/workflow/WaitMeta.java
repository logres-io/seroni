package io.logres.seroni.workflow;

import org.jspecify.annotations.Nullable;

/**
 * Optional business-inbox metadata attached to a wait branch (surfaced by {@link
 * Workflows#pendingWaits}).
 *
 * @param assigneeRole role code expected to act on this wait, or null
 * @param assigneePrincipal principal id expected to act on this wait, or null
 * @param label human-readable description shown in UIs and inboxes, or null
 */
public record WaitMeta(
    @Nullable String assigneeRole,
    @Nullable String assigneePrincipal,
    @Nullable String label) {

  /** Empty metadata. */
  public static final WaitMeta EMPTY = new WaitMeta(null, null, null);

  /** Wait metadata with only a human-readable label. */
  public static WaitMeta labelOnly(String label) {
    return new WaitMeta(null, null, label);
  }

  /** Wait metadata targeting a role with a human-readable label. */
  public static WaitMeta forRole(String role, String label) {
    return new WaitMeta(role, null, label);
  }

  /** Wait metadata targeting a specific principal with a human-readable label. */
  public static WaitMeta forPrincipal(String principal, String label) {
    return new WaitMeta(null, principal, label);
  }
}
