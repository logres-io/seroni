import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, PrincipalId, formatStartupError, memoryEnvironment, memoryFileSystem, noopLogger, ok } from "@seroni/core";
import { TestClient, compileApp } from "@seroni/http";
import { Arr, Int, Obj, Opt, Str } from "@seroni/schema";
import { FakeClock } from "@seroni/testing";
import { jobType, type JobType } from "@seroni/usecase";
import type { HttpTransport, TransportResponse } from "@seroni/httpclient";
import { DispatchResults, FlowCatalystModule, Receivers, validateDefinitionsCatalog } from "../src/index.ts";
import { deliver, type DeliveredJob } from "../src/testing/index.ts";

// Write-path contract section 7b, flowcatalyst contract section 4 ("Declared job types"): Go's
// go/logres/jobtypes_test.go, in TypeScript's shape (rule 10: the payload type is a schema).

const InvoiceExport = Obj({ invoiceId: Str(), amounts: Opt(Arr(Int())) });
const BillingExport = jobType("orders:billing:export", InvoiceExport, { payloadName: "InvoiceExport" });
const Reminder = jobType("orders:billing:remind", Obj({ invoiceId: Str() }));

const clock = FakeClock.atIso("2026-12-18T12:00:00Z");
const secret = "whsec-test-only";

function receivers(): Receivers {
  return new Receivers({
    application: "orders",
    subscriptionTargetBaseUrl: "https://orders.example.test",
    gate: { signingSecret: secret, requireSignature: true, clock },
    servicePrincipal: { id: PrincipalId.of("svc_orders"), kind: "service", permissions: [] },
    clock,
  });
}

async function send(r: Receivers, job: DeliveredJob, endpoint?: string): Promise<Response> {
  const app = compileApp({ routes: r.routes(), clock });
  if (!app.ok) throw new Error("compile");
  return new TestClient(app.value).send(deliver({ secret, at: clock.now() }, job, endpoint));
}

const job = (code: string, data?: string, dataOnly = false): DeliveredJob => ({
  id: "dj_1",
  code,
  ...(data !== undefined ? { data, contentType: "application/json" } : {}),
  dataOnly,
});

