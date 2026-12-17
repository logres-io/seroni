package io.logres.seroni.doclinks;

import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.Plan;

/**
 * The plan step of a revocation, from {@link DocumentLinks#revoke}: a statement that sets {@code
 * revoked_at} on the links it reaches that exist when it runs, then, after the commit, their count.
 *
 * @param step the module step
 */
public record RevokeStep(ModuleStep step) {

  /**
   * Adds the step to the plan of the use case that withdraws the document, after the steps added
   * so far.
   *
   * @param <E> the plan's event type
   * @param plan the plan
   * @return the extended plan
   */
  public <E extends DomainEvent> Plan<E> addTo(Plan<E> plan) {
    return plan.andStep(step);
  }
}
