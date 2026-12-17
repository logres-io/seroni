/** Serializes `value` as JSON text; `undefined` becomes `null` so a column always holds JSON. */
export function toJson(value: unknown): string {
  const text = JSON.stringify(value);
  return text === undefined ? "null" : text;
}

/** Parses JSON text from a jsonb column; an absent column reads as `null`. */
export function fromJson<T>(raw: string | undefined): T {
  if (raw === undefined || raw === "") return null as T;
  return JSON.parse(raw) as T;
}

export function byteLength(text: string | undefined): number {
  return text === undefined ? 0 : Buffer.byteLength(text, "utf8");
}
