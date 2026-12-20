import {
  Alert,
  Badge,
  Breadcrumb,
  Button,
  ConfirmDialog,
  DataTable,
  DetailField,
  Drawer,
  DrawerContent,
  FilterSelect,
  Field,
  FormDialog,
  FormSection,
  Input,
  LocalTime,
  PageHeader,
  Paginator,
  RowActions,
  Select,
  SUBMIT_CONFIRM,
  TD,
  TR,
  TableToolbar,
  openConfirm,
  showModal,
  type DataColumn,
  type EmptyStateProps,
  type Option,
} from "@seroni/kit";
import { fragment, h, signalAttr, type Html } from "@seroni/views";
import { fieldError, type FormField, type NewOrderForm } from "./form.ts";
import { badgeVariant, cancellable, statusLabel, total, type Order } from "./order.ts";
import { activeFilters, direction, filtered, pagePattern, PAGE_SIZES, sortHref, type Query } from "./query.ts";
import type { Listing } from "./store.ts";

/**
 * Selects a record: the click handler of a link whose href is the record's URL. The id travels in `data-id`, never
 * in the expression.
 */
export const OPEN_ORDER = "$selOrder = el.dataset.id; @get(el.href)";

/** Closes the drawer. */
export const CLOSE_DRAWER = "$selOrder = ''";

/** What the list page renders. */
export interface OrdersView {
  readonly query: Query;
  readonly listing: Listing;
  readonly form: NewOrderForm;
}

const STATUS_OPTIONS: readonly Option[] = [
  { value: "PENDING", label: "Pending" },
  { value: "PAID", label: "Paid" },
  { value: "SHIPPED", label: "Shipped" },
  { value: "CANCELLED", label: "Cancelled" },
];

const FORM_STATUS_OPTIONS: readonly Option[] = STATUS_OPTIONS.filter((o) => o.value !== "CANCELLED");

function newOrderButton(): Html {
  return Button(
    {
      variant: "primary",
      icon: "plus",
      attrs: { id: "new-order-open", "data-on:click": showModal("new-order"), "aria-haspopup": "dialog" },
    },
    "New order",
  );
}

function clearHref(q: Query): string {
  return filtered(q) ? "/orders" : "";
}

function column(label: string, name: string, q: Query): DataColumn {
  const d = direction(q, name);
  return { label, href: sortHref(q, name), ...(d !== "" ? { direction: d } : {}) };
}

function emptyState(v: OrdersView): EmptyStateProps | undefined {
  if (v.listing.rows.length > 0) return undefined;
  return { message: "No orders match.", icon: "inbox", clearHref: clearHref(v.query), status: true };
}

function statusFilter(q: Query): Html {
  return FilterSelect({ name: "status", label: "Status", placeholder: "All statuses", selected: q.status, autoSubmit: true, options: STATUS_OPTIONS });
}

function statusBadge(o: Order): Html {
  return Badge({ variant: badgeVariant(o) }, statusLabel(o));
}

/** One row of the table: the customer's link, status, total, time and the row's actions. */
export function orderRow(o: Order): Html {
  const reason = cancellable(o) ? "" : "Only pending or paid orders can be cancelled";
  return TR(
    { id: `row-${o.id}` },
    TD(
      {},
      h(
        "a",
        { href: `/orders/${o.id}`, "data-id": o.id, class: "font-medium text-foreground no-underline", "data-on:click__prevent": OPEN_ORDER },
        o.customer,
      ),
    ),
    TD({}, statusBadge(o)),
    TD({ class: "tabular-nums" }, total(o)),
    TD({}, LocalTime({ at: o.createdAt })),
    RowActions({
      id: `row-${o.id}-act`,
      rowLabel: o.customer,
      actions: [{ icon: "eye", label: "View", href: `/orders/${o.id}`, attrs: { "data-id": o.id, "data-on:click__prevent": OPEN_ORDER } }],
      menu: [
        {
          icon: "ban",
          label: "Cancel order",
          destructive: true,
          disabledReason: reason,
          attrs: { "data-action": `/orders/${o.id}/cancel`, "data-on:click": openConfirm("cancel-order") },
        },
      ],
    }),
  );
}

/** The list region: toolbar, table and pager. */
export function ordersList(v: OrdersView): Html {
  const q = v.query;
  return h(
    "div",
    { id: "orders-region" },
    TableToolbar({
      id: "orders-list",
      action: "/orders",
      searchPlaceholder: "Search customers",
      searchValue: q.q,
      clearHref: clearHref(q),
      activeFilterCount: activeFilters(q),
      hidden: [
        { name: "sort", value: q.sort },
        { name: "dir", value: q.desc ? "desc" : "asc" },
        { name: "rows", value: String(q.rows) },
      ],
      filters: statusFilter(q),
    }),
    DataTable(
      {
        id: "orders-table",
        bodyId: "orders-rows",
        columns: [
          column("Customer", "customer", q),
          column("Status", "status", q),
          column("Total", "total", q),
          column("Placed", "created", q),
          { label: "Actions", class: "w-px text-right" },
        ],
        ...(emptyState(v) !== undefined ? { empty: emptyState(v) as EmptyStateProps } : {}),
      },
      v.listing.rows.map(orderRow),
    ),
    Paginator({
      id: "orders-pager",
      page: v.listing.page,
      pages: v.listing.pages,
      total: v.listing.total,
      rows: q.rows,
      rowsOptions: PAGE_SIZES,
      noun: "orders",
      hrefPattern: pagePattern(q),
      formId: "orders-list",
    }),
  );
}

