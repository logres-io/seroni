/**
 * The workflows pages (Go `workflows_test.go`, `TestAdminWorkflowsPageRendersListDiagramWaterfallAndGatedPayload`,
 * split into focused cases). The operations are the real ones of `@seroni/admin/workflows`, bound to a stand-in
 * `WorkflowsAdminPort` (`FakeWorkflows` in `helpers.ts`), served over the real HTTP stack with the real kit.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FakeWorkflows, newRig, perm, type Answer, type Caller, type Rig } from "./helpers.ts";

function expect(a: Answer, status: number, ...wants: string[]): void {
  assert.equal(a.status, status, a.body.slice(0, 600));
  for (const w of wants) assert.ok(a.body.includes(w), `the answer lacks ${JSON.stringify(w)}\n${a.body.slice(0, 3000)}`);
}

function expectNot(a: Answer, ...unwanted: string[]): void {
  for (const u of unwanted) assert.ok(!a.body.includes(u), `the answer has ${JSON.stringify(u)}`);
}

const viewOnly: Caller = { permissions: [perm("workflows", "view")] };
const operator: Caller = {
  permissions: [perm("workflows", "view"), perm("workflows", "inspect-payload"), perm("workflows", "retry"), perm("workflows", "cancel")],
};

const post = (rig: Rig, target: string, caller: Caller, form = "", datastar = false) =>
  rig.call({ method: "POST", target, caller, form, datastar });

/** The count of every operation of the stand-in module that a page could have called. */
function touched(w: FakeWorkflows): number {
  return [...w.calls.values()].reduce((a, b) => a + b, 0);
}

describe("the list", () => {
  test("renders the run row with its state and a link that opens the drawer", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows", viewOnly);
    expect(a, 200, "approve-expense (wfr_01TEST)", 'data-id="wfr_01TEST"', 'href="/admin/workflows/wfr_01TEST"', 'id="row-wfr_01TEST"', "FAILED", "payout");
    expect(a, 200, 'id="admin-filters"', 'id="admin-filter-attr"', 'placeholder="key=value"', 'id="admin-drawer"');
  });

  test("filters are shown with their values, and the list keeps them", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows?state=FAILED&workflow=approve", viewOnly);
    expect(a, 200, 'value="FAILED"', 'value="approve"');
  });

  test("a run's id is one encoded path segment and its names are text", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows", viewOnly);
    // Go's PathEscape keeps &, which the attribute writes as &amp;
    expect(a, 200, 'href="/admin/workflows/wfr_x%3Cb%3E&amp;y"', "&lt;i&gt;wf&lt;/i&gt;");
    expectNot(a, "<i>wf</i>", "wfr_x<b>");
    const d = await rig.get("/admin/workflows/wfr_x%3Cb%3E%26y", viewOnly);
    expect(d, 200, "&lt;i&gt;wf&lt;/i&gt;");
    expectNot(d, "<i>wf</i>");
  });

  test("a failed list keeps the toolbar and shows the alert", async () => {
    const rig = await newRig();
    rig.workflows.fail.set("list", { status: 400, code: "INVALID_CURSOR", message: "the cursor is not one this server gave" });
    const a = await rig.get("/admin/workflows?workflow=zz", viewOnly);
    expect(a, 200, 'id="admin-failure"', 'id="admin-filters"', 'value="zz"', "the cursor is not one this server gave");
    expectNot(a, 'id="admin-workflows"');
  });

  test("a done flash comes with the list; a key the page does not know shows none", async () => {
    const rig = await newRig();
    expect(await rig.get("/admin/workflows?done=retried", viewOnly), 200, "Workflow queued for retry.");
    expect(await rig.get("/admin/workflows?done=woken", viewOnly), 200, "Wake-up queued for workflow.");
    expect(await rig.get("/admin/workflows?done=cancelled", viewOnly), 200, "Cancellation requested for workflow.");
    for (const key of ["%3Cb%3E", "nope", "retried%20"]) {
      const a = await rig.get(`/admin/workflows?done=${key}`, viewOnly);
      expect(a, 200);
      expectNot(a, "Workflow queued", "Wake-up queued", "Cancellation requested");
    }
  });

  test("Afrikaans readers get the Afrikaans words", async () => {
    const rig = await newRig();
    const a = await rig.call({ target: "/admin/workflows", caller: viewOnly, lang: "af" });
    expectNot(a, "No workflow runs match.");
    assert.ok(!a.body.includes("Durable workflow runs"), "the subtitle is English");
  });
});

