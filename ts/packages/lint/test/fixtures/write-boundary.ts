import { ok, useCaseName, type Context, type Result, type ServiceError } from "@seroni/core";
import { createKysely, defineQueries, sqlQuery, withTransaction, type Db, type DbError, type Tx } from "@seroni/db";
import { json, route, type HandlerContext } from "@seroni/http";
import { bind, operation, type HandlerInput, type Handler } from "@seroni/openapi";
import { Str } from "@seroni/schema";
import { Grant, auditNone, noChange, type Authorized, type DomainEvent, type ExecutionDecision, type Repository, type UseCase, type UseCaseError } from "@seroni/usecase";

declare const db: Db;
declare const orders: Repository<{ readonly id: string }, string>;
interface Tables {
  readonly orders: { readonly id: string };
}

const queries = defineQueries({
  count: sqlQuery.one<{ clientId: string }, number>("SELECT count(*)::int AS n FROM orders WHERE client_id = @clientId", (r) => Number(r["n"])),
  remove: sqlQuery.execRows<{ id: string }>("DELETE FROM orders WHERE id = @id"),
  touch: sqlQuery.exec<{ id: string }>("UPDATE orders SET seen = true WHERE id = @id"),
});

export const badRoute = route({
  method: "POST",
  path: "/orders",
  handler: async () => {
    const r = await db.execute("INSERT INTO orders (id) VALUES ($1)", ["1"]); // want: write-boundary
    return json(r.ok ? 201 : 500, {});
  },
});

async function removeOrder(_request: Request, _c: HandlerContext<unknown, unknown, unknown>): Promise<Response> {
  const done = await withTransaction(db, async (tx: Tx) => queries.remove(tx, { id: "1" }), (e) => e); // want: write-boundary write-boundary
  return json(done.ok ? 200 : 500, {});
}
export const badNamed = route({ method: "DELETE", path: "/orders", handler: removeOrder });

const read = operation({ id: "readOrders", method: "GET", path: "/api/orders", summary: "Read the orders", response: Str() });
export const badOperation = bind(read, async () => {
  const r = await queries.touch(db, { id: "1" }); // want: write-boundary
  const rows = await createKysely<Tables>(db).deleteFrom("orders").execute(); // want: write-boundary
  return ok(`${r.ok} ${rows.length}`);
});

export const badUseCase: UseCase<{ readonly id: string }, DomainEvent> = {
  name: useCaseName("close-order"),
  authorize: () => ok(Grant.service()),
  auditData: auditNone(),
  async execute(ctx, _cmd, at) {
    const gone = await orders.delete(at as Tx, ctx.client, { id: "1" }, { expected: 1, next: 2 }); // want: write-boundary
    if (!gone.ok) return gone;
    const r = await at.execute("UPDATE orders SET status = 'CLOSED'"); // want: write-boundary
    return r.ok ? ok(noChange("closed")) : r;
  },
};

export class BadClass implements UseCase<{ readonly id: string }, DomainEvent, { readonly id: string }> {
  readonly name = useCaseName("load-order");
  readonly auditData = auditNone();
  authorize(): Result<Grant, UseCaseError> {
    return ok(Grant.service());
  }
  async load(_ctx: Context, _cmd: Authorized<{ readonly id: string }>, at: Db | Tx): Promise<Result<{ readonly id: string } | undefined, DbError>> {
    const r = await at.execute("SELECT set_config('a', 'b', false)"); // want: write-boundary
    return r.ok ? ok({ id: "1" }) : r;
  }
  async execute(): Promise<Result<ExecutionDecision<DomainEvent>, UseCaseError>> {
    return ok(noChange("loaded"));
  }
}

export const goodRoute = route({
  method: "GET",
  path: "/orders",
  handler: async () => {
    const r = await db.query("SELECT 1");
    const n = await queries.count(db, { clientId: "acme" });
    const rows = await createKysely<Tables>(db).selectFrom("orders").select("id").execute();
    return json(r.ok && n.ok ? 200 : 500, { rows });
  },
});
export const goodOperation: Handler<typeof read> = async (_input: HandlerInput<never, never, undefined, boolean>): Promise<Result<string, ServiceError>> => ok("read");

/** Neither a handler nor a step of a use case. */
export async function purge(at: Db): Promise<Result<number, DbError>> {
  return at.execute("DELETE FROM orders WHERE closed");
}
export const goodRepository: Repository<{ readonly id: string }, string> = {
  insert: async (tx) => {
    const r = await tx.execute("INSERT INTO orders DEFAULT VALUES");
    return r.ok ? ok(undefined) : r;
  },
  update: (tx, _client, a, check) => tx.execute("UPDATE orders SET version = $2 WHERE id = $1 AND version = $3", [a.id, check.next, check.expected]),
  delete: (tx, _client, a, { expected }) => tx.execute("DELETE FROM orders WHERE id = $1 AND version = $2", [a.id, expected]),
};