function describedBy(f: NewOrderForm, field: FormField, errorId: string): string | undefined {
  return fieldError(f, field) === "" ? undefined : errorId;
}

/** The create dialog, open with the form's errors after a failed submit. */
export function newOrderDialog(f: NewOrderForm): Html {
  return FormDialog(
    {
      id: "new-order",
      title: "New order",
      description: "Place an order for a customer.",
      width: "narrow",
      action: "/orders",
      submitLabel: "Create order",
      signal: "newOrder",
      open: f.open,
      error: f.formError,
    },
    Field(
      { label: "Customer", for: "new-order-customer", error: fieldError(f, "customer"), required: true, attrs: { id: "new-order-customer-field" } },
      Input({
        id: "new-order-customer",
        name: "customer",
        value: f.customer,
        placeholder: "Ada Lovelace",
        required: true,
        invalid: fieldError(f, "customer") !== "",
        ...optional("describedBy", describedBy(f, "customer", "new-order-customer-err")),
        attrs: { autofocus: true, maxlength: "80", autocomplete: "off" },
      }),
    ),
    Field(
      {
        label: "Amount",
        for: "new-order-amount",
        description: "In currency units, up to two decimals.",
        error: fieldError(f, "amount"),
        required: true,
        attrs: { id: "new-order-amount-field" },
      },
      Input({
        id: "new-order-amount",
        name: "amount",
        type: "text",
        value: f.amount,
        placeholder: "49.90",
        required: true,
        invalid: fieldError(f, "amount") !== "",
        ...optional("describedBy", describedBy(f, "amount", "new-order-amount-err")),
        attrs: { inputmode: "decimal" },
      }),
    ),
    Field(
      { label: "Status", for: "new-order-status", error: fieldError(f, "status"), attrs: { id: "new-order-status-field" } },
      Select({
        id: "new-order-status",
        name: "status",
        selected: f.status,
        options: FORM_STATUS_OPTIONS,
        invalid: fieldError(f, "status") !== "",
        ...optional("describedBy", describedBy(f, "status", "new-order-status-err")),
      }),
    ),
  );
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

/** The list page: header, list, drawer, the confirm dialog every row shares and the create dialog. */
export function ordersPage(v: OrdersView): Html {
  return h(
    "div",
    { [`data-signals:${signalAttr("selOrder")}`]: "''" },
    PageHeader({ title: "Orders", subtitle: "Server-rendered with TypeScript and Datastar", actions: newOrderButton() }),
    ordersList(v),
    Drawer(
      { id: "order-drawer", signal: "selOrder", label: "Order", bodyId: "order-drawer-body" },
      h("p", { class: "text-sm text-muted-foreground" }, "Select an order to see it here."),
    ),
    ConfirmDialog({
      id: "cancel-order",
      action: "#",
      title: "Cancel order",
      message: "Cancel this order? It cannot be restored.",
      confirmLabel: "Cancel order",
      tone: "danger",
      formAttrs: { "data-on:submit": SUBMIT_CONFIRM },
    }),
    newOrderDialog(v.form),
  );
}

function closeButton(): Html {
  return h("button", { type: "button", class: "fc-btn fc-btn-text", "data-on:click": CLOSE_DRAWER }, "Close");
}

/** The drawer's content for a patch. */
export function orderDrawer(o: Order): Html {
  return DrawerContent(
    {
      id: "order-drawer",
      signal: "selOrder",
      label: "Order",
      title: o.customer,
      subtitle: o.id,
      bodyId: "order-drawer-body",
      extras: statusBadge(o),
      footer: closeButton(),
    },
    FormSection(
      { title: "Details" },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: "Order", value: o.id }),
        DetailField({ label: "Customer", value: o.customer }),
        DetailField({ label: "Total", value: total(o) }),
        DetailField({ label: "Placed" }, LocalTime({ at: o.createdAt })),
      ),
    ),
  );
}

/** One order as a page of its own (a navigation to the drawer's link without Datastar). */
export function orderPage(o: Order): Html {
  return fragment(
    Breadcrumb({ items: [{ label: "Orders", href: "/orders" }, { label: o.id }] }),
    PageHeader({ title: o.customer, subtitle: o.id, actions: statusBadge(o) }),
    FormSection(
      { title: "Details", card: true },
      h("div", { class: "fc-detail-grid" }, DetailField({ label: "Total", value: total(o) }), DetailField({ label: "Placed" }, LocalTime({ at: o.createdAt }))),
    ),
  );
}

/** The page of a record that does not exist. */
export function notFoundPage(): Html {
  return Alert({ variant: "destructive", icon: "triangle-alert", title: "Order not found", description: "There is no such order." });
}