describe("a run", () => {
  test("shows the diagram and the waterfall, and a view-only viewer sees no action", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows/wfr_01TEST", viewOnly);
    expect(a, 200, "<fc-diagram", "stateDiagram-v2", 'data-bundle="/fw-ui/mermaid.min.js', "/fw-ui/fc-diagram.js", 'id="admin-wf-transitions"', "420ms");
    expectNot(a, "/payload", "/retry", "/wake", "/cancel");
    // a failed run shows its error as an error, and no cancel reason
    expect(a, 200, "border-destructive/50 text-destructive", "bank down", "STEP_FAILED");
    expectNot(a, "#i-ban");
    assert.equal(rig.workflows.count("payload"), 0);
  });

  test("a run without a diagram or transitions shows neither", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows/wfr_05COMPLETED", viewOnly);
    expect(a, 200, "No transitions recorded yet.");
    expectNot(a, "<fc-diagram");
  });

  test("a cancelled run shows the reason it was cancelled for: escaped, neutral, not an error", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows/wfr_02CANCELLED", viewOnly);
    const escaped = "Duplicate of &lt;b&gt;wfr_01TEST&lt;/b&gt; &amp; &#34;safe&#34; to stop";
    expect(a, 200, escaped);
    expectNot(a, "<b>wfr_01TEST</b>", "border-destructive/50 text-destructive");
    const at = a.body.indexOf(escaped);
    const alert = a.body.slice(a.body.lastIndexOf('<div class="grid w-full', at), at);
    assert.ok(alert.includes("border-border text-foreground") && !alert.includes("destructive") && alert.includes("#i-ban") && alert.includes(">Reason<"), alert);
  });

  test("a run asked to stop and not stopped yet shows its reason too", async () => {
    const rig = await newRig();
    expect(await rig.get("/admin/workflows/wfr_03STOPPING", viewOnly), 200, "No longer needed", "#i-ban");
  });

  test("no reason given, or a run that was not cancelled: no alert", async () => {
    const rig = await newRig();
    for (const id of ["wfr_04NOREASON", "wfr_05COMPLETED"]) {
      const a = await rig.get(`/admin/workflows/${id}`, viewOnly);
      expect(a, 200);
      expectNot(a, "#i-ban", "stale reason", '<div class="grid w-full');
    }
  });

  test("active waits show the assignee, the principal before the role, and the timeout", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows/wfr_06WAITING", viewOnly);
    expect(a, 200, 'id="admin-wf-waits"', "tok-1", "orders:approver", "tok-2", "usr_ann", 'datetime="2026-12-19T09:00:00Z"');
  });

  test("a record is a drawer patch for Datastar", async () => {
    const rig = await newRig();
    const p = await rig.call({ target: "/admin/workflows/wfr_01TEST", caller: viewOnly, datastar: true });
    expect(p, 200, "selector #admin-drawer", "mode inner", "<fc-diagram", '"adminSel":"wfr_01TEST"');
    expectNot(p, "<!DOCTYPE html>");
  });

  test("a run that is not found is a flash in the drawer and a 404 page", async () => {
    const rig = await newRig();
    const p = await rig.call({ target: "/admin/workflows/nobody", caller: viewOnly, datastar: true });
    expect(p, 200, "Workflow run not found", '"adminSel":""');
    assert.equal((await rig.get("/admin/workflows/nobody", viewOnly)).status, 404);
  });
});