describe("receiving a declared job type", () => {
  it("runs the handler with the data decoded by the job type's schema", async () => {
    const r = receivers();
    const seen: unknown[] = [];
    r.onJob(BillingExport, (_ctx, d) => {
      seen.push(d.data);
      // typed: a payload of the schema's type
      const id: string | undefined = d.data?.invoiceId;
      assert.equal(typeof id, "string");
      return DispatchResults.ack();
    });
    const answer = await send(r, job("orders:billing:export", `{"invoiceId":"inv_1","amounts":[3,4]}`));
    assert.equal(answer.status, 200, await answer.text());
    const dataOnly = await send(r, job("orders:billing:export", `{"invoiceId":"inv_2"}`, true));
    assert.equal(dataOnly.status, 200);
    // a missing member is its zero value, as Go's decoding gives it
    assert.equal((await send(r, job("orders:billing:export", `{"amounts":[1]}`))).status, 200);
    assert.deepEqual(seen, [{ invoiceId: "inv_1", amounts: [3, 4] }, { invoiceId: "inv_2" }, { invoiceId: "", amounts: [1] }]);
  });

  it("answers data that does not decode as a typed pattern handler does: 422, reject", async () => {
    const r = receivers();
    let ran = false;
    r.onJob(BillingExport, () => {
      ran = true;
      return DispatchResults.ack();
    });
    for (const data of [`{"invoiceId":7}`, `{"amounts":["x"]}`, `{"invoiceId":"inv_1","extra":true}`, `[1]`, `"inv_1"`]) {
      const answer = await send(r, job("orders:billing:export", data));
      assert.equal(answer.status, 422, data);
      assert.equal(answer.headers.get("FlowCatalyst-Outcome"), "reject");
      const body = (await answer.json()) as { message: string };
      assert.equal(body.message, "the data of orders:billing:export does not decode into InvoiceExport");
    }
    assert.equal(ran, false);
    const unnamed = receivers();
    unnamed.onJob(Reminder, () => DispatchResults.ack());
    const answer = await send(unnamed, job("orders:billing:remind", `{"x":1}`));
    assert.equal(((await answer.json()) as { message: string }).message, "the data of orders:billing:remind does not decode into the payload schema of orders:billing:remind");
  });

  it("registers exactly the job type's code, never a family", async () => {
    const r = receivers();
    r.onJob(BillingExport, () => DispatchResults.ack());
    assert.deepEqual(r.dispatchPatterns(), ["orders:billing:export"]);
    const other = await send(r, job("orders:billing:export-all", `{"invoiceId":"inv_1"}`));
    assert.notEqual(other.status, 200);
  });

  it("is received on a named endpoint too, and the same job type on several endpoints is allowed", async () => {
    const r = receivers();
    const seen: string[] = [];
    r.onJob(BillingExport, () => {
      seen.push("default");
      return DispatchResults.ack();
    });
    r.onJobNamed("billing", BillingExport, () => {
      seen.push("billing");
      return DispatchResults.ack();
    });
    assert.equal((await send(r, job("orders:billing:export", `{"invoiceId":"inv_1"}`), "billing")).status, 200);
    assert.deepEqual(seen, ["billing"]);
    assert.throws(() => r.onJobNamed("Billing", Reminder, () => DispatchResults.ack()), { message: "dispatch endpoint 'Billing' is malformed: use [a-z0-9][a-z0-9._-]{0,63}" });
  });

  it("refuses a second handler on the same endpoint, another schema for the code, and an undeclared job type", () => {
    const r = receivers();
    r.onJob(BillingExport, () => DispatchResults.ack());
    assert.throws(() => r.onJob(BillingExport, () => DispatchResults.ack()), /Duplicate dispatch handler pattern 'orders:billing:export'/);
    assert.throws(() => r.onDispatch("orders:billing:export", () => DispatchResults.ack()), /Duplicate dispatch handler pattern/);
    const Other = jobType("orders:billing:export", Obj({ invoiceId: Str() }));
    assert.throws(
      () => r.onJobNamed("billing", Other, () => DispatchResults.ack()),
      { message: "job type 'orders:billing:export' is received on the default endpoint with InvoiceExport and cannot be received with another schema (the payload schema of orders:billing:export): one code has one payload schema" },
    );
    // the same schema under another declaration is the same payload type
    r.onJobNamed("billing", jobType("orders:billing:export", InvoiceExport), () => DispatchResults.ack());
    for (const fake of [undefined, { code: "orders:x", schema: InvoiceExport, payloadName: "x" }]) {
      assert.throws(() => r.onJob(fake as unknown as JobType<unknown>, () => DispatchResults.ack()), /not a declared job type/);
    }
  });

  it("refuses a code the definitions declared with another schema", () => {
    const r = receivers();
    r.declareJobTypes([BillingExport]);
    assert.throws(
      () => r.onJob(jobType("orders:billing:export", Obj({})), () => DispatchResults.ack()),
      /^Error: job type 'orders:billing:export' is declared in the definitions with InvoiceExport and cannot be received/,
    );
  });
});

describe("declaring a job type the receivers already take", () => {
  it("marks it declared and keeps its endpoints; another schema or an undeclared job type is refused", () => {
    const r = receivers();
    r.onJob(BillingExport, () => DispatchResults.ack());
    r.declareJobTypes([BillingExport]);
    assert.deepEqual(r.jobTypes().map((e) => [e.code, e.declared, e.endpoints]), [["orders:billing:export", true, [""]]]);
    assert.throws(
      () => r.declareJobTypes([jobType("orders:billing:export", Obj({}))]),
      { message: "job type 'orders:billing:export' is received on the default endpoint with InvoiceExport and cannot be declared with another schema (the payload schema of orders:billing:export): one code has one payload schema" },
    );
    assert.throws(() => r.declareJobTypes([undefined as unknown as JobType<unknown>]), /not a declared job type/);
  });
});

describe("the list of job types", () => {
  it("has one entry per code, sorted, with the endpoints and whether the definitions declared it", () => {
    const r = receivers();
    const Sent = jobType("orders:audit:archive", Obj({ day: Str() }), { payloadName: "ArchiveDay" });
    r.declareJobTypes([Sent, Reminder]);
    r.onJobNamed("billing", BillingExport, () => DispatchResults.ack());
    r.onJob(BillingExport, () => DispatchResults.ack());
    r.onJob(Reminder, () => DispatchResults.ack());
    r.onDispatch("orders:sales:*", () => DispatchResults.ack());
    assert.deepEqual(
      r.jobTypes().map((e) => [e.code, e.payloadName, e.declared, e.endpoints]),
      [
        ["orders:audit:archive", "ArchiveDay", true, []],
        ["orders:billing:export", "InvoiceExport", false, ["", "billing"]],
        ["orders:billing:remind", "the payload schema of orders:billing:remind", true, [""]],
      ],
    );
    assert.deepEqual(r.jobTypes()[0]?.payloadSchema, { type: "object", properties: { day: { type: "string" } }, additionalProperties: false, required: ["day"] });
  });

  it("is empty without job types", () => {
    const r = receivers();
    r.onDispatch("orders:*", () => DispatchResults.ack());
    assert.deepEqual(r.jobTypes(), []);
  });
});

