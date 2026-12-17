import { err, ok, type Result } from "@seroni/core";

/** Event type emitted when the provider accepts a delivery. */
export const MAIL_SENT_EVENT = "platform:mail:delivery:sent";

/** Event type emitted when the provider reports a delivery delivered. */
export const MAIL_DELIVERED_EVENT = "platform:mail:delivery:delivered";

/** Event type emitted when a delivery bounces. */
export const MAIL_BOUNCED_EVENT = "platform:mail:delivery:bounced";

/** Event type emitted when a recipient marks a mail as spam. */
export const MAIL_COMPLAINED_EVENT = "platform:mail:delivery:complained";

/** Event type emitted when the platform drops a delivery before sending. */
export const MAIL_DROPPED_EVENT = "platform:mail:delivery:dropped";

/** Event type emitted when a message type is paused (by an operator or surge rule). */
export const MAIL_TYPE_PAUSED_EVENT = "platform:mail:type:paused";

/** Event type emitted when a paused message type is resumed. */
export const MAIL_TYPE_RESUMED_EVENT = "platform:mail:type:resumed";

/** Dispatch pattern matching all platform mail outcome events. */
export const MAIL_OUTCOME_PATTERN = "platform:mail:*";

/** Default named dispatch endpoint for receiving mail outcome events. */
export const MAIL_OUTCOMES_ENDPOINT = "mail-outcomes";

/** All seven mail outcome event types, in contract order. */
export const MAIL_OUTCOME_EVENTS = [
  MAIL_SENT_EVENT,
  MAIL_DELIVERED_EVENT,
  MAIL_BOUNCED_EVENT,
  MAIL_COMPLAINED_EVENT,
  MAIL_DROPPED_EVENT,
  MAIL_TYPE_PAUSED_EVENT,
  MAIL_TYPE_RESUMED_EVENT,
] as const;

/** Known reasons why the platform dropped a delivery (mail contract section 7). */
export const MailDropReason = {
  REPEAT: "REPEAT",
  SUPPRESSED: "SUPPRESSED",
  RECIPIENT_LIMITED: "RECIPIENT_LIMITED",
  LIMITED: "LIMITED",
  SANDBOXED: "SANDBOXED",
  EXPIRED: "EXPIRED",
} as const;

export type MailDropReason = (typeof MailDropReason)[keyof typeof MailDropReason];

const KNOWN_DROP_REASONS = new Set<string>(Object.values(MailDropReason));

/**
 * Parses a known drop reason string, returning `undefined` for reasons added by newer platform versions.
 */
export function parseMailDropReason(reason: string): MailDropReason | undefined {
  return KNOWN_DROP_REASONS.has(reason) ? (reason as MailDropReason) : undefined;
}

/**
 * Common fields carried by every delivery outcome event (mail contract section 9).
 *
 * `recipient` carries the recipient address in clear (ruling 9) so applications can act on
 * bounces directly. It is personal data and must never be logged.
 */
export interface MailDeliveryOutcome {
  /** The message id (TSID written to `outbox_messages.id`). */
  readonly messageId: string;
  /** The message type code. */
  readonly mailType: string;
  /** Optional application reference. */
  readonly reference?: string;
  /** Optional client code (`undefined` for platform-scoped mail). */
  readonly clientCode?: string;
  /** Recipient e-mail address in clear (personal data: never log it). */
  readonly recipient: string;
}

/** One decoded platform mail outcome event (mail contract section 9). */
export type MailOutcome =
  | { readonly kind: "sent"; readonly delivery: MailDeliveryOutcome }
  | { readonly kind: "delivered"; readonly delivery: MailDeliveryOutcome }
  | {
      readonly kind: "bounced";
      readonly delivery: MailDeliveryOutcome;
      readonly permanent: boolean;
    }
  | { readonly kind: "complained"; readonly delivery: MailDeliveryOutcome }
  | {
      readonly kind: "dropped";
      readonly delivery: MailDeliveryOutcome;
      /** Raw reason text as emitted by the platform (use `parseMailDropReason` / `knownDropReason`). */
      readonly reason: string;
    }
  | {
      readonly kind: "type-paused";
      readonly mailType: string;
      readonly clientCode?: string;
    }
  | {
      readonly kind: "type-resumed";
      readonly mailType: string;
      readonly clientCode?: string;
    };

/**
 * Error decoding a mail outcome event payload.
 * Names the event type and field only, never payload contents or recipient addresses.
 */
export interface MailOutcomeParseError {
  readonly kind: "mail-outcome-parse-error";
  readonly eventType: string;
  readonly message: string;
}

function parseError(eventType: string, message: string): MailOutcomeParseError {
  return {
    kind: "mail-outcome-parse-error",
    eventType,
    message,
  };
}

export function formatMailOutcomeParseError(error: MailOutcomeParseError): string {
  return `mail outcome '${error.eventType}': ${error.message}`;
}

