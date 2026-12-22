import assert from "node:assert/strict";
import { test } from "node:test";
import {
  closeDialogEvent,
  DatastarError,
  datastarAnswer,
  datastarLive,
  focusEvent,
  isDatastar,
  MAX_SIGNAL_BYTES,
  patchElementsEvent,
  patchSignalsEvent,
  patchSignalsJsonEvent,
  PING_EVENT,
  readSignals,
  redirectEvent,
  replaceUrlEvent,
} from "../src/ds.ts";

// The expected bytes are Go's (go/ui/ds/ds_test.go): the wire must be the same in every language.

test("patch-elements bytes", () => {
  assert.equal(patchElementsEvent(`<div id="a">hi</div>`), `event: datastar-patch-elements\ndata: elements <div id="a">hi</div>\n\n`);
  assert.equal(
    patchElementsEvent(`<div id="feed">\n    <span>1</span>\r\n</div>`),
    `event: datastar-patch-elements\ndata: elements <div id="feed">\ndata: elements     <span>1</span>\ndata: elements </div>\n\n`,
  );
  assert.equal(patchElementsEvent("<p>x</p>", { selector: "#feed" }), "event: datastar-patch-elements\ndata: selector #feed\ndata: elements <p>x</p>\n\n");
  assert.equal(patchElementsEvent(`<p id="a">héllo ☃</p>`), `event: datastar-patch-elements\ndata: elements <p id="a">héllo ☃</p>\n\n`);
  assert.equal(patchElementsEvent("a\rb"), "event: datastar-patch-elements\ndata: elements a\ndata: elements b\n\n");
});

test("every mode but outer is written", () => {
  for (const mode of ["inner", "replace", "prepend", "append", "before", "after"] as const) {
    assert.equal(patchElementsEvent(`<p id="a"></p>`, { mode }), `event: datastar-patch-elements\ndata: mode ${mode}\ndata: elements <p id="a"></p>\n\n`);
  }
  assert.ok(!patchElementsEvent(`<p id="a"></p>`, { mode: "outer" }).includes("mode"));
  assert.equal(patchElementsEvent("", { selector: "#a", mode: "remove" }), "event: datastar-patch-elements\ndata: selector #a\ndata: mode remove\n\n");
  assert.equal(patchElementsEvent(`<p id="a"></p>`, { mode: "remove" }), `event: datastar-patch-elements\ndata: mode remove\ndata: elements <p id="a"></p>\n\n`);
});

test("options, in the spec's order", () => {
  assert.equal(
    patchElementsEvent(`<p id="a"></p>`, { useViewTransition: true }),
    `event: datastar-patch-elements\ndata: useViewTransition true\ndata: elements <p id="a"></p>\n\n`,
  );
  assert.equal(
    patchElementsEvent(`<circle id="c"/>`, { namespace: "svg" }),
    `event: datastar-patch-elements\ndata: namespace svg\ndata: elements <circle id="c"/>\n\n`,
  );
  assert.ok(patchElementsEvent(`<m id="c"/>`, { namespace: "mathml" }).includes("data: namespace mathml\n"));
  assert.ok(!patchElementsEvent(`<p id="c"/>`, { namespace: "html" }).includes("namespace"));
  assert.equal(
    patchElementsEvent(`<p id="a"></p>`, { eventId: "evt-1", retryMs: 2500 }),
    `event: datastar-patch-elements\nid: evt-1\nretry: 2500\ndata: elements <p id="a"></p>\n\n`,
  );
  assert.ok(!patchElementsEvent(`<p id="a"></p>`, { retryMs: 1000 }).includes("retry"));
  assert.equal(
    patchElementsEvent(`<g id="a"/>`, { selector: "#t", mode: "inner", useViewTransition: true, namespace: "svg", eventId: "7", retryMs: 10 }),
    `event: datastar-patch-elements\nid: 7\nretry: 10\ndata: selector #t\ndata: mode inner\ndata: useViewTransition true\ndata: namespace svg\ndata: elements <g id="a"/>\n\n`,
  );
});