describe("declaring the job types the application sends", () => {
  const validate = (jobTypes: readonly unknown[]): readonly string[] => {
    const v = validateDefinitionsCatalog({ application: "orders", jobTypes: jobTypes as JobType<unknown>[] });
    return v.ok ? [] : v.error;
  };

  it("takes the application's own codes", () => {
    const v = validateDefinitionsCatalog({ application: "orders", jobTypes: [BillingExport, Reminder] });
    assert.ok(v.ok);
    assert.deepEqual(v.value.jobTypes.map((t) => t.code), ["orders:billing:export", "orders:billing:remind"]);
    const none = validateDefinitionsCatalog({ application: "orders" });
    assert.ok(none.ok);
    assert.deepEqual(none.value.jobTypes, []);
  });

  it("refuses another application's code, a code declared twice and an undeclared job type", () => {
    assert.deepEqual(validate([jobType("billing:invoice:export", InvoiceExport)]), [
      "job type 'billing:invoice:export' must start with application 'orders': the platform creates a job only under the code of the application that sends it",
    ]);
    assert.deepEqual(validate([jobType("ordersx:export", InvoiceExport)]), [
      "job type 'ordersx:export' must start with application 'orders': the platform creates a job only under the code of the application that sends it",
    ]);
    assert.deepEqual(validate([BillingExport, jobType("orders:billing:export", InvoiceExport)]), ["duplicate job type 'orders:billing:export'"]);
    assert.deepEqual(validate([undefined]), ["job types: not a declared job type: declare it with jobType or parseJobType of @seroni/usecase"]);
  });
});

describe("the module's job types", () => {
  const transport: HttpTransport = {
    async send() {
      const headers = new Map<string, readonly string[]>([["content-type", ["application/json"]]]);
      return ok<TransportResponse>({ status: 200, headers, body: new TextEncoder().encode("{}") });
    },
  };
  const build = async (yaml: string, jobTypes: readonly JobType<unknown>[]) => {
    const app = App.declare({
      name: "jobtypes",
      fs: memoryFileSystem({ "config/application.yaml": yaml }),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: noopLogger(),
      clock,
    });
    const mod = app.module(FlowCatalystModule);
    const configured = await app.configure();
    if (!configured.ok) throw new Error(formatStartupError(configured.error));
    return mod.build(configured.value.boot, { transport, definitions: { jobTypes } });
  };
  const ENABLED = [
    "flowcatalyst:",
    "  base-url: https://platform.example.test",
    "  application: orders",
    "  client-id: orders-sa",
    "  client-secret: client-secret-test-only",
    "  receivers:",
    "    signing-secret: signing-secret-test-only",
    "",
  ].join("\n");
  const Sent = jobType("orders:audit:archive", Obj({ day: Str() }));

  it("lists the declared job types and those the receivers take", async () => {
    const built = await build(ENABLED, [Sent]);
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    built.value.receivers.onJob(BillingExport, () => DispatchResults.ack());
    assert.deepEqual(
      built.value.jobTypes().map((e) => [e.code, e.declared, e.endpoints]),
      [
        ["orders:audit:archive", true, []],
        ["orders:billing:export", false, [""]],
      ],
    );
  });

  it("fails the build for a refused declaration", async () => {
    const built = await build(ENABLED, [jobType("billing:invoice:export", InvoiceExport)]);
    assert.ok(!built.ok);
    assert.match(formatStartupError(built.error), /job type 'billing:invoice:export' must start with application 'orders'/);
  });

  it("declares none while the module is disabled, as for the other definitions", async () => {
    const built = await build("flowcatalyst:\n  enabled: false\n", [Sent]);
    if (!built.ok) return assert.fail(formatStartupError(built.error));
    assert.deepEqual(built.value.jobTypes(), []);
  });
});
