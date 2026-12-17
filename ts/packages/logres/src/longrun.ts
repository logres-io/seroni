import { ok, type Result, type StartupError } from "@seroni/core";
import { endedType, type Runs } from "@seroni/longrun";
import type { EventTypeDef } from "./definitions.ts";
import { platformOf, receiversOf, serveConsumer, type ServeOn } from "./serve.ts";

/** The definitions long runs add to the application's. */
export interface LongRunDefinitions {
  readonly eventTypes: readonly (EventTypeDef & { readonly description: string })[];
}

/** The event type of a run that ended, written by the module under `application`. */
export function longRunDefinitions(application: string): LongRunDefinitions {
  return {
    eventTypes: [
      {
        code: endedType(application),
        name: "Long run ended",
        description:
          "A long-running operation reached a terminal state: SUCCEEDED, FAILED or CANCELLED. The data names the run, its kind, its state, the error code of a failed run, who started it and the instants; never its parameters, checkpoint, result or error message.",
      },
    ],
  };
}

/**
 * The receiving half of long-running operations (contract section 6.1): the platform delivers the
 * runs' jobs to the named endpoint `long-runs` for `{application}:long-run:*`. Given the built
 * module, the sync also sends the end event's type. Call it while building, before the routes are
 * mounted.
 */
export function serveLongRuns(on: ServeOn, runs: Runs): Result<LongRunDefinitions, StartupError> {
  const served = serveConsumer(on, runs, "serveLongRuns", "long-running operations");
  if (!served.ok) return served;
  const definitions = longRunDefinitions(receiversOf(on).application);
  const platform = platformOf(on);
  if (platform?.enabled === true) platform.contribute(definitions);
  return ok(definitions);
}
