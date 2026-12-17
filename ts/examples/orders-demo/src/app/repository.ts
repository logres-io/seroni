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
  ORDER_STATUSES,
  OrderId,
  Quantity,
  Sku,
  type Order,
  type OrderLine,
} from "../domain/orders.ts";

/** The columns the list query builds on, for Kysely; the other statements are checked SQL. */
interface OrdersDatabase {
  readonly orders: {
    readonly id: string;
    readonly client_id: string;
    readonly version: string;
    readonly customer: string;
    readonly status: string;
  };
  readonly order_lines: {
    readonly order_id: string;
    readonly position: number;
    readonly sku: string;
    readonly quantity: number;
    readonly unit_price_cents: number;
  };
}

interface OrderHeadRow {
  readonly id: OrderId;
  readonly client: ClientId;
  readonly version: number;
  readonly customer: CustomerName;
  readonly status: Order["status"];
}

export interface OrderSummaryRow {
  readonly id: OrderId;
  readonly version: number;
  readonly customer: string;
  readonly status: Order["status"];
  readonly lineCount: number;
  readonly totalCents: number;
  /** Absent for an order without lines. */
  readonly firstSku?: string;
}

/** A page of the list: the orders after an id, at most `limit` of them. */
export interface OrderFilter {
  readonly status?: Order["status"];
  readonly after?: string;
  readonly limit: number;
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
  const status = parseStatus(row["status"]);
  if (!status.ok) return status;
  return ok({
    id: id.value,
    client: client.value,
    version,
    customer: customer.value,
    status: status.value,
  });
}

function parseStatus(raw: unknown): Result<Order["status"], DbError> {
  const status = ORDER_STATUSES.find((s) => s === raw);
  return status === undefined ? err({ kind: "other", message: "corrupt orders.status" }) : ok(status);
}

function parseSummaryRow(row: SqlRow): Result<OrderSummaryRow, DbError> {
  const id = OrderId.parse(String(row["id"] ?? ""));
  if (!id.ok) return err({ kind: "other", message: `corrupt orders.id: ${id.error.message}` });
  const status = parseStatus(row["status"]);
  if (!status.ok) return status;
  const firstSku = row["first_sku"];
  return ok({
    id: id.value,
    version: Number(row["version"]),
    customer: String(row["customer"] ?? ""),
    status: status.value,
    lineCount: Number(row["line_count"]),
    totalCents: Number(row["total_cents"]),
    ...(typeof firstSku === "string" ? { firstSku } : {}),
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
  if (head.status === "OPEN") {
    return loaded(head.client, head.version, {
      status: "OPEN",
      id: head.id,
      customer: head.customer,
      lines,
    });
  }
  return loaded(head.client, head.version, {
    status: "CANCELLED",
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
  // an array parameter is written out as one placeholder for each value, hence ARRAY[...]
  insertOrderLines: sqlQuery.exec<{
    readonly orderId: OrderId;
    readonly lineIds: readonly LineId[];
    readonly skus: readonly Sku[];
    readonly quantities: readonly Quantity[];
    readonly unitPrices: readonly Cents[];
  }>(`
    INSERT INTO order_lines (order_id, position, line_id, sku, quantity, unit_price_cents)
    SELECT :orderId, l.position - 1, l.line_id, l.sku, l.quantity, l.unit_price_cents
    FROM unnest(ARRAY[:lineIds]::text[], ARRAY[:skus]::text[], ARRAY[:quantities]::integer[], ARRAY[:unitPrices]::bigint[])
      WITH ORDINALITY AS l (line_id, sku, quantity, unit_price_cents, position)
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
});

async function insertLines(tx: Tx, orderId: OrderId, lines: readonly OrderLine[]): Promise<Result<void, DbError>> {
  if (lines.length === 0) return ok(undefined);
  return orderQueries.insertOrderLines(tx, {
    orderId,
    lineIds: lines.map((line) => line.id),
    skus: lines.map((line) => line.sku),
    quantities: lines.map((line) => line.quantity),
    unitPrices: lines.map((line) => line.unitPrice),
  });
}

/**
 * Typed SQL repository for `Order`, enforcing tenant scoping (`client_id`)
 * and optimistic concurrency (`version`) on every mutation, all of it checked SQL (`orderQueries`).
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

    return insertLines(tx, order.id, order.lines);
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

    const insLines = await insertLines(tx, order.id, order.lines);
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
 * One page of a client's orders, in the order they were placed. The filters are optional, so Kysely
 * builds the statement; no check reads it, so the tests run every combination of the filters.
 */
export async function listOrders(
  db: Db,
  client: ClientId,
  filter: OrderFilter,
): Promise<Result<readonly OrderSummaryRow[], DbError>> {
  let query = createKysely<OrdersDatabase>(db)
    .selectFrom("orders as o")
    .leftJoin("order_lines as l", "l.order_id", "o.id")
    .select(["o.id", "o.customer", "o.status", "o.version"])
    .select(({ eb, fn }) => [
      fn.count("l.position").as("line_count"),
      fn.coalesce(fn.sum(eb("l.quantity", "*", eb.ref("l.unit_price_cents"))), eb.lit(0)).as("total_cents"),
      fn.min("l.sku").as("first_sku"),
    ])
    .where("o.client_id", "=", client)
    .groupBy("o.id")
    .orderBy("o.id")
    .limit(filter.limit);
  if (filter.status !== undefined) query = query.where("o.status", "=", filter.status);
  if (filter.after !== undefined) query = query.where("o.id", ">", filter.after);

  const rows = await execKysely(() => query.execute());
  if (!rows.ok) return rows;
  const page: OrderSummaryRow[] = [];
  for (const row of rows.value) {
    const summary = parseSummaryRow(row);
    if (!summary.ok) return summary;
    page.push(summary.value);
  }
  return ok(page);
}