test("bad inputs are refused", () => {
  const cases: Record<string, () => string> = {
    "blank elements": () => patchElementsEvent("  "),
    "remove nothing": () => patchElementsEvent("", { mode: "remove" }),
    "selector newline": () => patchElementsEvent(`<p id="a"/>`, { selector: "a\nb" }),
    "event id newline": () => patchElementsEvent(`<p id="a"/>`, { eventId: "a\r\nevent: x" }),
    "negative retry": () => patchElementsEvent(`<p id="a"/>`, { retryMs: -1 }),
    "fractional retry": () => patchElementsEvent(`<p id="a"/>`, { retryMs: 1.5 }),
    "unknown mode": () => patchElementsEvent(`<p id="a"/>`, { mode: "sideways" as never }),
    "unknown namespace": () => patchElementsEvent(`<p id="a"/>`, { namespace: "xml" as never }),
    "blank selector": () => patchElementsEvent(`<p id="a"/>`, { selector: "  " }),
    "invalid signals": () => patchSignalsJsonEvent("{nope"),
    "signals event id": () => patchSignalsJsonEvent("{}", { eventId: "a\nb" }),
    "signals not JSON": () => patchSignalsEvent(undefined),
  };
  for (const [name, fn] of Object.entries(cases)) assert.throws(fn, DatastarError, name);
});

test("patch-signals bytes", () => {
  assert.equal(patchSignalsJsonEvent(`{"output":"x","show":true}`), `event: datastar-patch-signals\ndata: signals {"output":"x","show":true}\n\n`);
  assert.equal(
    patchSignalsJsonEvent(`{"a":1}`, { onlyIfMissing: true, eventId: "123", retryMs: 2000 }),
    `event: datastar-patch-signals\nid: 123\nretry: 2000\ndata: onlyIfMissing true\ndata: signals {"a":1}\n\n`,
  );
  assert.equal(patchSignalsJsonEvent(`{\n  "a": null\n}`), `event: datastar-patch-signals\ndata: signals {\ndata: signals   "a": null\ndata: signals }\n\n`);
  assert.equal(patchSignalsEvent({ n: 2, q: "abc" }), `event: datastar-patch-signals\ndata: signals {"n":2,"q":"abc"}\n\n`);
  assert.equal(patchSignalsEvent({ q: "<b>&" }), `event: datastar-patch-signals\ndata: signals {"q":"\\u003cb\\u003e\\u0026"}\n\n`);
  assert.equal(PING_EVENT, ": ping\n\n");
});

test("self-removing element bytes", () => {
  const head = "event: datastar-patch-elements\ndata: selector body\ndata: mode append\n";
  assert.equal(
    focusEvent("name-input"),
    `${head}data: elements <span hidden data-init="requestAnimationFrame(() =&gt; document.getElementById(&#39;name-input&#39;)?.focus()); el.remove()"></span>\n\n`,
  );
  assert.equal(closeDialogEvent("edit-dlg"), `${head}data: elements <span hidden data-init="document.getElementById(&#39;edit-dlg&#39;).close(); el.remove()"></span>\n\n`);
  assert.equal(
    replaceUrlEvent("/pools?q=a%20b&status=ACTIVE"),
    `${head}data: elements <span hidden data-init="history.replaceState(history.state, &#39;&#39;, &quot;/pools?q=a%20b\\u0026status=ACTIVE&quot;); el.remove()"></span>\n\n`,
  );
  assert.equal(
    redirectEvent("/login?returnTo=/x&a=<b>"),
    `${head}data: elements <span hidden data-init="window.location.assign(&quot;/login?returnTo=/x\\u0026a=\\u003cb\\u003e&quot;)"></span>\n\n`,
  );
});

test("focus and close-dialog refuse an id that is not valid; redirects refuse other origins", () => {
  for (const bad of ["", "1a", "a'b", "a b", "a);alert(1)//"]) {
    assert.throws(() => focusEvent(bad), DatastarError, bad);
    assert.throws(() => closeDialogEvent(bad), DatastarError, bad);
  }
  for (const bad of ["https://evil.example/", "//evil.example", "/\\evil.example", "javascript:alert(1)", "x", ""]) {
    assert.throws(() => redirectEvent(bad), DatastarError, bad);
    assert.throws(() => replaceUrlEvent(bad), DatastarError, bad);
  }
});

test("a Datastar request is told by its header, in any case", () => {
  assert.equal(isDatastar(new Request("http://h/x", { headers: { "Datastar-Request": "true" } })), true);
  assert.equal(isDatastar(new Request("http://h/x", { headers: { "datastar-request": "TRUE" } })), true);
  assert.equal(isDatastar(new Request("http://h/x", { headers: { "Datastar-Request": "1" } })), false);
  assert.equal(isDatastar(new Request("http://h/x")), false);
});

