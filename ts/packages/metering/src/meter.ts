/**
 * Meter declarations, validation rules, and platform definition sync payloads
 * (`docs/contracts/metering.md` section 2).
 */

/** Platform definition sync category for meters (`POST /api/applications/{app}/meters/sync`). */
export const SYNC_CATEGORY = "METERS" as const;

/** Longest meter code in characters (`docs/contracts/metering.md` section 2). */
export const MAX_CODE_LENGTH = 255;

/** Longest meter unit in characters (`[a-z][a-z0-9-]{0,31}`). */
export const MAX_UNIT_LENGTH = 32;

/** Longest meter name in Unicode code points. */
export const MAX_NAME_LENGTH = 100;

/** Longest meter description in Unicode code points. */
export const MAX_DESCRIPTION_LENGTH = 1000;

const METER_CODE_RE = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;
const UNIT_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** Counts Unicode scalar values (matching Rust `.chars().count()` and Go `utf8.RuneCountInString`). */
export function unicodeCharCount(text: string): number {
  let count = 0;
  for (const _ of text) {
    count += 1;
  }
  return count;
}

/**
 * Reports whether `code` is a valid four-segment meter code
 * `{application}:{subdomain}:{aggregate}:{meter}`, each segment `[a-z][a-z0-9-]*`,
 * at most {@link MAX_CODE_LENGTH} characters.
 */
export function isValidMeterCode(code: string): boolean {
  return code.length <= MAX_CODE_LENGTH && METER_CODE_RE.test(code);
}

/**
 * Reports whether `unit` matches `[a-z][a-z0-9-]{0,31}` (for example `count`, `bytes`, `pages`).
 */
export function isValidUnit(unit: string): boolean {
  return unit.length <= MAX_UNIT_LENGTH && UNIT_RE.test(unit);
}

/** One meter definition sent to `POST /api/applications/{application}/meters/sync`. */
export interface MeterDefinition {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly unit: string;
}

/** Definition sync payload for category `METERS` (`docs/contracts/metering.md` section 2 & 15.11). */
export interface MeterSyncPayload {
  readonly category: typeof SYNC_CATEGORY;
  readonly meters: readonly MeterDefinition[];
}

/**
 * A declared usage meter: a named additive quantity recorded by use cases and synced to the
 * FlowCatalyst platform (`docs/contracts/metering.md` section 2).
 *
 * Validation problems (malformed code, wrong application prefix, duplicate code, invalid
 * unit/name/description) are collected and reported together at start-up by `buildMeters`.
 *
 * A meter's unit never changes once synced: a new unit requires a new meter.
 */
export class Meter {
  readonly code: string;
  readonly unit: string;
  readonly name: string;
  readonly description: string;

  constructor(code: string, unit: string, name: string, description = "") {
    this.code = code;
    this.unit = unit;
    this.name = name;
    this.description = description;
    Object.freeze(this);
  }

  /** Convenience factory matching `Meter::new` / `NewMeter`. */
  static of(code: string, unit: string, name: string, description = ""): Meter {
    return new Meter(code, unit, name, description);
  }

  /** Converts this meter into its platform sync {@link MeterDefinition}. */
  definition(): MeterDefinition {
    return {
      code: this.code,
      name: this.name,
      description: this.description,
      unit: this.unit,
    };
  }

  /** Value equality across code, unit, name, and description. */
  equals(other: Meter): boolean {
    return (
      this.code === other.code &&
      this.unit === other.unit &&
      this.name === other.name &&
      this.description === other.description
    );
  }

  /**
   * Returns every validation problem on this meter, optionally checking that the code's first
   * segment matches `application` (when provided and non-empty).
   */
  problems(application?: string): readonly string[] {
    const out: string[] = [];
    if (!isValidMeterCode(this.code)) {
      out.push(
        `the code must be {application}:{subdomain}:{aggregate}:{meter}, each segment [a-z][a-z0-9-]*, at most ${MAX_CODE_LENGTH} characters`,
      );
    } else if (application !== undefined && application.length > 0) {
      const colonIdx = this.code.indexOf(":");
      const first = colonIdx >= 0 ? this.code.slice(0, colonIdx) : this.code;
      if (first !== application) {
        out.push(
          `the code names the application '${first}', not this application's '${application}': an application records only on its own meters`,
        );
      }
    }

    if (!isValidUnit(this.unit)) {
      out.push(
        `the unit ${JSON.stringify(this.unit)} must match [a-z][a-z0-9-]{0,31}, such as count, bytes or pages`,
      );
    }

    const trimmedNameLen = unicodeCharCount(this.name.trim());
    const nameLen = unicodeCharCount(this.name);
    if (trimmedNameLen === 0 || nameLen > MAX_NAME_LENGTH) {
      out.push(`the name is 1 to ${MAX_NAME_LENGTH} characters`);
    }

    if (unicodeCharCount(this.description) > MAX_DESCRIPTION_LENGTH) {
      out.push(`the description is at most ${MAX_DESCRIPTION_LENGTH} characters`);
    }

    return out;
  }
}

/** Declares a {@link Meter} value (alias for `new Meter(...)`). */
export function newMeter(code: string, unit: string, name: string, description = ""): Meter {
  return new Meter(code, unit, name, description);
}

/**
 * Builds the platform definition sync payload (category `METERS`) for `meters`, in declaration
 * order. With no meters declared (`payload.meters.length === 0`), sync sends nothing so existing
 * platform meters are not retired.
 */
export function meterDefinitions(meters: readonly Meter[]): MeterSyncPayload {
  return {
    category: SYNC_CATEGORY,
    meters: meters.map((m) => m.definition()),
  };
}

/** Reports whether a sync payload carries no meters. */
export function isMeterSyncEmpty(payload: MeterSyncPayload): boolean {
  return payload.meters.length === 0;
}
