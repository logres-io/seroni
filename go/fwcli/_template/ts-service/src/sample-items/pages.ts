import { err, formatRfc3339, hasPermission, ok, serviceError, type Context, type Logger, type Result, type ServiceError } from "@seroni/core";
import type { Db } from "@seroni/db";
import { route, type Route } from "@seroni/http";
import type { MessageArgs } from "@seroni/i18n";
import {
  Alert,
  Badge,
  Breadcrumb,
  Button,
  CursorPager,
  DataTable,
  DetailField,
  Field,
  FilterSelect,
  FormSection,
  Input,
  LocalTime,
  PageHeader,
  TD,
  TR,
  TableToolbar,
} from "@seroni/kit";
import { Obj, Str } from "@seroni/schema";
import type { Ui } from "@seroni/ui";
import { committed, type UseCaseRunner } from "@seroni/usecase";
import { fragment, h, id, isDatastar, type Flash, type Html } from "@seroni/views";
import {
  MANAGE_PERMISSION,
  READ_PERMISSION,
  SAMPLE_ITEM_STATUSES,
  SampleItemId,
  SampleItemTitle,
  type SampleItem,
  type SampleItemStatus,
} from "./domain.ts";
import { sampleItemRepository } from "./repository.ts";
import { sampleItemNotFound, type SampleItemUseCases } from "./usecases.ts";

// The server-rendered pages: the list with its status filter, its pages and the open form; the detail
// page with the close action. Each page checks the permission it shows data under; each write runs a
// use case, which checks its own.

/** The list page. */
export const LIST_PATH = "/sample-items";

/** The rows of a list page. */
export const PAGE_SIZE = 25;

/**
 * The messages a redirect can carry, by key. The key is a constant, never request data; the text is
 * the catalog's `flash.<key>`, and the English here is its fallback.
 */
export const sampleItemFlashes: Readonly<Record<string, Flash>> = {
  "sample-item-opened": { kind: "success", summary: "Sample item opened." },
  "sample-item-closed": { kind: "success", summary: "Sample item closed." },
};

/** A message of the request's language. */
export type Translate = (key: string, args?: MessageArgs) => string;

const PATH_SEGMENT_KEEP = new Set([..."$&+:=@-_.~"].map((c) => c.charCodeAt(0)));

/**
 * One path segment as Go's `url.PathEscape` writes it, the same bytes in every language: letters, digits
 * and `-_.~$&+:=@` stay, every other UTF-8 byte is `%XX`. (`@seroni/admin-ui` has this function and does
 * not export it.)
 */
