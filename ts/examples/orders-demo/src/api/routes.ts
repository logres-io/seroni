import { err, ok, serviceError, type ClientId, type Logger, type Result, type ServiceError } from "@seroni/core";
import type { Db } from "@seroni/db";
import { group } from "@seroni/http";
import {
  Arr,
  Dflt,
  Enum,
  Int,
  Int32,
  Opt,
  Rec,
  Str,
  Text,
  bind,
  genericName,
  operation,
  reply,
  type BoundOperation,
  type OperationData,
} from "@seroni/openapi";
import type { Static } from "@seroni/schema";
import { committed, retryOnConflict, validationUseCaseError, type DomainEvent, type UseCase, type UseCaseRunner } from "@seroni/usecase";
import { listOrders, orderRepository, type OrderSummaryRow } from "../app/repository.ts";
import { orderNotFound } from "../app/usecases.ts";
import {
  CancelReason,
  Cents,
  CustomerName,
  MAX_CUSTOMER_LENGTH,
  MAX_REASON_LENGTH,
  MAX_SKU_LENGTH,
  ORDERS_MANAGE,
  ORDERS_READ,
  ORDER_STATUSES,
  OrderId,
  Quantity,
  Sku,
  type AddLineCmd,
  type CancelOrderCmd,
  type PlaceOrderCmd,
} from "../domain/orders.ts";

// The orders API as typed operations, declared once: they check the requests, serve the routes and
// give the document in conformance/openapi/orders-demo.json, the same one as in every language.

const OrderStatus = Enum(ORDER_STATUSES);

const OrderLineView = Rec("OrderLineView", {
  lineId: Str(),
  sku: Str(),
  quantity: Int32(),
  unitPriceCents: Int(),
  totalCents: Int(),
});

const OrderView = Rec("OrderView", {
  id: Str(),
  customer: Str(),
  status: OrderStatus,
  version: Int(),
  lines: Arr(OrderLineView),
  totalCents: Int(),
});

const OrderSummaryView = Rec("OrderSummaryView", {
  id: Str(),
  customer: Str(),
  status: OrderStatus,
  version: Int(),
  lineCount: Int32(),
  totalCents: Int(),
  firstSku: Opt(Str()),
});

const OrderPage = Rec(genericName("Page", OrderSummaryView), {
  items: Arr(OrderSummaryView),
  /** The `after` of the next page; absent on the last one. */
  nextCursor: Opt(Str()),
});

const PlaceOrderBody = Rec("PlaceOrderBody", {
  customer: Text({ notBlank: true, maxLength: MAX_CUSTOMER_LENGTH }),
});

const AddLineBody = Rec("AddLineBody", {
  sku: Text({ notBlank: true, maxLength: MAX_SKU_LENGTH, pattern: "[A-Z0-9][A-Z0-9-]*" }),
  quantity: Int32({ minimum: 1, maximum: 10_000 }),
  unitPriceCents: Int({ minimum: 0, maximum: 100_000_000 }),
});

const CancelOrderBody = Rec("CancelOrderBody", {
  reason: Text({ notBlank: true, maxLength: MAX_REASON_LENGTH }),
});

/** `/api/orders`: the read permission is for the reads; every write names its own. */
const orders = group({
  prefix: "/api/orders",
  module: "orders",
  tags: ["orders"],
  auth: { context: true, permission: ORDERS_READ },
});

/** `/api/orders/{orderId}`: the parameter and the 404 are declared once. */
const order = orders.group({
  prefix: "/{orderId}",
  params: { orderId: Str() },
  errors: [{ status: 404, code: "ORDER_NOT_FOUND", message: "there is no such order" }],
});

const manage = { context: true, permission: ORDERS_MANAGE } as const;
const staleOrder = {
  status: 409,
  code: "STALE_AGGREGATE",
  message: "the order was changed by someone else; reload it and try again",
} as const;

const listOrdersOperation = operation({
  id: "listOrders",
  method: "GET",
  at: orders.at(),
  summary: "List the client's orders",
  query: { status: Opt(OrderStatus), limit: Dflt(Int32(), 50), after: Opt(Str()) },
  response: OrderPage,
});

const getOrderOperation = operation({
  id: "getOrder",
  method: "GET",
  at: order.at(),
  summary: "Read an order",
  response: OrderView,
});

const placeOrderOperation = operation({
  id: "placeOrder",
  method: "POST",
  at: orders.at(),
  summary: "Place an order",
  body: PlaceOrderBody,
  response: OrderView,
  status: 201,
  auth: manage,
});

const addOrderLineOperation = operation({
  id: "addOrderLine",
  method: "POST",
  at: order.at("/lines"),
  summary: "Add a line to an open order",
  body: AddLineBody,
  response: OrderView,
  auth: manage,
  errors: [{ status: 409, code: "ORDER_NOT_OPEN", message: "the order is cancelled and cannot change" }, staleOrder],
});

const cancelOrderOperation = operation({
  id: "cancelOrder",
  method: "POST",
  at: order.at("/cancel"),
  summary: "Cancel an open order",
  body: CancelOrderBody,
  response: OrderView,
  auth: manage,
  errors: [{ status: 409, code: "ORDER_NOT_OPEN", message: "the order is already cancelled" }, staleOrder],
});

