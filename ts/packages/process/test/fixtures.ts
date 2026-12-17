import { readConformanceText } from "@seroni/testing";
import { Decision, defineProcess, type ProcessSpec } from "../src/index.ts";

export function golden(name: string): string {
  return readConformanceText(`process/${name}`);
}

/** Go prints `<`, `>` and `&` in JSON as `\u003c`, `\u003e`, `\u0026`; the same document otherwise. */
export function goJsonEscape(json: string): string {
  return json
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function unwrap<T, E>(r: { ok: true; value: T } | { ok: false; error: E }): T {
  if (!r.ok) throw new Error(`unexpected failure: ${JSON.stringify(r.error)}`);
  return r.value;
}

export interface TripState {
  tripId: string;
  stops: number;
}
export interface TripStarted {
  tripId: string;
  stops: number;
}

/** The spec of `go/process/process_test.go`. */
export function tripSpec(): ProcessSpec<TripState> {
  return unwrap(
    defineProcess<TripState>("haul:trips:standard-execution")
      .name("Standard Trip Execution")
      .scenario("haul:trips:trip-execution")
      .initialState("in_transit")
      .stage("transit", "In Transit")
      .state("in_transit", {
        stage: "transit",
        timeout: { afterMs: 12 * 3600_000, to: "overdue", label: "ETA +12h" },
      })
      .state("overdue", { stage: "transit" })
      .terminal("completed", "COMPLETED")
      .dispatchTarget("notify:send-eta", "notify-app")
      .onEvent<TripStarted>(
        "haul:trips:trip:started",
        {
          whenMissing: "START_IF_MISSING",
          correlate: [{ key: "trip_id", path: "$.tripId" }],
          allowedNextStates: ["in_transit"],
          emitsDispatchCodes: ["notify:send-eta"],
        },
        (_inst, ev) =>
          Decision.goTo<TripState>("in_transit", { tripId: ev.tripId, stops: ev.stops }).dispatch(
            "notify:send-eta",
            { tripId: ev.tripId },
            { messageGroup: ev.tripId },
          ),
      )
      .onEvent<{ tripId: string }>(
        "haul:trips:trip:completed",
        {
          from: ["in_transit", "overdue"],
          whenMissing: "IGNORE_IF_MISSING",
          correlate: [{ key: "trip_id", path: "$.tripId" }],
          allowedNextStates: ["completed"],
        },
        (inst) => Decision.goTo("completed", inst.data),
      )
      .build(),
  );
}

export interface OrderState {
  orderId: string;
  totalCents: number;
}

/** The spec of the Rust test (`seroni-process`), with typed handlers. */
export function acmeSpec(): ProcessSpec<OrderState> {
  return unwrap(
    defineProcess<OrderState>("acme-int:fulfil:acme-qa")
      .name("Acme QA Fulfilment")
      .scenario("fulfil:orders:fulfilment-lifecycle")
      .clientScoped("acme")
      .initialState("awaiting_pick")
      .state("awaiting_pick", {
        stage: "picking",
        timeout: { afterMs: 4 * 3600_000, to: "escalated", label: "pick SLA 4h" },
      })
      .state("qa_hold", { stage: "qa" })
      .state("escalated")
      .terminal("completed", "COMPLETED")
      .dispatchTarget("warehouse:pick-order", "warehouse-app")
      .dispatchTarget("acme-int:request-qa", "acme-qa")
      .onEvent<{ orderId: string; totalCents: number }>(
        "fulfil:orders:order:released",
        {
          from: ["*"],
          whenMissing: "START_IF_MISSING",
          correlate: [{ key: "order_id", path: "$.orderId" }],
          allowedNextStates: ["awaiting_pick"],
          emitsDispatchCodes: ["warehouse:pick-order"],
        },
        (_inst, ev) =>
          Decision.goTo<OrderState>("awaiting_pick", { orderId: ev.orderId, totalCents: ev.totalCents }).dispatch(
            "warehouse:pick-order",
            { orderId: ev.orderId },
            { messageGroup: ev.orderId },
          ),
      )
      .onEvent<{ orderId: string }>(
        "warehouse:picking:order:picked",
        {
          from: ["awaiting_pick", "escalated"],
          whenMissing: "DEFER_IF_MISSING",
          deferMaxWaitMs: 600_000,
          correlate: [{ key: "order_id", path: "$.orderId" }],
          allowedNextStates: ["qa_hold", "completed"],
          emitsDispatchCodes: ["acme-int:request-qa"],
        },
        (inst, ev) => {
          const st = inst.data;
          if (st !== undefined && st.totalCents >= 100_000) {
            const ticket = `QA-${ev.orderId}`;
            return Decision.goTo("qa_hold", st)
              .bindKey("qa_ticket_id", ticket)
              .dispatch("acme-int:request-qa", { ticketId: ticket }, { messageGroup: ev.orderId });
          }
          return Decision.goTo("completed", st);
        },
      )
      .build(),
  );
}

/** The spec of the Java test: a third trigger on `ANY_ACTIVE`, a cancelled state, two stages. */
export function fulfilmentSpec(): ProcessSpec<OrderState> {
  return unwrap(
    defineProcess<OrderState>("acme-int:fulfil:acme-qa-fulfilment")
      .name("Acme QA-Hold Fulfilment")
      .scenario("fulfil:orders:fulfilment-lifecycle")
      .clientScoped("acme")
      .initialState("awaiting_pick")
      .stage("picking", "Picking")
      .stage("qa", "QA Inspection")
      .state("awaiting_pick", {
        stage: "picking",
        timeout: { afterMs: 4 * 3600_000, to: "escalated", label: "pick SLA 4h" },
      })
      .state("qa_hold", { stage: "qa" })
      .state("escalated")
      .terminal("completed", "COMPLETED")
      .terminal("cancelled", "CANCELLED")
      .dispatchTarget("warehouse:pick-order", "warehouse-app")
      .dispatchTarget("acme-int:request-qa", "acme-qa")
      .dispatchTarget("warehouse:cancel-pick", "warehouse-app")
      .onEvent<{ orderId: string; totalCents: number }>(
        "fulfil:orders:order:released",
        {
          whenMissing: "START_IF_MISSING",
          correlate: [{ key: "order_id", path: "$.orderId" }],
          allowedNextStates: ["awaiting_pick"],
          emitsDispatchCodes: ["warehouse:pick-order"],
        },
        (_i, ev) =>
          Decision.goTo<OrderState>("awaiting_pick", { orderId: ev.orderId, totalCents: ev.totalCents }).dispatch(
            "warehouse:pick-order",
            { orderId: ev.orderId },
            { messageGroup: ev.orderId },
          ),
      )
      .onEvent<{ orderId: string }>(
        "warehouse:picking:order:picked",
        {
          from: ["awaiting_pick", "escalated"],
          whenMissing: "DEFER_IF_MISSING",
          deferMaxWaitMs: 600_000,
          correlate: [{ key: "order_id", path: "$.orderId" }],
          allowedNextStates: ["qa_hold", "completed"],
          emitsDispatchCodes: ["acme-int:request-qa"],
        },
        (inst, ev) => {
          const st = inst.data;
          if (st !== undefined && st.totalCents >= 100_000) {
            const ticket = `QA-${ev.orderId}`;
            return Decision.goTo("qa_hold", st)
              .bindKey("qa_ticket_id", ticket)
              .dispatch("acme-int:request-qa", { orderId: ev.orderId, ticketId: ticket }, { messageGroup: ev.orderId });
          }
          return Decision.goTo("completed", st);
        },
      )
      .onEvent<{ orderId: string }>(
        "fulfil:orders:order:cancelled",
        {
          from: ["ANY_ACTIVE"],
          correlate: [{ key: "order_id", path: "$.orderId" }],
          allowedNextStates: ["cancelled"],
          emitsDispatchCodes: ["warehouse:cancel-pick"],
        },
        (inst, ev) =>
          Decision.goTo("cancelled", inst.data).dispatch(
            "warehouse:cancel-pick",
            { orderId: ev.orderId },
            { messageGroup: ev.orderId },
          ),
      )
      .build(),
  );
}

/**
 * The cross-language comparison spec: hyphens, a code point above U+FFFF and U+E000 as state names,
 * `-->` and `->` in labels, dispatch codes that sort differently before and after `:` becomes `∶`,
 * a barrier without a label, a barrier with one, and an `ANY_ACTIVE` trigger.
 */
export const EMOJI = "\u{1F600}";
export const PUA = "\uE000";

export function richBuilder() {
  const noop = (): undefined => undefined;
  return defineProcess("acme:flow:rich")
    .name("Rich flow")
    .description("A rich <flow> & more")
    .scenario("acme:flow:sc")
    .clientScoped("acme", "zeta")
    .initialState("start-here")
    .stage("s1", "Stage One")
    .stage("s2", "Stage Two")
    .state("start-here", { stage: "s1", timeout: { afterMs: 90 * 60_000, to: "wait" } })
    .state("wait", { stage: "s2", timeout: { afterMs: 3661_000, to: "start-here", label: "back --> again" } })
    .state(PUA)
    .state(EMOJI)
    .terminal("done", "COMPLETED")
    .terminal("cancelled", "CANCELLED")
    .barrier("wait", ["picked", "paid"], PUA)
    .barrier("wait", ["x"], "done", "joined --> ok")
    .dispatchTarget("z:b", "conn-z")
    .dispatchTarget("a:c")
    .onEvent(
      "acme:flow:order:placed",
      {
        whenMissing: "START_IF_MISSING",
        correlate: [{ key: "order_id", path: "$.orderId" }],
        allowedNextStates: ["start-here"],
        emitsDispatchCodes: ["z:b", "a:c", "a-d:x"],
      },
      noop,
    )
    .onEvent(
      "acme:flow:order:paid",
      {
        from: ["start-here", "wait"],
        whenMissing: "DEFER_IF_MISSING",
        deferMaxWaitMs: 600_000,
        correlate: [
          { key: "order_id", path: "$.orderId" },
          { key: "pay_id", path: "$.payId" },
        ],
        allowedNextStates: ["wait", PUA, EMOJI],
      },
      noop,
    )
    .onEvent(
      "acme:flow:order:cancel",
      {
        from: ["ANY_ACTIVE"],
        correlate: [{ key: "order_id", path: "$.orderId" }],
        allowedNextStates: ["cancelled"],
      },
      noop,
    )
    .onEvent(
      "acme:flow:a->b:c",
      {
        from: ["wait"],
        correlate: [{ key: "order_id", path: "$.orderId" }],
        allowedNextStates: ["done"],
        emitsDispatchCodes: ["a:b", "a\u2000b", "a\u3000b"],
      },
      noop,
    );
}
