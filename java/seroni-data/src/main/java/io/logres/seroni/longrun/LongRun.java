package io.logres.seroni.longrun;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.Aggregate;

/**
 * A run that is not written yet: the aggregate of the start step. Its simple name is the entity type
 * of the starting use case's audit row ({@link LongRuns#AUDIT_ENTITY_TYPE}).
 */
record LongRun(RunId id, Kind<?, ?, ?> kind, String params, Context context, LongRuns runs) implements Aggregate {

  @Override
  public ClientId client() {
    return context.client();
  }

  /** Always 0: a run is only ever inserted by a plan. */
  @Override
  public long version() {
    return 0;
  }
}
