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
  // a disabled action renders no href or handlers (row-actions.md), so Go's decoder accepts them and the component never reads them
  "row-actions": (f) =>
    RowActions(
      f
        .unread(
          "actions[].href",
          "menu[].href",
          "actions[].attrs",
          "menu[].attrs",
          "menu[].attrs.data-on:click",
          "actions[].attrs.data-on:click",
        )
        .props<RowActionsProps>(),
    ),
  "permission-denied-dialog": simple<PermissionDeniedDialogProps>(
    PermissionDeniedDialog,
  ),
};
