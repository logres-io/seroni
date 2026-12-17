import { err, ok, useCaseName, type Ids } from "@seroni/core";
import {
  auditCommand,
  businessRuleError,
  command,
  freshFor,
  mapLoaded,
  notFoundError,
  requirePermission,
  save,
  type DomainEvent,
  type Events,
  type UseCase,
  type UseCaseError,
} from "@seroni/usecase";
import {
  ORDERS_MANAGE,
  ORDER_CANCELLED_EVENT,
  ORDER_LINE_ADDED_EVENT,
  ORDER_PLACED_EVENT,
  addOrderLine,
  cancelOrder,
  placeOrder,
  type AddLineCmd,
  type CancelOrderCmd,
  type PlaceOrderCmd,
} from "../domain/orders.ts";
import { orderRepository } from "./repository.ts";

export const orderNotFound = (): UseCaseError => notFoundError("ORDER_NOT_FOUND", "There is no such order.");

export interface OrderUseCaseDeps {
  readonly ids: Ids;
  readonly events: Events;
}

export function placeOrderUseCase(deps: OrderUseCaseDeps): UseCase<PlaceOrderCmd, DomainEvent> {
  return {
    name: useCaseName("place-order"),
    authorize: (ctx) => requirePermission(ctx, ORDERS_MANAGE),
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
    authorize: (ctx) => requirePermission(ctx, ORDERS_MANAGE),
    auditData: auditCommand<AddLineCmd>({ orderId: "include", sku: "include", quantity: "include", unitPrice: "omit" }),
    async execute(ctx, authorized, db) {
      const cmd = command(authorized);
      const found = await orderRepository.find!(db, ctx.client, cmd.orderId);
      if (!found.ok) return found;
      if (found.value === undefined) {
        return err(orderNotFound());
      }
      const decided = addOrderLine(found.value.value, cmd, deps.ids.next("lin"));
      if (!decided.ok) return err(businessRuleError(decided.error.code, decided.error.message));
      const d = decided.value.data;
      const event = deps.events.of(ctx, ORDER_LINE_ADDED_EVENT, cmd.orderId, {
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
    authorize: (ctx) => requirePermission(ctx, ORDERS_MANAGE),
    auditData: auditCommand<CancelOrderCmd>({ orderId: "include", reason: "include" }),
    async execute(ctx, authorized, db) {
      const cmd = command(authorized);
      const found = await orderRepository.find!(db, ctx.client, cmd.orderId);
      if (!found.ok) return found;
      if (found.value === undefined) {
        return err(orderNotFound());
      }
      const decided = cancelOrder(found.value.value, cmd.reason);
      if (!decided.ok) return err(businessRuleError(decided.error.code, decided.error.message));
      const d = decided.value.data;
      const event = deps.events.of(ctx, ORDER_CANCELLED_EVENT, cmd.orderId, {
        orderId: d.orderId,
        reason: d.reason,
        lineCount: d.lineCount,
      });
      return ok(save(mapLoaded(found.value, () => decided.value.next), orderRepository, event));
    },
  };
}
