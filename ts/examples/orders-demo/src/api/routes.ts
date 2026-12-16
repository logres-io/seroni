import { all, err, ok, serviceError, type Result, type Violations } from "@seroni/core";
import type { Db } from "@seroni/db";
import { json, route, validationError, type Route } from "@seroni/http";
import { Arr, Int, Obj, Str, type Static } from "@seroni/schema";
import { committed, notFoundError, retryOnConflict, type DomainEvent, type UseCase, type UseCaseRunner } from "@seroni/usecase";
import {
  CancelReason,
  Cents,
  CustomerName,
  ORDERS_READ,
  OrderId,
  Quantity,
  Sku,
  orderTotalCents,
  type AddLineCmd,
  type CancelOrderCmd,
  type Order,
  type PlaceOrderCmd,
} from "../domain/orders.ts";
import { listOrdersForClient, orderRepository } from "../app/repository.ts";

// --- Wire DTO schemas (closed objects) ---

export const PlaceOrderBody = Obj({
  customer: Str(),
});
export type PlaceOrderBody = Static<typeof PlaceOrderBody>;

export const OrderPlacedView = Obj({
  orderId: Str(),
  customer: Str(),
});

export const AddLineBody = Obj({
  sku: Str(),
  quantity: Int(),
  unitPriceCents: Int(),
});
export type AddLineBody = Static<typeof AddLineBody>;

export const LineAddedView = Obj({
  orderId: Str(),
  lineId: Str(),
  lineCount: Int(),
});

export const CancelOrderBody = Obj({
  reason: Str(),
});
export type CancelOrderBody = Static<typeof CancelOrderBody>;

export const OrderLineView = Obj({
  lineId: Str(),
  sku: Str(),
  quantity: Int(),
  unitPriceCents: Int(),
});

export const OrderView = Obj({
  orderId: Str(),
  version: Int(),
  customer: Str(),
  status: Str(),
  totalCents: Int(),
  lines: Arr(OrderLineView),
});

// --- Edge parsers: wire DTO -> validated domain command ---

export function toPlaceOrder(body: PlaceOrderBody): Result<PlaceOrderCmd, Violations> {
  return all({
    customer: CustomerName.parse(body.customer),
  });
}

export function toAddLine(body: AddLineBody, rawOrderId: string): Result<AddLineCmd, Violations> {
  return all({
    order: OrderId.parse(rawOrderId),
    sku: Sku.parse(body.sku),
    quantity: Quantity.parse(body.quantity),
    unitPrice: Cents.parse(body.unitPriceCents),
  });
}

export function toCancelOrder(
  body: CancelOrderBody,
  rawOrderId: string,
): Result<CancelOrderCmd, Violations> {
  return all({
    order: OrderId.parse(rawOrderId),
    reason: CancelReason.parse(body.reason),
  });
}

function toOrderView(order: Order, version: number): Static<typeof OrderView> {
  return {
    orderId: order.id,
    version,
    customer: order.customer,
    status: order.status,
    totalCents: orderTotalCents(order),
    lines: order.lines.map((l) => ({
      lineId: l.id,
      sku: l.sku,
      quantity: l.quantity,
      unitPriceCents: l.unitPrice,
    })),
  };
}

export interface OrderRouteDeps {
  readonly db: Db;
  readonly runner: UseCaseRunner;
  readonly placeOrder: UseCase<PlaceOrderCmd, DomainEvent>;
  readonly addLine: UseCase<AddLineCmd, DomainEvent>;
  readonly cancelOrder: UseCase<CancelOrderCmd, DomainEvent>;
}

export function orderRoutes(deps: OrderRouteDeps): readonly Route[] {
  return [
    route({
      method: "POST",
      path: "/orders",
      module: "orders",
      body: PlaceOrderBody,
      response: { 201: OrderPlacedView },
      auth: { context: true },
      async handler(_req, c) {
        const cmd = toPlaceOrder(c.body);
        if (!cmd.ok) return err(validationError(cmd.error));
        const res = await deps.runner.run(deps.placeOrder, c.ctx, cmd.value);
        if (!res.ok) return res;
        const ev = committed(res.value);
        return ok(
          json(201, {
            orderId: ev.data["orderId"],
            customer: ev.data["customer"],
          }),
        );
      },
    }),

    route({
      method: "POST",
      path: "/orders/:id/lines",
      module: "orders",
      params: Obj({ id: Str() }),
      body: AddLineBody,
      response: { 200: LineAddedView },
      auth: { context: true },
      async handler(_req, c) {
        const cmd = toAddLine(c.body, c.params.id);
        if (!cmd.ok) return err(validationError(cmd.error));
        const res = await deps.runner.run(deps.addLine, c.ctx, cmd.value, {
          conflict: retryOnConflict(3, 25),
        });
        if (!res.ok) return res;
        const ev = committed(res.value);
        return ok(
          json(200, {
            orderId: ev.data["orderId"],
            lineId: ev.data["lineId"],
            lineCount: ev.data["lineCount"],
          }),
        );
      },
    }),

    route({
      method: "POST",
      path: "/orders/:id/cancel",
      module: "orders",
      params: Obj({ id: Str() }),
      body: CancelOrderBody,
      auth: { context: true },
      async handler(_req, c) {
        const cmd = toCancelOrder(c.body, c.params.id);
        if (!cmd.ok) return err(validationError(cmd.error));
        const res = await deps.runner.run(deps.cancelOrder, c.ctx, cmd.value);
        if (!res.ok) return res;
        const ev = committed(res.value);
        return ok(
          json(200, {
            orderId: ev.data["orderId"],
            reason: ev.data["reason"],
            status: "cancelled",
          }),
        );
      },
    }),

    route({
      method: "GET",
      path: "/orders/:id",
      module: "orders",
      params: Obj({ id: Str() }),
      response: { 200: OrderView },
      auth: { context: true, permission: ORDERS_READ },
      async handler(_req, c) {
        const parsedId = OrderId.parse(c.params.id);
        if (!parsedId.ok) {
          return err(validationError({ id: `${parsedId.error.code}: ${parsedId.error.message}` }));
        }
        const found = await orderRepository.find!(deps.db, c.ctx.client, parsedId.value);
        if (!found.ok) {
          return err(serviceError(500, "INTERNAL", "internal error"));
        }
        if (found.value === undefined) {
          return err(notFoundError("ORDER_NOT_FOUND", "No such order."));
        }
        return ok(json(200, toOrderView(found.value.value, found.value.version)));
      },
    }),

    route({
      method: "GET",
      path: "/orders",
      module: "orders",
      auth: { context: true, permission: ORDERS_READ },
      async handler(_req, c) {
        const listed = await listOrdersForClient(deps.db, c.ctx.client);
        if (!listed.ok) {
          return err(serviceError(500, "INTERNAL", "internal error"));
        }
        return ok(json(200, { orders: listed.value }));
      },
    }),
  ];
}