function pathEscape(segment: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(segment.toWellFormed())) {
    const alnum = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
    out += alnum || PATH_SEGMENT_KEEP.has(b) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

const itemHref = (item: SampleItem): string => `${LIST_PATH}/${pathEscape(item.id)}`;

/** The list at a status filter and a cursor; both are left out when empty. */
function listHref(status: SampleItemStatus | undefined, after: string): string {
  const query = new URLSearchParams();
  if (status !== undefined) query.set("status", status);
  if (after !== "") query.set("after", after);
  const text = query.toString();
  return text === "" ? LIST_PATH : `${LIST_PATH}?${text}`;
}

/** What the open form shows: what was typed and the problem with each field. */
interface OpenForm {
  readonly title: string;
  /** Field name to message. */
  readonly errors: ReadonlyMap<string, string>;
  /** A problem that belongs to no field. */
  readonly error: string;
}

const EMPTY_FORM: OpenForm = { title: "", errors: new Map(), error: "" };

interface ListView {
  readonly status: SampleItemStatus | undefined;
  readonly items: readonly SampleItem[];
  /** The link to the next page, empty on the last one. */
  readonly older: string;
  readonly canOpen: boolean;
  readonly form: OpenForm;
}

function statusBadge(t: Translate, item: SampleItem): Html {
  return fragment(
    item.status === "OPEN"
      ? Badge({ variant: "info" }, t("sampleitem.status.open"))
      : Badge({ variant: "secondary" }, t("sampleitem.status.closed")),
    item.flagged ? Badge({ variant: "warn" }, t("sampleitem.flagged")) : null,
  );
}

function statusFilter(t: Translate, selected: SampleItemStatus | undefined): Html {
  return FilterSelect({
    name: "status",
    label: t("sampleitem.field.status"),
    placeholder: t("sampleitem.status.all"),
    selected: selected ?? "",
    autoSubmit: true,
    options: [
      { value: "OPEN", label: t("sampleitem.status.open") },
      { value: "CLOSED", label: t("sampleitem.status.closed") },
    ],
  });
}

function openSection(t: Translate, form: OpenForm): Html {
  const titleError = form.errors.get("title");
  return FormSection(
    { title: t("sampleitem.open.title"), card: true },
    h(
      "form",
      { id: id("open-sample-item"), method: "post", action: LIST_PATH, class: "flex flex-col gap-3" },
      form.error !== "" ? Alert({ variant: "destructive", icon: "triangle-alert", title: form.error }) : null,
      Field(
        {
          label: t("sampleitem.field.title"),
          for: "open-sample-item-title",
          ...(titleError !== undefined ? { error: titleError } : {}),
          errorId: "open-sample-item-title-err",
          required: true,
        },
        Input({
          id: id("open-sample-item-title"),
          name: "title",
          value: form.title,
          required: true,
          invalid: titleError !== undefined,
          ...(titleError !== undefined ? { describedBy: "open-sample-item-title-err" } : {}),
          attrs: { maxlength: "200", autocomplete: "off" },
        }),
      ),
      h("div", null, Button({ variant: "primary", type: "submit", icon: "plus" }, t("sampleitem.open.submit"))),
    ),
  );
}

function listPage(t: Translate, v: ListView): Html {
  const filtered = v.status !== undefined;
  return fragment(
    PageHeader({ title: t("sampleitem.list.title"), subtitle: t("sampleitem.list.subtitle") }),
    v.canOpen ? openSection(t, v.form) : null,
    TableToolbar({
      id: "sample-items-filter",
      action: LIST_PATH,
      hideSearch: true,
      ...(filtered ? { clearHref: LIST_PATH } : {}),
      activeFilterCount: filtered ? 1 : 0,
      filters: statusFilter(t, v.status),
    }),
    DataTable(
      {
        id: "sample-items-table",
        bodyId: "sample-items-rows",
        columns: [
          { label: t("sampleitem.field.title") },
          { label: t("sampleitem.field.status") },
          { label: t("sampleitem.field.opened") },
        ],
        ...(v.items.length === 0
          ? {
              empty: {
                message: t("sampleitem.list.empty"),
                icon: "inbox",
                ...(filtered ? { clearHref: LIST_PATH } : {}),
                status: true,
              },
            }
          : {}),
      },
      v.items.map((item) =>
        TR(
          { id: id(`row-${item.id}`) },
          TD({}, h("a", { href: itemHref(item), class: "font-medium text-foreground no-underline" }, item.title)),
          TD({}, statusBadge(t, item)),
          TD({}, LocalTime({ at: formatRfc3339(item.createdAt) })),
        ),
      ),
    ),
    CursorPager({ id: "sample-items-pager", newestHref: listHref(v.status, ""), olderHref: v.older }),
  );
}

/**
 * The close action posts natively without JavaScript, and as a Datastar request that patches the panel
 * with it. The address travels in the form's `action`, never in the expression.
 */
function closeAction(t: Translate, item: SampleItem, canClose: boolean): Html | null {
  if (!canClose || item.status !== "OPEN") return null;
  return h(
    "form",
    { method: "post", action: `${itemHref(item)}/close`, "data-on:submit__prevent": "@post(el.action)" },
    Button({ variant: "outline", type: "submit", icon: "check", attrs: { id: id("close-sample-item") } }, t("sampleitem.close.submit")),
  );
}

/** The part of the detail page the close action patches. */
function detailPanel(t: Translate, item: SampleItem, canClose: boolean): Html {
  return h(
    "div",
    { id: id("sample-item-detail"), class: "flex flex-col gap-4" },
    PageHeader({ title: item.title, subtitle: item.id, actions: closeAction(t, item, canClose) }),
    FormSection(
      { title: t("sampleitem.detail.title"), card: true },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: t("sampleitem.field.status") }, statusBadge(t, item)),
        DetailField({ label: t("sampleitem.field.opened") }, LocalTime({ at: formatRfc3339(item.createdAt) })),
        DetailField({ label: t("sampleitem.field.changed") }, LocalTime({ at: formatRfc3339(item.updatedAt) })),
      ),
    ),
  );
}

