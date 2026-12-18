import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryLogger } from "@seroni/core";
import type { ClientTheme } from "@seroni/theme";
import { buildUi } from "../src/index.ts";
import { built, serve, testLook } from "./helpers.ts";
import { route } from "@seroni/http";
import { h } from "@seroni/views";
import type { Ui } from "../src/index.ts";

const links = (body: string): string[] => [...body.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1] as string);

const page = (ui: Ui): ReturnType<typeof route> =>
  route({ method: "GET", path: "/orders", module: "pages", auth: { context: true }, handler: (req, c) => ui.views.page(req, "Orders", h("p", null, "x"), { ctx: c.ctx }) });

const CLERK = { "x-principal": "prn_1" };

test("the theme and a client's override through the module", async () => {
  const seen: string[] = [];
  const { ui } = built("test", {
    theme: { name: "app-theme.css", body: ":root { --radius-md: 6px; }\n" },
    clientTheme: (ctx): ClientTheme => {
      seen.push(String(ctx.client));
      return { tokens: { root: { "--primary": "#1d4ed8" }, dark: { "--primary": "#60a5fa" } } };
    },
  });
  const client = serve([...ui.routes(), page(ui)]);
  const res = await client.get("/orders", CLERK);
  const got = links(await res.text());
  assert.equal(got.length, 3, got.join(" "));
  assert.ok(got[0]?.startsWith("/fw-ui/kit.css?v="));
  assert.ok(got[1]?.startsWith("/fw-ui/app-theme.css?v="));
  assert.ok(got[2]?.startsWith("/fw-ui/client/theme.css?v="));
  assert.deepEqual(seen, ["acme"], "the source was given the request's client");
  const css = await client.get(got[2] as string, CLERK);
  assert.equal(css.status, 200);
  assert.equal(await css.text(), ":root{--primary:#1d4ed8}\n.dark{--primary:#60a5fa}\n");
  // The stylesheet's route resolves the context: without a session there is no client, so no stylesheet.
  assert.equal((await client.get(got[2] as string)).status, 401);
});

test("without the options there is no route and no link", async () => {
  const { ui } = built("test");
  const client = serve([...ui.routes(), page(ui)]);
  assert.equal(links(await (await client.get("/orders", CLERK)).text()).length, 1);
  assert.equal((await client.get("/fw-ui/client/theme.css")).status, 404);
});

test("a document of a route without a Context gets no override, and a failing source is logged and skipped", async () => {
  let calls = 0;
  const { ui, logs } = built("test", {
    clientTheme: () => {
      calls += 1;
      throw new Error("settings are down");
    },
  });
  const noContext = await ui.views.page(new Request("http://localhost/"), "T", h("p", null, "x"));
  assert.equal(links(await noContext.text()).length, 1);
  assert.equal(calls, 0, "no source is called without a Context");
  const client = serve([...ui.routes(), page(ui)]);
  const res = await client.get("/orders", CLERK);
  assert.equal(res.status, 200);
  assert.equal(links(await res.text()).length, 1, "the page renders with the application's theme");
  assert.equal(calls, 1);
  assert.equal(logs.records.filter((r) => r.level === "warn" && r.msg === "ui: the client theme is not applied").length, 1);
});

test("a bad theme file fails the build", () => {
  const r = buildUi("test", memoryLogger(), { look: testLook, theme: { name: "app-theme.css", body: "body { color: red; }" } });
  assert.ok(!r.ok);
  if (!r.ok) {
    assert.equal(r.error.problems[0]?.module, "ui");
    assert.ok(r.error.problems[0]?.message.includes("app-theme.css"));
  }
});
