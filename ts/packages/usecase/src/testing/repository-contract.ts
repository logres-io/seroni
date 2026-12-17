import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { ClientId, type Result } from "@seroni/core";
import { openTx, type Db, type DbError, type Tx } from "@seroni/db";
import type { Loaded, Repository } from "../types.ts";

/** The repository under test and its aggregates. */
export interface RepositoryHarness<A, I> {
  readonly name: string;
  readonly repository: Repository<A, I>;
  /** A database with the repository's tables; asked for in every case. */
  readonly db: () => Db;
  /** A new aggregate and its id, a different one at each call. */
  readonly create: () => { readonly aggregate: A; readonly id: I };
  /** A copy that an update would write; change every part of the aggregate that has rows of its own. */
  readonly change: (aggregate: A) => A;
  /** Deep equality when left out. */
  readonly equal?: (a: A, b: A) => boolean;
}

export interface RepositoryContractCase {
  readonly name: string;
  run(): Promise<void>;
}

/**
 * The rules the use case runner relies on (write-path contract section 2): insert stores version 1
 * under the client; find filters by client; update and delete match id, client and version and
 * answer the root row's count. A repository that ignores the version loses updates without an
 * error, and only a test like this finds it.
 *
 * ```ts
 * for (const c of buildRepositoryContractCases(harness)) it(c.name, () => c.run());
 * ```
 */
export function buildRepositoryContractCases<A, I>(h: RepositoryHarness<A, I>): readonly RepositoryContractCase[] {
  const acme = ClientId.of("acme");
  const other = ClientId.of("globex");
  const same = h.equal ?? ((a: A, b: A) => isDeepStrictEqual(a, b));
  const value = <T>(what: string, r: Result<T, DbError>): T =>
    r.ok ? r.value : assert.fail(`${what} failed: ${r.error.message}`);

  async function inTx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = value("begin", await openTx(h.db()));
    let out: T;
    try {
      out = await work(tx);
    } catch (e: unknown) {
      await tx.rollback();
      throw e;
    }
    value("commit", await tx.commit());
    return out;
  }
  async function find(client: ClientId, id: I): Promise<Loaded<A> | undefined> {
    const { repository } = h;
    if (repository.find === undefined) return assert.fail("the repository has no find");
    return value("find", await repository.find(h.db(), client, id));
  }
  async function inserted(): Promise<{ readonly aggregate: A; readonly id: I }> {
    const made = h.create();
    await inTx(async (tx) => value("insert", await h.repository.insert(tx, acme, made.aggregate)));
    return made;
  }
  async function write(client: ClientId, expected: number, updated: A, deleted: A): Promise<readonly [number, number]> {
    const check = { expected, next: expected + 1 };
    return inTx(async (tx) => [
      value("update", await h.repository.update(tx, client, updated, check)),
      value("delete", await h.repository.delete(tx, client, deleted, check)),
    ]);
  }
  async function unchanged(id: I, aggregate: A): Promise<void> {
    const still = await find(acme, id);
    assert.ok(still !== undefined, "the aggregate is gone");
    assert.equal(still.version, 1, "the version changed");
    assert.ok(same(still.value, aggregate), "the aggregate changed");
  }

  return [
    {
      name: `${h.name}: insert stores version 1 under the client, and find reads it back`,
      async run() {
        const { aggregate, id } = await inserted();
        const found = await find(acme, id);
        assert.ok(found !== undefined, "find did not find what insert stored");
        assert.equal(found.version, 1, "insert must store version 1");
        assert.equal(found.client, acme, "find must answer the aggregate's client");
        assert.ok(same(found.value, aggregate), "find read another aggregate than insert stored");
      },
    },
    {
      name: `${h.name}: find filters by client`,
      async run() {
        const { id } = await inserted();
        assert.equal(await find(other, id), undefined, "another client's aggregate was found");
      },
    },
    {
      name: `${h.name}: update at the loaded version writes the next one`,
      async run() {
        const { aggregate, id } = await inserted();
        const changed = h.change(aggregate);
        assert.ok(!same(changed, aggregate), "the harness's change changes nothing");
        const rows = await inTx(async (tx) =>
          value("update", await h.repository.update(tx, acme, changed, { expected: 1, next: 2 })),
        );
        assert.equal(rows, 1, "update must answer the one root row it changed");
        const found = await find(acme, id);
        assert.equal(found?.version, 2, "update must store the next version");
        assert.ok(found !== undefined && same(found.value, changed), "find read another aggregate than update wrote");
      },
    },
    {
      name: `${h.name}: a stale update or delete affects no row and changes nothing`,
      async run() {
        const { aggregate, id } = await inserted();
        const [updated, deleted] = await write(acme, 7, h.change(aggregate), aggregate);
        assert.deepEqual({ updated, deleted }, { updated: 0, deleted: 0 }, "a stale write must affect no row");
        await unchanged(id, aggregate);
      },
    },
    {
      name: `${h.name}: an update or delete of another client's aggregate affects no row`,
      async run() {
        const { aggregate, id } = await inserted();
        const [updated, deleted] = await write(other, 1, h.change(aggregate), aggregate);
        assert.deepEqual({ updated, deleted }, { updated: 0, deleted: 0 }, "another client's write must affect no row");
        await unchanged(id, aggregate);
      },
    },
    {
      name: `${h.name}: delete at the loaded version removes the aggregate`,
      async run() {
        const { aggregate, id } = await inserted();
        const rows = await inTx(async (tx) =>
          value("delete", await h.repository.delete(tx, acme, aggregate, { expected: 1, next: 2 })),
        );
        assert.equal(rows, 1, "delete must answer the one root row it removed");
        assert.equal(await find(acme, id), undefined, "the aggregate is still there");
      },
    },
  ];
}
