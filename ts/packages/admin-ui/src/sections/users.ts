/**
 * The `users` section's page (Go `users.go` and `users.templ`): the people who hold the application's roles and their
 * invitations. The list with its filters, the user's drawer or page, the invite dialog (a form: the operation's field
 * errors go on the fields), the invitation link shown once, and resend and revoke.
 *
 * An invitation link is a credential: it is in an answer only when asked for, that answer is `Cache-Control:
 * no-store`, it is shown in a dialog that removes itself when closed, and it is in no list. Every URL here is a known
 * prefix and an encoded id (`recordHref`); every Datastar expression is a constant of the kit.
 */
import {
  Button,
  Checkbox,
  ConfirmDialog,
  CursorPager,
  DataTable,
  DetailField,
  Dialog,
  DrawerContent,
  Field,
  FilterSelect,
  FormDialog,
  FormSection,
  Input,
  LocalTime,
  PageHeader,
  Switch,
  TableToolbar,
  TD,
  TR,
  CLOSE_DIALOG,
  SUBMIT_CONFIRM,
  SUBMIT_FORM,
  openModal,
  tagValues,
  type BadgeVariant,
} from "@seroni/kit";
import { fragment, h, id, isDatastar, type Child, type Flash, type Html } from "@seroni/views";
import { badge, closeButton, drawerFrame, drawerSignalAttrs, emptyIf, failureAlert, instantOf, recordLink, toolbar } from "../components.ts";
import { DIALOGS_ID, DRAWER_BODY_ID, DRAWER_ID, DRAWER_SIGNAL, LIST_REGION_ID } from "../ids.ts";
import { USERS, sectionPath, type AdminFailure, type Kernel, type SectionPage, type Translate, type Viewer } from "../kernel.ts";
import { ListQuery, readList, recordHref, rowId, withSummary } from "../lists.ts";
import { readInvitation, readInviteResult, readResendResult, readUser, type InvitationView, type InviteBody, type InviteResultView, type ResendBody, type ResendResultView, type UserView } from "../wire-users.ts";
import { readPage, readRole, type PageOf, type RoleView } from "../wire.ts";

/** The users page's operations. */
const OP_LIST = "listAdminUsers";
const OP_GET = "getAdminUser";
const OP_INVITATIONS = "listAdminInvitations";
const OP_INVITE = "inviteAdminUser";
const OP_RESEND = "resendAdminInvitation";
const OP_REVOKE = "revokeAdminInvitation";
const OP_ROLES = "listAdminRoles";

/** The ids of the users page's dialogs. */
const INVITE_DIALOG_ID = "admin-invite";
const REVOKE_DIALOG_ID = "admin-revoke";
const LINK_DIALOG_ID = "admin-invite-link";

const SHOW_CHOICES: readonly string[] = ["PENDING", "EXPIRED", "INACTIVE"];

/** One row of the users page, whichever list it came from. */
interface UserRow {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly clientId: string;
  readonly roles: readonly string[];
  readonly invitation: string;
  readonly inactive: boolean;
}

/** The invite dialog's state: the values, the roles to choose from and the errors. */
interface InviteForm {
  readonly open: boolean;
  readonly email: string;
  readonly name: string;
  readonly clientId: string;
  readonly roles: readonly string[];
  readonly asLink: boolean;
  /** The application's roles; empty: a comma-separated field. */
  readonly choices: readonly RoleView[];
  /** Field name to message (a map: the names come from the wire). */
  readonly errors: ReadonlyMap<string, string>;
  readonly formError: string;
}

const EMPTY_FORM: InviteForm = {
  open: false,
  email: "",
  name: "",
  clientId: "",
  roles: [],
  asLink: false,
  choices: [],
  errors: new Map(),
  formError: "",
};

/** What the users page renders. */
interface UsersModel {
  readonly query: ListQuery;
  readonly rows: readonly UserRow[];
  readonly next: string;
  readonly failure: AdminFailure | undefined;
  readonly canInvite: boolean;
  readonly invite: InviteForm;
  readonly done: string;
  /** An invitation link to show once, and the name of the person it is for. */
  readonly link: string;
  readonly linkFor: string;
}

