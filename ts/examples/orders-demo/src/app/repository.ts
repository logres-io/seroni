import { ClientId, err, ok, type Result } from "@seroni/core";
import {
  createKysely,
  defineQueries,
  execKysely,
  sqlQuery,
  type Db,
  type DbError,
  type SqlRow,
  type Tx,
} from "@seroni/db";
import { loaded, type Loaded, type Repository, type VersionCheck } from "@seroni/usecase";
import {
  Cents,
  CustomerName,
  LineId,
  OrderId,
  Quantity,
  Sku,
  type Order,
  type OrderLine,
} from "../domain/orders.ts";

/**
 * Compile-time Kysely schema for dynamic queries and variable-length batch inserts
 * against the `orders` and `order_lines` tables.
 */
export interface OrdersDatabase {
  orders: {
    id: string;
    client_id: string;
    version: string | number;
    customer: string;
    status: string;
  };
  order_lines: {
    order_id: string;
    position: number;
    line_id: string;
    sku: string;
    quantity: number;
    unit_price_cents: string | number;
  };
}

interface OrderHeadRow {
  readonly id: OrderId;
  readonly client: ClientId;
  readonly version: number;
  readonly customer: CustomerName;
  readonly status: "open" | "cancelled";
}

export interface OrderSummaryRow {
  readonly id: string;
  readonly version: number;
  readonly customer: string;
  readonly status: string;
}

function parseHeadRow(row: SqlRow): Result<OrderHeadRow, DbError> {
  const id = OrderId.parse(String(row["id"] ?? ""));
  if (!id.ok) return err({ kind: "other", message: `corrupt orders.id: ${id.error.message}` });
  const client = ClientId.parse(String(row["client_id"] ?? ""));
  if (!client.ok) return err({ kind: "other", message: `corrupt orders.client_id: ${client.error.message}` });
  const customer = CustomerName.parse(String(row["customer"] ?? ""));
  if (!customer.ok) return err({ kind: "other", message: `corrupt orders.customer: ${customer.error.message}` });
  const version = Number(row["version"]);
  if (!Number.isInteger(version) || version < 1) {
    return err({ kind: "other", message: `corrupt orders.version: ${String(row["version"])}` });
  }
  const status = row["status"];
  if (status !== "open" && status !== "cancelled") {
    return err({ kind: "other", message: `corrupt orders.status: ${String(status)}` });
  }
  return ok({
    id: id.value,
    client: client.value,
    version,
    customer: customer.value,
    status,
  });
}

function parseLineRow(row: SqlRow): Result<OrderLine, DbError> {
  const id = LineId.parse(String(row["line_id"] ?? ""));
  if (!id.ok) return err({ kind: "other", message: `corrupt order_lines.line_id: ${id.error.message}` });
  const sku = Sku.parse(String(row["sku"] ?? ""));
  if (!sku.ok) return err({ kind: "other", message: `corrupt order_lines.sku: ${sku.error.message}` });
  const qty = Quantity.parse(Number(row["quantity"]));
  if (!qty.ok) return err({ kind: "other", message: `corrupt order_lines.quantity: ${qty.error.message}` });
  const cents = Cents.parse(Number(row["unit_price_cents"]));
  if (!cents.ok) return err({ kind: "other", message: `corrupt order_lines.unit_price_cents: ${cents.error.message}` });
  return ok({
    id: id.value,
    sku: sku.value,
    quantity: qty.value,
    unitPrice: cents.value,
  });
}

function toLoadedOrder(head: OrderHeadRow, lines: readonly OrderLine[]): Loaded<Order> {
  if (head.status === "open") {
    return loaded(head.client, head.version, {
      status: "open",
      id: head.id,
      customer: head.customer,
      lines,
    });
  }
  return loaded(head.client, head.version, {
    status: "cancelled",
    id: head.id,
    customer: head.customer,
    lines,
  });
}

/**
 * Static typed SQL queries for `orders` and `order_lines`, verified against the live
 * PostgreSQL 18 schema via `checkQueries(db, orderQueries)` in tests.
 */