test("signals: the query for GET, HEAD and DELETE, the body otherwise", async () => {
  const q = encodeURIComponent(`{"q":"abc","status":"ACTIVE","n":3}`);
  for (const method of ["GET", "HEAD", "DELETE"]) {
    const r = await readSignals(new Request(`http://h/x?datastar=${q}`, { method }));
    assert.deepEqual(r, { ok: true, value: { q: "abc", status: "ACTIVE", n: 3 } }, method);
  }
  for (const method of ["POST", "PUT", "PATCH"]) {
    const r = await readSignals(new Request(`http://h/x?datastar=${encodeURIComponent(`{"q":"query"}`)}`, { method, body: `{"q":"body"}` }));
    assert.deepEqual(r, { ok: true, value: { q: "body" } }, method);
  }
  const bad: Record<string, Request> = {
    "get absent": new Request("http://h/x"),
    "get invalid": new Request("http://h/x?datastar=%7Bnope"),
    "get null": new Request("http://h/x?datastar=null"),
    "post no body": new Request("http://h/x", { method: "POST" }),
    "post empty": new Request("http://h/x", { method: "POST", body: "" }),
    "put blank": new Request("http://h/x", { method: "PUT", body: "  " }),
    "post invalid": new Request("http://h/x", { method: "POST", body: "not json" }),
    "post null": new Request("http://h/x", { method: "POST", body: "null" }),
  };
  for (const [name, req] of Object.entries(bad)) {
    const r = await readSignals(req);
    assert.equal(r.ok ? 0 : r.error.status, 400, name);
  }
  const big = `{"q":"${"a".repeat(MAX_SIGNAL_BYTES)}"}`;
  const r = await readSignals(new Request("http://h/x", { method: "POST", body: big }));
  assert.equal(r.ok ? 0 : r.error.status, 413);
  // a stream without a declared length is counted as it is read
  const chunk = new TextEncoder().encode("a".repeat(1 << 16));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent > MAX_SIGNAL_BYTES * 2) c.close();
      else {
        sent += chunk.byteLength;
        c.enqueue(chunk);
      }
    },
  });
  const s = await readSignals(new Request("http://h/x", { method: "POST", body, duplex: "half" } as RequestInit));
  assert.equal(s.ok ? 0 : s.error.status, 413);
  assert.ok(sent <= MAX_SIGNAL_BYTES + 2 * chunk.byteLength, `read ${sent} bytes`);
});

test("an answer is written whole after the handler ends; a refusal sends nothing", async () => {
  const req = new Request("http://h/x", { headers: { "Datastar-Request": "true" } });
  const res = await datastarAnswer(req, (s) => {
    s.write(patchElementsEvent(`<p id="a">1</p>`));
    s.write(patchSignalsJsonEvent(`{"n":2}`));
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "text/event-stream");
  assert.equal(res.headers.get("Cache-Control"), "no-cache");
  assert.equal(await res.text(), `event: datastar-patch-elements\ndata: elements <p id="a">1</p>\n\nevent: datastar-patch-signals\ndata: signals {"n":2}\n\n`);
  await assert.rejects(
    datastarAnswer(req, (s) => {
      s.write(patchElementsEvent(`<p id="a">1</p>`));
      throw new Error("render refused");
    }),
    /render refused/,
  );
  const kept = await datastarAnswer(req, () => undefined, true);
  assert.equal(kept.headers.get("Cache-Control"), "no-store");
});

test("a live answer sends each event as it is written and ends when the client leaves", async () => {
  const client = new AbortController();
  const req = new Request("http://h/x", { signal: client.signal });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let afterLeave: unknown;
  const res = datastarLive(req, async (s) => {
    s.write(patchElementsEvent(`<p id="a">1</p>`));
    await gate;
    try {
      s.write(PING_EVENT);
    } catch (e) {
      afterLeave = e;
      throw e;
    }
  });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), `event: datastar-patch-elements\ndata: elements <p id="a">1</p>\n\n`);
  client.abort();
  release();
  const end = await reader.read();
  assert.equal(end.done, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((afterLeave as Error | undefined)?.name, "ClientGone");
});

test("a live answer reports a handler error, not a client that left", async () => {
  const errors: unknown[] = [];
  const res = datastarLive(
    new Request("http://h/x"),
    (s) => {
      s.write(PING_EVENT);
      s.write(PING_EVENT);
      throw new Error("boom");
    },
    { onError: (e) => errors.push(e) },
  );
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  assert.equal((await reader.read()).done, false);
  assert.equal((await reader.read()).done, false, "what was written before the failure arrives");
  await assert.rejects(reader.read(), /boom/, "the body is not ended as a whole one");
  assert.equal((errors[0] as Error).message, "boom");
});
