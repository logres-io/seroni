package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.Tx;
import java.time.Instant;

/**
 * Handler context for a transactional workflow state ({@link StateKind#TX}), providing direct
 * access to the open PostgreSQL {@link Tx} so domain writes commit atomically with the transition.
 *
 * @param <D> workflow state data type
 * @param data current state data
 * @param meta read-only run metadata
 * @param context application security/client context
 * @param tx open PostgreSQL transaction
 */
public record TxContext<D>(D data, RunMeta meta, Context context, Tx tx) {

  /** Convenience accessor for {@link RunMeta#now()}. */
  public Instant now() {
    return meta.now();
  }
}
