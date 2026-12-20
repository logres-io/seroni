import { readFileSync } from "node:fs";
import { CommandPalette, ContextMenu, ContextRegion, Stepper, Timeline, Tree, type CommandPaletteProps, type ContextMenuProps, type ContextRegionProps, type StepperProps, type TimelineProps, type TreeProps } from "../../src/navigate.ts";
import { simple, type Renderer } from "../fixture.ts";
import type { Child } from "@seroni/views";

export const renderers: Readonly<Record<string, Renderer>> = {
  // a step's value is read only to find `current`, and its href only for a complete step; a case with neither never reads them
  // Go reads a step's value only to find `current`, and its href only when the step is complete: each is accepted
  // unread only in a case where that holds, so any other case must still read them.
  stepper: (f) => {
    const doc = JSON.parse(readFileSync(f.path, "utf8")) as { props?: { steps?: { value?: string; href?: string }[]; current?: string; complete?: boolean } };
    const steps = doc.props?.steps ?? [];
    const current = doc.props?.current ?? "";
    if (current === "") f.unread("steps[].value");
    const at = current === "" ? -1 : steps.findIndex((s) => s.value === current);
    const complete = (i: number): boolean => doc.props?.complete === true || (at >= 0 && i < at);
    if (!steps.some((s, i) => s.href !== undefined && complete(i))) f.unread("steps[].href");
    return Stepper(f.props<StepperProps>());
  },
  tree: simple<TreeProps>(Tree),
  "context-menu": simple<ContextMenuProps>(ContextMenu),
  "context-region": simple<ContextRegionProps>(ContextRegion),
  "command-palette": simple<CommandPaletteProps>(CommandPalette),
  // each entry's body is the slot named by the entry's value, as Go's renderer fills TimelineProps.Bodies
  timeline: (f) => {
    const bodies: Record<string, Child> = {};
    for (const it of f.props<TimelineProps>().items ?? []) {
      const s = it.value === undefined ? undefined : f.slot(it.value);
      if (it.value !== undefined && s !== undefined) bodies[it.value] = s;
    }
    return Timeline(f.props<TimelineProps>({ bodies }));
  },
};
