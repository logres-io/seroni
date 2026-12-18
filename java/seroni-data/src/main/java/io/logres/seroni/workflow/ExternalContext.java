package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import java.time.Instant;

/**
 * Handler context for an external workflow state ({@link StateKind#EXTERNAL}). Deliberately carries
 * no {@code Tx} so external HTTP calls never hold a PostgreSQL connection open.
 *
 * @param <D> workflow state data type
 * @param data current state data
 * @param meta read-only run metadata
 * @param context application security/client context
 * @param attempt 1-based attempt number for this state execution
 */
public record ExternalContext<D>(D data, RunMeta meta, Context context, int attempt) {

  /** Convenience accessor for {@link RunMeta#now()}. */
  public Instant now() {
    return meta.now();
  }

  /**
   * Returns a deterministic idempotency key, the same for every attempt of one entry into this
   * state. Each failed attempt writes a {@code RETRY} row and raises the run's transition count, so
   * the retries of this entry (attempt minus one) are taken off again.
   */
  public String idempotencyKey() {
    return meta.id() + ":" + meta.state().value() + ":" + (meta.transitions() - (attempt - 1));
  }
}