describe("actions are shown only with their permission", () => {
  test("an operator sees retry and the payload reveal on a failed run", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/workflows/wfr_01TEST", operator);
    expect(a, 200, 'action="/admin/workflows/wfr_01TEST/retry"', 'action="/admin/workflows/wfr_01TEST/payload"', "Retry run", "Reveal payload");
    expect(a, 200, "data-on:submit__prevent=\"@post(el.action, {contentType: &#39;form&#39;, retryMaxCount: 0})\"");
    expectNot(a, "/wake", "/cancel"); // a failed run is over: nothing to wake or cancel
  });

  test("a run that is open offers wake and cancel, and cancel is gone once a stop is asked for", async () => {
    const rig = await newRig();
    const open = await rig.get("/admin/workflows/wfr_06WAITING", operator);
    expect(open, 200, 'action="/admin/workflows/wfr_06WAITING/wake"', 'action="/admin/workflows/wfr_06WAITING/cancel"');
    expectNot(open, "/retry");
    const stopping = await rig.get("/admin/workflows/wfr_03STOPPING", operator);
    expect(stopping, 200, "/wake");
    expectNot(stopping, "/cancel");
    const done = await rig.get("/admin/workflows/wfr_05COMPLETED", operator);
    expectNot(done, "/wake", "/cancel", "/retry");
    expect(done, 200, "/payload");
  });

  test("a purged failed run cannot be retried", async () => {
    const rig = await newRig();
    expectNot(await rig.get("/admin/workflows/wfr_07PURGED", operator), "/retry");
  });

  test("each action has its own permission; wake takes retry's", async () => {
    const rig = await newRig();
    const only = (action: string): Caller => ({ permissions: [perm("workflows", "view"), perm("workflows", action)] });
    const retryOnly = await rig.get("/admin/workflows/wfr_06WAITING", only("retry"));
    expect(retryOnly, 200, "/wake");
    expectNot(retryOnly, "/cancel", "/payload");
    const cancelOnly = await rig.get("/admin/workflows/wfr_06WAITING", only("cancel"));
    expect(cancelOnly, 200, "/cancel");
    expectNot(cancelOnly, "/wake", "/payload", "/retry");
    const inspectOnly = await rig.get("/admin/workflows/wfr_06WAITING", only("inspect-payload"));
    expect(inspectOnly, 200, "/payload");
    expectNot(inspectOnly, "/wake", "/cancel", "/retry");
  });

  test("a viewer without the permission is refused and the operation is not called", async () => {
    const rig = await newRig();
    for (const [target, action] of [
      ["/admin/workflows/wfr_01TEST/retry", "retry"],
      ["/admin/workflows/wfr_06WAITING/wake", "retry"],
      ["/admin/workflows/wfr_06WAITING/cancel", "cancel"],
      ["/admin/workflows/wfr_01TEST/payload", "inspect-payload"],
    ] as const) {
      // a viewer with every permission but this action's is refused as much as one with the view permission only
      const allButThis: Caller = { permissions: operator.permissions.filter((p) => !p.endsWith(`:${action}`)) };
      for (const caller of [viewOnly, allButThis]) {
        const a = await post(rig, target, caller, "reason=x");
        expect(a, 403, 'id="admin-refused"');
        const p = await post(rig, target, caller, "reason=x", true);
        expect(p, 200, "datastar-patch-elements", "flash");
      }
    }
    assert.equal(touched(rig.workflows), 0, "an operation was called");
    // a viewer without even the section's permission is refused too
    assert.equal((await post(rig, "/admin/workflows/wfr_01TEST/retry", { permissions: [] })).status, 403);
    assert.equal(touched(rig.workflows), 0);
  });
});

describe("the payload", () => {
  test("is revealed with no-store, on the page and as a patch", async () => {
    const rig = await newRig();
    const a = await post(rig, "/admin/workflows/wfr_01TEST/payload", operator);
    expect(a, 200, 'id="admin-wf-payload"', "Workflow payload", "Input", "500", "Output", "two", "<fc-diagram");
    // Go's markup: each part pretty-printed in a code block
    expect(a, 200, '<pre class="fc-code-block mt-1"><code>{');
    assert.equal(a.headers.get("Cache-Control"), "no-store");
    expectNot(a, "Pinned flags"); // null: there is none
    const p = await post(rig, "/admin/workflows/wfr_01TEST/payload", operator, "", true);
    expect(p, 200, "selector #admin-dialogs", "mode inner", 'id="admin-wf-payload"', "500");
    assert.equal(p.headers.get("Cache-Control"), "no-store");
    assert.equal(rig.workflows.count("payload"), 2);
  });

  test("a purged run says so and shows no data", async () => {
    const rig = await newRig();
    const a = await post(rig, "/admin/workflows/wfr_07PURGED/payload", operator);
    expect(a, 200, "Payload data was purged when this run finished.");
    expectNot(a, "Input");
  });

  test("a failure is an alert on the page and an error flash for Datastar, never cached", async () => {
    const rig = await newRig();
    rig.workflows.fail.set("payload", { status: 404, code: "WORKFLOW_NOT_FOUND", message: "workflow run not found" });
    const a = await post(rig, "/admin/workflows/wfr_01TEST/payload", operator);
    expect(a, 404, 'id="admin-failure"');
    assert.equal(a.headers.get("Cache-Control"), "no-store");
    const p = await post(rig, "/admin/workflows/wfr_01TEST/payload", operator, "", true);
    expect(p, 200, "That could not be done.");
    assert.equal(p.headers.get("Cache-Control"), "no-store");
  });

  test("a run that is gone shows the detail's failure", async () => {
    const rig = await newRig();
    assert.equal((await post(rig, "/admin/workflows/nobody/payload", operator)).status, 404);
  });
});

