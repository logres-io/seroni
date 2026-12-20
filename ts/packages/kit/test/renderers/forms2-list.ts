import { AlertDialog, DirtyForm, RadioGroup, type AlertDialogProps, type DirtyFormProps, type RadioGroupProps } from "../../src/forms2.ts";
import {
  CursorPager,
  Paginator,
  Pagination,
  TableToolbar,
  TableToolbarState,
  type CursorPagerProps,
  type PaginationProps,
  type PaginatorProps,
  type TableToolbarProps,
  type TableToolbarStateProps,
} from "../../src/list.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  "alert-dialog": simple<AlertDialogProps>(AlertDialog),
  "dirty-form": simple<DirtyFormProps>(DirtyForm),
  "radio-group": simple<RadioGroupProps>(RadioGroup),
  "table-toolbar-state": simple<TableToolbarStateProps>(TableToolbarState),
  pagination: simple<PaginationProps>(Pagination),
  "cursor-pager": simple<CursorPagerProps>(CursorPager),
  paginator: simple<PaginatorProps>(Paginator),
  "table-toolbar": (f) => TableToolbar(f.props<TableToolbarProps>({ filters: f.slot("filters"), actions: f.slot("actions") })),
};