/** What the user's drawer may offer. */
interface UserActions {
  readonly canResend: boolean;
  readonly canRevoke: boolean;
}

/** A role without the application prefix (`orders:admin` is `admin`). */
function shortRole(role: string): string {
  const i = role.indexOf(":");
  return i < 0 ? role : role.slice(i + 1);
}

function invitationVariant(status: string): BadgeVariant {
  return status === "EXPIRED" ? "warn" : "info";
}

/** The text of an instant from the wire for the kit's `LocalTime`; nothing for an absent or malformed one. */
function localTime(text: string, empty?: string): Html {
  const at = instantOf(text);
  return LocalTime({ ...(at !== undefined ? { at } : {}), ...(empty !== undefined ? { empty } : {}) });
}

// ---- the list -------------------------------------------------------------------------------------------

function usersFilters(t: Translate, q: ListQuery): Html {
  return FilterSelect({
    name: "show",
    label: t("admin.users.show"),
    placeholder: t("admin.users.show.any"),
    selected: q.get("show"),
    autoSubmit: true,
    options: [
      { value: "PENDING", label: t("admin.users.show.PENDING") },
      { value: "EXPIRED", label: t("admin.users.show.EXPIRED") },
      { value: "INACTIVE", label: t("admin.users.show.INACTIVE") },
    ],
  });
}

function inviteButton(t: Translate): Html {
  return Button({ variant: "primary", icon: "user-plus", attrs: { id: id("admin-invite-open"), ...openModal(INVITE_DIALOG_ID) } }, t("admin.users.invite"));
}

function usersPage(t: Translate, m: UsersModel): Html {
  return h(
    "div",
    drawerSignalAttrs(),
    PageHeader({
      title: t("admin.section.users.title"),
      subtitle: t("admin.users.subtitle"),
      ...(m.canInvite ? { actions: inviteButton(t) } : {}),
    }),
    usersList(t, m),
    drawerFrame(t, t("admin.users.drawer")),
    m.canInvite ? inviteDialog(t, m.invite) : null,
    m.link !== "" ? linkDialog(t, m.link, m.linkFor, "") : null,
  );
}

function usersList(t: Translate, m: UsersModel): Html {
  return h(
    "div",
    { id: id(LIST_REGION_ID), class: "flex flex-col gap-4" },
    TableToolbar(toolbar(m.query, t("admin.users.search"), usersFilters(t, m.query))),
    m.failure !== undefined
      ? failureAlert(t, m.failure)
      : fragment(
          DataTable(
            {
              id: "admin-users",
              bodyId: "admin-rows",
              columns: [
                { label: t("admin.users.name") },
                { label: t("admin.users.email") },
                { label: t("admin.users.roles") },
                { label: t("admin.users.invitation") },
              ],
              empty: emptyIf(m.rows.length === 0, t("admin.users.empty")),
            },
            ...m.rows.map((u) =>
              TR(
                { id: `row-${rowId(u.id)}` },
                TD({}, recordLink(recordHref(m.query.path, u.id), u.id, u.name)),
                TD({}, u.email),
                TD({ class: "text-sm" }, u.roles.map(shortRole).join(", ")),
                TD(
                  {},
                  u.invitation !== ""
                    ? badge(invitationVariant(u.invitation), u.invitation)
                    : u.inactive
                      ? h("span", { class: "fc-muted text-sm" }, t("admin.users.inactive"))
                      : null,
                ),
              ),
            ),
          ),
          CursorPager(withSummary(t, m.query.pager(m.next), m.rows.length)),
        ),
  );
}

// ---- the invite dialog and the link dialog ---------------------------------------------------------------

/** The id of a field's error element, when the field has an error (the control's `aria-describedby`). */
function describedBy(f: InviteForm, field: string): string | undefined {
  return f.errors.has(field) ? `admin-invite-${field}-err` : undefined;
}

