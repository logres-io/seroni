import {
  err,
  eventTypeCode,
  fieldError,
  idParser,
  ok,
  permission,
  unsafeBrand,
  type Brand,
  type FieldError,
  type Id,
  type Instant,
  type Result,
} from "@seroni/core";

// The sample item: what it is and what may happen to it. Nothing here reads a clock, a database or
// a request.

/** Lists and reads sample items. */
export const READ_PERMISSION = permission("sample-app:sample-domain:sample-item:read");
/** Opens and closes sample items. */
export const MANAGE_PERMISSION = permission("sample-app:sample-domain:sample-item:manage");
/** Reads the overview in the admin area. */
export const ADMIN_VIEW_PERMISSION = permission("sample-app:admin:sample-items:view");

export const SAMPLE_ITEM_OPENED = eventTypeCode("sample-app:sample-domain:sample-item:opened");
export const SAMPLE_ITEM_CLOSED = eventTypeCode("sample-app:sample-domain:sample-item:closed");
export const SAMPLE_ITEM_FLAGGED = eventTypeCode("sample-app:sample-domain:sample-item:flagged");

export const SAMPLE_ITEM_ID_PREFIX = "sampleitem";
export type SampleItemId = Id<typeof SAMPLE_ITEM_ID_PREFIX>;
export const SampleItemId = { parse: idParser(SAMPLE_ITEM_ID_PREFIX) } as const;

const MAX_TITLE = 200;

/** Trimmed, 1 to 200 characters. */
export type SampleItemTitle = Brand<string, "SampleItemTitle">;
export const SampleItemTitle = {
  parse(raw: unknown): Result<SampleItemTitle, FieldError> {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "") return err(fieldError("TITLE_REQUIRED", "A title is required."));
    // counted as PostgreSQL counts them in the column's CHECK: code points, not UTF-16 units
    if ([...text].length > MAX_TITLE) {
      return err(fieldError("TITLE_TOO_LONG", `The title must be at most ${MAX_TITLE} characters.`));
    }
    return ok(unsafeBrand<SampleItemTitle>(text));
  },
} as const;

export const SAMPLE_ITEM_STATUSES = ["OPEN", "CLOSED"] as const;
export type SampleItemStatus = (typeof SAMPLE_ITEM_STATUSES)[number];

export interface SampleItem {
  readonly id: SampleItemId;
  readonly title: SampleItemTitle;
  readonly status: SampleItemStatus;
  /** Whether it was still open when its review was due. */
  readonly flagged: boolean;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
}

export function newSampleItem(id: SampleItemId, title: SampleItemTitle, now: Instant): SampleItem {
  return { id, title, status: "OPEN", flagged: false, createdAt: now, updatedAt: now };
}

export function closed(of: SampleItem, now: Instant): SampleItem {
  return { ...of, status: "CLOSED", updatedAt: now };
}

export function flagged(of: SampleItem, now: Instant): SampleItem {
  return { ...of, flagged: true, updatedAt: now };
}
