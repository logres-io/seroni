import { EXPORT_KIND_NAME, TRANSITION_KIND_NAME } from "./runs.ts";

/**
 * Named dispatch endpoint dedicated to client lifecycle announcements and timers:
 * `POST {flowcatalyst.receivers.path}/dispatch/client-lifecycle`.
 */
export const ENDPOINT_NAME = "client-lifecycle";

/** Platform announcement event type (`platform:lifecycle:client:changed`). */
export const ANNOUNCEMENT_TYPE = "platform:lifecycle:client:changed";

/** Returns the dispatch-code pattern handled by the `client-lifecycle` endpoint: `{application}:client-lifecycle:*`. */
export function jobCodePattern(application: string): string {
  return `${application}:client-lifecycle:*`;
}

/** Returns the long-run kinds belonging to this module whose deliveries bypass the client gate. */
export function runKinds(): readonly [string, string] {
  return [TRANSITION_KIND_NAME, EXPORT_KIND_NAME];
}
