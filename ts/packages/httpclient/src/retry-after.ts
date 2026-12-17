const HTTP_DATE_RE =
  /^[A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} (?:GMT|UTC|[+-]\d{4})$/;

/** The wait a `Retry-After` asks for: whole seconds or an HTTP date; undefined when it is neither. */
export function parseRetryAfterMs(raw: string | undefined, nowMs: number): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d{1,9}$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  if (!HTTP_DATE_RE.test(trimmed)) return undefined;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}