function inviteDialog(t: Translate, f: InviteForm): Html {
  const err = (field: string): string => f.errors.get(field) ?? "";
  const control = (field: string, label: string, name: string, value: string, maxlength: string, extra: { readonly description?: string } = {}): Html =>
    Field(
      { label, for: `admin-invite-${field}`, ...(extra.description !== undefined ? { description: extra.description } : {}), error: err(field), required: true },
      Input({
        id: `admin-invite-${field}`,
        name,
        ...(field === "email" ? { type: "email" } : {}),
        value,
        required: true,
        invalid: err(field) !== "",
        ...(describedBy(f, field) !== undefined ? { describedBy: describedBy(f, field) as string } : {}),
        attrs: { autocomplete: "off", maxlength },
      }),
    );
  const rolesError = err("roles");
  return FormDialog(
    {
      id: INVITE_DIALOG_ID,
      title: t("admin.users.invite.title"),
      description: t("admin.users.invite.description"),
      action: sectionPath(USERS),
      submitLabel: t("admin.users.invite.submit"),
      signal: "adminInvite",
      open: f.open,
      error: f.formError,
    },
    control("email", t("admin.users.email"), "email", f.email, "254"),
    control("name", t("admin.users.name"), "name", f.name, "200"),
    control("clientId", t("admin.users.client"), "clientId", f.clientId, "100", { description: t("admin.users.client.help") }),
    f.choices.length > 0
      ? h(
          "fieldset",
          { class: "flex flex-col gap-2", "aria-describedby": describedBy(f, "roles") },
          h("legend", { class: "fc-field-label" }, t("admin.users.roles"), " ", h("span", { class: "fc-required", "aria-hidden": "true" }, "*")),
          rolesError !== "" ? h("p", { id: "admin-invite-roles-err", class: "fc-field-error", role: "alert" }, rolesError) : null,
          ...f.choices.map((role, i) =>
            Checkbox({
              id: `admin-invite-role-${i}`,
              name: "roles",
              value: role.name,
              checked: f.roles.includes(role.name),
              label: `${role.displayName} (${shortRole(role.name)})`,
            }),
          ),
        )
      : Field(
          { label: t("admin.users.roles"), for: "admin-invite-roles", description: t("admin.users.roles.help"), error: rolesError, required: true },
          Input({
            id: "admin-invite-roles",
            name: "roles",
            value: f.roles.join(", "),
            required: true,
            invalid: rolesError !== "",
            ...(describedBy(f, "roles") !== undefined ? { describedBy: describedBy(f, "roles") as string } : {}),
            attrs: { autocomplete: "off" },
          }),
        ),
    Switch({ id: "admin-invite-link", name: "link", value: "on", checked: f.asLink, label: t("admin.users.invite.as_link") }),
    h("p", { class: "fc-muted text-sm" }, t("admin.users.invite.as_link.help")),
  );
}

/** Shows an invitation link once: opened by the answer that carries it, removed from the page when it closes. */
function linkDialog(t: Translate, link: string, who: string, expires: string): Html {
  return Dialog(
    {
      id: LINK_DIALOG_ID,
      title: t("admin.users.link.title"),
      description: t("admin.users.link.description", { name: who }),
      persistent: true,
      closable: true,
      footer: h("button", { type: "button", class: "fc-btn fc-btn-primary", "data-on:click": CLOSE_DIALOG }, t("admin.close")),
      attrs: { open: true, "data-init": "el.removeAttribute('open'); el.showModal()", "data-on:close": "el.remove()" },
    },
    Input({ id: "admin-invite-link-value", value: link, attrs: { readonly: true, "aria-label": t("admin.users.link.title") } }),
    expires !== "" ? h("p", { class: "fc-muted text-sm pt-2" }, t("admin.users.link.expires"), " ", localTime(expires)) : null,
  );
}

