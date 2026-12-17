package io.logres.seroni.clientlifecycle;

import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import java.time.Instant;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The event of a transition of the module (contract section 10): its type is {@code
 * {application}:lifecycle:client:{what}} ({@link #type}). It carries the client's code, its
 * platform id, the state, and the instants and ids of the row: no name, no reason, no counts of the
 * client's rows. The data is Go's {@code clientlifecycle.Event}, field for field.
 *
 * @param metadata the event's metadata (not in the data)
 * @param client the client's code
 * @param platformId the platform's id; null for a client named in code
 * @param state the state after the change
 * @param from the state before; null for a new row
 * @param offboardingId the open offboarding's id
 * @param offboardDate its date
 * @param purgeAt the instant the purge starts
 * @param transition the transition of the run under way
 * @param runId its long run
 * @param exportRunId the latest export's run
 * @param proofId the proof of a purge
 * @param failureCode the code of a failed transition
 * @param at when the change was made
 */
public record ClientEvent(
    EventMetadata metadata,
    String client,
    @Nullable String platformId,
    ClientState state,
    @Nullable ClientState from,
    @Nullable String offboardingId,
    @Nullable Instant offboardDate,
    @Nullable Instant purgeAt,
    @Nullable String transition,
    @Nullable String runId,
    @Nullable String exportRunId,
    @Nullable String proofId,
    @Nullable String failureCode,
    Instant at)
    implements DomainEvent {

  /** The last segments of the module's event types, in the order of Go's {@code EventNames}. */
  public static final List<String> NAMES =
      List.of(
          "onboarding-started",
          "onboarded",
          "suspended",
          "resumed",
          "offboarding-started",
          "offboarding-cancelled",
          "export-started",
          "exported",
          "purge-date-confirmed",
          "purge-forced",
          "purge-started",
          "purged",
          "transition-failed",
          "transition-started");

  /**
   * The type of an event of the module.
   *
   * @param application the application's code
   * @param what the last segment, one of {@link #NAMES}
   * @return {@code {application}:lifecycle:client:{what}}
   */
  public static String type(String application, String what) {
    return application + ":lifecycle:client:" + what;
  }

  ClientEvent withProof(String value) {
    return new ClientEvent(metadata, client, platformId, state, from, offboardingId, offboardDate, purgeAt, transition, runId, exportRunId, value, failureCode, at);
  }

  ClientEvent withExportRun(@Nullable String value) {
    return new ClientEvent(metadata, client, platformId, state, from, offboardingId, offboardDate, purgeAt, transition, runId, value, proofId, failureCode, at);
  }

  ClientEvent withFailure(String code, @Nullable String transitionValue) {
    return new ClientEvent(metadata, client, platformId, state, from, offboardingId, offboardDate, purgeAt, transitionValue, runId, exportRunId, proofId, code, at);
  }
}
