import { ConfirmDialog, Dialog, Drawer, DrawerContent, Sheet, type ConfirmDialogProps, type DialogProps, type DrawerProps, type SheetProps } from "../../src/overlay.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  "confirm-dialog": simple<ConfirmDialogProps>(ConfirmDialog),
  dialog: (f) => Dialog(f.props<DialogProps>({ footer: f.slot("footer") }), ...f.children()),
  sheet: (f) => Sheet(f.props<SheetProps>({ footer: f.slot("footer") }), ...f.children()),
  drawer: (f) => Drawer(f.props<DrawerProps>({ extras: f.slot("extras"), footer: f.slot("footer") }), ...f.children()),
  // the frame's label is the outer drawer's aria-label; the content part shares DrawerProps and does not write it
  "drawer-content": (f) => DrawerContent(f.unread("label").props<DrawerProps>({ extras: f.slot("extras"), footer: f.slot("footer") }), ...f.children()),
};