function detailPage(t: Translate, item: SampleItem, canClose: boolean): Html {
  return fragment(
    Breadcrumb({ items: [{ label: t("sampleitem.list.title"), href: LIST_PATH }, { label: item.title }] }),
    detailPanel(t, item, canClose),
  );
}

const notFoundPage = (t: Translate): Html =>
  Alert({
    variant: "destructive",
    icon: "triangle-alert",
    title: t("sampleitem.notfound.title"),
    description: t("sampleitem.notfound.detail"),
  });

const forbiddenPage = (t: Translate): Html =>
  Alert({
    variant: "destructive",
    icon: "lock",
    title: t("sampleitem.forbidden.title"),
    description: t("sampleitem.forbidden.detail"),
  });

export interface SampleItemPagesDeps {
  readonly db: Db;
  readonly runner: UseCaseRunner;
  readonly useCases: SampleItemUseCases;
  readonly ui: Ui;
  readonly logger: Logger;
}

/** The text fields of a form post, the first value of each name; a body that is no form is empty. */
async function readForm(req: Request): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  try {
    for (const [name, value] of (await req.formData()).entries()) {
      if (typeof value === "string" && !out.has(name)) out.set(name, value);
    }
  } catch {
    out.clear();
  }
  return out;
}

/**
 * The routes of the pages. The two that take a form post say so (`acceptForms`), so the sessions' CSRF
 * check accepts a form body there and nowhere else.
 */