/** A record's page with the link dialog open (a native post that asked for a link). */
function linkPage(page: Html, dialog: Html): Html {
  return fragment(page, dialog);
}

// ---- the user ---------------------------------------------------------------------------------------------

function invitationBadge(u: UserView): Child {
  return u.invitation !== "" ? badge(invitationVariant(u.invitation), u.invitation) : null;
}

function signIn(idp: string): "admin.users.sign_in.OIDC" | "admin.users.sign_in.password" {
  return idp === "OIDC" ? "admin.users.sign_in.OIDC" : "admin.users.sign_in.password";
}

function invitationText(u: UserView): "admin.users.invitation.revoked" | "admin.users.invitation.pending" | "admin.users.invitation.expired" {
  if (!u.active) return "admin.users.invitation.revoked";
  return u.invitation === "PENDING" ? "admin.users.invitation.pending" : "admin.users.invitation.expired";
}

function resendForm(t: Translate, userId: string, asLink: boolean): Html {
  return h(
    "form",
    { method: "post", action: `${recordHref(sectionPath(USERS), userId)}/resend`, "data-on:submit": SUBMIT_FORM },
    asLink
      ? fragment(
          h("input", { type: "hidden", name: "link", value: "true" }),
          Button({ type: "submit", variant: "outline", icon: "link", attrs: { id: id("admin-resend-link") } }, t("admin.users.resend_link")),
        )
      : fragment(
          h("input", { type: "hidden", name: "link", value: "false" }),
          Button({ type: "submit", variant: "outline", icon: "mail", attrs: { id: id("admin-resend-email") } }, t("admin.users.resend_email")),
        ),
  );
}

function userBody(t: Translate, u: UserView, acts: UserActions): Html {
  return fragment(
    FormSection(
      { title: t("admin.users.user") },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: t("admin.users.name"), value: u.name }),
        DetailField({ label: t("admin.users.email"), value: u.email }),
        DetailField({ label: t("admin.users.client"), value: u.clientId }),
        DetailField({ label: t("admin.users.sign_in"), value: t(signIn(u.idpType)) }),
        DetailField({ label: t("admin.users.account"), value: u.active ? t("admin.users.active") : t("admin.users.inactive") }),
        DetailField({ label: t("admin.users.last_login") }, localTime(u.lastLoginAt, t("admin.users.never"))),
        DetailField({ label: t("admin.users.created") }, localTime(u.createdAt)),
      ),
    ),
    FormSection(
      { title: t("admin.users.roles"), description: t("admin.users.roles.description") },
      u.roles.length === 0
        ? h("p", { class: "fc-muted text-sm" }, t("admin.users.no_roles"))
        : h("ul", { class: "flex flex-col gap-1", id: "admin-user-roles" }, ...u.roles.map((role) => h("li", { class: "fc-code" }, role))),
    ),
    u.invitation !== ""
      ? FormSection(
          { title: t("admin.users.invitation"), description: t(invitationText(u)) },
          u.active && (acts.canResend || acts.canRevoke)
            ? h(
                "div",
                { class: "flex flex-wrap gap-2", id: "admin-invitation-actions" },
                acts.canResend ? fragment(resendForm(t, u.id, false), resendForm(t, u.id, true)) : null,
                acts.canRevoke
                  ? fragment(
                      Button(
                        { variant: "destructive", icon: "ban", attrs: { id: id("admin-revoke-open"), ...openModal(REVOKE_DIALOG_ID) } },
                        t("admin.users.revoke"),
                      ),
                      ConfirmDialog({
                        id: REVOKE_DIALOG_ID,
                        action: `${recordHref(sectionPath(USERS), u.id)}/revoke`,
                        title: t("admin.users.revoke.title"),
                        message: t("admin.users.revoke.message", { name: u.name }),
                        confirmLabel: t("admin.users.revoke"),
                        tone: "danger",
                        formAttrs: { "data-on:submit": SUBMIT_CONFIRM },
                      }),
                    )
                  : null,
              )
            : null,
        )
      : null,
  );
}

