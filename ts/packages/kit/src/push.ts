import { h, id, path, refuse, type Attrs, type Html } from "@seroni/views";
import { orDefault } from "./kit.ts";

/** The name of the DOM event a push listener dispatches unless its props name another. */
export const DEFAULT_PUSH_EVENT = "fc-push";

/** The expression a push listener's event runs: a request for the fragment, its path read from `data-refresh-url`. */
export const PUSH_REFRESH = "@get(el.dataset.refreshUrl)";

/** The most topics one push listener may name: the most a push ticket grants. */
export const MAX_PUSH_TOPICS = 100;

const GATEWAY = /^(https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:[1-9][0-9]{0,4})?)(\/[A-Za-z0-9_-]+)*$/;
// A platform on the developer's own machine; no [::1] (a page policy cannot name an IPv6 address).
const LOOPBACK_GATEWAY = /^(http:\/\/(localhost|127\.0\.0\.1)(:[1-9][0-9]{0,4})?)(\/[A-Za-z0-9_-]+)*$/;
const TOPIC = /^[a-z][a-z0-9-]*(:[0-9A-Za-z_.-]+)+$/;
const EVENT = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;

function gatewayOrigin(pattern: RegExp, gateway: string): string | undefined {
  const m = pattern.exec(gateway);
  if (m === null) return undefined;
  const origin = m[1]!;
  const i = origin.lastIndexOf(":");
  if (i > "https".length && Number(origin.slice(i + 1)) > 65535) return undefined;
  return origin;
}

/** push-listener.md Checks: the origin of an https push gateway URL (for connect-src), `undefined` for anything else. */
export function pushGatewayOrigin(gateway: string): string | undefined {
  return gatewayOrigin(GATEWAY, gateway);
}

/** push-listener.md Checks: the origin of a plain-http gateway on localhost or 127.0.0.1, `undefined` for anything else. */
export function loopbackPushGatewayOrigin(gateway: string): string | undefined {
  return gatewayOrigin(LOOPBACK_GATEWAY, gateway);
}

/** A gateway URL checked before it is written into a page (https, or loopback http only with `allowLoopback`); refused otherwise. */
export function pushGateway(gateway: string, allowLoopback = false): string {
  if (pushGatewayOrigin(gateway) !== undefined) return gateway;
  const loopback = loopbackPushGatewayOrigin(gateway) !== undefined;
  if (loopback && allowLoopback) return gateway;
  if (loopback) refuse(`kit: invalid push gateway ${JSON.stringify(gateway)}: plain http on a loopback host is taken only with allowLoopback (local and test)`);
  if (allowLoopback) refuse(`kit: invalid push gateway ${JSON.stringify(gateway)} (want https://host[:port] and path segments, or with allowLoopback http://localhost[:port] or http://127.0.0.1[:port] and path segments)`);
  return refuse(`kit: invalid push gateway ${JSON.stringify(gateway)} (want https://host[:port] and path segments, for example https://platform.example.com/api)`);
}

/** Whether `topic` is a push topic: an application code and one or more segments, at most 255 characters, never a pattern. */
export function validPushTopic(topic: string): boolean {
  return topic.length <= 255 && TOPIC.test(topic);
}

/** The name of the DOM event a push listener dispatches (the key of a data-on attribute), refused unless it is a hyphenated lower-case name. */
export function pushEvent(name: string): string {
  if (name.length > 64 || !EVENT.test(name) || name.startsWith("datastar-")) {
    refuse(`kit: invalid push event name ${JSON.stringify(name)} (want [a-z][a-z0-9]*(-[a-z0-9]+)+, at most 64 characters, not datastar-...)`);
  }
  return name;
}

/** push-listener.md's props. */
export interface PushListenerProps {
  /** The element's id (required). */
  readonly id: string;
  /** The push gateway's base URL, `{platform}/api` (required). */
  readonly gateway: string;
  /** 1 to {@link MAX_PUSH_TOPICS} topics, each once. */
  readonly topics: readonly string[];
  /** The local path of the service's ticket route (required). */
  readonly ticketUrl: string;
  /** The DOM event; empty is {@link DEFAULT_PUSH_EVENT}. */
  readonly event?: string;
  /** The local path a Datastar `@get` fetches when the event arrives; empty leaves the element without one. */
  readonly refresh?: string;
  /** Also accepts a plain-http gateway on localhost or 127.0.0.1 (local and test wiring only). */
  readonly allowLoopback?: boolean;
}

function topicsValue(topics: readonly string[]): string {
  if (topics.length === 0 || topics.length > MAX_PUSH_TOPICS) refuse(`kit: a push listener names 1 to ${MAX_PUSH_TOPICS} topics, not ${topics.length}`);
  topics.forEach((t, i) => {
    if (!validPushTopic(t)) refuse(`kit: invalid push topic ${JSON.stringify(t)} (want {application}:{segment}(:{segment})*, push contract section 1)`);
    if (topics.slice(0, i).includes(t)) refuse(`kit: push topic ${JSON.stringify(t)} is named twice`);
  });
  return topics.join(" ");
}

/** push-listener.md: the `<fc-push>` element, which listens at the push gateway and dispatches one DOM event; renders nothing visible. */
export function PushListener(p: PushListenerProps): Html {
  const event = pushEvent(orDefault(p.event, DEFAULT_PUSH_EVENT));
  const refresh: Attrs = p.refresh ? { "data-refresh-url": path(p.refresh), [`data-on:${event}`]: PUSH_REFRESH } : {};
  return h("fc-push", {
    id: id(p.id),
    hidden: true,
    "data-gateway": pushGateway(p.gateway, p.allowLoopback === true),
    "data-topics": topicsValue(p.topics),
    "data-ticket-url": path(p.ticketUrl),
    "data-event": event,
    ...refresh,
  });
}

/** The listener of a component live through the push gateway (long-run.md): `undefined` when none of gateway/topic/ticketUrl/refresh is given; partial or combined with `live` is refused. */
export function gatewayListener(
  componentId: string,
  live: string,
  gateway: string,
  topic: string,
  ticketUrl: string,
  refresh: string,
  allowLoopback: boolean,
): PushListenerProps | undefined {
  const given = [gateway, topic, ticketUrl, refresh].filter((v) => v !== "").length;
  if (given === 0) return undefined;
  if (given !== 4) refuse("kit: gateway, topic, ticketUrl and refresh are given together or not at all (long-run.md, Two ways to stay live)");
  if (live !== "") refuse("kit: a component is live through its stream (live) or through the push gateway, not both (long-run.md, Two ways to stay live)");
  const l: PushListenerProps = {
    id: `${id(componentId)}-push`,
    gateway: pushGateway(gateway, allowLoopback),
    topics: [topic],
    ticketUrl: path(ticketUrl),
    refresh: path(refresh),
    allowLoopback,
  };
  topicsValue(l.topics); // checked in every state, though the listener is rendered only while live
  return l;
}
