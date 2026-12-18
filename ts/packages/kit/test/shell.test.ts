import assert from "node:assert/strict";
import { test } from "node:test";
import { Assets, h, Views, type ViewsOptions } from "@seroni/views";
import { appShell, type AppShellProps } from "../src/appshell.ts";
import { kitLook } from "../src/look.ts";
import type { NavGroup } from "../src/nav.ts";

// Go views.WithShell + WithShellEdit + the client's brand (server-rendered-ui sections 18 rule 11 and 19), ported
// from go/ui/views views_test.go TestAShellEditChangesThatPageOnly and theme_test.go
// TestAClientsBrandFillsTheKitsShellUnlessTheShellHasOne.

const NAV: readonly NavGroup[] = [{ label: "Orders", key: "orders", items: [{ label: "Orders", href: "/orders", icon: "package" }] }];

function shellProps(): AppShellProps {
  return {
    logoHref: "/",
    nav: NAV,
    user: { name: "Ada", email: "ada@example.test", initials: "A" },
    version: "1.0.0",
    profileHref: "/profile",
    signOutAction: "/auth/logout",
  };
}

function views(o: Partial<ViewsOptions> = {}): Views {
  const a = Assets.load({});
  assert.ok(a.ok, a.ok ? "" : a.error);
  const v = Views.create(a.value, { look: kitLook, ...o });
  assert.ok(v.ok, v.ok ? "" : v.error);
  return v.value;
}

const get = (path: string, headers: Record<string, string> = {}): Request => new Request(`https://app.test${path}`, { headers });

test("a shell edit changes that page only, gets the shell's answer, and does nothing without a shell", async () => {
  const v = views({ shell: appShell(() => shellProps()) });
  const page = async (shellEdit?: (p: AppShellProps) => AppShellProps): Promise<string> =>
    (await v.page(get("/admin/users"), "Users", h("p", null, "users"), shellEdit === undefined ? {} : { shellEdit })).text();
  const plain = await page();
  let seen = "";
  const edited = await page((p) => {
    seen = p.user.name;
    return { ...p, nav: [{ label: "Admin", items: [{ label: "Users", href: "/admin/users", icon: "users", current: true }] }] };
  });
  assert.equal(seen, "Ada", "the edit gets the shell's answer");
  assert.ok(edited.includes('href="/admin/users"') && !edited.includes('href="/orders"') && edited.includes("Ada"), edited);
  assert.equal(await page((p) => p), plain, "an edit that changes nothing changes nothing");
  assert.ok(plain.includes('href="/orders"'));

  const bare = views();
  let called = false;
  const body = await (
    await bare.page(get("/x"), "X", h("p", null, "x"), {
      shellEdit: (p: AppShellProps) => {
        called = true;
        return p;
      },
    })
  ).text();
  assert.ok(!called && !body.includes("fc-sidebar"), "a shell edit without a shell ran or drew a shell");

  // a shell of the application's own (Go WithShellComponent) ignores the edit
  const own = views({ shell: () => (children) => h("div", { class: "own-shell" }, children) });
  let ownCalled = false;
  const ownBody = await (
    await own.page(get("/x"), "X", h("p", null, "x"), {
      shellEdit: (p: AppShellProps) => {
        ownCalled = true;
        return p;
      },
    })
  ).text();
  assert.ok(!ownCalled && ownBody.includes("own-shell"));
});

test("a client's brand fills the kit's shell unless the shell has one", async () => {
  const brand = { name: "Client One", logoUrl: "/brand/c1.png", logoHeight: 28 };
  const clientTheme = { source: async () => ({ brand }), report: () => undefined };
  const body = await (await views({ shell: appShell(() => shellProps()), clientTheme }).page(get("/orders"), "X", h("p", null, "x"))).text();
  assert.ok(body.includes('src="/brand/c1.png"') && body.includes('alt="Client One"'), body);
  assert.ok(!body.includes("client/theme.css"), "a brand without tokens linked a stylesheet");

  const ownBrand = appShell(() => ({ ...shellProps(), brand: { name: "Application", logoUrl: "/app.png" } }));
  const body2 = await (await views({ shell: ownBrand, clientTheme }).page(get("/orders"), "X", h("p", null, "x"))).text();
  assert.ok(!body2.includes("/brand/c1.png") && body2.includes('src="/app.png"'), body2);
});

test("the kit's shell fills the theme, the open section and the scroll offset from the cookies when its props leave them empty", async () => {
  const v = views({ shell: appShell(() => shellProps()) });
  const cookie = { Cookie: "fc_theme=dark; fc_nav=orders; fc_nav_scroll=120" };
  const filled = await (await v.page(get("/orders", cookie), "X", h("p", null, "x"))).text();
  const plain = await (await v.page(get("/orders"), "X", h("p", null, "x"))).text();
  assert.notEqual(filled, plain);
  assert.ok(filled.includes("120"), "the scroll offset is filled from fc_nav_scroll");
  // the props win over the cookies
  const fixed = views({ shell: appShell(() => ({ ...shellProps(), theme: "light", navScroll: 7 })) });
  const kept = await (await fixed.page(get("/orders", cookie), "X", h("p", null, "x"))).text();
  assert.ok(!kept.includes("120") && kept.includes("7"), "the props' navScroll wins");
});
