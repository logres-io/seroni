import { ok, type ClientId, type Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import type { Repository, VersionCheck } from "@seroni/usecase";

interface Order {
  readonly id: string;
}
const UPDATE = "UPDATE orders SET version = version + 1 WHERE id = $1";

export const bad: Repository<Order, string> = {
  insert: async () => ok(undefined),
  update: (tx, _client, order) => tx.execute(UPDATE, [order.id]), // want: version-check
  async delete(tx, _client, order, check) { // want: version-check
    void check;
    return tx.execute("DELETE FROM orders WHERE id = $1", [order.id]);
  },
};

async function updateOrder(tx: Tx, _client: ClientId, order: Order, _check: VersionCheck): Promise<Result<number, DbError>> {
  return tx.execute(UPDATE, [order.id]);
}
export class BadClass implements Repository<Order, string> {
  async insert(): Promise<Result<void, DbError>> {
    return ok(undefined);
  }
  readonly update = updateOrder; // want: version-check
  async delete(_tx: Tx): Promise<Result<number, DbError>> {
    return ok(0); // refuses: orders are never deleted
  }
}

export const good: Repository<Order, string> = {
  insert: async () => ok(undefined),
  update: (tx, _client, order, check) => tx.execute(`${UPDATE} AND version = $2`, [order.id, check.expected]),
  delete: (tx, _client, order, { expected }) => tx.execute("DELETE FROM orders WHERE id = $1 AND version = $2", [order.id, expected]),
};

/** Not a Repository. */
export const other = { update: (tx: Tx, id: string) => tx.execute(UPDATE, [id]) };
