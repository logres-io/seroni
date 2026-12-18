import { CommandPalette, ContextMenu, ContextRegion, Stepper, Timeline, Tree, type CommandPaletteProps, type ContextMenuProps, type ContextRegionProps, type StepperProps, type TimelineProps, type TreeProps } from "../../src/navigate.ts";
import { simple, type Renderer } from "../fixture.ts";
import type { Child } from "@seroni/views";

export const renderers: Readonly<Record<string, Renderer>> = {
  // a step's value is read only to find `current`, and its href only for a complete step; a case with neither never reads them
  stepper: (f) => Stepper(f.unread("steps[].value", "steps[].href").props<StepperProps>()),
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
