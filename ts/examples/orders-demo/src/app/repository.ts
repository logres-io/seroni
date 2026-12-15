import { ClientId, err, ok, type Result } from "@seroni/core";
import { createKysely, execKysely, type Db, type DbError, type Tx } from "@seroni/db";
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
 * Compile-time Kysely schema for the `orders` and `order_lines` tables.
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

function parseLineRow(row: OrdersDatabase["order_lines"]): Result<OrderLine, DbError> {
  const id = LineId.parse(row.line_id);
  if (!id.ok) return err({ kind: "other", message: `corrupt order_lines.line_id: ${id.error.message}` });
  const sku = Sku.parse(row.sku);
  if (!sku.ok) return err({ kind: "other", message: `corrupt order_lines.sku: ${sku.error.message}` });
  const qty = Quantity.parse(Number(row.quantity));
  if (!qty.ok) return err({ kind: "other", message: `corrupt order_lines.quantity: ${qty.error.message}` });
  const cents = Cents.parse(Number(row.unit_price_cents));
  if (!cents.ok) return err({ kind: "other", message: `corrupt order_lines.unit_price_cents: ${cents.error.message}` });
  return ok({
    id: id.value,
    sku: sku.value,
    quantity: qty.value,
    unitPrice: cents.value,
  });
}

function parseOrderRow(
  head: OrdersDatabase["orders"],
  lineRows: readonly OrdersDatabase["order_lines"][],
): Result<Loaded<Order>, DbError> {
  const id = OrderId.parse(head.id);
  if (!id.ok) return err({ kind: "other", message: `corrupt orders.id: ${id.error.message}` });
  const client = ClientId.parse(head.client_id);
  if (!client.ok) return err({ kind: "other", message: `corrupt orders.client_id: ${client.error.message}` });
  const customer = CustomerName.parse(head.customer);
  if (!customer.ok) return err({ kind: "other", message: `corrupt orders.customer: ${customer.error.message}` });
  const version = Number(head.version);
  if (!Number.isInteger(version) || version < 1) {
    return err({ kind: "other", message: `corrupt orders.version: ${head.version}` });
  }

  const lines: OrderLine[] = [];
  for (const lr of lineRows) {
    const parsedLine = parseLineRow(lr);
    if (!parsedLine.ok) return parsedLine;
    lines.push(parsedLine.value);
  }

  if (head.status === "open") {
    return ok(
      loaded(client.value, version, {
        status: "open",
        id: id.value,
        customer: customer.value,
        lines,
      }),
    );
  }
  if (head.status === "cancelled") {
    return ok(
      loaded(client.value, version, {
        status: "cancelled",
        id: id.value,
        customer: customer.value,
        lines,
      }),
    );
  }
  return err({ kind: "other", message: `corrupt orders.status: ${head.status}` });
}

/**
 * Kysely-powered typed SQL repository for `Order`, enforcing tenant scoping (`client_id`)
 * and optimistic concurrency (`version`) on every mutation.
 */
export const orderRepository: Repository<Order, OrderId> = {
  entityType: "Order",

  async find(db: Db | Tx, client: ClientId, id: OrderId): Promise<Result<Loaded<Order> | undefined, DbError>> {
    const kdb = createKysely<OrdersDatabase>(db);
    const headRes = await execKysely(() =>
      kdb
        .selectFrom("orders")
        .select(["id", "client_id", "version", "customer", "status"])
        .where("id", "=", id)
        .where("client_id", "=", client)
        .executeTakeFirst(),
    );
    if (!headRes.ok) return headRes;
    if (!headRes.value) return ok(undefined);

    const linesRes = await execKysely(() =>
      kdb
        .selectFrom("order_lines")
        .select(["order_id", "position", "line_id", "sku", "quantity", "unit_price_cents"])
        .where("order_id", "=", id)
        .orderBy("position", "asc")
        .execute(),
    );
    if (!linesRes.ok) return linesRes;

    return parseOrderRow(headRes.value, linesRes.value);
  },

  async insert(tx: Tx, client: ClientId, order: Order): Promise<Result<void, DbError>> {
    const kdb = createKysely<OrdersDatabase>(tx);
    const headRes = await execKysely(() =>
      kdb
        .insertInto("orders")
        .values({
          id: order.id,
          client_id: client,
          version: 1,
          customer: order.customer,
          status: order.status,
        })
        .execute(),
    );
    if (!headRes.ok) return headRes;

    if (order.lines.length > 0) {
      const linesRes = await execKysely(() =>
        kdb
          .insertInto("order_lines")
          .values(
            order.lines.map((l, idx) => ({
              order_id: order.id,
              position: idx,
              line_id: l.id,
              sku: l.sku,
              quantity: l.quantity,
              unit_price_cents: l.unitPrice,
            })),
          )
          .execute(),
      );
      if (!linesRes.ok) return linesRes;
    }

    return ok(undefined);
  },

  async update(
    tx: Tx,
    client: ClientId,
    order: Order,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    const kdb = createKysely<OrdersDatabase>(tx);
    const updRes = await execKysely(() =>
      kdb
        .updateTable("orders")
        .set({
          version: check.next,
          customer: order.customer,
          status: order.status,
        })
        .where("id", "=", order.id)
        .where("client_id", "=", client)
        .where("version", "=", check.expected)
        .executeTakeFirst(),
    );
    if (!updRes.ok) return updRes;
    const count = Number(updRes.value.numUpdatedRows);
    if (count !== 1) return ok(count);

    const delLines = await execKysely(() =>
      kdb.deleteFrom("order_lines").where("order_id", "=", order.id).execute(),
    );
    if (!delLines.ok) return delLines;

    if (order.lines.length > 0) {
      const insLines = await execKysely(() =>
        kdb
          .insertInto("order_lines")
          .values(
            order.lines.map((l, idx) => ({
              order_id: order.id,
              position: idx,
              line_id: l.id,
              sku: l.sku,
              quantity: l.quantity,
              unit_price_cents: l.unitPrice,
            })),
          )
          .execute(),
      );
      if (!insLines.ok) return insLines;
    }

    return ok(1);
  },

  async delete(
    tx: Tx,
    client: ClientId,
    order: Order,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    const kdb = createKysely<OrdersDatabase>(tx);
    const delRes = await execKysely(() =>
      kdb
        .deleteFrom("orders")
        .where("id", "=", order.id)
        .where("client_id", "=", client)
        .where("version", "=", check.expected)
        .executeTakeFirst(),
    );
    if (!delRes.ok) return delRes;
    return ok(Number(delRes.value.numDeletedRows));
  },
};

export interface OrderSummaryRow {
  readonly id: string;
  readonly version: number;
  readonly customer: string;
  readonly status: string;
}

/**
 * Typed Kysely read query listing orders for a tenant.
 */
export async function listOrdersForClient(
  db: Db,
  client: ClientId,
): Promise<Result<readonly OrderSummaryRow[], DbError>> {
  const kdb = createKysely<OrdersDatabase>(db);
  const res = await execKysely(() =>
    kdb
      .selectFrom("orders")
      .select(["id", "version", "customer", "status"])
      .where("client_id", "=", client)
      .orderBy("id", "asc")
      .execute(),
  );
  if (!res.ok) return res;
  return ok(
    res.value.map((r) => ({
      id: r.id,
      version: Number(r.version),
      customer: r.customer,
      status: r.status,
    })),
  );
}