export const orderQueries = defineQueries({
  findOrderHead: sqlQuery.optional<{ readonly id: OrderId; readonly clientId: ClientId }, OrderHeadRow>(
    `
      SELECT id, client_id, version, customer, status
      FROM orders
      WHERE id = :id AND client_id = :clientId
    `,
    parseHeadRow,
  ),
  findOrderLines: sqlQuery.many<{ readonly orderId: OrderId }, OrderLine>(
    `
      SELECT order_id, position, line_id, sku, quantity, unit_price_cents
      FROM order_lines
      WHERE order_id = :orderId
      ORDER BY position ASC
    `,
    parseLineRow,
  ),
  insertOrder: sqlQuery.exec<{
    readonly id: OrderId;
    readonly clientId: ClientId;
    readonly version: number;
    readonly customer: CustomerName;
    readonly status: Order["status"];
  }>(`
    INSERT INTO orders (id, client_id, version, customer, status)
    VALUES (:id, :clientId, :version, :customer, :status)
  `),
  updateOrderVersioned: sqlQuery.execRows<{
    readonly id: OrderId;
    readonly clientId: ClientId;
    readonly expectedVersion: number;
    readonly nextVersion: number;
    readonly customer: CustomerName;
    readonly status: Order["status"];
  }>(`
    UPDATE orders
    SET version = :nextVersion, customer = :customer, status = :status
    WHERE id = :id AND client_id = :clientId AND version = :expectedVersion
  `),
  deleteOrderLines: sqlQuery.exec<{ readonly orderId: OrderId }>(`
    DELETE FROM order_lines
    WHERE order_id = :orderId
  `),
  deleteOrderVersioned: sqlQuery.execRows<{
    readonly id: OrderId;
    readonly clientId: ClientId;
    readonly expectedVersion: number;
  }>(`
    DELETE FROM orders
    WHERE id = :id AND client_id = :clientId AND version = :expectedVersion
  `),
  listOrdersForClient: sqlQuery.many<{ readonly clientId: ClientId }, OrderSummaryRow>(
    `
      SELECT id, version, customer, status
      FROM orders
      WHERE client_id = :clientId
      ORDER BY id ASC
    `,
    (row): OrderSummaryRow => ({
      id: String(row["id"] ?? ""),
      version: Number(row["version"]),
      customer: String(row["customer"] ?? ""),
      status: String(row["status"] ?? ""),
    }),
  ),
});

async function insertOrderLinesBatch(
  tx: Tx,
  orderId: OrderId,
  lines: readonly OrderLine[],
): Promise<Result<void, DbError>> {
  if (lines.length === 0) return ok(undefined);
  // Variable-length multi-row batch insert stays on Kysely's dynamic query builder.
  const kdb = createKysely<OrdersDatabase>(tx);
  const res = await execKysely(() =>
    kdb
      .insertInto("order_lines")
      .values(
        lines.map((l, idx) => ({
          order_id: orderId,
          position: idx,
          line_id: l.id,
          sku: l.sku,
          quantity: l.quantity,
          unit_price_cents: l.unitPrice,
        })),
      )
      .execute(),
  );
  if (!res.ok) return res;
  return ok(undefined);
}

/**
 * Typed SQL repository for `Order`, enforcing tenant scoping (`client_id`)
 * and optimistic concurrency (`version`) on every mutation.
 * Static queries use `defineQueries` (`orderQueries`); dynamic batch inserts use Kysely.
 */
export const orderRepository: Repository<Order, OrderId> = {
  entityType: "Order",

  async find(db: Db | Tx, client: ClientId, id: OrderId): Promise<Result<Loaded<Order> | undefined, DbError>> {
    const headRes = await orderQueries.findOrderHead(db, { id, clientId: client });
    if (!headRes.ok) return headRes;
    if (!headRes.value) return ok(undefined);

    const linesRes = await orderQueries.findOrderLines(db, { orderId: id });
    if (!linesRes.ok) return linesRes;

    return ok(toLoadedOrder(headRes.value, linesRes.value));
  },

  async insert(tx: Tx, client: ClientId, order: Order): Promise<Result<void, DbError>> {
    const headRes = await orderQueries.insertOrder(tx, {
      id: order.id,
      clientId: client,
      version: 1,
      customer: order.customer,
      status: order.status,
    });
    if (!headRes.ok) return headRes;

    return insertOrderLinesBatch(tx, order.id, order.lines);
  },

  async update(
    tx: Tx,
    client: ClientId,
    order: Order,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    const updRes = await orderQueries.updateOrderVersioned(tx, {
      id: order.id,
      clientId: client,
      expectedVersion: check.expected,
      nextVersion: check.next,
      customer: order.customer,
      status: order.status,
    });
    if (!updRes.ok) return updRes;
    if (updRes.value !== 1) return ok(updRes.value);

    const delLines = await orderQueries.deleteOrderLines(tx, { orderId: order.id });
    if (!delLines.ok) return delLines;

    const insLines = await insertOrderLinesBatch(tx, order.id, order.lines);
    if (!insLines.ok) return insLines;

    return ok(1);
  },

  async delete(
    tx: Tx,
    client: ClientId,
    order: Order,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    return orderQueries.deleteOrderVersioned(tx, {
      id: order.id,
      clientId: client,
      expectedVersion: check.expected,
    });
  },
};

/**
 * Typed SQL read query listing orders for a tenant.
 */
export async function listOrdersForClient(
  db: Db,
  client: ClientId,
): Promise<Result<readonly OrderSummaryRow[], DbError>> {
  return orderQueries.listOrdersForClient(db, { clientId: client });
}
