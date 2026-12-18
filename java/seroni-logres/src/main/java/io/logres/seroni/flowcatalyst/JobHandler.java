package io.logres.seroni.flowcatalyst;

import io.logres.seroni.context.Context;

/**
 * Handles a dispatch job of a declared job type ({@link Receivers#onJob}): the delivery, and its
 * data already decoded into the job type's payload type.
 *
 * @param <T> the payload type of the job type
 */
@FunctionalInterface
public interface JobHandler<T> {

  /**
   * Handles one delivery.
   *
   * @param ctx the delivery's context
   * @param delivery the delivery, for its metadata ({@code once}, the attempt, the message group)
   * @param data the delivered data as the job type's payload, never null
   * @return how the platform should treat the delivery
   * @throws Exception when handling fails; the platform retries
   */
  DispatchResult handle(Context ctx, DispatchDelivery delivery, T data) throws Exception;
}
