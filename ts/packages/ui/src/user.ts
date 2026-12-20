import type { Context, Result } from "@seroni/core";
import type { ShellUser } from "@seroni/kit";

/** Who signed in, as much as the shell shows: an `AuthPrincipal` of `@seroni/auth` satisfies it. */
export interface ShellPrincipal {
  readonly id: string;
  readonly name?: string | undefined;
  readonly email?: string | undefined;
}

const SEPARATOR = /[\p{White_Space}._-]+/u;

function upper(ch: string): string {
  const u = ch.toUpperCase();
  return [...u].length === 1 ? u : ch;
}

/**
 * The upper-cased first letters of the first two words of a name (`Ada Lovelace` is `AL`), or, for an address, of
 * the part before `@` split at `.`, `_` and `-` (`ada.lovelace@x.org` is `AL`); `?` when there is no letter or digit.
 */
export function initials(name: string): string {
  const at = name.indexOf("@");
  const local = at < 0 ? name : name.slice(0, at);
  const out: string[] = [];
  for (const word of local.split(SEPARATOR)) {
    if (word === "") continue;
    out.push(upper([...word][0] as string));
    if (out.length === 2) break;
  }
  return out.length === 0 ? "?" : out.join("");
}

/**
 * The signed-in user for the app shell from the principal the session carries: the display name (the email when the
 * token had no name, the principal id when it had neither), the email and the initials. `undefined` for no principal.
 */
export function shellUser(principal: ShellPrincipal | undefined): ShellUser | undefined {
  if (principal === undefined) return undefined;
  const name = principal.name !== undefined && principal.name !== "" ? principal.name : principal.email !== undefined && principal.email !== "" ? principal.email : principal.id;
  return { name, email: principal.email ?? "", initials: initials(name) };
}

/**
 * {@link shellUser} from a request's `Context`. The `Context` carries the principal's id and not its name or email
 * (the auth module drops them when it builds it), so the user is named by the id; give {@link shellUser} the
 * session's `AuthPrincipal` for the name and email. `undefined` before the context resolver ran and for an
 * unauthenticated request.
 */
export function shellUserOfContext(ctx: Context | undefined): ShellUser | undefined {
  return ctx?.principal === undefined ? undefined : shellUser({ id: ctx.principal.id });
}

/** What {@link shellUserOfRequest} reads: `Sessions` of `@seroni/auth` satisfies it. */
export interface CurrentSession {
  current(req: Request): Promise<Result<{ readonly principal: ShellPrincipal } | null, unknown>>;
}

/**
 * The signed-in user of a request's browser session for the app shell (Go `fwui.ShellUser(r)`, which reads
 * `auth.Current`): the session's principal with its name and email, which a `Context` does not carry.
 * `undefined` without a signed-in session, or when the session cannot be read.
 */
export async function shellUserOfRequest(sessions: CurrentSession, req: Request): Promise<ShellUser | undefined> {
  const current = await sessions.current(req);
  return current.ok && current.value !== null ? shellUser(current.value.principal) : undefined;
}