function userDrawer(t: Translate, u: UserView, acts: UserActions): Html {
  return DrawerContent(
    {
      id: DRAWER_ID,
      signal: DRAWER_SIGNAL,
      label: t("admin.users.drawer"),
      title: u.name,
      subtitle: u.email,
      bodyId: DRAWER_BODY_ID,
      extras: invitationBadge(u),
      footer: closeButton(t),
    },
    userBody(t, u, acts),
  );
}

function userRecord(t: Translate, u: UserView, acts: UserActions): Html {
  return fragment(PageHeader({ title: u.name, subtitle: u.email, actions: invitationBadge(u) }), userBody(t, u, acts));
}

// ---- reading ------------------------------------------------------------------------------------------------

function userRowOfUser(u: UserView): UserRow {
  return { id: u.id, name: u.name, email: u.email, clientId: u.clientId, roles: u.roles, invitation: u.invitation, inactive: !u.active };
}

function userRowOfInvitation(i: InvitationView): UserRow {
  return { id: i.userId, name: i.name, email: i.email, clientId: i.clientId, roles: i.roles, invitation: i.status, inactive: false };
}

/** The application's roles for the invite form, when the viewer may read them (one page of the largest size); none otherwise. */
async function roleChoices(k: Kernel, v: Viewer): Promise<readonly RoleView[]> {
  if (!k.can(v.ctx, OP_ROLES)) return [];
  const d = await k.call(v, OP_ROLES, readPage(readRole), { query: { limit: "200" } });
  return d.failure === undefined ? d.value.items : [];
}

/** Reads one page of users, or of invitations when the filter asks for them. */
async function usersModel(k: Kernel, v: Viewer, q: ListQuery): Promise<UsersModel> {
  if (!SHOW_CHOICES.includes(q.get("show"))) q.filters.delete("show");
  const done = new URL(v.req.url).searchParams.get("done") ?? "";
  const canInvite = k.can(v.ctx, OP_INVITE);
  const invite: InviteForm = canInvite ? { ...EMPTY_FORM, choices: await roleChoices(k, v) } : EMPTY_FORM;
  const base = { query: q, canInvite, invite, done, link: "", linkFor: "" };
  const show = q.get("show");
  if (show === "PENDING" || show === "EXPIRED") {
    const d = await k.call(v, OP_INVITATIONS, readPage(readInvitation), { query: { ...k.operationQuery(q), status: show } });
    // the platform does not search invitations: the page that came back is filtered here
    const needle = q.get("q").toLowerCase();
    const rows = d.value.items
      .filter((i) => needle === "" || `${i.name} ${i.email}`.toLowerCase().includes(needle))
      .map(userRowOfInvitation);
    return { ...base, rows, next: d.value.nextCursor, failure: d.failure };
  }
  const query = k.operationQuery(q, "q");
  const d = await k.call(v, OP_LIST, readPage(readUser), { query: show === "INACTIVE" ? { ...query, active: "false" } : query });
  return { ...base, rows: d.value.items.map(userRowOfUser), next: d.value.nextCursor, failure: d.failure };
}

/** The message a finished action's redirect names (a fixed key, never text). */
function doneFlash(t: Translate, done: string): readonly Flash[] {
  switch (done) {
    case "invited":
      return [{ kind: "success", summary: t("admin.users.done.invited") }];
    case "resent":
      return [{ kind: "success", summary: t("admin.users.done.resent") }];
    case "revoked":
      return [{ kind: "success", summary: t("admin.users.done.revoked") }];
    default:
      return [];
  }
}

function userActions(k: Kernel, v: Viewer): UserActions {
  return { canResend: k.can(v.ctx, OP_RESEND), canRevoke: k.can(v.ctx, OP_REVOKE) };
}

async function loadUser(k: Kernel, v: Viewer, userId: string) {
  return k.call(v, OP_GET, readUser, { path: { id: userId } });
}

