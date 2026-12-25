package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * The transition table of contract section 5: what one answer of the platform does to a row, the
 * pure part of the use case {@code apply-client-state}, fixed by the vectors in {@code
 * conformance/client-lifecycle/}.
 */
final class Transitions {

  static final String ONBOARD = "onboard";
  static final String SUSPEND = "suspend";
  static final String RESUME = "resume";
  static final String PURGE = "purge";

  static final String FAILURE_GONE_WITHOUT_OFFBOARDING = "GONE_WITHOUT_OFFBOARDING";
  static final String FAILURE_IDENTIFIER_REUSED = "IDENTIFIER_REUSED";
  static final String FAILURE_DATE_TOO_NEAR = "DATE_TOO_NEAR";
  static final String FAILURE_EXPORT_NOT_DONE = "EXPORT_NOT_DONE";
  static final String FAILURE_CLAIM_REFUSED = "CLAIM_REFUSED";

  private Transitions() {}

  /** What the platform decides (contract section 5). */
  enum Verdict {
    HOLD,
    SERVE,
    OFFBOARD
  }

  /** What the decision reads of a row. */
  record RowFacts(
      ClientState state,
      String platformId,
      long revision,
      String platformStatus,
      boolean onboarded,
      @Nullable Instant purgedAt,
      @Nullable String offboardingId) {

    static RowFacts of(Client c) {
      return new RowFacts(
          c.state(), c.platformId(), c.platformRevision(), c.platformStatus(), c.onboardedAt() != null, c.purgedAt(), c.offboardingId());
    }
  }

  /**
   * What one answer does to a row.
   *
   * @param change the row's state changes, or a row is written ({@code to} is the new state); false
   *     is an update of what the platform said, or nothing
   * @param to the new state
   * @param event the last segment of the event type the use case emits
   * @param start the transition whose run starts, or null
   * @param export the offboarding export starts
   * @param timer the purge timer is set
   * @param cleanup the export's objects are deleted
   * @param fresh the row is made a new client (a purged client entitled again)
   * @param failure a failure recorded on the row, or null
   * @param refused the row is left as it is ({@code IDENTIFIER_REUSED})
   * @param stale the answer is not newer than the row's: nothing to do
   */
  record Decision(
      boolean change,
      @Nullable ClientState to,
      @Nullable String event,
      @Nullable String start,
      boolean export,
      boolean timer,
      boolean cleanup,
      boolean fresh,
      @Nullable String failure,
      boolean refused,
      boolean stale) {

    static final Decision NONE = new Decision(false, null, null, null, false, false, false, false, null, false, false);
    static final Decision STALE = new Decision(false, null, null, null, false, false, false, false, null, false, true);
    static final Decision ENTER_OFFBOARDING =
        new Decision(true, ClientState.OFFBOARDING, "offboarding-started", null, true, true, false, false, null, false, false);

    static Decision change(ClientState to, String event, @Nullable String start) {
      return new Decision(true, to, event, start, false, false, false, false, null, false, false);
    }

    Decision withFailure(String code) {
      return new Decision(change, to, event, start, export, timer, cleanup, fresh, code, refused, stale);
    }

    Decision withCleanup() {
      return new Decision(change, to, event, start, export, timer, true, fresh, failure, refused, stale);
    }

    Decision withFresh() {
      return new Decision(change, to, event, start, export, timer, cleanup, true, failure, refused, stale);
    }
  }

  /**
   * The platform's decision from an answer.
   *
   * @param a the answer
   * @param found false when the platform no longer knows the client or its entitlement
   * @return the verdict
   */
  static Verdict verdictOf(PlatformState a, boolean found) {
    if (!found) {
      return Verdict.HOLD;
    }
    if (a.offboarding() != null) {
      return Verdict.OFFBOARD;
    }
    if (a.enabled() && PlatformState.ACTIVE.equals(a.status())) {
      return Verdict.SERVE;
    }
    return Verdict.HOLD;
  }

  private static boolean entitledAfterPurge(PlatformState a, @Nullable Instant purgedAt) {
    return purgedAt == null || a.entitledAt().isAfter(purgedAt);
  }

