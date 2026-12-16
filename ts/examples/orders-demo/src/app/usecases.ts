import { err, ok, useCaseName, type Ids } from "@seroni/core";
import {
  auditCommand,
  auditNone,
  businessRuleError,
  command,
  failOnConflict,
  freshFor,
  mapLoaded,
  notFoundError,
  requirePermission,
  retryOnConflict,
  save,
  type DomainEvent,
  type Events,
  type UseCase,
  type UseCaseError,
} from "@seroni/usecase";
import {
  ORDERS_WRITE,
  ORDER_CANCELLED_EVENT,
  ORDER_LINE_ADDED_EVENT,
  ORDER_PLACED_EVENT,
  addOrderLine,
  cancelOrder,
  placeOrder,
  type AddLineCmd,
  type CancelOrderCmd,
  type DomainRejection,
  type PlaceOrderCmd,
} from "../domain/orders.ts";
import { orderRepository } from "./repository.ts";

function fromRejection(r: DomainRejection): UseCaseError {
  return r.kind === "not-found"
    ? notFoundError(r.code, r.message)
    : businessRuleError(r.code, r.message);
}

export interface OrderUseCaseDeps {
  readonly ids: Ids;
  readonly events: Events;
}

export function placeOrderUseCase(deps: OrderUseCaseDeps): UseCase<PlaceOrderCmd, DomainEvent> {
  return {
    name: useCaseName("place-order"),
    conflict: failOnConflict(),
    authorize: (ctx) => requirePermission(ctx, ORDERS_WRITE),
    auditData: auditCommand<PlaceOrderCmd>({ customer: "include" }),
    async execute(ctx, authorized) {
      const cmd = command(authorized);
      const id = deps.ids.next("ord");
      const { next, data } = placeOrder(id, cmd.customer);
      const event = deps.events.of(ctx, ORDER_PLACED_EVENT, id, {
        orderId: data.orderId,
        customer: data.customer,
      });
      return ok(save(freshFor(ctx, next), orderRepository, event));
    },
  };
}

export function addLineUseCase(deps: OrderUseCaseDeps): UseCase<AddLineCmd, DomainEvent> {
  return {
    name: useCaseName("add-line"),
    conflict: retryOnConflict(3, 25),
    authorize: (ctx) => requirePermission(ctx, ORDERS_WRITE),
    auditData: auditNone(),
    async execute(ctx, authorized, db) {
      const cmd = command(authorized);
      const found = await orderRepository.find!(db, ctx.client, cmd.order);
      if (!found.ok) return found;
      if (found.value === undefined) {
        return err(notFoundError("ORDER_NOT_FOUND", "No such order."));
      }
      const decided = addOrderLine(found.value.value, cmd, deps.ids.next("lin"));
      if (!decided.ok) return err(fromRejection(decided.error));
      const d = decided.value.data;
      const event = deps.events.of(ctx, ORDER_LINE_ADDED_EVENT, cmd.order, {
        orderId: d.orderId,
        lineId: d.lineId,
        sku: d.sku,
        quantity: d.quantity,
        unitPriceCents: d.unitPriceCents,
        lineCount: d.lineCount,
      });
      return ok(save(mapLoaded(found.value, () => decided.value.next), orderRepository, event));
    },
  };
}

export function cancelOrderUseCase(deps: OrderUseCaseDeps): UseCase<CancelOrderCmd, DomainEvent> {
  return {
    name: useCaseName("cancel-order"),
    conflict: failOnConflict(),
    authorize: (ctx) => requirePermission(ctx, ORDERS_WRITE),
    auditData: auditCommand<CancelOrderCmd>({ order: "omit", reason: "include" }),
    async execute(ctx, authorized, db) {
      const cmd = command(authorized);
      const found = await orderRepository.find!(db, ctx.client, cmd.order);
      if (!found.ok) return found;
      if (found.value === undefined) {
        return err(notFoundError("ORDER_NOT_FOUND", "No such order."));
      }
      const decided = cancelOrder(found.value.value, cmd.reason);
      if (!decided.ok) return err(fromRejection(decided.error));
      const d = decided.value.data;
      const event = deps.events.of(ctx, ORDER_CANCELLED_EVENT, cmd.order, {
        orderId: d.orderId,
        reason: d.reason,
      });
      return ok(save(mapLoaded(found.value, () => decided.value.next), orderRepository, event));
    },
  };
}
