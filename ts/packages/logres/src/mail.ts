import { ok, type Context, type Result, type StartupError } from "@seroni/core";
import {
  MAIL_OUTCOMES_ENDPOINT,
  MAIL_OUTCOME_PATTERN,
  mailOutcomesSubscription,
  parseMailOutcome,
  type MailOutcome,
  type MailOutcomesSubscription,
} from "@seroni/mail";
import { DispatchResults, type DispatchDelivery, type DispatchResult } from "./receivers.ts";
import { refusal, registering, type ServingPlatform } from "./serve.ts";

/** Handles one outcome of a mail of the application. The recipient in it is personal data: never log it. */
export type MailOutcomeHandler = (
  ctx: Context,
  outcome: MailOutcome,
  delivery: DispatchDelivery,
  signal: AbortSignal,
) => Promise<DispatchResult> | DispatchResult;

/**
 * Receives what became of the application's mails (mail contract section 9): registers `handler` on
 * the named dispatch endpoint for the platform's mail events, and the sync sends the subscription.
 * An event type this version does not know is acknowledged with a warning; data that does not
 * decode is rejected. Call it while building, once per endpoint. With the platform disabled the
 * handler is registered and no subscription is declared.
 */
export function onMailOutcomes(
  on: ServingPlatform & { hasSubscription(code: string): boolean },
  handler: MailOutcomeHandler,
  endpoint: string = MAIL_OUTCOMES_ENDPOINT,
): Result<MailOutcomesSubscription, StartupError> {
  const { receivers, logger } = on;
  if (on.enabled && !receivers.hasTargetBase) {
    return refusal(
      "flowcatalyst.subscription-target-base-url",
      "required to receive mail outcomes: the subscription delivers them to this service's own named dispatch endpoint",
    );
  }
  const subscription = mailOutcomesSubscription(receivers.prefix, endpoint);
  if (on.hasSubscription(subscription.code)) {
    return refusal(
      "onMailOutcomes",
      `a subscription '${subscription.code}' is already declared: receive mail outcomes once per endpoint`,
    );
  }
  const registered = registering("onMailOutcomes", () => {
    receivers.onDispatchNamed(endpoint, MAIL_OUTCOME_PATTERN, async (ctx, delivery, signal) => {
      const outcome = parseMailOutcome(delivery.eventType, delivery.data);
      if (!outcome.ok) {
        return DispatchResults.reject(`the data of ${delivery.eventType} does not decode into its mail outcome`);
      }
      if (outcome.value === undefined) {
        logger.warn(
          "flowcatalyst: a mail outcome of a type this version does not know was acknowledged",
          { event_type: delivery.eventType, job_id: delivery.jobId },
          ctx,
        );
        return DispatchResults.ack();
      }
      return handler(ctx, outcome.value, delivery, signal);
    });
  });
  if (!registered.ok) return registered;
  if (on.enabled) on.contribute({ subscriptions: [subscription] });
  return ok(subscription);
}
