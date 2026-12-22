package io.logres.seroni.workflow;

import java.time.Duration;
import org.jspecify.annotations.Nullable;

/** The {@code workflow.*} settings the engine runs with. */
record WorkflowSettings(
    Duration deliveryBudget,
    Duration maxSleepHop,
    int maxPayloadBytes,
    @Nullable String dispatchPoolId,
    @Nullable String dispatchPoolCode,
    Duration repairGrace,
    Duration progressInterval) {}