/** Returns the platform event type code for `outcome`. */
export function mailOutcomeEventType(outcome: MailOutcome): string {
  switch (outcome.kind) {
    case "sent":
      return MAIL_SENT_EVENT;
    case "delivered":
      return MAIL_DELIVERED_EVENT;
    case "bounced":
      return MAIL_BOUNCED_EVENT;
    case "complained":
      return MAIL_COMPLAINED_EVENT;
    case "dropped":
      return MAIL_DROPPED_EVENT;
    case "type-paused":
      return MAIL_TYPE_PAUSED_EVENT;
    case "type-resumed":
      return MAIL_TYPE_RESUMED_EVENT;
  }
}

/** Returns the delivery details for delivery outcomes, or `undefined` for type pause/resume outcomes. */
export function mailOutcomeDelivery(outcome: MailOutcome): MailDeliveryOutcome | undefined {
  switch (outcome.kind) {
    case "sent":
    case "delivered":
    case "bounced":
    case "complained":
    case "dropped":
      return outcome.delivery;
    case "type-paused":
    case "type-resumed":
      return undefined;
  }
}

/** For a `dropped` outcome, returns the parsed `MailDropReason` if recognized by this version. */
export function knownDropReason(outcome: MailOutcome): MailDropReason | undefined {
  if (outcome.kind !== "dropped") return undefined;
  return parseMailDropReason(outcome.reason);
}

function asObject(
  eventType: string,
  data: unknown,
): Result<Record<string, unknown>, MailOutcomeParseError> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return err(parseError(eventType, "data must be a JSON object"));
  }
  return ok(data as Record<string, unknown>);
}

function requiredStr(
  eventType: string,
  obj: Record<string, unknown>,
  field: string,
): Result<string, MailOutcomeParseError> {
  const v = obj[field];
  if (typeof v !== "string") {
    return err(parseError(eventType, `missing or non-string '${field}'`));
  }
  return ok(v);
}

function optionalStr(
  eventType: string,
  obj: Record<string, unknown>,
  field: string,
): Result<string | undefined, MailOutcomeParseError> {
  const v = obj[field];
  if (v === undefined || v === null) {
    return ok(undefined);
  }
  if (typeof v !== "string") {
    return err(parseError(eventType, `'${field}' must be a string`));
  }
  return ok(v.length > 0 ? v : undefined);
}

function optionalBool(
  eventType: string,
  obj: Record<string, unknown>,
  field: string,
): Result<boolean, MailOutcomeParseError> {
  const v = obj[field];
  if (v === undefined || v === null) {
    return ok(false);
  }
  if (typeof v !== "boolean") {
    return err(parseError(eventType, `'${field}' must be a boolean`));
  }
  return ok(v);
}

function parseDelivery(
  eventType: string,
  obj: Record<string, unknown>,
): Result<MailDeliveryOutcome, MailOutcomeParseError> {
  const messageId = requiredStr(eventType, obj, "messageId");
  if (!messageId.ok) return messageId;
  const mailType = requiredStr(eventType, obj, "type");
  if (!mailType.ok) return mailType;
  const reference = optionalStr(eventType, obj, "reference");
  if (!reference.ok) return reference;
  const clientCode = optionalStr(eventType, obj, "clientCode");
  if (!clientCode.ok) return clientCode;
  const recipient = requiredStr(eventType, obj, "recipient");
  if (!recipient.ok) return recipient;
  return ok({
    messageId: messageId.value,
    mailType: mailType.value,
    ...(reference.value !== undefined ? { reference: reference.value } : {}),
    ...(clientCode.value !== undefined ? { clientCode: clientCode.value } : {}),
    recipient: recipient.value,
  });
}

/**
 * Parses a mail outcome event's JSON data payload.
 *
 * Returns `ok(undefined)` when `eventType` is not one of the seven known outcome event types,
 * so newer platform events are acknowledged without filling the dead-letter queue.
 */
