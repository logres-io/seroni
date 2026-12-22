import assert from "node:assert/strict";
import { it } from "node:test";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";

it("the jsonb operator ? is no placeholder in a statement with $1 or without parameters; elsewhere ? is one", async () => {
  const pg = await acquireTestPostgres();
  try {
    const iso = await createIsolatedDatabase(pg.baseUrl);
    try {
      const mixed = "SELECT '{\"k\":1}'::jsonb ? 'k' AND 'x' = $1 AS found";
      const outside = await iso.client.query(mixed, ["x"]);
      assert.deepEqual(outside.ok ? outside.value.rows : outside.error, [{ found: true }]);
      const tx = await iso.client.begin();
      assert.ok(tx.ok);
      const inside = await tx.value.query("SELECT '{\"k\":1}'::jsonb ? 'k' AS found");
      assert.deepEqual(inside.ok ? inside.value.rows : inside.error, [{ found: true }]);
      const shared = await tx.value.query("SELECT ?::text || '?$1' AS text -- $2", ["a"]);
      assert.deepEqual(shared.ok ? shared.value.rows : shared.error, [{ text: "a?$1" }]);
      await tx.value.rollback();
    } finally {
      await iso.drop();
    }
  } finally {
    pg.release();
  }
});
