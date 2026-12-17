import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import {
  DispatchResults,
  type EventTypeDef,
  type Receivers,
} from "@seroni/logres";
import { ENDPOINT_NAME, MODULE_ID } from "./constants.ts";
import { endedType } from "./event.ts";
import { parseDelivery } from "./jobs.ts";
import type { Runs } from "./module.ts";

/** The dispatch-code pattern of every job of the runs of one application: `{application}:long-run:*`. */
export function jobCodePattern(application: string): string {
  return `${application}:long-run:*`;
}

/** Sync definitions contributed by the module: the event type of a run that ended. */
export interface LongRunDefinitions {
  readonly eventTypes: readonly (EventTypeDef & { readonly description: string })[];
}

function problem(key: string, message: string): Result<never, StartupError> {
  return err(startupError([{ module: MODULE_ID, key, message }]));
}

/**
 * The receiving half of long-running operations (contract section 6.1): tells `runs` where the
 * platform delivers its dispatch jobs, `{subscription-target-base-url}{prefix}/dispatch/long-runs`,
 * with the application's code on the platform as the first segment of every job's code, and
 * registers the one handler of the named endpoint `long-runs` for `{application}:long-run:*`.
 *
 * Returns the event type of a run that ended, for the application's sync catalog (add it to
 * `eventTypes` unless the application declared the code itself).
 */
export function serveLongRuns(receivers: Receivers, runs: Runs): Result<LongRunDefinitions, StartupError> {
  if (runs.deliversLocally()) {
    return problem(
      "serveLongRuns",
      "the long-run module was built with localDelivery, which delivers the runs' dispatch jobs in this process; it cannot be used together with the platform's receiver: remove the option, or do not serve the receiver",
    );
  }
  const application = receivers.application;
  let target: string;
  try {
    target = receivers.dispatchTarget(ENDPOINT_NAME);
  } catch (e: unknown) {
    return problem("flowcatalyst.subscription-target-base-url", e instanceof Error ? e.message : String(e));
  }
  const bound = runs.deliverTo(application, target);
  if (!bound.ok) return problem("flowcatalyst.subscription-target-base-url", bound.error);
  try {
    receivers.onDispatchNamed(ENDPOINT_NAME, jobCodePattern(application), async (ctx, delivery, signal) => {
      let raw: unknown = delivery.data;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        try {
          raw = JSON.parse(delivery.rawBody);
        } catch {
          raw = undefined;
        }
      }
      const parsed = parseDelivery(raw);
      if (!parsed.ok) return DispatchResults.reject(parsed.error);
      const out = await runs.deliver(ctx, parsed.value, signal);
      if (!out.ok) throw new Error(out.error.message);
      if (out.value.rejected !== undefined) return DispatchResults.reject(out.value.rejected);
      const wait = out.value.retryInMs ?? 0;
      return wait > 0 ? DispatchResults.defer(wait) : DispatchResults.ack();
    });
  } catch (e: unknown) {
    return problem("serveLongRuns", e instanceof Error ? e.message : String(e));
  }
  return ok({
    eventTypes: [
      {
        code: endedType(application),
        name: "Long run ended",
        description:
          "A long-running operation reached a terminal state: SUCCEEDED, FAILED or CANCELLED. The data names the run, its kind, its state, the error code of a failed run, who started it and the instants; never its parameters, checkpoint, result or error message.",
      },
    ],
  });
}