  /**
   * The transition table of contract section 5.
   *
   * @param row the row's facts, or null when the registry has no row for the client
   * @param a the platform's answer
   * @param found false when the platform no longer knows the client or its entitlement
   * @param adopt a client the platform serves is written ACTIVE at once ({@code adoptExisting()}
   *     while the registry has never been filled)
   * @return the decision
   */
  static Decision decide(@Nullable RowFacts row, PlatformState a, boolean found, boolean adopt) {
    Verdict v = verdictOf(a, found);
    if (row == null) {
      return switch (v) {
        case SERVE -> Decision.change(adopt ? ClientState.ACTIVE : ClientState.ONBOARDING, "onboarding-started", ONBOARD);
        case OFFBOARD -> Decision.ENTER_OFFBOARDING;
        case HOLD -> Decision.STALE;
      };
    }
    Decision fresh = Decision.change(ClientState.ONBOARDING, "onboarding-started", ONBOARD).withFresh();
    if (found && !row.platformId().equals(a.platformId())) {
      if (row.state() == ClientState.PURGED && v == Verdict.SERVE && entitledAfterPurge(a, row.purgedAt())) {
        return fresh;
      }
      return new Decision(false, null, null, null, false, false, false, false, FAILURE_IDENTIFIER_REUSED, true, false);
    }
    if (found && !newer(a.revision(), row.revision(), row.platformStatus())) {
      return Decision.STALE;
    }
    if (!found && PlatformState.GONE.equals(row.platformStatus())) {
      return Decision.STALE;
    }
    switch (row.state()) {
      case ONBOARDING -> {
        if (v == Verdict.OFFBOARD) {
          return Decision.ENTER_OFFBOARDING;
        }
      }
      case ACTIVE -> {
        if (v == Verdict.OFFBOARD) {
          return Decision.ENTER_OFFBOARDING;
        }
        if (v == Verdict.HOLD) {
          Decision d = Decision.change(ClientState.SUSPENDED, "suspended", SUSPEND);
          return found ? d : d.withFailure(FAILURE_GONE_WITHOUT_OFFBOARDING);
        }
      }
      case SUSPENDED -> {
        if (v == Verdict.OFFBOARD) {
          return Decision.ENTER_OFFBOARDING;
        }
        if (v == Verdict.SERVE) {
          return Decision.change(ClientState.ACTIVE, "resumed", RESUME);
        }
      }
      case OFFBOARDING -> {
        // not found: the platform refuses to delete a client or remove an entitlement while an
        // offboarding is open, so this is not expected; the claim will answer UNKNOWN and an
        // operator decides
        PlatformOffboarding o = a.offboarding();
        if (found && v == Verdict.OFFBOARD && o != null && !Objects.equals(o.id(), row.offboardingId())) {
          // the offboarding was cancelled and another announced: start again under the new one
          return Decision.ENTER_OFFBOARDING.withCleanup();
        }
        if (found && v != Verdict.OFFBOARD) {
          ClientState to = ClientState.SUSPENDED;
          if (!row.onboarded()) {
            to = ClientState.ONBOARDING;
          } else if (v == Verdict.SERVE) {
            to = ClientState.ACTIVE;
          }
          return Decision.change(to, "offboarding-cancelled", to == ClientState.ONBOARDING ? ONBOARD : null).withCleanup();
        }
      }
      case PURGED -> {
        if (v == Verdict.SERVE && entitledAfterPurge(a, row.purgedAt())) {
          return fresh;
        }
      }
      case PURGING -> {}
    }
    if (!found && row.state() != ClientState.PURGED && row.state() != ClientState.PURGING && row.state() != ClientState.OFFBOARDING) {
      return Decision.NONE.withFailure(FAILURE_GONE_WITHOUT_OFFBOARDING);
    }
    return Decision.NONE;
  }

  /**
   * Whether the platform's answer says more than the row does. The same revision does so only for a client recorded as gone: the
   * platform knows it again, and raises no revision for that.
   */
  static boolean newer(long revision, long known, String platformStatus) {
    return revision > known || (revision == known && PlatformState.GONE.equals(platformStatus));
  }
}
