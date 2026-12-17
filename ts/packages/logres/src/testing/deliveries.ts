import { instantToMillis, type Instant } from "@seroni/core";
import { computeSignatureHex } from "../signature.ts";

/** How a delivery is signed, and where it goes. */
export interface DeliverySigning {
  /** The receivers' signing secret (`flowcatalyst.receivers.signing-secret`). */
  readonly secret: string;
  /** The time of the signature: read it from the application's clock, so it is inside the receivers' tolerance. */
  readonly at: Instant;
  /** The receivers' bearer token, when they have a bearer gate. */
  readonly bearer?: string;
  /** Where the receivers are: their path (`/fc`, the default) or a full URL ending in it. */
  readonly receivers?: string;
}

/** One key and value of a job's context data. */
export interface JobContextEntry {
  readonly key: string;
  readonly value: string;
}

/** A dispatch job as the platform delivers it. Members left out are not sent. */
export interface DeliveredJob {
  /** The dispatch job id. */
  readonly id: string;
  /** The job's code, or the event type of a subscription's delivery. */
  readonly code: string;
  /** The identifier (code) of the job's client; without one the handler runs for the platform client. */
  readonly client?: string;
  /** The client's platform id; `clt_{client}` when left out. */
  readonly clientId?: string;
  readonly source?: string;
  readonly subject?: string;
  readonly correlationId?: string;
  readonly messageGroup?: string;
  /** 1 when left out. */
  readonly attempt?: number;
  /** The payload as text: embedded in the envelope as JSON when it is JSON, else as a string. */
  readonly data?: string;
  readonly contentType?: string;
  /** Sends `data` as the whole body, without the envelope. */
  readonly dataOnly?: boolean;
  readonly contextData?: readonly JobContextEntry[];
}

/** A scheduled-job firing as the platform posts it. */
export interface DeliveredFiring {
  readonly jobCode: string;
  readonly instanceId: string;
  /** The job definition's id; `sj_{instanceId}` when left out. */
  readonly jobId?: string;
  /** RFC 3339; the signing time when left out. */
  readonly scheduledFor?: string;
  readonly firedAt?: string;
  readonly trigger?: "CRON" | "MANUAL";
  /** `corr-{instanceId}` when left out. */
  readonly correlationId?: string;
  /** The platform waits for the completion report. */
  readonly tracksCompletion?: boolean;
  readonly concurrent?: boolean;
  readonly timeoutSeconds?: number;
  /** The job's payload as JSON text. */
  readonly payload?: string;
}

/**
 * A signed request, not yet sent: `testClient.send(delivery)` in process, or
 * `fetch(delivery.url, delivery)` to a listening application.
 */
