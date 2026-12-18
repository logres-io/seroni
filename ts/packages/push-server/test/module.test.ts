import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HOSTING_REFUSED, MODULE_ID, publicPushRule } from "../src/index.ts";
import { RULES, build, ctxOf, makePushes, mustRule } from "./helpers.ts";

const problemsOf = async (env: Record<string, string>): Promise<readonly { key?: string; message: string }[]> => {
  const b = await build({ env });
  assert.equal(b.result.ok, false, JSON.stringify(env));
  return b.result.ok ? [] : b.result.error.problems;
};

describe("push.driver", () => {
  it("is platform by default, and platform is accepted", async () => {
    assert.equal((await build()).result.ok, true);
    assert.equal((await build({ env: { PUSH_DRIVER: "platform" } })).result.ok, true);
  });

  for (const hosting of ["postgres", "redis", "memory"]) {
    it(`${hosting} is a start-up problem on push.driver that names the ruling`, async () => {
      const problems = await problemsOf({ PUSH_DRIVER: hosting });
      assert.deepEqual(
        problems.map((p) => [p.key, p.message]),
        [["push.driver", HOSTING_REFUSED]],
      );
      assert.match(HOSTING_REFUSED, /ruling 2026-12-18/);
    });
  }

  it("any other value must be platform", async () => {
    const problems = await problemsOf({ PUSH_DRIVER: "kafka" });
    assert.deepEqual(problems.map((p) => [p.key, p.message]), [["push.driver", "must be platform, was 'kafka'"]]);
  });
});

describe("settings", () => {
  it("push.ticket.key is required and checked; push.max-data-bytes is 1 to 65536; every problem at once", async () => {
    const problems = await problemsOf({ PUSH_TICKET_KEY: "", PUSH_MAX_DATA_BYTES: "0" });
    assert.deepEqual(problems.map((p) => p.key).sort(), ["push.max-data-bytes", "push.ticket.key"]);
    const bad = await problemsOf({ PUSH_TICKET_KEY: "no-colon" });
    assert.match(bad[0]?.message ?? "", /<kid>:<base64url of a 32-byte Ed25519 seed>/);
  });

  it("the host settings that are set are ignored with one warning naming them; none set, no warning", async () => {
    const quiet = await build();
    assert.equal(quiet.logs.records.filter((r) => r.level === "warn").length, 0);
    const old = await build({
      env: { PUSH_RETENTION: "1h", PUSH_STREAM_SECRET: "a-secret-of-this-test-only-0000000000001", PUSH_MAX_STREAMS: "10" },
    });
    assert.equal(old.result.ok, true, "a configuration written for a hosting service still starts");
    const warns = old.logs.records.filter((r) => r.level === "warn");
    assert.equal(warns.length, 1);
    assert.deepEqual(warns[0]?.fields["keys"], ["push.retention", "push.max-streams", "push.stream.secret"]);
    assert.match(warns[0]?.msg ?? "", /push\.retention, push\.max-streams, push\.stream\.secret/);
    assert.ok(!JSON.stringify(warns).includes("a-secret-of-this-test-only"), "never the secret's value");
  });

  it("the module contributes no migrations", async () => {
    const b = await build();
    assert.deepEqual(b.boot.migrationSets.filter((s) => s.module === MODULE_ID), []);
  });
});

describe("tickets and the gateway sync", () => {
  it("refuses to sign a ticket for no topic, for another application's topic, or for a pattern that is not one", async () => {
    const { pushes } = await makePushes();
    const cx = ctxOf("acme", "usr_1");
    assert.equal(pushes.ticket(cx, []).ok, false);
    assert.equal(pushes.ticket(cx, ["other:order:1"]).ok, false);
    assert.equal(pushes.ticket(cx, ["fulfil:bad topic"]).ok, false);
    assert.equal(pushes.ticket(cx, ["fulfil:order:{id}"]).ok, true);
  });

  it("gatewaySync is the declared rules (requires and public only when set) and the public JWKS", async () => {
    const { pushes } = await makePushes({ rules: [...RULES, mustRule(publicPushRule("fulfil:board"))] });
    const sync = pushes.gatewaySync();
    assert.deepEqual(sync.rules, [
      { pattern: "fulfil:order:{id}", requires: ["fulfil:order:view"] },
      { pattern: "fulfil:news", requires: ["fulfil:news:view"] },
      { pattern: "fulfil:user:{principal}" },
      { pattern: "fulfil:board", public: true },
    ]);
    const keys = (sync.keys as { keys: Record<string, unknown>[] }).keys;
    assert.deepEqual(keys.map((k) => k["kid"]), ["test-2026-a"]);
    assert.ok(keys.every((k) => !("d" in k)), "no private part");
  });
});
