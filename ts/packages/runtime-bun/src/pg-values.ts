/*
 * PostgreSQL's bytes, as `Bun.SQL`'s raw mode gives them, to the values `postgres.js` gives on Node.
 *
 * A statement without parameters is answered in PostgreSQL's text format. With parameters, Bun asks for the binary
 * format for the types in `BINARY` and text for all others. The answer does not say which, so the choice is
 * repeated here and `CHECK_SQL` proves it on the Bun in use.
 */

export type Decode = (bytes: Buffer) => unknown;

export const INT8 = 20;

const text: Decode = (b) => b.toString("utf8");
const number: Decode = (b) => Number(b.toString("latin1"));
const json: Decode = (b) => JSON.parse(b.toString("utf8")) as unknown;
const bool: Decode = (b) => b[0] === 0x74;

/** Everything not listed is its text: `int8` and `numeric` (a number cannot hold them), dates and times, uuid. */
const TEXT = new Map<number, Decode>([
  [16, bool],
  [17, (b) => Buffer.from(b.toString("latin1", 2), "hex")],
  [21, number],
  [23, number],
  [26, number],
  [700, number],
  [701, number],
  [114, json],
  [3802, json],
]);

const MICROS_PER_DAY = 86_400_000_000;
/** Days from 1970-01-01 to 2000-01-01, where PostgreSQL counts from. */
const EPOCH_DAYS = 10_957;

const TWO: readonly string[] = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, "0"));