describe("retry, wake and cancel", () => {
  test("a form post is sent back to the list with a done key, and the reason goes to the operation trimmed", async () => {
    const rig = await newRig();
    const a = await post(rig, "/admin/workflows/wfr_01TEST/retry", operator, "reason=%20fixed%20by%20hand%20");
    assert.equal(a.status, 303);
    assert.equal(a.headers.get("Location"), "/admin/workflows?done=retried");
    assert.equal(rig.workflows.count("retry"), 1);
    assert.deepEqual(rig.workflows.reasons, ["retry:fixed by hand"]);
    const c = await post(rig, "/admin/workflows/wfr_06WAITING/cancel", operator, "reason=stop");
    assert.equal(c.headers.get("Location"), "/admin/workflows?done=cancelled");
    assert.deepEqual(rig.workflows.reasons, ["retry:fixed by hand", "cancel:stop"]);
    const w = await post(rig, "/admin/workflows/wfr_06WAITING/wake", operator);
    assert.equal(w.headers.get("Location"), "/admin/workflows?done=woken");
    assert.equal(rig.workflows.count("wake"), 1);
  });

  test("a post without a form still acts, with no reason", async () => {
    const rig = await newRig();
    assert.equal((await post(rig, "/admin/workflows/wfr_01TEST/retry", operator)).status, 303);
    assert.deepEqual(rig.workflows.reasons, ["retry:"]);
  });

  test("a reason the operation refuses is a failure shown with its message", async () => {
    const rig = await newRig();
    const a = await post(rig, "/admin/workflows/wfr_01TEST/cancel", operator, `reason=${"x".repeat(501)}`);
    expect(a, 400, 'id="admin-failure"');
    assert.equal(rig.workflows.count("cancel"), 0);
  });

  test("an action for Datastar refreshes the drawer and flashes the outcome", async () => {
    const rig = await newRig();
    const p = await post(rig, "/admin/workflows/wfr_01TEST/retry", operator, "reason=ok", true);
    expect(p, 200, "selector #admin-drawer", "mode inner", "<fc-diagram", "Workflow queued for retry.");
    expectNot(p, "<!DOCTYPE html>");
    assert.equal(rig.workflows.count("detail"), 1);
  });

  test("a failed action is an error flash and the drawer is left alone", async () => {
    const rig = await newRig();
    rig.workflows.fail.set("retry", { status: 422, code: "WORKFLOW_NOT_FAILED", message: "only failed non-purged runs can be retried" });
    const p = await post(rig, "/admin/workflows/wfr_05COMPLETED/retry", operator, "", true);
    expect(p, 200, "only failed non-purged runs can be retried");
    expectNot(p, "selector #admin-drawer");
    const a = await post(rig, "/admin/workflows/wfr_05COMPLETED/retry", operator);
    expect(a, 422, "only failed non-purged runs can be retried", 'id="admin-failure"');
  });

  test("a run that is gone is a failure, not a redirect", async () => {
    const rig = await newRig();
    assert.equal((await post(rig, "/admin/workflows/nobody/wake", operator)).status, 404);
  });

  test("a generic 5xx shows the generic sentence, never the cause", async () => {
    const rig = await newRig();
    rig.workflows.fail.set("wake", { status: 500, code: "INTERNAL", message: "db at 10.0.0.1 refused" });
    const a = await post(rig, "/admin/workflows/wfr_06WAITING/wake", operator);
    assert.ok(a.status >= 500, String(a.status));
    expectNot(a, "10.0.0.1");
  });
});

test("a payload part is Go's prettyAny: MarshalIndent with keys in Go's order and HTML characters escaped", async () => {
  const { prettyAny } = await import("../src/sections/workflows.ts");
  const input = String.raw`{"z":1,"a":{"y":[1,2.5,1e21,1e-7,true,null,"<script>&</script>"],"b":"\u2028\u2029"},"\ud83d\ude00":"astral","\uffff":"bmp","__proto__":{"x":0},"":[],"e":{}}`;
  // what Go answered (go/ui/fwui/adminui prettyAny, run 2026-12-18)
  const go = "{\n  \"\": [],\n  \"__proto__\": {\n    \"x\": 0\n  },\n  \"a\": {\n    \"b\": \"\\u2028\\u2029\",\n    \"y\": [\n      1,\n      2.5,\n      1e+21,\n      1e-7,\n      true,\n      null,\n      \"\\u003cscript\\u003e\\u0026\\u003c/script\\u003e\"\n    ]\n  },\n  \"e\": {},\n  \"z\": 1,\n  \"\uffff\": \"bmp\",\n  \"\ud83d\ude00\": \"astral\"\n}";
  assert.equal(prettyAny(JSON.parse(input)), go);
  assert.equal(prettyAny(null), "");
  assert.equal(prettyAny(undefined), "");
});

test("a run with a correlation id links to its activity, now that the activity page is served", async () => {
  const rig = await newRig();
  const a = await rig.get("/admin/workflows/wfr_01TEST", operator);
  expect(a, 200, 'href="/admin/activity?correlationId=corr_42"');
});
