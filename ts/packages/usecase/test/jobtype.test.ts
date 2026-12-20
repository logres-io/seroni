import assert from "node:assert/strict";
import { test } from "node:test";
import { Arr, Int, Obj, Opt, Str } from "@seroni/schema";
import { createDispatchJob, isJobType, jobType, parseJobType, validJobTypeCode, type JobOptions } from "../src/index.ts";

// Go's cases (go/usecase/jobtype_test.go): write-path contract section 7b.

const InvoiceExport = Obj({ invoiceId: Str(), amounts: Opt(Arr(Int())) });

test("a job type's code is checked where it is declared", () => {
  const refused = [
    "", "orders", "orders:", ":export", "Orders:billing:export", "1orders:export", "orders_x:export",
    "orders:billing:*", "*", "orders:*", "orders::export", "orders:billing:", "orders:bill ing",
    "orders:billing:export\n", "orders:billing/export", "orders:faktura:export-ü", `orders:${"x".repeat(249)}`,
  ];
  for (const code of refused) {
    const r = parseJobType(code, InvoiceExport);
    assert.ok(!r.ok && r.error.startsWith("invalid job type: ") && r.error.includes(JSON.stringify(code)), JSON.stringify(code));
    assert.throws(() => jobType(code, InvoiceExport), /^Error: invalid job type: /, JSON.stringify(code));
    assert.equal(validJobTypeCode(code), false);
  }
  for (const code of ["orders:export", "orders:billing:export", "orders:Billing.v2_x-y:export", "a:b", `orders:${"x".repeat(248)}`]) {
    const t = jobType(code, InvoiceExport);
    assert.equal(t.code, code);
    assert.equal(t.schema, InvoiceExport);
    assert.equal(isJobType(t), true);
  }
});

test("a job type's job is the string builder's job", () => {
  const exportJob = jobType("shop:billing:export-invoice", InvoiceExport);
  const payload = { invoiceId: "inv_1", amounts: [3, 4] };
  const cases: Record<string, JobOptions> = {
    none: {},
    all: {
      kind: "EVENT",
      source: "shop:billing",
      subject: "invoice/inv_1",
      externalId: "ext-1",
      messageGroup: "invoices",
      mode: "BLOCK_ON_ERROR",
      sequence: 2,
      timeoutSeconds: 30,
      maxRetries: 5,
      metadata: [["k", "v"]],
      queue: "HIGH_PRIORITY",
      idempotencyKey: "inv_1-export",
      dispatchPoolCode: "billing",
      connectionCode: "erp",
      scheduledFor: "2026-12-18T10:00:00.123456Z",
    },
  };
  for (const [name, options] of Object.entries(cases)) {
    const typed = exportJob.job("https://billing.example.com/export", payload, options);
    const plain = createDispatchJob({ ...options, code: "shop:billing:export-invoice", targetUrl: "https://billing.example.com/export", jsonPayload: payload });
    assert.ok(typed.ok && plain.ok, name);
    assert.deepEqual(typed.value, plain.value, name);
    assert.equal(typed.value.payload, `{"invoiceId":"inv_1","amounts":[3,4]}`);
    assert.equal(typed.value.payloadContentType, "application/json");
  }
});

test("a job type refuses a payload among the options", () => {
  const exportJob = jobType("shop:billing:export-invoice", InvoiceExport);
  for (const opt of [{ jsonPayload: {} }, { payloadText: "x" }, { contentType: "text/csv" }]) {
    const r = exportJob.job("https://billing.example.com/export", { invoiceId: "inv_9" }, opt as JobOptions);
    assert.ok(!r.ok && r.error.includes("cannot be given to job, whose payload is its argument"), JSON.stringify(opt));
  }
});

test("a job type's options are checked as the string builder checks them, with its words", () => {
  const exportJob = jobType("shop:billing:export-invoice", InvoiceExport);
  const bad: JobOptions[] = [{ sequence: 0 }, { mode: "SIDEWAYS" as never }, { idempotencyKey: " " }, { dispatchPoolId: "p1", dispatchPoolCode: "billing" }, { subject: "" }];
  for (const options of bad) {
    const typed = exportJob.job("https://billing.example.com/export", { invoiceId: "inv_1" }, options);
    const plain = createDispatchJob({ ...options, code: exportJob.code, targetUrl: "https://billing.example.com/export", jsonPayload: { invoiceId: "inv_1" } });
    assert.ok(!typed.ok && !plain.ok, JSON.stringify(options));
    assert.equal(typed.error, plain.error);
  }
  const target = exportJob.job("ftp://billing.example.com/export", { invoiceId: "inv_1" });
  assert.ok(!target.ok && target.error.includes("targetUrl"));
  // a payload that cannot be written as JSON is the string builder's error too
  const nan = jobType("shop:billing:ratio", Obj({ ratio: Int() })).job("https://billing.example.com/x", { ratio: Number.NaN });
  assert.ok(!nan.ok && nan.error.startsWith("dispatch job payload: "), nan.ok ? "" : nan.error);
});

test("only a declared job type is one", () => {
  assert.equal(isJobType({ code: "orders:x", schema: InvoiceExport, payloadName: "x", job: () => undefined }), false);
  assert.equal(isJobType(undefined), false);
  assert.equal(isJobType(null), false);
  const t = jobType("orders:x", InvoiceExport);
  assert.equal(Object.isFrozen(t), true);
  assert.equal(t.payloadName, "the payload schema of orders:x");
  assert.equal(jobType("orders:x", InvoiceExport, { payloadName: "InvoiceExport" }).payloadName, "InvoiceExport");
});
