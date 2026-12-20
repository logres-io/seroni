const USAGE = "usage: orders-demo-ui serve --port <free port>";

/** The ports that belong to a running fcdev: the demo refuses them. */
const REFUSED_PORTS: readonly number[] = [8080, 15432];

/** The port of `serve --port N` (or `--port=N`), or the message to print: there is no default port. */
export function parseServe(args: readonly string[]): { readonly ok: true; readonly port: number } | { readonly ok: false; readonly error: string } {
  const fail = (error: string): { readonly ok: false; readonly error: string } => ({ ok: false, error });
  if (args.length < 2 || args[0] !== "serve") return fail(USAGE);
  const rest = args.slice(1);
  let value: string;
  if (rest.length === 2 && rest[0] === "--port") value = rest[1] as string;
  else if (rest.length === 1 && (rest[0] as string).startsWith("--port=")) value = (rest[0] as string).slice("--port=".length);
  else return fail(USAGE);
  const port = /^[+-]?\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(`--port ${JSON.stringify(value)} is not a port number\n${USAGE}`);
  if (REFUSED_PORTS.includes(port)) return fail(`port ${port} is refused: it belongs to a running fcdev\n${USAGE}`);
  return { ok: true, port };
}