export function parseMailOutcome(
  eventType: string,
  data: unknown,
): Result<MailOutcome | undefined, MailOutcomeParseError> {
  switch (eventType) {
    case MAIL_SENT_EVENT: {
      const obj = asObject(eventType, data);
      if (!obj.ok) return obj;
      const d = parseDelivery(eventType, obj.value);
      if (!d.ok) return d;
      return ok({ kind: "sent", delivery: d.value });
    }
    case MAIL_DELIVERED_EVENT: {
      const obj = asObject(eventType, data);
      if (!obj.ok) return obj;
      const d = parseDelivery(eventType, obj.value);
      if (!d.ok) return d;
      return ok({ kind: "delivered", delivery: d.value });
    }
    case MAIL_BOUNCED_EVENT: {
      const obj = asObject(eventType, data);
      if (!obj.ok) return obj;
      const d = parseDelivery(eventType, obj.value);
      if (!d.ok) return d;
      const permanent = optionalBool(eventType, obj.value, "permanent");
      if (!permanent.ok) return permanent;
      return ok({ kind: "bounced", delivery: d.value, permanent: permanent.value });
    }
    case MAIL_COMPLAINED_EVENT: {
      const obj = asObject(eventType, data);
      if (!obj.ok) return obj;
      const d = parseDelivery(eventType, obj.value);
      if (!d.ok) return d;
      return ok({ kind: "complained", delivery: d.value });
    }
    case MAIL_DROPPED_EVENT: {
      const obj = asObject(eventType, data);
      if (!obj.ok) return obj;
      const d = parseDelivery(eventType, obj.value);
      if (!d.ok) return d;
      const reason = requiredStr(eventType, obj.value, "reason");
      if (!reason.ok) return reason;
      return ok({ kind: "dropped", delivery: d.value, reason: reason.value });
    }
    case MAIL_TYPE_PAUSED_EVENT: {
      const obj = asObject(eventType, data);
      if (!obj.ok) return obj;
      const mailType = requiredStr(eventType, obj.value, "type");
      if (!mailType.ok) return mailType;
      const clientCode = optionalStr(eventType, obj.value, "clientCode");
      if (!clientCode.ok) return clientCode;
      return ok({
        kind: "type-paused",
        mailType: mailType.value,
        ...(clientCode.value !== undefined ? { clientCode: clientCode.value } : {}),
      });
    }
    case MAIL_TYPE_RESUMED_EVENT: {
      const obj = asObject(eventType, data);
      if (!obj.ok) return obj;
      const mailType = requiredStr(eventType, obj.value, "type");
      if (!mailType.ok) return mailType;
      const clientCode = optionalStr(eventType, obj.value, "clientCode");
      if (!clientCode.ok) return clientCode;
      return ok({
        kind: "type-resumed",
        mailType: mailType.value,
        ...(clientCode.value !== undefined ? { clientCode: clientCode.value } : {}),
      });
    }
    default:
      return ok(undefined);
  }
}

function buildDeliveryDataJson(d: MailDeliveryOutcome): Record<string, unknown> {
  const out: Record<string, unknown> = {
    messageId: d.messageId,
    type: d.mailType,
  };
  if (d.reference !== undefined) out["reference"] = d.reference;
  if (d.clientCode !== undefined) out["clientCode"] = d.clientCode;
  out["recipient"] = d.recipient;
  return out;
}

/** Encodes a `MailOutcome` as the JSON `data` object carried inside a platform delivery envelope. */
export function mailOutcomeToDataJson(outcome: MailOutcome): Record<string, unknown> {
  switch (outcome.kind) {
    case "sent":
    case "delivered":
    case "complained":
      return buildDeliveryDataJson(outcome.delivery);
    case "bounced":
      return { ...buildDeliveryDataJson(outcome.delivery), permanent: outcome.permanent };
    case "dropped":
      return { ...buildDeliveryDataJson(outcome.delivery), reason: outcome.reason };
    case "type-paused":
    case "type-resumed": {
      const out: Record<string, unknown> = { type: outcome.mailType };
      if (outcome.clientCode !== undefined) out["clientCode"] = outcome.clientCode;
      return out;
    }
  }
}

/** Subscription definition for receiving platform mail outcome events on a named dispatch endpoint. */
export interface MailOutcomesSubscription {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly target: string;
  readonly eventTypes: readonly string[];
}

/**
 * Computes the subscription code for a mail-outcomes named dispatch endpoint:
 * `"mail-outcomes"` for the default endpoint `"mail-outcomes"`, otherwise
 * `"mail-outcomes-{endpoint}"` with `.` replaced by `-` (mail contract section 15).
 */
export function mailOutcomesSubscriptionCode(endpoint: string): string {
  if (endpoint === MAIL_OUTCOMES_ENDPOINT) {
    return MAIL_OUTCOMES_ENDPOINT;
  }
  return `${MAIL_OUTCOMES_ENDPOINT}-${endpoint.replace(/\./g, "-")}`;
}

/**
 * Builds the `MailOutcomesSubscription` definition for `endpoint` under `receiversPath`
 * (typically `"/fc"`).
 */
export function mailOutcomesSubscription(
  receiversPath: string,
  endpoint: string = MAIL_OUTCOMES_ENDPOINT,
): MailOutcomesSubscription {
  const prefix = receiversPath.trim().replace(/\/+$/, "");
  return {
    code: mailOutcomesSubscriptionCode(endpoint),
    name: `Mail outcomes (${endpoint})`,
    description: `The platform's mail outcome events for this application's mails, delivered to its named dispatch endpoint '${endpoint}'.`,
    target: `${prefix}/dispatch/${endpoint}`,
    eventTypes: [...MAIL_OUTCOME_EVENTS],
  };
}
