import { readFileSync } from "node:fs";
import {
  EmptyRow,
  DataTable,
  RowActions,
  SortableHeader,
  Table,
  TD,
  TH,
  TR,
  type DataTableProps,
  type EmptyRowProps,
  type RowActionsProps,
  type SortableHeaderProps,
  type TableProps,
  type TDProps,
  type THProps,
  type TRProps,
} from "../../src/table.ts";
import {
  PermissionDeniedDialog,
  type PermissionDeniedDialogProps,
} from "../../src/permissiondenied.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  table: simple<TableProps>(Table),
  "table-row": simple<TRProps>(TR),
  "table-head": simple<THProps>(TH),
  "table-cell": simple<TDProps>(TD),
  "data-table": simple<DataTableProps>(DataTable),
  "sortable-header": simple<SortableHeaderProps>(SortableHeader),
  "empty-row": simple<EmptyRowProps>(EmptyRow),
  // A disabled action renders no href or handlers (row-actions.md): Go's decoder accepts them and the component never
  // reads them. A field is accepted unread only when every action that carries it is disabled, so an enabled
  // action's href or attrs must still be read.
  "row-actions": (f) => {
    const doc = JSON.parse(readFileSync(f.path, "utf8")) as { props?: Record<string, unknown> };
    for (const list of ["actions", "menu"]) {
      const items = (doc.props?.[list] ?? []) as Record<string, unknown>[];
      for (const field of ["href", "attrs"]) {
        const carrying = items.filter((a) => a[field] !== undefined);
        if (carrying.length === 0 || !carrying.every((a) => typeof a["disabledReason"] === "string")) continue;
        f.unread(`${list}[].${field}`);
        if (field === "attrs") for (const a of carrying) for (const k of Object.keys(a["attrs"] as object)) f.unread(`${list}[].attrs.${k}`);
      }
    }
    return RowActions(f.props<RowActionsProps>());
  },
  "permission-denied-dialog": simple<PermissionDeniedDialogProps>(
    PermissionDeniedDialog,
  ),
};
