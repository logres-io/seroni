/** Maximum length of a protected field label (`docs/contracts/data-protection.md` §3). */
export const MAX_LABEL_LENGTH = 100;

const FIELD_LABEL_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/**
 * Reports whether `label` satisfies `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$` and is at most
 * {@link MAX_LABEL_LENGTH} characters (`docs/contracts/data-protection.md` §3).
 */
export function isValidFieldLabel(label: string): boolean {
  return label.length > 0 && label.length <= MAX_LABEL_LENGTH && FIELD_LABEL_RE.test(label);
}

/** Normalisation function applied to plaintext before computing equality-index values. */
export type NormaliseFn = (plaintext: string) => string;

export interface ProtectedFieldOptions {
  readonly normalise?: NormaliseFn;
}

/**
 * Declaration of a protected field (`docs/contracts/data-protection.md` §3).
 *
 * The label is bound into every ciphertext and derived field key, so it must never change once
 * data has been sealed under it. Register every field when constructing a `Protector`; malformed
 * or duplicate labels are reported together at startup.
 */
export class ProtectedField {
  readonly label: string;
  readonly #normalise: NormaliseFn | undefined;

  constructor(label: string, opts?: ProtectedFieldOptions) {
    this.label = label;
    this.#normalise = opts?.normalise;
    Object.freeze(this);
  }

  static of(label: string, normalise?: NormaliseFn): ProtectedField {
    return new ProtectedField(label, normalise !== undefined ? { normalise } : undefined);
  }

  /**
   * Returns a new {@link ProtectedField} with the given normalisation function attached.
   *
   * Normalisation applies only to equality-index computation (`index` / `searchValues`), never to
   * `seal` or `open`.
   */
  withNormalise(normalise: NormaliseFn): ProtectedField {
    return new ProtectedField(this.label, { normalise });
  }

  /** Applies the field's normalisation function, or returns `value` unchanged when none is set. */
  normalise(value: string): string {
    return this.#normalise !== undefined ? this.#normalise(value) : value;
  }

  /** Returns a startup problem description if the label is invalid, or `null` if valid. */
  labelProblem(): string | null {
    if (!isValidFieldLabel(this.label)) {
      return `the label '${this.label}' must match [a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+ and be at most ${MAX_LABEL_LENGTH} characters, such as customer.identity-number`;
    }
    return null;
  }

  toString(): string {
    return `ProtectedField(${this.label})`;
  }
}
