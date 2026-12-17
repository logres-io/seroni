import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Ids } from "@seroni/core";
import { assertCommitted, buildDocument } from "@seroni/openapi";
import { FakeClock } from "@seroni/testing";
import { APPLICATION_CODE, apiDocument, definitions, permissionMapper, roles } from "../src/app.ts";
import {
  ADMIN_VIEW_PERMISSION,
  MANAGE_PERMISSION,
  READ_PERMISSION,
  SAMPLE_ITEM_CLOSED,
  SAMPLE_ITEM_FLAGGED,
  SAMPLE_ITEM_ID_PREFIX,
  SAMPLE_ITEM_OPENED,
  SampleItemTitle,
  closed,
  flagged,
  newSampleItem,
} from "../src/sample-items/domain.ts";

// What needs no database: the domain, the definitions and the OpenAPI document.

const clock = FakeClock.atIso("2026-01-05T08:00:00Z");

describe("a sample item", () => {
  it("has a trimmed title of 1 to 200 characters", () => {
    const blank = SampleItemTitle.parse("   ");
    assert.equal(blank.ok ? "accepted" : blank.error.code, "TITLE_REQUIRED");
    const long = SampleItemTitle.parse("x".repeat(201));
    assert.equal(long.ok ? "accepted" : long.error.code, "TITLE_TOO_LONG");
    const title = SampleItemTitle.parse("  First record  ");
    assert.equal(title.ok && title.value, "First record");
  });

  it("is open until it is closed, and flagging it leaves it open", () => {
    const title = SampleItemTitle.parse("First record");
    assert.ok(title.ok);
    const opened = newSampleItem(new Ids(clock).next(SAMPLE_ITEM_ID_PREFIX), title.value, clock.now());
    assert.equal(opened.status, "OPEN");
    assert.equal(closed(opened, clock.now()).status, "CLOSED");
    assert.deepEqual(flagged(opened, clock.now()), { ...opened, flagged: true });
  });
});

describe("the definitions sync sends", () => {
  it("declare every event type the use cases write", () => {
    assert.deepEqual(
      definitions.eventTypes?.map((e) => e.code),
      [SAMPLE_ITEM_OPENED, SAMPLE_ITEM_CLOSED, SAMPLE_ITEM_FLAGGED],
    );
  });

  it("grant every permission through a role, and none through a wildcard", () => {
    assert.deepEqual(
      roles.map((r) => r.name),
      ["viewer", "editor", "admin"],
    );
    const granted = roles.flatMap((r): readonly string[] => r.permissions);
    for (const needed of [READ_PERMISSION, MANAGE_PERMISSION, ADMIN_VIEW_PERMISSION]) {
      assert.equal(granted.includes(needed), true, needed);
    }
    assert.equal(granted.some((p) => p.includes("*")), false);
  });

  it("give a person who signs in the permissions of the same roles", () => {
    const permissionsOf = (role: string): readonly string[] =>
      permissionMapper({ id: "user-1", kind: "USER", clients: ["acme"], applications: [], roles: [role], scopes: [] });
    assert.equal(permissionsOf(`${APPLICATION_CODE}:viewer`).includes(READ_PERMISSION), true);
    assert.equal(permissionsOf(`${APPLICATION_CODE}:viewer`).includes(MANAGE_PERMISSION), false);
    assert.equal(permissionsOf(`${APPLICATION_CODE}:editor`).includes(MANAGE_PERMISSION), true);
    assert.equal(permissionsOf("another-app:editor").includes(MANAGE_PERMISSION), false);
  });
});

describe("the OpenAPI document", () => {
  it("is the one committed as web/openapi.json (make openapi writes it)", async () => {
    await assertCommitted(apiDocument, new URL("../web/openapi.json", import.meta.url).pathname);
  });

  it("names a permission on every operation but the sign-in's own", () => {
    const built = buildDocument(apiDocument);
    assert.ok(built.ok);
    const { paths } = JSON.parse(built.value) as { paths: Record<string, Record<string, Record<string, unknown>>> };
    for (const [path, operations] of Object.entries(paths)) {
      if (path.startsWith("/auth/")) continue;
      for (const [method, operation] of Object.entries(operations)) {
        assert.equal(typeof operation["x-fw-permission"], "string", `${method} ${path} names no permission`);
      }
    }
  });
});
