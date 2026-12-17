import { ClientId, ok, type Result, type StartupError } from "@seroni/core";
import {
  ANNOUNCEMENT_TYPE,
  ENDPOINT_NAME,
  EVENT_NAMES,
  PlatformLifecycleSource,
  eventType,
  jobCodePattern,
  lifecycleErrorText,
  type ClientRegistry,
  type DeliveryDisposition,
  type LifecycleJob,
  type PlatformSource,
} from "@seroni/client-lifecycle";
import type { EventTypeDef, SubscriptionDef } from "./definitions.ts";
import type { PlatformClient } from "./platform.ts";
import { DispatchResults, type DeliveryGate, type DispatchResult, type Receivers } from "./receivers.ts";
import { deliveryProblems, refusal, registering, type ServingPlatform } from "./serve.ts";

/** Code of the subscription the sync sends: the platform's announcements, to the endpoint `client-lifecycle`. */
export const LIFECYCLE_SUBSCRIPTION = "client-lifecycle";

/** The definitions the client lifecycle adds to the application's (contract sections 10, 18a). */
export interface LifecycleDefinitions {
  readonly subscription: SubscriptionDef & { readonly description: string };
  readonly eventTypes: readonly (EventTypeDef & { readonly description: string })[];
}

/** The definitions for `application` with its receivers under `receiversPath`. */
export function lifecycleDefinitions(application: string, receiversPath = "/fc"): LifecycleDefinitions {
  const prefix = receiversPath.trim().replace(/\/+$/, "");
  return {
    subscription: {
      code: LIFECYCLE_SUBSCRIPTION,
      name: "Client lifecycle",
      description:
        "The platform's announcements that this application's answer about a client changed, delivered to the named dispatch endpoint 'client-lifecycle'.",
      target: `${prefix}/dispatch/${ENDPOINT_NAME}`,
      eventTypes: [ANNOUNCEMENT_TYPE],
    },
    eventTypes: EVENT_NAMES.map((what) => ({
      code: eventType(application, what),
      name: `Client ${what.replace(/-/g, " ")}`,
      description: `The client lifecycle of this application: ${what}. The data names the client, its states, the offboarding and the runs by id; never a reason, a name or customer data.`,
    })),
  };
}

const answer = (d: DeliveryDisposition): DispatchResult =>
  d.retryInMs !== undefined && d.retryInMs > 0 ? DispatchResults.defer(d.retryInMs) : DispatchResults.ack();

const record = (data: unknown): Readonly<Record<string, unknown>> | undefined =>
  data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;

/** What `serveClientLifecycle` connects to: the built module, or receivers with a source of the caller's. */
export type LifecyclePlatform =
  | (ServingPlatform & { readonly platform: PlatformClient; hasSubscription(code: string): boolean })
  | { readonly receivers: Receivers; readonly source: PlatformSource };

/**
 * Connects the client lifecycle to the platform (`docs/contracts/tenant-lifecycle.md` sections 4.2,
 * 12, 18a): the registry asks the platform for the clients' state and reports offboardings; the
 * platform's announcement and the module's own timers come to the named endpoint
 * `client-lifecycle`; the sync sends the subscription and the module's event types; and every other
 * delivery passes the registry's gate (a held client's is deferred, a closed client's acknowledged
 * without running), except the module's own.
 */
export function serveClientLifecycle(
  on: LifecyclePlatform,
  registry: ClientRegistry,
): Result<LifecycleDefinitions, StartupError> {
  const { receivers } = on;
  const built = "source" in on ? undefined : on;
  if (registry.isStatic) {
    return refusal(
      "serveClientLifecycle",
      "the client lifecycle names its clients in code (staticClients); it cannot also take them from the platform",
    );
  }
  if (built?.enabled === false) {
    return refusal(
      "flowcatalyst.enabled",
      "must be true for the client lifecycle to take its clients from the platform; without the platform, build it with staticClients",
    );
  }
  const ready = deliveryProblems(built ?? receivers, "the client lifecycle");
  if (!ready.ok) return ready;
  if (built?.hasSubscription(LIFECYCLE_SUBSCRIPTION) === true) {
    return refusal(
      "serveClientLifecycle",
      `a subscription '${LIFECYCLE_SUBSCRIPTION}' is already declared: serveClientLifecycle is called once and declares it`,
    );
  }

  const application = receivers.application;
  const source =
    "source" in on ? on.source : new PlatformLifecycleSource({ application, httpClient: on.platform.httpClient });
  const connected = registry.connectPlatform(source, application, receivers.dispatchTarget(ENDPOINT_NAME));
  if (!connected.ok) return connected;

  const registered = registering("serveClientLifecycle", () => {
    receivers.onDispatchNamed(ENDPOINT_NAME, ANNOUNCEMENT_TYPE, async (ctx, delivery) => {
      const clientId = record(delivery.data)?.["clientId"];
      if (typeof clientId !== "string" || !clientId.startsWith("clt_")) {
        return DispatchResults.reject("the announcement names no client id");
      }
      const out = await registry.announced(ctx, clientId);
      if (!out.ok) throw new Error(lifecycleErrorText(out.error));
      return answer(out.value);
    });
    receivers.onDispatchNamed(ENDPOINT_NAME, jobCodePattern(application), async (ctx, delivery) => {
      if (ClientId.isPlatform(ctx.client)) {
        return DispatchResults.reject("a job of the client lifecycle names no client");
      }
      const data = record(delivery.data);
      if (data === undefined) return DispatchResults.reject("the payload of a lifecycle job must be a JSON object");
      const text = (key: string): string | undefined => (typeof data[key] === "string" ? data[key] : undefined);
      const offboardingId = text("offboardingId");
      const proofId = text("proofId");
      const job: LifecycleJob = {
        kind: text("kind") ?? "",
        ...(offboardingId !== undefined ? { offboardingId } : {}),
        ...(proofId !== undefined ? { proofId } : {}),
      };
      const out = await registry.deliver(ctx, job);
      if (!out.ok) throw new Error(lifecycleErrorText(out.error));
      return answer(out.value);
    });
    receivers.gateClients(clientGate(registry));
  });
  if (!registered.ok) return registered;

  const definitions = lifecycleDefinitions(application, receivers.prefix);
  built?.contribute({ subscriptions: [definitions.subscription], eventTypes: definitions.eventTypes });
  return ok(definitions);
}

/** The registry's gate (contract section 8) in front of the dispatch handlers. */
function clientGate(registry: ClientRegistry): DeliveryGate {
  return {
    exempt: (endpoint, eventType) => registry.isExemptDelivery(endpoint, eventType),
    async admit(ctx) {
      const admitted = await registry.admit(ctx);
      if (!admitted.ok) throw new Error(lifecycleErrorText(admitted.error));
      const a = admitted.value;
      switch (a.kind) {
        case "admit":
          return undefined;
        case "hold":
          return DispatchResults.defer(a.delayMs);
        case "drop":
          return DispatchResults.ack();
        case "refuse":
          return DispatchResults.reject(a.reason);
      }
    },
  };
}
