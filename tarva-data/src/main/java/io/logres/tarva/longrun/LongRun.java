package io.logres.tarva.longrun;

import io.logres.tarva.context.ClientId;
import io.logres.tarva.context.Context;
import io.logres.tarva.usecase.Aggregate;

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
