package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.Tx;
import java.time.Instant;

/**
 * Handler context for a wait-state signal branch, running inside a PostgreSQL transaction.
 *
 * @param <D> workflow state data type
 * @param data current state data
 * @param meta read-only run metadata
 * @param context application security/client context
 * @param tx open PostgreSQL transaction
 * @param token concrete wait token that received the signal
 * @param resumedBy principal id that submitted the signal, or empty string for webhooks
 */
public record SignalContext<D>(
    D data, RunMeta meta, Context context, Tx tx, String token, String resumedBy) {

  /** Convenience accessor for {@link RunMeta#now()}. */
  public Instant now() {
    return meta.now();
  }
}