export const orderOperations: readonly OperationData[] = [
  listOrdersOperation,
  getOrderOperation,
  placeOrderOperation,
  addOrderLineOperation,
  cancelOrderOperation,
];

export interface OrderRouteDeps {
  readonly db: Db;
  readonly runner: UseCaseRunner;
  readonly placeOrder: UseCase<PlaceOrderCmd, DomainEvent>;
  readonly addLine: UseCase<AddLineCmd, DomainEvent>;
  readonly cancelOrder: UseCase<CancelOrderCmd, DomainEvent>;
  readonly logger: Logger;
}

const MAX_PAGE = 200;

function summaryView(row: OrderSummaryRow): Static<typeof OrderSummaryView> {
  const { id, customer, status, version, lineCount, totalCents, firstSku } = row;
  return { id, customer, status, version, lineCount, totalCents, ...(firstSku !== undefined ? { firstSku } : {}) };
}

/** A value the body's rules let through and the domain refuses: 400 with the domain's code. */
const refused = (e: { readonly code: string; readonly message: string }): ServiceError =>
  validationUseCaseError(e.code, e.message);

export function bindOrderOperations(deps: OrderRouteDeps): readonly BoundOperation[] {
  const { db, runner, logger } = deps;
  const options = { module: "orders", logger };

  /** The caller learns nothing of a database failure; the log does. */
  const failed = (error: { readonly kind: string; readonly message: string }): ServiceError => {
    logger.error("orders: a query failed", { kind: error.kind, error: error.message });
    return serviceError(500, "INTERNAL", "internal error");
  };

  /** An order of the caller's client as the wire type; there is none for a malformed id. */
  const view = async (client: ClientId, raw: string): Promise<Result<Static<typeof OrderView>, ServiceError>> => {
    const id = OrderId.parse(raw);
    if (!id.ok) return err(orderNotFound());
    const found = await orderRepository.find!(db, client, id.value);
    if (!found.ok) return err(failed(found.error));
    if (found.value === undefined) return err(orderNotFound());
    const { value, version } = found.value;
    const lines = value.lines.map((line) => ({
      lineId: line.id,
      sku: line.sku,
      quantity: line.quantity,
      unitPriceCents: line.unitPrice,
      totalCents: line.quantity * line.unitPrice,
    }));
    const totalCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
    return ok({ id: value.id, customer: value.customer, status: value.status, version, lines, totalCents });
  };

  return [
    bind(
      listOrdersOperation,
      async ({ ctx, query }) => {
        const { status, after } = query;
        const limit = Math.min(Math.max(query.limit, 1), MAX_PAGE);
        const rows = await listOrders(db, ctx.client, {
          ...(status !== undefined ? { status } : {}),
          ...(after !== undefined ? { after } : {}),
          limit: limit + 1, // one more than the page, to know whether there is another
        });
        if (!rows.ok) return err(failed(rows.error));
        const page = rows.value.slice(0, limit);
        const last = page.at(-1);
        return ok({
          items: page.map(summaryView),
          ...(rows.value.length > limit && last !== undefined ? { nextCursor: last.id } : {}),
        });
      },
      options,
    ),

    bind(getOrderOperation, ({ ctx, params }) => view(ctx.client, params.orderId), options),

    bind(
      placeOrderOperation,
      async ({ ctx, body }) => {
        const customer = CustomerName.parse(body.customer);
        if (!customer.ok) return err(refused(customer.error));
        const run = await runner.run(deps.placeOrder, ctx, { customer: customer.value });
        if (!run.ok) return run;
        const placed = await view(ctx.client, committed(run.value).meta.subjectId);
        return placed.ok ? ok(reply(placed.value, { Location: `/api/orders/${placed.value.id}` })) : placed;
      },
      options,
    ),

    bind(
      addOrderLineOperation,
      async ({ ctx, params, body }) => {
        const orderId = OrderId.parse(params.orderId);
        if (!orderId.ok) return err(orderNotFound());
        const sku = Sku.parse(body.sku);
        if (!sku.ok) return err(refused(sku.error));
        const quantity = Quantity.parse(body.quantity);
        if (!quantity.ok) return err(refused(quantity.error));
        const unitPrice = Cents.parse(body.unitPriceCents);
        if (!unitPrice.ok) return err(refused(unitPrice.error));
        const cmd = { orderId: orderId.value, sku: sku.value, quantity: quantity.value, unitPrice: unitPrice.value };
        // two lines added at once are both wanted, so a conflict is tried again
        const run = await runner.run(deps.addLine, ctx, cmd, { conflict: retryOnConflict(3, 25) });
        return run.ok ? view(ctx.client, orderId.value) : run;
      },
      options,
    ),

    bind(
      cancelOrderOperation,
      async ({ ctx, params, body }) => {
        const orderId = OrderId.parse(params.orderId);
        if (!orderId.ok) return err(orderNotFound());
        const reason = CancelReason.parse(body.reason);
        if (!reason.ok) return err(refused(reason.error));
        const run = await runner.run(deps.cancelOrder, ctx, { orderId: orderId.value, reason: reason.value });
        return run.ok ? view(ctx.client, orderId.value) : run;
      },
      options,
    ),
  ];
}
