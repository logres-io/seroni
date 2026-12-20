import type { SectionPage } from "./kernel.ts";
import { activityPage } from "./sections/activity.ts";
import { aboutPage } from "./sections/about.ts";
import { configPage } from "./sections/config.ts";
import { eventTypesPage } from "./sections/event-types.ts";
import { rolesPage } from "./sections/roles.ts";
import { usersPageSection } from "./sections/users.ts";
import { workflowsPage } from "./sections/workflows.ts";

/**
 * The standard sections this package has a page for: the one place a section's page is registered. A later part
 * (users, activity, workflows) adds its page here, with one import and one entry, and touches no other section.
 */
export const SECTION_PAGES: readonly SectionPage[] = [aboutPage, configPage, eventTypesPage, rolesPage, usersPageSection, activityPage, workflowsPage];
