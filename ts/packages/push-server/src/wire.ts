/** The bytes of a push stream (push contract 6.2 and section 7; `conformance/push/wire.json`). */

import type { Entry } from "./log.ts";

const encoder = new TextEncoder();

/** The reconnect delay the stream advertises. */
export const STREAM_RETRY_MS = 3000;
/** Idle time before a heartbeat comment. */
export const STREAM_HEARTBEAT_MS = 25_000;

export const RESET_RETENTION = "retention";
export const RESET_UNKNOWN_ID = "unknown-id";
export type ResetReason = typeof RESET_RETENTION | typeof RESET_UNKNOWN_ID;

export function retryField(ms: number): string {
  return `retry: ${ms}\n\n`;
}

export const HEARTBEAT = ": ping\n\n";

/** The push event as text; `data` is the push's stored JSON text. */
export function pushEventText(e: Pick<Entry, "id" | "type" | "topic" | "data">): string {
  return `id: ${e.id}\nevent: ${e.type}\ndata: {"topic":${JSON.stringify(e.topic)},"data":${e.data}}\n\n`;
}

export function pushEventBytes(e: Pick<Entry, "id" | "type" | "topic" | "data">): Uint8Array {
  return encoder.encode(pushEventText(e));
}

export function subscribedEvent(granted: readonly string[], latest: bigint): string {
  return `event: subscribed\ndata: {"granted":${JSON.stringify(granted)},"latest":${latest}}\n\n`;
}

export function resetEvent(reason: ResetReason, latest: bigint): string {
  return `id: ${latest}\nevent: reset\ndata: {"reason":${JSON.stringify(reason)},"latest":${latest}}\n\n`;
}

export function authExpiredEvent(): string {
  return "event: auth-expired\ndata: {}\n\n";
}

export function textBytes(text: string): Uint8Array {
  return encoder.encode(text);
}