/** `08:00:03.12`: the fraction without its trailing zeros, as PostgreSQL writes it. */
function timeText(micros: number): string {
  const seconds = Math.floor(micros / 1_000_000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const clock = `${TWO[hours]!}:${TWO[minutes - hours * 60]!}:${TWO[seconds - minutes * 60]!}`;
  let fraction = micros - seconds * 1_000_000;
  if (fraction === 0) return clock;
  let width = 6;
  for (; fraction % 10 === 0; width--) fraction /= 10;
  return `${clock}.${String(fraction).padStart(width, "0")}`;
}

/** `2026-10-13` of a day counted from 2000-01-01, and whether it is before the year 1. */
function dateText(days: number): { readonly text: string; readonly bc: boolean } {
  // civil date from a day count (Howard Hinnant's algorithm), right for every year PostgreSQL has
  const z = days + EPOCH_DAYS + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  const shown = String(year > 0 ? year : 1 - year).padStart(4, "0");
  return { text: `${shown}-${TWO[month]!}-${TWO[day]!}`, bc: year <= 0 };
}

/** The days read before: the rows of an answer share them, and each of its columns has its own. */
const DATES = new Map<number, ReturnType<typeof dateText>>();
const MAX_DATES = 10_000;

function cachedDate(days: number): ReturnType<typeof dateText> {
  let date = DATES.get(days);
  if (date === undefined) {
    if (DATES.size >= MAX_DATES) DATES.clear();
    date = dateText(days);
    DATES.set(days, date);
  }
  return date;
}

function timestampText(b: Buffer, zone: string): string {
  // by hand: the read methods of a `Buffer` check their arguments each time, and a list has many of these
  const high = (b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!;
  const low = ((b[4]! << 24) | (b[5]! << 16) | (b[6]! << 8) | b[7]!) >>> 0;
  if (high === 0x7fffffff && low === 0xffffffff) return "infinity";
  if (high === -0x80000000 && low === 0) return "-infinity";
  let days: number;
  let micros: number;
  if (high >= -0x200000 && high < 0x200000) {
    const total = high * 0x1_0000_0000 + low; // exact below 2^53
    days = Math.floor(total / MICROS_PER_DAY);
    micros = total - days * MICROS_PER_DAY;
  } else {
    const total = b.readBigInt64BE(0);
    const day = BigInt(MICROS_PER_DAY);
    const rest = ((total % day) + day) % day;
    days = Number((total - rest) / day);
    micros = Number(rest);
  }
  const date = cachedDate(days);
  const shown = `${date.text} ${timeText(micros)}${zone}`;
  return date.bc ? `${shown} BC` : shown;
}

function numericText(b: Buffer): string {
  const digits = b.readInt16BE(0);
  const weight = b.readInt16BE(2);
  const sign = b.readUInt16BE(4);
  const scale = b.readInt16BE(6);
  if (sign === 0xc000) return "NaN";
  if (sign === 0xd000) return "Infinity";
  if (sign === 0xf000) return "-Infinity";
  const group = (i: number): string => (i >= 0 && i < digits ? String(b.readInt16BE(8 + i * 2)) : "0").padStart(4, "0");
  let whole = "";
  for (let i = 0; i <= weight; i++) whole += group(i);
  let out = whole.replace(/^0+/, "") || "0";
  if (scale > 0) {
    let part = "";
    for (let i = weight + 1; part.length < scale; i++) part += group(i);
    out += `.${part.slice(0, scale)}`;
  }
  return sign === 0x4000 ? `-${out}` : out;
}

const FLOAT = new Float32Array(1);
const FLOAT_BITS = new Int32Array(FLOAT.buffer);

/** The `float4` next to this one, away from zero or towards it. */
function neighbour(value: number, step: 1 | -1): number {
  FLOAT[0] = value;
  FLOAT_BITS[0]! += step;
  return FLOAT[0];
}

/** `value` to `p` digits. Exactly between two, it is the one that ends in an even digit, where `toPrecision` goes up. */
function rounded(value: number, p: number): number {
  const [digits, exponent] = value.toExponential(p + 1).split("e") as [string, string];
  if (!digits.endsWith("50") || Number(`${digits}e${exponent}`) !== value) return Number(value.toPrecision(p));
  const down = digits.slice(0, -2);
  return "02468".includes(down.replace(/\.$/, "").at(-1)!) ? Number(`${down}e${exponent}`) : Number(value.toPrecision(p));
}

/** The shortest number that is this `float4`, as PostgreSQL's text is: 0.1 and not 0.10000000149. */
function float4(value: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  // a normal float4 has at least 6 digits; the tiny ones below have fewer
  for (let p = Math.abs(value) < 1.2e-38 ? 1 : 6; p < 9; p++) {
    const short = rounded(value, p);
    if (Math.fround(short) !== value) continue;
    // PostgreSQL does not take a number exactly between two float4s
    if (short === value) return short;
    const other = neighbour(value, Math.abs(short) > Math.abs(value) ? 1 : -1);
    if (short !== (value + other) / 2) return short;
  }
  return Number(value.toPrecision(9));
}

function binaryArray(element: Decode): Decode {
  return (b) => {
    const dimensions = b.readInt32BE(0);
    if (dimensions === 0) return [];
    const sizes = Array.from({ length: dimensions }, (_, i) => b.readInt32BE(12 + i * 8));
    let at = 12 + dimensions * 8;
    const read = (depth: number): unknown[] =>
      Array.from({ length: sizes[depth]! }, () => {
        if (depth + 1 < dimensions) return read(depth + 1);
        const size = b.readInt32BE(at);
        at += 4;
        if (size < 0) return null;
        at += size;
        return element(b.subarray(at - size, at));
      });
    return read(0);
  };
}

const int4Binary: Decode = (b) => b.readInt32BE(0);
const float4Binary: Decode = (b) => float4(b.readFloatBE(0));

/** The types Bun asks for in binary. */
const BINARY = new Map<number, Decode>([
  [16, (b) => b[0] !== 0],
  [17, (b) => Buffer.from(b)],
  [23, int4Binary],
  [700, float4Binary],
  [701, (b) => b.readDoubleBE(0)],
  [1007, binaryArray(int4Binary)],
  [1021, binaryArray(float4Binary)],
  [1083, (b) => timeText(b.readInt32BE(0) * 0x1_0000_0000 + b.readUInt32BE(4))],
  [1114, (b) => timestampText(b, "")],
  [1184, (b) => timestampText(b, "+00")],
  [1700, numericText],
]);

/** Types whose text is the value, so nobody has to ask the database whether they are arrays. */
const PLAIN: ReadonlySet<number> = new Set([
  18, 19, 20, 25, 705, 869, 650, 790, 829, 1042, 1043, 1082, 1083, 1114, 1184, 1186, 1266, 1700, 2278, 2950, 3614,
]);

/** PostgreSQL's array text, `{a,"b,c",NULL}`, with each element read by `element`. */
export function textArray(element: Decode, delimiter = ","): Decode {
  return (bytes) => {
    const s = bytes.toString("utf8");
    let i = s.indexOf("{"); // past the bounds of an array that does not start at 1: `[0:1]={5,6}`
    const read = (): unknown[] => {
      const out: unknown[] = [];
      i++;
      while (s[i] !== "}") {
        if (s[i] === delimiter) i++;
        if (s[i] === "{") {
          out.push(read());
        } else if (s[i] === '"') {
          let item = "";
          for (i++; s[i] !== '"'; i++) {
            if (s[i] === "\\") i++;
            item += s[i];
          }
          i++;
          out.push(element(Buffer.from(item)));
        } else {
          const from = i;
          while (s[i] !== delimiter && s[i] !== "}") i++;
          const item = s.slice(from, i);
          out.push(item === "NULL" ? null : element(Buffer.from(item)));
        }
      }
      i++;
      return out;
    };
    return read();
  };
}

/**
 * The types for which `Bun.SQL` makes the same value as `postgres.js` by itself, which is faster: `int8` only once its
 * `bigint` is a string. Not here: dates and times (a `Date` has no microseconds), `float4`, and arrays.
 */
const NATIVE: ReadonlySet<number> = new Set([16, 17, INT8, 21, 23, 25, 26, 114, 701, 1042, 1043, 1700, 2950, 3802]);

export function isNative(oid: number): boolean {
  return NATIVE.has(oid);
}

/** What `pg_type` says of a type this file does not know. */
export interface TypeInfo {
  /** The element type, when it is an array. */
  readonly element: number | undefined;
  readonly delimiter: string;
}

export const TYPE_SQL =
  "SELECT typelem::int8::text AS element, typdelim::text AS delimiter, (typcategory = 'A' AND typlen = -1 AND typelem <> 0)::text AS is_array FROM pg_type WHERE oid = $1::text::oid";

/** True when the column's type must be looked up before `decoder` can be asked for it. */
export function needsLookup(oid: number, binary: boolean, known: ReadonlyMap<number, TypeInfo>): boolean {
  return !TEXT.has(oid) && !PLAIN.has(oid) && !known.has(oid) && !(binary && BINARY.has(oid));
}

export function decoder(oid: number, binary: boolean, known: ReadonlyMap<number, TypeInfo>): Decode {
  const fromBinary = binary ? BINARY.get(oid) : undefined;
  if (fromBinary !== undefined) return fromBinary;
  const info = known.get(oid);
  if (info?.element !== undefined) return textArray(TEXT.get(info.element) ?? text, info.delimiter);
  return TEXT.get(oid) ?? text;
}

/** The arrays every application may meet. */
export const BUILT_IN_ARRAYS: readonly (readonly [number, TypeInfo])[] = [
  [1000, 16], [1001, 17], [1005, 21], [1007, 23], [1009, 25], [1015, 1043], [1016, 20], [1021, 700], [1022, 701],
  [1115, 1114], [1182, 1082], [1185, 1184], [1231, 1700], [199, 114], [2951, 2950], [3807, 3802],
].map(([array, element]) => [array!, { element, delimiter: "," }] as const);

/**
 * One value of each type of `BINARY`, and of the common ones in text. Its answer must be `CHECK_ROW`: a Bun that asks
 * for other formats would otherwise give wrong values without an error.
 */
export const CHECK_SQL = `SELECT true AS b, '\\xdead'::bytea AS y, 77::int4 AS i4, 1234::int2 AS i2, 0.1::float4 AS f4, 0.1::float8 AS f8,
  9007199254740993::int8 AS i8, -10203.0450::numeric AS n, '2026-10-13 08:00:03.123456+00'::timestamptz AS tz,
  '1999-12-31 23:59:59.5'::timestamp AS ts, '2026-10-13'::date AS d, '08:00:01.5'::time AS t, '{1,NULL}'::int4[] AS ia,
  '{0.1}'::float4[] AS fa, '{9007199254740993}'::int8[] AS i8a, '{0.1}'::float8[] AS f8a, '{a,NULL}'::text[] AS ta,
  '{2026-10-13 08:00:03.123456+00}'::timestamptz[] AS tza, '{t}'::bool[] AS ba, '{"a":1}'::jsonb AS j, 'x'::text AS x,
  '00000000-0000-0000-0000-0000000000ff'::uuid AS u WHERE $1::int = 1`;

export const CHECK_ROW = {
  b: true, y: "dead", i4: 77, i2: 1234, f4: 0.1, f8: 0.1, i8: "9007199254740993", n: "-10203.0450",
  tz: "2026-10-13 08:00:03.123456+00", ts: "1999-12-31 23:59:59.5", d: "2026-10-13", t: "08:00:01.5", ia: [1, null],
  fa: [0.1], i8a: ["9007199254740993"], f8a: [0.1], ta: ["a", null], tza: ["2026-10-13 08:00:03.123456+00"], ba: [true],
  j: { a: 1 }, x: "x", u: "00000000-0000-0000-0000-0000000000ff",
};
