package io.logres.seroni.longrun;

import io.logres.seroni.context.Context;

/**
 * A run that is not written yet: what the start step ({@link LongRuns#startStep}) writes. It is not
 * an aggregate: the start is a framework module's step, which names {@link LongRuns#AUDIT_ENTITY_TYPE}
 * and the run's id as the audit row's subject when the plan has no aggregate step.
 */
record LongRun(RunId id, Kind<?, ?, ?> kind, String params, Context context, LongRuns runs) {}
