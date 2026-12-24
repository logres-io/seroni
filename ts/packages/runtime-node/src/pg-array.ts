/**
 * PostgreSQL's array text, `{a,"b,c",NULL}`, with each element read by `element`. An unquoted `NULL` is null; the
 * text 'NULL' comes quoted.
 */
export function parseArray(s: string, element: (item: string) => unknown, delimiter = ","): unknown[] {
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
        out.push(element(item));
      } else {
        const from = i;
        while (s[i] !== delimiter && s[i] !== "}") i++;
        const item = s.slice(from, i);
        out.push(item === "NULL" ? null : element(item));
      }
    }
    i++;
    return out;
  };
  return read();
}

type Parser = ((text: string) => unknown) & { array?: boolean };

/** The part of a postgres.js client's options used here. */
export interface PostgresJsTypes {
  readonly parsers: Record<string, Parser | undefined>;
  /** The array type of each element type. */
  readonly shared: { readonly typeArrayMap: Readonly<Record<string, number>> };
}

/** `box`, the one built-in type whose array is not separated by commas. */
const BOX_ARRAY = "1020";

/**
 * Has postgres.js read arrays with `parseArray`. Its own reader takes a NULL for the element 'NULL' (NaN in a number
 * array, false in a bool one, an error in a jsonb one) and nests an array that does not start at 1.
 *
 * It asks the database for the array types, an application's enums among them, when it connects, and then adds a
 * parser for each. There is no option for that parser, so the assignment is caught: an object asks its prototype
 * before it gets a new key. The parsers of the element types are there from the start and are not touched.
 */
export function readArraysExactly(types: PostgresJsTypes): void {
  const { parsers, shared } = types;
  const catcher = new Proxy(Object.create(null) as object, {
    set(_target, arrayType, _parser, receiver) {
      let element: Parser | undefined;
      const parser: Parser = (text) => {
        element ??= elementParser(String(arrayType));
        return parseArray(text, element, arrayType === BOX_ARRAY ? ";" : ",");
      };
      // postgres.js sets `array` next, and then leaves out the text's first character, which can be a bound's
      Object.defineProperty(parser, "array", { get: () => false, set: () => {} });
      return Reflect.defineProperty(receiver as object, arrayType, { value: parser, writable: true, enumerable: true, configurable: true });
    },
  });
  const elementParser = (arrayType: string): Parser => {
    const oid = Object.keys(shared.typeArrayMap).find((k) => String(shared.typeArrayMap[k]) === arrayType);
    return (oid === undefined ? undefined : parsers[oid]) ?? ((item) => item);
  };
  Object.setPrototypeOf(parsers, catcher);
}
