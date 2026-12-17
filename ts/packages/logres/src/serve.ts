import {
  err,
  ok,
  startupError,
  type DispatchConsumer,
  type Logger,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { EventTypeDef, ProcessDef, SubscriptionDef } from "./definitions.ts";
import { DispatchResults, type Receivers } from "./receivers.ts";

const MODULE = "flowcatalyst";

/** Definitions a connected module adds to the application's own. */
export interface ContributedDefinitions {
  readonly eventTypes?: readonly EventTypeDef[];
  readonly processes?: readonly ProcessDef[];
  readonly subscriptions?: readonly SubscriptionDef[];
}

/** The built integration module (`FlowCatalystBuilt` is one), which the `serve*` functions connect a module to. */
export interface ServingPlatform {
  readonly enabled: boolean;
  /** `flowcatalyst.receivers.enabled`. */
  readonly receiversEnabled: boolean;
  readonly receivers: Receivers;
  readonly logger: Logger;
  /** Adds definitions to what the sync sends; a code the application declared itself is kept as it is. */
  contribute(definitions: ContributedDefinitions): void;
}

/** Receivers alone connect a module too; then the caller gives the definitions to the sync itself. */
export type ServeOn = ServingPlatform | Receivers;

export function platformOf(on: ServeOn): ServingPlatform | undefined {
  return "receivers" in on ? on : undefined;
}

export function receiversOf(on: ServeOn): Receivers {
  return "receivers" in on ? on.receivers : on;
}

export function refusal(key: string, message: string): Result<never, StartupError> {
  return err(startupError([{ module: MODULE, key, message }]));
}

/** What a connected module needs of the settings; all problems at once. */
export function deliveryProblems(on: ServeOn, what: string): Result<void, StartupError> {
  const problems: { module: string; key: string; message: string }[] = [];
  if (!receiversOf(on).hasTargetBase) {
    problems.push({
      module: MODULE,
      key: "flowcatalyst.subscription-target-base-url",
      message: `required to run ${what}: the platform delivers their dispatch jobs to this service's own receiver`,
    });
  }
  if (platformOf(on)?.receiversEnabled === false) {
    problems.push({
      module: MODULE,
      key: "flowcatalyst.receivers.enabled",
      message: `must be true to run ${what}: their dispatch jobs are delivered to the receivers`,
    });
  }
  return problems.length > 0 ? err(startupError(problems)) : ok(undefined);
}

/**
 * Connects a module that writes dispatch jobs of its own to its named endpoint. With the platform
 * disabled nothing is registered: such a module then delivers its jobs itself or starts nothing.
 */
export function serveConsumer(
  on: ServeOn,
  consumer: DispatchConsumer,
  fn: string,
  what: string,
): Result<void, StartupError> {
  const platform = platformOf(on);
  if (platform?.enabled === false) {
    if (consumer.deliversLocally()) {
      platform.logger.info(`flowcatalyst: the module is disabled; the dispatch jobs of ${what} are delivered in this process (localDelivery)`);
    } else {
      platform.logger.warn(`flowcatalyst: the module is disabled, so nothing delivers the dispatch jobs of ${what}; none can be started`);
    }
    return ok(undefined);
  }
  if (consumer.deliversLocally()) {
    return refusal(
      fn,
      `the ${consumer.module} module was built with localDelivery, which delivers its dispatch jobs in this process; it cannot be used together with the platform's receiver: remove the option, or set flowcatalyst.enabled to false`,
    );
  }
  const ready = deliveryProblems(on, what);
  if (!ready.ok) return ready;
  const receivers = receiversOf(on);
  const bound = consumer.deliverTo(receivers.application, receivers.dispatchTarget(consumer.endpoint));
  if (!bound.ok) return refusal("flowcatalyst.subscription-target-base-url", bound.error);
  return registering(fn, () => {
    receivers.onDispatchNamed(consumer.endpoint, consumer.jobPattern(receivers.application), async (ctx, delivery, signal) => {
      const out = await consumer.consume(ctx, delivery.data, signal);
      if (!out.ok) throw new Error(out.error.message);
      switch (out.value.kind) {
        case "ack":
          return DispatchResults.ack();
        case "defer":
          return DispatchResults.defer(out.value.delayMs);
        case "reject":
          return DispatchResults.reject(out.value.reason);
      }
    });
  });
}

/** Registers handlers; a pattern taken already is a start-up problem. */
export function registering(fn: string, register: () => void): Result<void, StartupError> {
  try {
    register();
    return ok(undefined);
  } catch (e: unknown) {
    return refusal(fn, e instanceof Error ? e.message : String(e));
  }
}
