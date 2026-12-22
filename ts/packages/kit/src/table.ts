import {
  fragment,
  h,
  id,
  withContext,
  type Attrs,
  type Child,
  type Html,
} from "@seroni/views";
import { EmptyState, type EmptyStateProps } from "./display.ts";
import { Icon } from "./icon.ts";
import { cls, oneOf, spread } from "./kit.ts";
import { menuItemClasses, POPOVER_ANCHOR_EXPR, some } from "./shared.ts";

// Class lists from table.md (parts and the users-list per-use overrides).
const TABLE_CONTAINER = "w-full overflow-x-auto";
const TABLE = "w-full caption-bottom border-collapse text-sm";
const TABLE_DENSE = "[&_td]:py-[0.4rem] [&_td]:px-3 [&_th]:px-3";
const THEAD = "[&_tr]:border-b";
const THEAD_CAPS =
  "bg-subtle [&_th]:h-9 [&_th]:text-[12px] [&_th]:font-semibold [&_th]:text-muted-foreground";
const TBODY = "[&_tr:last-child]:border-0";
const TBODY_STRIPED = "[&_tr:nth-child(even)]:bg-subtle";
const TFOOT =
  "border-t border-border bg-foreground/5 font-medium [&>tr]:last:border-b-0";
const TR_CLASSES =
  "border-b border-border transition-colors hover:bg-foreground/5";
const TH_CLASSES =
  "h-10 px-3 text-left align-middle font-medium whitespace-nowrap text-muted-foreground";
const TD_CLASSES = "p-3 align-middle whitespace-nowrap";
const CAPTION = "mt-4 text-sm text-muted-foreground";
const SORT_LINK =
  "inline-flex items-center gap-1 text-inherit no-underline hover:text-foreground";

