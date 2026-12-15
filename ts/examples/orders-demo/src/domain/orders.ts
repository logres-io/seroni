import {
  err,
  eventTypeCode,
  fieldError,
  idParser,
  ok,
  permission,
  unsafeBrand,
  type Brand,
  type FieldError,
  type Id,
  type Result,
} from "@seroni/core";

export type OrderId = Id<"ord">;
export type LineId = Id<"lin">;

export const OrderId = { parse: idParser("ord") } as const;
export const LineId = { parse: idParser("lin") } as const;

export type CustomerName = Brand<string, "CustomerName">;
export const CustomerName = {
  parse(raw: unknown): Result<CustomerName, FieldError> {
    if (typeof raw !== "string") {
      return err(fieldError("CUSTOMER_REQUIRED", "A customer is required."));
    }
    const s = raw.trim();
    if (s.length === 0) {
      return err(fieldError("CUSTOMER_REQUIRED", "A customer is required."));
    }
    if (s.length > 200) {
      return err(fieldError("CUSTOMER_TOO_LONG", "Customer name must be at most 200 characters."));
    }
    return ok(unsafeBrand<CustomerName>(s));
  },
} as const;

export type Sku = Brand<string, "Sku">;
export const Sku = {
  parse(raw: unknown): Result<Sku, FieldError> {
    if (typeof raw !== "string") {
      return err(fieldError("SKU_REQUIRED", "A SKU is required."));
    }
    const s = raw.trim();
    if (s.length === 0 || s.length > 20) {
      return err(fieldError("SKU_INVALID", "SKU must be 1 to 20 characters."));
    }
    return ok(unsafeBrand<Sku>(s));
  },
} as const;

export type Quantity = Brand<number, "Quantity">;
export const Quantity = {
  parse(raw: unknown): Result<Quantity, FieldError> {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 1_000_000) {
      return err(fieldError("QUANTITY_INVALID", "Quantity must be an integer between 1 and 1000000."));
    }
    return ok(unsafeBrand<Quantity>(raw));
  },
} as const;

export type Cents = Brand<number, "Cents">;
export const Cents = {
  parse(raw: unknown): Result<Cents, FieldError> {
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      return err(fieldError("UNIT_PRICE_INVALID", "Unit price must be a non-negative integer."));
    }
    return ok(unsafeBrand<Cents>(raw));
  },
} as const;

export type CancelReason = Brand<string, "CancelReason">;
export const CancelReason = {
  parse(raw: unknown): Result<CancelReason, FieldError> {
    if (typeof raw !== "string") {
      return err(fieldError("REASON_REQUIRED", "A cancellation reason is required."));
    }
    const s = raw.trim();
    if (s.length === 0) {
      return err(fieldError("REASON_REQUIRED", "A cancellation reason is required."));
    }
    return ok(unsafeBrand<CancelReason>(s));
  },
} as const;

export const ORDERS_READ = permission("orders:orders:read");
export const ORDERS_WRITE = permission("orders:orders:write");

export const ORDER_PLACED_EVENT = eventTypeCode("orders:sales:order:placed");
export const ORDER_LINE_ADDED_EVENT = eventTypeCode("orders:sales:order:line-added");
export const ORDER_CANCELLED_EVENT = eventTypeCode("orders:sales:order:cancelled");

export interface OrderLine {
  readonly id: LineId;
  readonly sku: Sku;
  readonly quantity: Quantity;
  readonly unitPrice: Cents;
}

export interface OpenOrder {
  readonly status: "open";
  readonly id: OrderId;
  readonly customer: CustomerName;
  readonly lines: readonly OrderLine[];
}

export interface CancelledOrder {
  readonly status: "cancelled";
  readonly id: OrderId;
  readonly customer: CustomerName;
  readonly lines: readonly OrderLine[];
}

export type Order = OpenOrder | CancelledOrder;

export interface DomainRejection {
  readonly kind: "business-rule" | "not-found";
  readonly code: string;
  readonly message: string;
}

export interface PlaceOrderCmd {
  readonly customer: CustomerName;
}

export interface AddLineCmd {
  readonly order: OrderId;
  readonly sku: Sku;
  readonly quantity: Quantity;
  readonly unitPrice: Cents;
}

export interface CancelOrderCmd {
  readonly order: OrderId;
  readonly reason: CancelReason;
}

export interface OrderPlacedData {
  readonly orderId: OrderId;
  readonly customer: CustomerName;
}

export interface LineAddedData {
  readonly orderId: OrderId;
  readonly lineId: LineId;
  readonly sku: Sku;
  readonly quantity: Quantity;
  readonly unitPriceCents: Cents;
  readonly lineCount: number;
}

export interface OrderCancelledData {
  readonly orderId: OrderId;
  readonly reason: CancelReason;
}

export function placeOrder(
  id: OrderId,
  customer: CustomerName,
): { readonly next: OpenOrder; readonly data: OrderPlacedData } {
  return {
    next: { status: "open", id, customer, lines: [] },
    data: { orderId: id, customer },
  };
}

export function addOrderLine(
  order: Order,
  cmd: AddLineCmd,
  lineId: LineId,
): Result<{ readonly next: OpenOrder; readonly data: LineAddedData }, DomainRejection> {
  switch (order.status) {
    case "cancelled":
      return err({
        kind: "business-rule",
        code: "ORDER_NOT_OPEN",
        message: "The order is not open.",
      });
    case "open": {
      const line: OrderLine = {
        id: lineId,
        sku: cmd.sku,
        quantity: cmd.quantity,
        unitPrice: cmd.unitPrice,
      };
      const next: OpenOrder = {
        ...order,
        lines: [...order.lines, line],
      };
      return ok({
        next,
        data: {
          orderId: order.id,
          lineId,
          sku: cmd.sku,
          quantity: cmd.quantity,
          unitPriceCents: cmd.unitPrice,
          lineCount: next.lines.length,
        },
      });
    }
  }
}

export function cancelOrder(
  order: Order,
  reason: CancelReason,
): Result<{ readonly next: CancelledOrder; readonly data: OrderCancelledData }, DomainRejection> {
  switch (order.status) {
    case "cancelled":
      return err({
        kind: "business-rule",
        code: "ORDER_ALREADY_CANCELLED",
        message: "The order is already cancelled.",
      });
    case "open": {
      const next: CancelledOrder = {
        status: "cancelled",
        id: order.id,
        customer: order.customer,
        lines: order.lines,
      };
      return ok({
        next,
        data: {
          orderId: order.id,
          reason,
        },
      });
    }
  }
}

export function orderTotalCents(order: Order): number {
  let total = 0;
  for (const line of order.lines) {
    total += line.quantity * line.unitPrice;
  }
  return total;
}