export interface SignedDelivery {
  readonly method: "POST";
  readonly url: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const ENDPOINT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** An object whose members are sorted, as the platform writes them; `raw` members are JSON text already. */
function sortedJson(members: Readonly<Record<string, unknown>>, raw: Readonly<Record<string, string>> = {}): string {
  const parts = [...Object.keys(members).filter((k) => members[k] !== undefined), ...Object.keys(raw)]
    .sort()
    .map((k) => `${JSON.stringify(k)}:${raw[k] ?? JSON.stringify(members[k])}`);
  return `{${parts.join(",")}}`;
}

/** The platform writes its times with milliseconds, always. */
const timeText = (at: Instant): string => new Date(instantToMillis(at)).toISOString();

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function signed(
  what: string,
  signing: DeliverySigning,
  route: string,
  body: string,
  extra: Readonly<Record<string, string>> = {},
): SignedDelivery {
  if (signing.secret === "") throw new Error(`${what}: a delivery needs the signing secret`);
  const receivers = (signing.receivers ?? "/fc").replace(/\/+$/, "");
  const url = new URL(`${receivers}${route}`, "http://localhost");
  const timestamp = timeText(signing.at);
  const signature = computeSignatureHex(signing.secret, timestamp, body);
  return {
    method: "POST",
    url: url.href,
    path: url.pathname,
    headers: {
      "Content-Type": "application/json",
      // The platform sends both families, and so does every delivery here.
      "X-Logres-Signature": signature,
      "X-Logres-Timestamp": timestamp,
      "X-FlowCatalyst-Signature": signature,
      "X-FlowCatalyst-Timestamp": timestamp,
      ...(signing.bearer !== undefined ? { Authorization: `Bearer ${signing.bearer}` } : {}),
      ...extra,
    },
    body,
  };
}

/** The body the platform posts for `job` at `at`: its envelope, or the raw data of a data-only job. */
function jobBody(job: DeliveredJob, at: Instant): string {
  if (job.dataOnly === true) return job.data === undefined || job.data === "" ? "{}" : job.data;
  const data = job.data === undefined || job.data === "" ? undefined : job.data;
  const embedded = data !== undefined && isJson(data);
  return sortedJson(
    {
      id: job.id,
      type: job.code,
      attemptNumber: job.attempt ?? 1,
      time: timeText(at),
      source: job.source,
      subject: job.subject,
      correlationId: job.correlationId,
      messageGroup: job.messageGroup,
      dataContentType: job.contentType,
      ...(job.client !== undefined ? { clientId: clientIdOf(job, job.client), clientCode: job.client } : {}),
      contextData: job.contextData !== undefined && job.contextData.length > 0 ? job.contextData : undefined,
      data: embedded ? undefined : data,
    },
    // Embedded as it was written: a re-written number could lose digits.
    embedded ? { data } : {},
  );
}

const clientIdOf = (job: DeliveredJob, client: string): string => job.clientId ?? `clt_${client}`;

/**
 * The signed request of a dispatch job to the default dispatch endpoint, or to the named one given.
 * An event reaches an application as the job of its subscription: see `jobFromEvent`.
 */
export function deliver(signing: DeliverySigning, job: DeliveredJob, endpoint?: string): SignedDelivery {
  if (endpoint !== undefined && !ENDPOINT_RE.test(endpoint)) {
    throw new Error(`deliver: dispatch endpoint '${endpoint}' is malformed: use [a-z0-9][a-z0-9._-]{0,63}`);
  }
  if (job.id === "" || job.code === "") throw new Error("deliver: a job needs an id and a code");
  const client = job.client === undefined ? undefined : `${clientIdOf(job, job.client)}:${job.client}`;
  return signed("deliver", signing, endpoint === undefined ? "/dispatch" : `/dispatch/${endpoint}`, jobBody(job, signing.at), {
    "X-Dispatch-Job-Id": job.id,
    "X-Event-Type": job.code,
    ...(client !== undefined ? { "X-Logres-Client": client, "X-FlowCatalyst-Client": client } : {}),
  });
}

/** The signed request of a scheduled-job firing. */
export function fire(signing: DeliverySigning, firing: DeliveredFiring): SignedDelivery {
  if (firing.jobCode === "" || firing.instanceId === "") {
    throw new Error("fire: a firing needs a jobCode and an instanceId");
  }
  const { payload } = firing;
  if (payload !== undefined && !isJson(payload)) throw new Error("fire: the payload is not JSON");
  const now = timeText(signing.at);
  const body = sortedJson(
    {
      jobId: firing.jobId ?? `sj_${firing.instanceId}`,
      jobCode: firing.jobCode,
      instanceId: firing.instanceId,
      scheduledFor: firing.scheduledFor ?? now,
      firedAt: firing.firedAt ?? now,
      triggerKind: firing.trigger ?? "CRON",
      correlationId: firing.correlationId ?? `corr-${firing.instanceId}`,
      tracksCompletion: firing.tracksCompletion ?? false,
      concurrent: firing.concurrent ?? false,
      timeoutSeconds: firing.timeoutSeconds,
    },
    payload === undefined ? {} : { payload },
  );
  return signed("fire", signing, "/scheduled-jobs", body);
}

function item(what: string, payload: string): (key: string) => string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    parsed = undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${what}: the outbox payload is not a JSON object`);
  }
  const members = parsed as Readonly<Record<string, unknown>>;
  return (key) => {
    const v = members[key];
    return typeof v === "string" && v !== "" ? v : undefined;
  };
}

/** The entries of a list member (`contextData`, `metadata`) of an outbox payload that `item` accepted. */
function entries(payload: string, key: string): readonly JobContextEntry[] {
  const list = (JSON.parse(payload) as Readonly<Record<string, unknown>>)[key];
  return Array.isArray(list) ? (list as JobContextEntry[]).map((e) => ({ key: e.key, value: e.value })) : [];
}

const opt = <K extends string>(key: K, value: string | undefined): { readonly [P in K]?: string } =>
  (value === undefined ? {} : { [key]: value }) as { readonly [P in K]?: string };

/**
 * The job the platform delivers to a subscription for an event the application wrote to its outbox
 * (the row's payload). The job id is the platform's: pick one.
 */
export function jobFromEvent(jobId: string, payload: string): DeliveredJob {
  const get = item("jobFromEvent", payload);
  const code = get("type");
  if (code === undefined) throw new Error("jobFromEvent: the event has no type");
  const client = get("clientCode");
  return {
    id: jobId,
    code,
    // An event of the platform client's context names no client.
    ...opt("client", client === "_platform" ? undefined : client),
    ...opt("source", get("source")),
    ...opt("subject", get("subject")),
    ...opt("correlationId", get("correlationId")),
    ...opt("messageGroup", get("messageGroup")),
    ...opt("data", get("data")),
    contentType: "application/json",
    contextData: entries(payload, "contextData"),
  };
}

/**
 * The job the platform delivers for a dispatch job the application wrote to its outbox (the row's
 * payload). An item that names its client only by id gets that `clientId` and no `client`: add the
 * code the platform would resolve.
 */
export function jobFromOutbox(payload: string): DeliveredJob {
  const get = item("jobFromOutbox", payload);
  const id = get("id");
  const code = get("code");
  if (id === undefined || code === undefined) throw new Error("jobFromOutbox: the item has no id or no code");
  return {
    id,
    code,
    ...opt("client", get("clientCode")),
    ...opt("clientId", get("clientId")),
    ...opt("source", get("source")),
    ...opt("subject", get("subject")),
    ...opt("correlationId", get("correlationId")),
    ...opt("messageGroup", get("messageGroup")),
    ...opt("data", get("payload")),
    ...opt("contentType", get("payloadContentType")),
    dataOnly: (JSON.parse(payload) as Readonly<Record<string, unknown>>)["dataOnly"] === true,
    contextData: entries(payload, "metadata"),
  };
}

/**
 * The job the platform delivers for a mail outcome: `mailOutcomeEventType(outcome)` and
 * `mailOutcomeToDataJson(outcome)` of `@seroni/mail` give the event type and the data. Deliver it to
 * the endpoint `onMailOutcomes` registered.
 */
export function mailOutcomeJob(jobId: string, client: string | undefined, eventType: string, data: unknown): DeliveredJob {
  return {
    id: jobId,
    code: eventType,
    ...opt("client", client),
    source: "platform:mail",
    data: JSON.stringify(data),
    contentType: "application/json",
  };
}

/** The platform's announcement that its answer about a client changed, for the endpoint `client-lifecycle`. */
export function announcementJob(jobId: string, clientId: string): DeliveredJob {
  return {
    id: jobId,
    code: "platform:lifecycle:client:changed",
    source: "platform:lifecycle",
    subject: `platform.client.${clientId}`,
    messageGroup: `platform:client-lifecycle:${clientId}`,
    data: JSON.stringify({ clientId }),
    contentType: "application/json",
  };
}