/** The text fields of a native or Datastar form post, by name (a map: the names come from the client); a body that is no form is empty. */
async function readForm(req: Request): Promise<ReadonlyMap<string, readonly string[]>> {
  const out = new Map<string, string[]>();
  try {
    const fd = await req.formData();
    for (const [name, value] of fd.entries()) {
      if (typeof value !== "string") continue;
      const list = out.get(name);
      if (list === undefined) out.set(name, [value]);
      else list.push(value);
    }
  } catch {
    out.clear();
  }
  return out;
}

type Form = ReadonlyMap<string, readonly string[]>;

function formText(fd: Form, name: string): string {
  return fd.get(name)?.[0] ?? "";
}

/** Reads the invite form's fields. */
function readInvite(fd: Form): InviteForm {
  const roles: string[] = [];
  for (const posted of fd.get("roles") ?? []) {
    for (const role of tagValues([posted])) if (roles.at(-1) !== role) roles.push(role);
  }
  return {
    ...EMPTY_FORM,
    email: formText(fd, "email").trim(),
    name: formText(fd, "name").trim(),
    clientId: formText(fd, "clientId").trim(),
    asLink: formText(fd, "link") !== "",
    roles,
  };
}

// ---- the routes -----------------------------------------------------------------------------------------------

async function list(k: Kernel, v: Viewer): Promise<Response> {
  const m = await usersModel(k, v, readList(v.req, v.section.path, "show", "q"));
  return k.list(v, v.t("admin.section.users.title"), usersPage(v.t, m), { flashes: doneFlash(v.t, m.done) });
}

async function user(k: Kernel, v: Viewer, userId: string): Promise<Response> {
  const d = await loadUser(k, v, userId);
  const title = d.failure === undefined ? d.value.name : v.t("admin.users.drawer");
  const acts = userActions(k, v);
  const done = new URL(v.req.url).searchParams.get("done") ?? "";
  return k.record(v, userId, title, d.failure, userDrawer(v.t, d.value, acts), userRecord(v.t, d.value, acts), { flashes: doneFlash(v.t, done) });
}

async function invite(k: Kernel, v: Viewer): Promise<Response> {
  if (!k.can(v.ctx, OP_INVITE)) return k.refuse(v);
  const form = readInvite(await readForm(v.req));
  const body: InviteBody = {
    email: form.email,
    name: form.name,
    clientId: form.clientId,
    roles: form.roles,
    sendInvitation: !form.asLink,
    returnInviteLink: form.asLink,
  };
  const d = await k.call(v, OP_INVITE, readInviteResult, { body });
  const here = new ListQuery(v.section.path, new Map(), "");
  if (d.failure !== undefined) {
    const f = d.failure;
    const shown: InviteForm = {
      ...form,
      open: true,
      errors: f.details,
      formError: f.details.size === 0 ? f.message : "",
      choices: await roleChoices(k, v),
    };
    if (isDatastar(v.req)) return k.stream(v, (p) => p.outer(inviteDialog(v.t, shown)));
    const m = await usersModel(k, v, here);
    const status = f.status >= 500 || f.status === 403 || f.status === 404 ? f.status : 422;
    return k.render(v, v.t("admin.section.users.title"), [], usersPage(v.t, { ...m, invite: shown }), { status });
  }
  return invited(k, v, d.value, form, here);
}

/** The answer to an invite the operation accepted. */
async function invited(k: Kernel, v: Viewer, done: InviteResultView, form: InviteForm, here: ListQuery): Promise<Response> {
  const link = done.inviteLink;
  const noStore = link !== "";
  if (!isDatastar(v.req)) {
    if (!noStore) return k.seeOther(v, `${v.section.path}?done=invited`);
    const m = await usersModel(k, v, here);
    return k.render(v, v.t("admin.section.users.title"), [], usersPage(v.t, { ...m, link, linkFor: form.name }), { noStore: true });
  }
  const m = await usersModel(k, v, here);
  return k.stream(
    v,
    (p) => {
      p.outer(usersList(v.t, m));
      p.replace(`#${INVITE_DIALOG_ID}`, inviteDialog(v.t, { ...EMPTY_FORM, choices: m.invite.choices }));
      if (link !== "") {
        p.inner(`#${DIALOGS_ID}`, linkDialog(v.t, link, form.name, ""));
        p.flash("success", v.t("admin.users.done.link"));
        return;
      }
      p.flash("success", v.t("admin.users.done.invited"), form.email);
    },
    { noStore },
  );
}

