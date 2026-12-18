import { Alert, Badge, Breadcrumb, EmptyState, FlashBanner, FlashMessage, FlashStack, PageHeader, Skeleton, Spinner, Tag, type PageHeaderProps } from "../../src/display.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  badge: simple(Badge),
  tag: simple(Tag),
  alert: simple(Alert),
  "flash-banner": simple(FlashBanner),
  spinner: simple(Spinner),
  skeleton: simple(Skeleton),
  breadcrumb: simple(Breadcrumb),
  "empty-state": simple(EmptyState),
  "flash-message": simple(FlashMessage),
  "flash-stack": simple(FlashStack),
  "page-header": (f) => {
    const p = f.props<PageHeaderProps>();
    return PageHeader({ title: p.title, subtitle: p.subtitle, actions: f.slot("actions") });
  },
};