export function sampleItemPages(deps: SampleItemPagesDeps): readonly Route[] {
  const { db, runner, useCases, ui, logger } = deps;
  const module = "sample-items-pages";
  const auth = { context: true } as const;
  const idParams = Obj({ id: Str() });

  const translate = (req: Request): Translate => {
    const { messages } = ui.views.context(req);
    return (key, args) => messages.t(key, args);
  };

  /** A defect of the page that built the path, not of the request: the framework answers 500 and logs this. */
  async function seeOther(req: Request, ctx: Context, path: string, flash: string): Promise<Response> {
    const done = await ui.views.seeOther(req, path, flash, { ctx });
    if (!done.ok) throw new Error(`sample-items: ${done.error}`);
    return done.value;
  }

  /** The caller learns nothing of a database failure; the log does. */
  const failed = (error: { readonly kind: string; readonly message: string }): ServiceError => {
    logger.error("sample-items: a page query failed", { kind: error.kind, error: error.message });
    return serviceError(500, "INTERNAL", "internal error");
  };

  async function find(ctx: Context, raw: string): Promise<Result<SampleItem | undefined, ServiceError>> {
    const itemId = SampleItemId.parse(raw);
    if (!itemId.ok) return ok(undefined);
    const found = await sampleItemRepository.find(db, ctx.client, itemId.value);
    return found.ok ? ok(found.value?.value) : err(failed(found.error));
  }

  async function forbidden(req: Request, ctx: Context): Promise<Response> {
    const t = translate(req);
    return ui.views.page(req, t("sampleitem.forbidden.title"), forbiddenPage(t), { ctx, status: 403 });
  }

  async function listResponse(req: Request, ctx: Context, form: OpenForm, status: number): Promise<Result<Response, ServiceError>> {
    if (!hasPermission(ctx, READ_PERMISSION)) return ok(await forbidden(req, ctx));
    const query = new URL(req.url).searchParams;
    const filter = SAMPLE_ITEM_STATUSES.find((s) => s === query.get("status"));
    const after = query.get("after") ?? "";
    const rows = await sampleItemRepository.list(db, ctx.client, {
      ...(filter !== undefined ? { status: filter } : {}),
      ...(after !== "" ? { after } : {}),
      limit: PAGE_SIZE + 1, // one more than the page, to know whether there is another
    });
    if (!rows.ok) return err(failed(rows.error));
    const page = rows.value.slice(0, PAGE_SIZE).map((row) => row.value);
    const last = page.at(-1);
    const t = translate(req);
    const view: ListView = {
      status: filter,
      items: page,
      older: rows.value.length > PAGE_SIZE && last !== undefined ? listHref(filter, last.id) : "",
      canOpen: hasPermission(ctx, MANAGE_PERMISSION),
      form,
    };
    return ok(await ui.views.page(req, t("sampleitem.list.title"), listPage(t, view), { ctx, status }));
  }

  return [
    route({
      method: "GET",
      path: LIST_PATH,
      module,
      auth,
      handler: (req, c) => listResponse(req, c.ctx, EMPTY_FORM, 200),
    }),

    // Post, redirect, get. A problem is shown next to its field, and the page is answered 422 with what was typed.
    route({
      method: "POST",
      path: LIST_PATH,
      module,
      auth,
      acceptForms: true,
      handler: async (req, c) => {
        const { ctx } = c;
        if (!hasPermission(ctx, MANAGE_PERMISSION)) {
          return err(serviceError(403, "FORBIDDEN", `Permission ${MANAGE_PERMISSION} is required.`));
        }
        const typed = (await readForm(req)).get("title") ?? "";
        const errors = new Map<string, string>();
        let error = "";
        const title = SampleItemTitle.parse(typed);
        if (!title.ok) {
          // the catalog's validation.<code>, else the rule's own English
          errors.set("title", ui.views.context(req).messages.validation(title.error.code, {}, title.error.message));
        } else {
          const run = await runner.run(useCases.open, ctx, { title: title.value });
          if (run.ok) {
            const opened = SampleItemId.parse(committed(run.value).meta.subjectId);
            if (!opened.ok) return err(sampleItemNotFound());
            return ok(await seeOther(req, ctx, `${LIST_PATH}/${pathEscape(opened.value)}`, "sample-item-opened"));
          }
          const { failure, response } = await ui.fail(req, run.error);
          if (response !== undefined) return ok(response);
          if (!failure.rerender()) return err(run.error);
          for (const [field, message] of Object.entries(failure.details)) errors.set(field, message);
          if (Object.keys(failure.details).length === 0) error = failure.message;
        }
        return listResponse(req, ctx, { title: typed, errors, error }, 422);
      },
    }),

    route({
      method: "GET",
      path: `${LIST_PATH}/{id}`,
      module,
      auth,
      params: idParams,
      handler: async (req, c) => {
        const { ctx } = c;
        if (!hasPermission(ctx, READ_PERMISSION)) return ok(await forbidden(req, ctx));
        const item = await find(ctx, c.params.id);
        if (!item.ok) return item;
        const t = translate(req);
        if (item.value === undefined) {
          return ok(await ui.views.page(req, t("sampleitem.notfound.title"), notFoundPage(t), { ctx, status: 404 }));
        }
        return ok(await ui.views.page(req, item.value.title, detailPage(t, item.value, hasPermission(ctx, MANAGE_PERMISSION)), { ctx }));
      },
    }),

    // A Datastar request is answered with a patch of the panel and a flash message; a native post with
    // a redirect to the detail page.
    route({
      method: "POST",
      path: `${LIST_PATH}/{id}/close`,
      module,
      auth,
      acceptForms: true,
      params: idParams,
      handler: async (req, c) => {
        const { ctx } = c;
        const itemId = SampleItemId.parse(c.params.id);
        const run = itemId.ok ? await runner.runDecision(useCases.close, ctx, { id: itemId.value }) : err(sampleItemNotFound());
        if (!run.ok) {
          const { response } = await ui.fail(req, run.error);
          return response !== undefined ? ok(response) : err(run.error);
        }
        if (!itemId.ok) return err(sampleItemNotFound());
        if (!isDatastar(req)) return ok(await seeOther(req, ctx, `${LIST_PATH}/${pathEscape(itemId.value)}`, "sample-item-closed"));
        const item = await find(ctx, itemId.value);
        if (!item.ok) return item;
        const t = translate(req);
        const canClose = hasPermission(ctx, MANAGE_PERMISSION);
        const changed = run.value.kind === "committed";
        return ok(
          await ui.views.stream(
            req,
            (patches) => {
              if (item.value !== undefined) patches.outer(detailPanel(t, item.value, canClose));
              if (changed) patches.flash("success", t("flash.sample-item-closed"));
            },
            { ctx },
          ),
        );
      },
    }),
  ];
}
