package io.logres.seroni.workflow;

import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import java.time.Duration;
import java.util.List;

/** What one turn of a run led to. */
sealed interface TurnResult {

  /** The delivery is over; {@code jobs} and {@code events} were written with the turn. */
  record Done(List<DispatchJob> jobs, List<DomainEvent> events) implements TurnResult {
    static final Done NOTHING = new Done(List.of(), List.of());
  }

  /** The run goes on in this delivery, with no job of its own for the next state. */
  record Next(long seq, List<DomainEvent> events) implements TurnResult {}

  /** Nothing was done; the platform delivers the job again after {@code delay}. */
  record Later(Duration delay) implements TurnResult {}

  /** An external state is to run, now that the turn's transaction is over. */
  record Call(Attempt<?> attempt) implements TurnResult {}
}
