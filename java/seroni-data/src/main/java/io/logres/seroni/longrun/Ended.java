package io.logres.seroni.longrun;

import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * The event of a run that reached a terminal state (contract section 10a), of type {@code
 * {application}:long-run:run:ended} ({@link #type}): SUCCEEDED, FAILED ({@link #errorCode} says why;
 * a run stopped at its time limit is FAILED with {@code TIMED_OUT}) or CANCELLED. The worker writes it
 * to the outbox in the transaction that ends the run, so it exists exactly when the run ended, once.
 * Its subject is {@code long-run.run.{id}}, its message group {@code long-run:run:{id}} and its
 * correlation id the run's.
 *
 * <p>It carries ids, the state and instants. It never carries the parameters, the checkpoint, the
 * result or the error message, which can hold customer data: a subscriber that needs more reads the
 * run ({@link LongRuns#read}) for the event's client.
 *
 * @param metadata the event's metadata
 * @param id the run's id
 * @param kind the kind's name
 * @param state the terminal state the run reached
 * @param errorCode why a FAILED run failed: a code of the framework or the application's own; absent
 *     otherwise
 * @param startedBy the id of the principal that started the run; absent when none did
 * @param createdAt when the run was started
 * @param startedAt the first delivery; absent for a run that ended before one reached it
 * @param finishedAt when the run ended
 */
public record Ended(
    EventMetadata metadata,
    String id,
    String kind,
    State state,
    @Nullable String errorCode,
    @Nullable String startedBy,
    Instant createdAt,
    @Nullable Instant startedAt,
    Instant finishedAt)
    implements DomainEvent {

  /**
   * The type of the event of a run that ended: {@code {application}:long-run:run:ended}, where
   * application is the application's code on the platform. Subscribe to it on a named dispatch
   * endpoint of your own, like any other event type of the application.
   *
   * @param application the application's code
   * @return the type
   */
  public static String type(String application) {
    return application + ":long-run:run:ended";
  }
}
