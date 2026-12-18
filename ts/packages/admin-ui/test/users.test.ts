/**
 * The users page (Go `adminui_test.go`: the actions' permissions, the link shown once, the invite's field errors,
 * resend and revoke, the Afrikaans words). The operations are the real ones of `usersAdmin` (`@seroni/admin/platform`)
 * bound to the stand-in platform port, so the pages are tested against the wire the section produces.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { everything, newRig, perm, type Answer } from "./helpers.ts";

function expect(a: Answer, status: number, ...wants: string[]): void {
  assert.equal(a.status, status, a.body.slice(0, 600));
  for (const w of wants) assert.ok(a.body.includes(w), `the answer lacks ${JSON.stringify(w)}\n${a.body.slice(0, 4000)}`);
}

function expectNot(a: Answer, ...unwanted: string[]): void {
  for (const u of unwanted) assert.ok(!a.body.includes(u), `the answer has ${JSON.stringify(u)}`);
}

const reader = { permissions: [perm("users", "view")] };
const NEW_USER = { email: "cy@example.com", name: "Cy", clientId: "acme", roles: "orders:clerk" };

describe("the users page", () => {
  test("actions are shown only with their permission and refused without it", async () => {
    const rig = await newRig();
    const list = await rig.get("/admin/users", reader);
    expect(list, 200, "Ann Smith");
    expectNot(list, "admin-invite-open", 'id="admin-invite"');
    const drawer = await rig.call({ target: "/admin/users/u1", caller: reader, datastar: true });
    expect(drawer, 200, "Ann Smith", "The invitation has not been used yet.");
    expectNot(drawer, "admin-resend-email", "admin-resend-link", "admin-revoke-open");

    const all = await rig.get("/admin/users");
    expect(all, 200, "admin-invite-open", 'id="admin-invite"', 'value="orders:clerk"');
    const full = await rig.call({ target: "/admin/users/u1", caller: everything, datastar: true });
    expect(full, 200, "admin-resend-email", "admin-resend-link", "admin-revoke-open", "/admin/users/u1/revoke");

    // only resend: no revoke
    const partial = await rig.call({
      target: "/admin/users/u1",
      caller: { permissions: [perm("users", "view"), perm("users", "resend")] },
      datastar: true,
    });
    expect(partial, 200, "admin-resend-email");
    expectNot(partial, "admin-revoke-open");

    // every action route refuses without its permission and calls nothing
    const refused: readonly { readonly target: string; readonly form: Readonly<Record<string, string>> }[] = [
      { target: "/admin/users", form: NEW_USER },
      { target: "/admin/users/u1/resend", form: { link: "false" } },
      { target: "/admin/users/u1/revoke", form: {} },
    ];
    for (const c of refused) {
      expect(await rig.call({ method: "POST", caller: reader, ...c }), 403, "Not allowed.");
      expect(await rig.call({ method: "POST", caller: reader, datastar: true, ...c }), 200, "Not allowed.");
    }
    for (const call of ["POST /api/applications/{app}/users", "POST /api/applications/{app}/invitations/{userId}/resend", "DELETE /api/applications/{app}/invitations/{userId}"]) {
      assert.equal(rig.platform.count(call), 0, `${call} was called by a refused action`);
    }
  });

  test("a viewer without the invite permission has no role list read for the form", async () => {
    const rig = await newRig();
    await rig.get("/admin/users", reader);
    assert.equal(rig.platform.count("GET /api/roles"), 0);
    await rig.get("/admin/users");
    assert.equal(rig.platform.count("GET /api/roles"), 1);
    // a viewer who may invite but not read roles gets the comma-separated field
    const noRoles = await rig.get("/admin/users", { permissions: [perm("users", "view"), perm("users", "invite")] });
    expect(noRoles, 200, 'id="admin-invite-roles"', 'name="roles"');
    expectNot(noRoles, "admin-invite-role-0");
  });

  test("the filters choose the list: pending and expired invitations (searched here), inactive users, and an unknown value is dropped", async () => {
    const rig = await newRig();
    expect(await rig.get("/admin/users?show=PENDING"), 200, "Ann Smith");
    assert.equal(rig.platform.count("GET /api/applications/{app}/invitations"), 1);
    const none = await rig.get("/admin/users?show=PENDING&q=zzz");
    expect(none, 200, "No users match.");
    expectNot(none, 'id="row-u1"');
    expect(await rig.get("/admin/users?show=BOGUS"), 200, "Bob Jones");
    assert.equal(rig.platform.count("GET /api/applications/{app}/invitations"), 2);
    let inactive = "";
    const seen = await newRig({
      replace: {
        listAdminUsers: (input) => {
          inactive = String(input.query?.["active"]);
          return { status: 200, headers: new Headers(), body: JSON.stringify({ items: [] }), tooLarge: false };
        },
      },
    });
    await seen.get("/admin/users?show=INACTIVE");
    assert.equal(inactive, "false");
  });

  test("an invitation badge is a warning when it expired, and an inactive user says so", async () => {
    const rig = await newRig({
      replace: {
        listAdminUsers: () => ({
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({ items: [{ id: "u9", name: "Eve", email: "e@example.com", active: true, invitation: "EXPIRED" }, { id: "u8", name: "Fay", active: false }] }),
          tooLarge: false,
        }),
      },
    });
    const a = await rig.get("/admin/users");
    expect(a, 200, "EXPIRED", "Inactive");
  });

  test("a user's record shows its roles, sign-in and, with an invitation, the actions in a drawer and a page", async () => {
    const rig = await newRig();
    const page = await rig.get("/admin/users/u1");
    expect(page, 200, "<!DOCTYPE html>", "Ann Smith", "Password", "orders:clerk", 'id="admin-invitation-actions"', 'action="/admin/users/u1/resend"');
    // a user without an invitation has no invitation section
    const bob = await rig.get("/admin/users/u2");
    expectNot(bob, "admin-invitation-actions", "admin-revoke-open");
    expect(await rig.get("/admin/users/nobody"), 404, "there is no such user");
    const gone = await rig.call({ target: "/admin/users/nobody", caller: everything, datastar: true });
    expect(gone, 200, "there is no such user", '"adminSel":""');
  });

  test("a user's id is one encoded path segment in every link and action", async () => {
    const rig = await newRig({
      replace: {
        getAdminUser: () => ({
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({ id: "a/b?c", name: "Odd", email: "o@example.com", active: true, invitation: "PENDING" }),
          tooLarge: false,
        }),
      },
    });
    const a = await rig.get("/admin/users/a%2Fb%3Fc");
    expect(a, 200, 'action="/admin/users/a%2Fb%3Fc/resend"', 'action="/admin/users/a%2Fb%3Fc/revoke"');
  });
});

describe("the invitation link", () => {
  test("is shown once, never stored by the browser and never in the list", async () => {
    const rig = await newRig();
    const form = { ...NEW_USER, link: "on" };
    const a = await rig.call({ method: "POST", target: "/admin/users", caller: everything, datastar: true, form });
    expect(a, 200, rig.platform.link, "selector #admin-dialogs", "Invitation link created.", 'id="admin-list"');
    assert.equal(a.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(rig.platform.bodies.get("POST /api/applications/{app}/users"), {
      email: "cy@example.com",
      name: "Cy",
      clientId: "acme",
      roles: ["orders:clerk"],
      sendInvitation: false,
      returnInviteLink: true,
    });
    expectNot(await rig.get("/admin/users"), rig.platform.link);
    // natively: the page with the dialog open, no-store, and no redirect that would carry it
    const n = await rig.call({ method: "POST", target: "/admin/users", caller: everything, form });
    expect(n, 200, "<!DOCTYPE html>", rig.platform.link, 'id="admin-invite-link"');
    assert.equal(n.headers.get("Cache-Control"), "no-store");
    // an invitation by mail redirects with a key, never text
    const m = await rig.call({ method: "POST", target: "/admin/users", caller: everything, form: { ...NEW_USER, email: "di@example.com", name: "Di" } });
    assert.equal(m.status, 303);
    assert.equal(m.headers.get("Location"), "/admin/users?done=invited");
    assert.equal(m.headers.get("Cache-Control") ?? "", m.headers.get("Cache-Control") === "no-store" ? "no-store" : "");
    expect(await rig.get("/admin/users?done=invited"), 200, "Invitation sent.");
    expectNot(await rig.get("/admin/users?done=something-else"), "Invitation sent.", "Invitation sent again.");
  });

  test("an invite by mail by Datastar flashes the address and carries no link", async () => {
    const rig = await newRig();
    const a = await rig.call({ method: "POST", target: "/admin/users", caller: everything, datastar: true, form: NEW_USER });
    expect(a, 200, "Invitation sent.", "cy@example.com", 'id="admin-list"', "mode replace");
    expectNot(a, rig.platform.link);
    assert.notEqual(a.headers.get("Cache-Control"), "no-store");
  });

  test("the roles posted are split, trimmed and not repeated one after another", async () => {
    const rig = await newRig();
    await rig.call({ method: "POST", target: "/admin/users", caller: everything, form: { ...NEW_USER, roles: ["orders:clerk, orders:admin", "orders:admin", " "] } });
    const body = rig.platform.bodies.get("POST /api/applications/{app}/users") as { roles: string[] };
    assert.deepEqual(body.roles, ["orders:clerk", "orders:admin"]);
  });
});

describe("an invite the operation refuses", () => {
  test("puts the errors on the fields, keeps the values and answers 422 natively", async () => {
    const rig = await newRig();
    const form = { email: "", name: "Cy", clientId: "acme" };
    const a = await rig.call({ method: "POST", target: "/admin/users", caller: everything, datastar: true, form });
    expect(a, 200, 'id="admin-invite"', 'aria-invalid="true"', "admin-invite-email-err", 'value="Cy"');
    const n = await rig.call({ method: "POST", target: "/admin/users", caller: everything, form });
    expect(n, 422, "<!DOCTYPE html>", "admin-invite-email-err", 'value="Cy"', 'id="admin-invite-roles-err"');
    assert.equal(rig.platform.count("POST /api/applications/{app}/users"), 0);
  });

  test("a refusal without field details is the dialog's own error, and the status of a failure of the platform is kept", async () => {
    const fail = (status: number, error: string, message: string) => () => ({
      status,
      headers: new Headers(),
      body: JSON.stringify({ error, message }),
      tooLarge: false,
    });
    const rig = await newRig({ replace: { inviteAdminUser: fail(409, "EMAIL_EXISTS", "a user with this email already exists") } });
    const a = await rig.call({ method: "POST", target: "/admin/users", caller: everything, datastar: true, form: NEW_USER });
    expect(a, 200, "a user with this email already exists", 'id="admin-invite-error"');
    const n = await rig.call({ method: "POST", target: "/admin/users", caller: everything, form: NEW_USER });
    expect(n, 422, "a user with this email already exists", 'value="cy@example.com"');
    const forbidden = await newRig({ replace: { inviteAdminUser: fail(403, "CLIENT_NOT_AVAILABLE", "the client is not available to this application") } });
    assert.equal((await forbidden.call({ method: "POST", target: "/admin/users", caller: everything, form: NEW_USER })).status, 403);
    const down = await newRig({ replace: { inviteAdminUser: fail(502, "PLATFORM_ERROR", "the platform could not be reached") } });
    assert.equal((await down.call({ method: "POST", target: "/admin/users", caller: everything, form: NEW_USER })).status, 502);
  });

  test("a field's error text is escaped", async () => {
    const hostile = '"><script>alert(1)</script>';
    const rig = await newRig({
      replace: {
        inviteAdminUser: () => ({
          status: 400,
          headers: new Headers(),
          body: JSON.stringify({ error: "VALIDATION", message: "bad", details: { email: hostile } }),
          tooLarge: false,
        }),
      },
    });
    const n = await rig.call({ method: "POST", target: "/admin/users", caller: everything, form: NEW_USER });
    expect(n, 422);
    expectNot(n, hostile);
    assert.ok(n.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  });
});

describe("resend and revoke", () => {
  test("a resend with a link shows it once in the drawer's page, by mail redirects, and a revoke flashes", async () => {
    const rig = await newRig();
    const a = await rig.call({ method: "POST", target: "/admin/users/u1/resend", caller: everything, datastar: true, form: { link: "true" } });
    expect(a, 200, rig.platform.link, "selector #admin-drawer", "Invitation link created.", "2026-12-11T08:00:00Z");
    assert.equal(a.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(rig.platform.bodies.get("POST /api/applications/{app}/invitations/{userId}/resend"), { sendInvitation: false, returnInviteLink: true });
    // natively with a link: the user's page with the dialog, never a redirect
    const nl = await rig.call({ method: "POST", target: "/admin/users/u1/resend", caller: everything, form: { link: "true" } });
    expect(nl, 200, "<!DOCTYPE html>", rig.platform.link, 'id="admin-invite-link"', "Ann Smith");
    assert.equal(nl.headers.get("Cache-Control"), "no-store");
    const b = await rig.call({ method: "POST", target: "/admin/users/u1/resend", caller: everything, form: { link: "false" } });
    assert.equal(b.status, 303);
    assert.equal(b.headers.get("Location"), "/admin/users/u1?done=resent");
    expect(await rig.get("/admin/users/u1?done=resent"), 200, "Invitation sent again.");
    const c = await rig.call({ method: "POST", target: "/admin/users/u1/revoke", caller: everything, datastar: true, form: {} });
    expect(c, 200, "Invitation revoked.", "ann@example.com", "selector #admin-drawer");
    assert.equal(rig.platform.count("DELETE /api/applications/{app}/invitations/{userId}"), 1);
    const d = await rig.call({ method: "POST", target: "/admin/users/u1/revoke", caller: everything, form: {} });
    assert.equal(d.status, 303);
    assert.equal(d.headers.get("Location"), "/admin/users/u1?done=revoked");
  });

  test("a failed action is an error flash for Datastar and the failure's own page natively", async () => {
    const rig = await newRig({
      replace: {
        revokeAdminInvitation: () => ({
          status: 404,
          headers: new Headers(),
          body: JSON.stringify({ error: "INVITATION_NOT_FOUND", message: "there is no such invitation of this application" }),
          tooLarge: false,
        }),
      },
    });
    const a = await rig.call({ method: "POST", target: "/admin/users/u1/revoke", caller: everything, datastar: true, form: {} });
    expect(a, 200, "That could not be done.", "there is no such invitation of this application");
    const n = await rig.call({ method: "POST", target: "/admin/users/u1/revoke", caller: everything, form: {} });
    expect(n, 404, "there is no such invitation of this application", 'id="admin-failure"');
  });

  test("the user's id is not read from the query, and a user that cannot be read after the action is still a success", async () => {
    const rig = await newRig({
      replace: { getAdminUser: () => ({ status: 404, headers: new Headers(), body: JSON.stringify({ error: "USER_NOT_FOUND", message: "gone" }), tooLarge: false }) },
    });
    const a = await rig.call({ method: "POST", target: "/admin/users/u1/revoke", caller: everything, datastar: true, form: {} });
    expect(a, 200, "Invitation revoked.");
    expectNot(a, "selector #admin-drawer");
  });
});

describe("the words", () => {
  test("Afrikaans readers get the Afrikaans catalog", async () => {
    const rig = await newRig();
    const a = await rig.call({ target: "/admin/users", caller: everything, lang: "af" });
    expect(a, 200, 'lang="af"', "Gebruikers", "Terug na die toepassing", "Nooi gebruiker");
  });

  test("text is data: hostile names are escaped in the list, the drawer and the link dialog", async () => {
    const hostile = '"><script>alert(1)</script>';
    const rig = await newRig({
      replace: {
        listAdminUsers: () => ({
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({ items: [{ id: "x", name: hostile, email: hostile, roles: [hostile], invitation: hostile, active: true }] }),
          tooLarge: false,
        }),
        getAdminUser: () => ({
          status: 200,
          headers: new Headers(),
          body: JSON.stringify({ id: "x", name: hostile, email: hostile, roles: [hostile], invitation: "PENDING", active: true, clientId: hostile }),
          tooLarge: false,
        }),
      },
    });
    for (const a of [
      await rig.get("/admin/users"),
      await rig.get("/admin/users/x"),
      await rig.call({ target: "/admin/users/x", caller: everything, datastar: true }),
      await rig.call({ method: "POST", target: "/admin/users", caller: everything, form: { ...NEW_USER, name: hostile, link: "on" } }),
      await rig.call({ method: "POST", target: "/admin/users/x/resend", caller: everything, form: { link: "true" } }),
    ]) {
      expect(a, 200);
      expectNot(a, hostile);
    }
  });
});
