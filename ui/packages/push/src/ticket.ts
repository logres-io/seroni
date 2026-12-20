// The browser's side of the service's ticket route (docs/contracts/push.md section 6.4a):
// POST {api prefix}/push/ticket with {"topics": [...]} answers {"ticket": "..."}. The route mints
// only for the topics the application's declared rules allow the signed-in caller, so an
// application writes neither the endpoint nor this request.
//
// Nothing here logs or keeps a ticket: it goes from the service's answer to the reader's subscribe
// call and is asked for again before the next one.
import { PushError } from "./core.ts";

/** The ticket route's path under the default API prefix. */
export const DEFAULT_TICKET_URL = "/api/push/ticket";

export interface TicketRouteOptions {
	/**
	 * The ticket route, a path on this origin. Default: `/api/push/ticket`. The request carries the
	 * session cookie, so it is never sent to another origin.
	 */
	url?: string;
	/** Default: `globalThis.fetch`. */
	fetch?: typeof fetch;
}

// A path on this origin: one leading slash, never "//" (which names another host), no query.
const LOCAL_PATH = /^\/(?!\/)[A-Za-z0-9/_-]*$/;

/**
 * The reader's `getTickets` over the service's ticket route:
 *
 *     new PushStream({ baseUrl, topics, fetch, getTickets: ticketsFromRoute() })
 *
 * Each call asks for one fresh ticket for the topics the reader gives it: a same-origin JSON post
 * with the session cookie, redirects refused. A refusal (`401`, `403 TOPIC_FORBIDDEN`, ...) or an
 * answer without a ticket is a `PushError` with the code `TICKET` and the HTTP status; its message
 * never holds a ticket, a topic or the server's text.
 */
export function ticketsFromRoute(options: TicketRouteOptions = {}): (topics: string[]) => Promise<string[]> {
	const url = options.url ?? DEFAULT_TICKET_URL;
	if (!LOCAL_PATH.test(url)) {
		throw new PushError("TICKET", "the ticket route is a path on this origin");
	}
	return async (topics) => {
		const send = options.fetch ?? globalThis.fetch;
		let res: Response;
		try {
			res = await send(url, {
				method: "POST",
				credentials: "same-origin",
				cache: "no-store",
				redirect: "error",
				headers: { "Content-Type": "application/json", Accept: "application/json" },
				body: JSON.stringify({ topics }),
			});
		} catch (err) {
			throw new PushError("TICKET", "the ticket request failed", { cause: err });
		}
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			throw new PushError("TICKET", "the ticket request was refused", { status: res.status });
		}
		let ticket: unknown;
		try {
			const body: unknown = await res.json();
			ticket = typeof body === "object" && body !== null && "ticket" in body ? body.ticket : undefined;
		} catch (err) {
			throw new PushError("TICKET", "the ticket answer is not JSON", { status: res.status, cause: err });
		}
		if (typeof ticket !== "string" || ticket === "") {
			throw new PushError("TICKET", "the ticket answer has no ticket", { status: res.status });
		}
		return [ticket];
	};
}
