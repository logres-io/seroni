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

/** The field length limits, shared by the domain and the HTTP operations. */
export const MAX_CUSTOMER_LENGTH = 200;
export const MAX_SKU_LENGTH = 64;
export const MAX_REASON_LENGTH = 500;

const MAX_INT32 = 2 ** 31 - 1;
/** Counted as the other languages count them: code points, not UTF-16 units. */
const lengthOf = (text: string): number => [...text].length;

export type CustomerName = Brand<string, "CustomerName">;
export const CustomerName = {
  parse(raw: unknown): Result<CustomerName, FieldError> {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "") return err(fieldError("CUSTOMER_REQUIRED", "A customer is required."));
    if (lengthOf(text) > MAX_CUSTOMER_LENGTH) {
      return err(fieldError("CUSTOMER_TOO_LONG", `At most ${MAX_CUSTOMER_LENGTH} characters.`));
    }
    return ok(unsafeBrand<CustomerName>(text));
  },
} as const;

export type Sku = Brand<string, "Sku">;
export const Sku = {
  parse(raw: unknown): Result<Sku, FieldError> {
    if (typeof raw !== "string" || raw.trim() === "") return err(fieldError("SKU_REQUIRED", "A sku is required."));
    if (lengthOf(raw) > MAX_SKU_LENGTH) {
      return err(fieldError("SKU_TOO_LONG", `At most ${MAX_SKU_LENGTH} characters.`));
    }
    return ok(unsafeBrand<Sku>(raw));
  },
} as const;

export type Quantity = Brand<number, "Quantity">;
export const Quantity = {
  parse(raw: unknown): Result<Quantity, FieldError> {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_INT32) {
      return err(fieldError("QUANTITY_INVALID", "The quantity must be positive."));
    }
    return ok(unsafeBrand<Quantity>(raw));
  },
} as const;

export type Cents = Brand<number, "Cents">;
export const Cents = {
  parse(raw: unknown): Result<Cents, FieldError> {
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      return err(fieldError("PRICE_INVALID", "The price must not be negative."));
    }
    return ok(unsafeBrand<Cents>(raw));
  },
} as const;

export type CancelReason = Brand<string, "CancelReason">;
export const CancelReason = {
  parse(raw: unknown): Result<CancelReason, FieldError> {
    if (typeof raw !== "string" || raw.trim() === "") {
      return err(fieldError("REASON_REQUIRED", "A reason is required."));
    }
    if (lengthOf(raw) > MAX_REASON_LENGTH) {
      return err(fieldError("REASON_TOO_LONG", `At most ${MAX_REASON_LENGTH} characters.`));
    }
    return ok(unsafeBrand<CancelReason>(raw));
  },
} as const;

/** Reads orders. */
export const ORDERS_READ = permission("orders:order:read");
/** Places and changes orders. */
export const ORDERS_MANAGE = permission("orders:order:manage");

export const ORDER_PLACED_EVENT = eventTypeCode("orders:sales:order:placed");
export const ORDER_LINE_ADDED_EVENT = eventTypeCode("orders:sales:order:line-added");
export const ORDER_CANCELLED_EVENT = eventTypeCode("orders:sales:order:cancelled");

export const ORDER_STATUSES = ["OPEN", "CANCELLED"] as const;

export interface OrderLine {
  readonly id: LineId;
  readonly sku: Sku;
  readonly quantity: Quantity;
  readonly unitPrice: Cents;
}

export interface OpenOrder {
  readonly status: "OPEN";
  readonly id: OrderId;
  readonly customer: CustomerName;
  readonly lines: readonly OrderLine[];
}

export interface CancelledOrder {
  readonly status: "CANCELLED";
  readonly id: OrderId;
  readonly customer: CustomerName;
  readonly lines: readonly OrderLine[];
}

export type Order = OpenOrder | CancelledOrder;

/** Why an order refuses a change. */
export interface DomainRejection {
  readonly code: string;
  readonly message: string;
}

export interface PlaceOrderCmd {
  readonly customer: CustomerName;
}

export interface AddLineCmd {
  readonly orderId: OrderId;
  readonly sku: Sku;
  readonly quantity: Quantity;
  readonly unitPrice: Cents;
}

export interface CancelOrderCmd {
  readonly orderId: OrderId;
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
  readonly lineCount: number;
}

const NOT_OPEN: DomainRejection = { code: "ORDER_NOT_OPEN", message: "The order is cancelled and cannot change." };

export function placeOrder(
  id: OrderId,
  customer: CustomerName,
): { readonly next: OpenOrder; readonly data: OrderPlacedData } {
  return {
    next: { status: "OPEN", id, customer, lines: [] },
    data: { orderId: id, customer },
  };
}

export function addOrderLine(
  order: Order,
  cmd: AddLineCmd,
  lineId: LineId,
): Result<{ readonly next: OpenOrder; readonly data: LineAddedData }, DomainRejection> {
  switch (order.status) {
    case "CANCELLED":
      return err(NOT_OPEN);
    case "OPEN": {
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
    case "CANCELLED":
      return err(NOT_OPEN);
    case "OPEN": {
      const next: CancelledOrder = {
        status: "CANCELLED",
        id: order.id,
        customer: order.customer,
        lines: order.lines,
      };
      return ok({
        next,
        data: {
          orderId: order.id,
          reason,
          lineCount: order.lines.length,
        },
      });
    }
  }
}