/** table.md's Props table (the container + `<table>`). */
export interface TableProps {
  /** On the scrolling container (a patch target for the whole table). */
  readonly id?: string | undefined;
  readonly caption?: string;
  /** The users-list cell padding override. */
  readonly dense?: boolean;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** table.md: the container + `<table>`. Slot: THead, TBody, TFoot. */
export function Table(p: TableProps, ...children: Child[]): Html {
  return h(
    "div",
    { id: some(p.id), class: TABLE_CONTAINER },
    h(
      "table",
      spread(
        {
          class: p.dense
            ? cls(TABLE, TABLE_DENSE, p.class)
            : cls(TABLE, p.class),
        },
        p.attrs,
      ),
      p.caption ? h("caption", { class: CAPTION }, p.caption) : null,
      ...children,
    ),
  );
}

/** table.md's table_header. */
export interface THeadProps {
  /** The list header: a subtle fill and small muted headings in sentence case. */
  readonly caps?: boolean;
}

/** table.md's `<thead>`. Slot: one TR. */
export function THead(p: THeadProps, ...children: Child[]): Html {
  return h(
    "thead",
    { class: p.caps ? cls(THEAD, THEAD_CAPS) : THEAD },
    ...children,
  );
}

/** table.md's table_body. */
export interface TBodyProps {
  /** The rows' patch target (e.g. `pools-rows`). */
  readonly id?: string | undefined;
  readonly striped?: boolean;
  readonly attrs?: Attrs;
}

/** table.md's `<tbody>`. Slot: rows. */
export function TBody(p: TBodyProps, ...children: Child[]): Html {
  return h(
    "tbody",
    spread(
      { id: some(p.id), class: p.striped ? cls(TBODY, TBODY_STRIPED) : TBODY },
      p.attrs,
    ),
    ...children,
  );
}

/** table.md's `<tfoot>`. Slot: rows. */
export function TFoot(...children: Child[]): Html {
  return h("tfoot", { class: TFOOT }, ...children);
}

/** table.md's table_row. */
export interface TRProps {
  /** The header row override (no hover tint). */
  readonly static?: boolean;
  /** Adds `cursor-pointer` (the name cell must still hold a real link). */
  readonly clickable?: boolean;
  readonly id?: string;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** table.md's `<tr>`. Slot: cells. */
export function TR(p: TRProps, ...children: Child[]): Html {
  let c = TR_CLASSES;
  if (p.static) c += " hover:bg-transparent";
  if (p.clickable) c += " cursor-pointer";
  return h(
    "tr",
    spread({ id: some(p.id), class: cls(c, p.class) }, p.attrs),
    ...children,
  );
}

/** table.md's table_head. */
export interface THProps {
  /** Adds e.g. a fixed width (`w-[20%]`). */
  readonly class?: string | undefined;
  readonly attrs?: Attrs;
}

/** table.md's `<th scope="col">`. Slot: heading text. */
export function TH(p: THProps, ...children: Child[]): Html {
  return h(
    "th",
    spread({ class: cls(TH_CLASSES, p.class), scope: "col" }, p.attrs),
    ...children,
  );
}

/** table.md's table_cell. */
export interface TDProps {
  readonly colspan?: number;
  readonly class?: string;
  readonly attrs?: Attrs;
}

/** table.md's `<td>`. Slot: cell content. */
export function TD(p: TDProps, ...children: Child[]): Html {
  return h(
    "td",
    spread(
      {
        class: cls(TD_CLASSES, p.class),
        colspan:
          p.colspan !== undefined && p.colspan > 0
            ? String(p.colspan)
            : undefined,
      },
      p.attrs,
    ),
    ...children,
  );
}

/** A sortable column's state; `""` means the column is not the active sort. */
export type SortDirection = "" | "asc" | "desc";

/** data-table.md's server-side sort heading (c): a real link inside `<th aria-sort>`. */
export interface SortableHeaderProps {
  readonly label?: string | undefined;
  /** The URL that sorts by this column (the next direction). */
  readonly href?: string;
  /** This column's current sort (`""` when another column sorts). */
  readonly direction?: SortDirection | undefined;
  readonly class?: string | undefined;
  /** On the `<a>` (the Datastar `@get` enhancement). */
  readonly linkAttrs?: Attrs | undefined;
}

function direction(p: { readonly direction?: SortDirection | undefined }): SortDirection {
  return oneOf("sort direction", p.direction, "", ["", "asc", "desc"]);
}

/** data-table.md's server-sorted heading: `aria-sort` on the active column, an arrow icon, a faded arrow-up-down otherwise. */
export function SortableHeader(p: SortableHeaderProps): Html {
  const d = direction(p);
  const icon =
    d === "asc"
      ? Icon({ name: "arrow-up", class: "size-[0.85rem]" })
      : d === "desc"
        ? Icon({ name: "arrow-down", class: "size-[0.85rem]" })
        : Icon({ name: "arrow-up-down", class: "size-[0.85rem] opacity-40" });
  return h(
    "th",
    {
      class: cls(TH_CLASSES, p.class),
      scope: "col",
      "aria-sort":
        d === "asc" ? "ascending" : d === "desc" ? "descending" : undefined,
    },
    h(
      "a",
      spread({ href: p.href, class: SORT_LINK }, p.linkAttrs),
      p.label,
      icon,
    ),
  );
}

/** table.md, "Empty tables": the one row a table shows instead of rows. */
export interface EmptyRowProps {
  readonly colspan?: number;
  readonly empty?: EmptyStateProps;
}

/** table.md's empty-table row. */
export function EmptyRow(p: EmptyRowProps): Html {
  return h(
    "tr",
    {},
    h("td", { colspan: String(p.colspan ?? 0) }, EmptyState(p.empty ?? {})),
  );
}

/** One action of a row (row-actions.md, "action"). */
export interface RowAction {
  /** The Lucide icon name. */
  readonly icon?: string;
  /** The visible menu text and the inline button's tooltip. */
  readonly label?: string;
  /** Makes the action a link; without it the action is a button and `attrs` carry its handler. */
  readonly href?: string;
  readonly attrs?: Attrs;
  /** Puts a menu item in red after a separator (and an inline icon in red on hover). */
  readonly destructive?: boolean;
  /** Renders the action disabled (aria-disabled, focusable, no href or handlers) with this reason as its description. */
  readonly disabledReason?: string;
}

/** row-actions.md's Props table: the trailing cell of a data-table row. */
export interface RowActionsProps {
  /** Prefixes the generated ids (`{id}-menu`, `{id}-a{i}`, `{id}-m{i}`); required when there is a menu or a disabled action. */
  readonly id?: string;
  /** The row's name, appended to accessible names. */
  readonly rowLabel?: string;
  readonly actions?: readonly RowAction[];
  readonly menu?: readonly RowAction[];
  /** On the `<td>`. */
  readonly attrs?: Attrs;
}

/** Closes the popover menu containing the element; row-action menu items run it in a capture listener. */
export const CLOSE_MENU = "el.closest('[popover]').hidePopover()";

/** Whether menu item `i` is the first destructive item with a non-destructive item before it. */
function separatorBefore(menu: readonly RowAction[], i: number): boolean {
  if (!menu[i]?.destructive) return false;
  let plain = false;
  for (const m of menu.slice(0, i)) {
    if (m.destructive) return false;
    plain = true;
  }
  return plain;
}

function inlineClasses(a: RowAction): string {
  return a.destructive ? "fc-icon-btn fc-icon-btn-danger" : "fc-icon-btn";
}

const ROW_ICON = "size-[1rem]";

/** row-actions.md: inline `.fc-icon-btn` actions, then a "More actions" button with a native popover menu. */
export function RowActions(p: RowActionsProps): Html {
  const actions = p.actions ?? [];
  const menu = p.menu ?? [];
  const withRow = (label: string | undefined): string =>
    p.rowLabel ? `${label ?? ""} ${p.rowLabel}` : (label ?? "");
  const partID = (kind: string, i: number): string =>
    `${id(p.id ?? "")}-${kind}${i}`;
  return withContext((cx) => {
    const more = cx.messages.t("kit.row_actions.more");
    const moreFor = p.rowLabel
      ? cx.messages.t("kit.row_actions.more_for", { row: p.rowLabel })
      : more;
    const inline = actions.map((a, i): Html => {
      const icon = Icon({ name: a.icon ?? "", class: ROW_ICON });
      if (a.disabledReason) {
        return fragment(
          h(
            "button",
            {
              type: "button",
              class: inlineClasses(a),
              title: `${a.label ?? ""}: ${a.disabledReason}`,
              "aria-label": withRow(a.label),
              "aria-disabled": "true",
              "aria-describedby": partID("a", i),
            },
            icon,
          ),
          h("span", { id: partID("a", i), hidden: true }, a.disabledReason),
        );
      }
      if (a.href)
        return h(
          "a",
          spread(
            {
              href: a.href,
              class: inlineClasses(a),
              title: a.label,
              "aria-label": withRow(a.label),
            },
            a.attrs,
          ),
          icon,
        );
      return h(
        "button",
        spread(
          {
            type: "button",
            class: inlineClasses(a),
            title: a.label,
            "aria-label": withRow(a.label),
          },
          a.attrs,
        ),
        icon,
      );
    });
    const items = menu.map((a, i): Html => {
      const icon = Icon({ name: a.icon ?? "", class: ROW_ICON });
      let item: Html;
      if (a.disabledReason) {
        item = h(
          "button",
          {
            type: "button",
            class: menuItemClasses(a),
            "aria-disabled": "true",
            "aria-label": a.label,
            "aria-describedby": partID("m", i),
          },
          icon,
          h(
            "span",
            {},
            a.label,
            h(
              "span",
              { id: partID("m", i), class: "fc-menu-hint" },
              a.disabledReason,
            ),
          ),
        );
      } else if (a.href) {
        item = h(
          "a",
          spread(
            {
              href: a.href,
              class: menuItemClasses(a),
              "data-on:click__capture": CLOSE_MENU,
            },
            a.attrs,
          ),
          icon,
          h("span", {}, a.label),
        );
      } else {
        item = h(
          "button",
          spread(
            {
              type: "button",
              class: menuItemClasses(a),
              "data-on:click__capture": CLOSE_MENU,
            },
            a.attrs,
          ),
          icon,
          h("span", {}, a.label),
        );
      }
      return separatorBefore(menu, i)
        ? fragment(
            h("div", { role: "separator", class: "fc-menu-separator" }),
            item,
          )
        : item;
    });
    return h(
      "td",
      spread({ class: cls(TD_CLASSES, "w-px text-right") }, p.attrs),
      h(
        "div",
        { class: "flex items-center justify-end gap-1" },
        ...inline,
        menu.length > 0
          ? ((menuId: string) =>
              fragment(
                h(
                  "button",
                  {
                    type: "button",
                    class: "fc-icon-btn",
                    title: more,
                    "aria-label": moreFor,
                    popovertarget: menuId,
                  },
                  Icon({ name: "ellipsis", class: ROW_ICON }),
                ),
                h(
                  "div",
                  {
                    id: menuId,
                    popover: true,
                    class: "fc-row-menu",
                    "data-on:toggle__capture": POPOVER_ANCHOR_EXPR,
                  },
                  ...items,
                ),
              ))(`${id(p.id ?? "")}-menu`)
          : null,
      ),
    );
  });
}

/** One column of a DataTable; a column with an `href` is sortable (server-side, data-table.md mechanism c). */
export interface DataColumn {
  readonly label?: string;
  readonly href?: string;
  readonly direction?: SortDirection;
  readonly class?: string;
  readonly linkAttrs?: Attrs;
}

/** data-table.md's Props table: the list-page table (dense, caps header, striped rows) with server-sorted headings and an empty state. */
export interface DataTableProps {
  /** On the scrolling container. */
  readonly id?: string;
  /** On the `<tbody>` (the rows' patch target). */
  readonly bodyId?: string;
  readonly columns?: readonly DataColumn[];
  /** Replaces the rows with one EmptyRow spanning all columns. */
  readonly empty?: EmptyStateProps | undefined;
}

/** data-table.md's table part. Slot: the rows (TR + TD/RowActions). */
export function DataTable(p: DataTableProps, ...children: Child[]): Html {
  const columns = p.columns ?? [];
  return Table(
    { id: p.id, dense: true },
    THead(
      { caps: true },
      TR(
        { static: true },
        ...columns.map((c) =>
          c.href
            ? SortableHeader({
                label: c.label,
                href: c.href,
                direction: c.direction,
                class: c.class,
                linkAttrs: c.linkAttrs,
              })
            : TH({ class: c.class }, c.label),
        ),
      ),
    ),
    TBody(
      { id: p.bodyId, striped: true },
      ...(p.empty !== undefined
        ? [EmptyRow({ colspan: columns.length, empty: p.empty })]
        : children),
    ),
  );
}