async function resend(k: Kernel, v: Viewer, userId: string): Promise<Response> {
  if (!k.can(v.ctx, OP_RESEND)) return k.refuse(v);
  const asLink = formText(await readForm(v.req), "link") === "true";
  const body: ResendBody = { returnInviteLink: asLink };
  const d = await k.call(v, OP_RESEND, readResendResult, { path: { id: userId }, body });
  return afterUserAction(k, v, userId, d.failure, "resent", d.value);
}

async function revoke(k: Kernel, v: Viewer, userId: string): Promise<Response> {
  if (!k.can(v.ctx, OP_REVOKE)) return k.refuse(v);
  const d = await k.call(v, OP_REVOKE, () => true, { path: { id: userId } });
  return afterUserAction(k, v, userId, d.failure, "revoked", { expiresAt: "", inviteLink: "" });
}

/** Answers a resend or a revoke: the failure, or the user again with a message and, for a new link, the dialog that shows it once. */
async function afterUserAction(
  k: Kernel,
  v: Viewer,
  userId: string,
  f: AdminFailure | undefined,
  done: "resent" | "revoked",
  result: ResendResultView,
): Promise<Response> {
  if (f !== undefined) {
    if (isDatastar(v.req)) return k.stream(v, (p) => p.flash("error", v.t("admin.failure.title"), f.message));
    return k.render(v, v.t("admin.users.drawer"), [{ label: userId }], failureAlert(v.t, f), { status: f.status });
  }
  const link = result.inviteLink;
  const noStore = link !== "";
  const d = await loadUser(k, v, userId);
  const u = d.value;
  const acts = userActions(k, v);
  if (!isDatastar(v.req)) {
    if (!noStore) return k.seeOther(v, `${recordHref(v.section.path, userId)}?done=${done}`);
    const page = d.failure === undefined ? userRecord(v.t, u, acts) : failureAlert(v.t, d.failure);
    return k.render(v, u.name, [{ label: u.name }], linkPage(page, linkDialog(v.t, link, u.name, result.expiresAt)), { noStore: true });
  }
  return k.stream(
    v,
    (p) => {
      if (d.failure === undefined) p.inner(`#${DRAWER_ID}`, userDrawer(v.t, u, acts));
      if (link !== "") {
        p.inner(`#${DIALOGS_ID}`, linkDialog(v.t, link, u.name, result.expiresAt));
        p.flash("success", v.t("admin.users.done.link"));
        return;
      }
      p.flash("success", done === "resent" ? v.t("admin.users.done.resent") : v.t("admin.users.done.revoked"), u.email);
    },
    { noStore },
  );
}

/** The `users` section's page: the list, the user's record, the invite form and the invitation's actions. */
export const usersPageSection: SectionPage = {
  id: USERS,
  required: [OP_LIST, OP_GET, OP_INVITATIONS],
  routes: [
    { method: "GET", path: "/admin/users", handler: (k, v) => list(k, v) },
    { method: "POST", path: "/admin/users", form: true, handler: (k, v) => invite(k, v) },
    { method: "GET", path: "/admin/users/{id}", param: "id", handler: (k, v, params) => user(k, v, params.value) },
    { method: "POST", path: "/admin/users/{id}/resend", param: "id", form: true, handler: (k, v, params) => resend(k, v, params.value) },
    { method: "POST", path: "/admin/users/{id}/revoke", param: "id", form: true, handler: (k, v, params) => revoke(k, v, params.value) },
  ],
};
