import { after, before, describe, it } from "node:test";
import { assertQueriesValid } from "@seroni/db";
import { FakeClock } from "@seroni/testing";
import { sampleItemQueries } from "../src/sample-items/repository.ts";
import { startTestService, type TestService } from "./harness.ts";

let service: TestService;
before(async () => {
  service = await startTestService(FakeClock.atIso("2026-01-05T08:00:00Z"));
});
after(() => service?.stop());

describe("the SQL", () => {
  it("is valid against the migrated schema: PostgreSQL prepares every query", async () => {
    await assertQueriesValid(service.db, [sampleItemQueries]);
  });
});
