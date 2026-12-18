import { strict as assert } from "node:assert";
import { describe, it } from "vitest";
import { DEFAULT_TICKET_URL, PushError, PushStream, ticketsFromRoute } from "../src/index.ts";

// A made-up value: it stands for a ticket and is nothing else.
const TICKET = "ticket-for-this-test";

interface Call {
	url: string;
	init: RequestInit;
}

function urlOf(input: string | URL | Request): string {
	if (typeof input === "string") return input;
	return input instanceof URL ? input.href : input.url;
}

/** A fetch that records its calls and answers from a script. */
function fakeFetch(answer: (call: Call) => Response): { fetch: typeof fetch; calls: Call[] } {
	const calls: Call[] = [];
	const fetchFn: typeof fetch = (input, init) => {
		const call = { url: urlOf(input), init: init ?? {} };
		calls.push(call);
		try {
			return Promise.resolve(answer(call));
		} catch (err) {
			return Promise.reject(err instanceof Error ? err : new Error(String(err)));
		}
	};
	return { fetch: fetchFn, calls };
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function refusal(run: () => Promise<unknown>): Promise<PushError> {
	try {
		await run();
	} catch (err) {
		assert.ok(err instanceof PushError, `not a PushError: ${String(err)}`);
		return err;
	}
	throw new Error("the call did not fail");
}

describe("ticketsFromRoute", () => {
	it("posts the topics to the ticket route, same-origin, and answers the one ticket", async () => {
		const { fetch, calls } = fakeFetch(() => json(200, { ticket: TICKET }));
		const getTickets = ticketsFromRoute({ fetch });
		assert.deepEqual(await getTickets(["orders:client:acme:board", "orders:announcements"]), [TICKET]);
		assert.equal(calls.length, 1);
		const call = calls[0];
		assert.ok(call);
		assert.equal(call.url, "/api/push/ticket");
		assert.equal(call.url, DEFAULT_TICKET_URL);
		assert.equal(call.init.method, "POST");
		assert.equal(call.init.credentials, "same-origin");
		assert.equal(call.init.redirect, "error");
		assert.equal(call.init.cache, "no-store");
		assert.deepEqual(call.init.headers, { "Content-Type": "application/json", Accept: "application/json" });
		assert.equal(call.init.body, JSON.stringify({ topics: ["orders:client:acme:board", "orders:announcements"] }));
	});

	it("asks again on every call: a ticket is never kept", async () => {
		let n = 0;
		const { fetch, calls } = fakeFetch(() => json(200, { ticket: `${TICKET}-${String(++n)}` }));
		const getTickets = ticketsFromRoute({ fetch });
		assert.deepEqual(await getTickets(["orders:a"]), [`${TICKET}-1`]);
		assert.deepEqual(await getTickets(["orders:a"]), [`${TICKET}-2`]);
		assert.equal(calls.length, 2);
	});

	it("takes another path on this origin", async () => {
		const { fetch, calls } = fakeFetch(() => json(200, { ticket: TICKET }));
		await ticketsFromRoute({ fetch, url: "/v1/orders/push/ticket" })(["orders:a"]);
		assert.equal(calls[0]?.url, "/v1/orders/push/ticket");
	});

	it("refuses a route that is not a path on this origin, before any request", () => {
		const { fetch, calls } = fakeFetch(() => json(200, { ticket: TICKET }));
		for (const url of [
			"https://evil.example/api/push/ticket",
			"//evil.example/api/push/ticket",
			"api/push/ticket",
			"",
			"/api/push/ticket?x=1",
			"/api/push/ticket#x",
			"/api\\push",
			"javascript:alert(1)",
		]) {
			assert.throws(() => ticketsFromRoute({ fetch, url }), PushError, url);
		}
		assert.equal(calls.length, 0);
	});

	it("turns a refusal into a PushError with the status, and nothing of the server's text", async () => {
		for (const status of [400, 401, 403, 415, 500, 503]) {
			const { fetch } = fakeFetch(() =>
				json(status, { error: "TOPIC_FORBIDDEN", message: "secret words about orders:client:acme:board" }),
			);
			const err = await refusal(() => ticketsFromRoute({ fetch })(["orders:client:acme:board"]));
			assert.equal(err.code, "TICKET");
			assert.equal(err.status, status);
			assert.ok(!/secret|orders:|TOPIC_FORBIDDEN/.test(err.message), err.message);
		}
	});

	it("turns a network failure into a PushError that keeps the cause", async () => {
		const cause = new TypeError("Failed to fetch");
		const { fetch } = fakeFetch(() => {
			throw cause;
		});
		const err = await refusal(() => ticketsFromRoute({ fetch })(["orders:a"]));
		assert.equal(err.code, "TICKET");
		assert.equal(err.status, undefined);
		assert.equal(err.cause, cause);
	});

	it("refuses an answer without a ticket", async () => {
		const answers: Response[] = [
			json(200, {}),
			json(200, { ticket: "" }),
			json(200, { ticket: 7 }),
			json(200, { tickets: [TICKET] }),
			json(200, null),
			json(200, [TICKET]),
			new Response("<html>sign in</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
			new Response("", { status: 200 }),
		];
		for (const answer of answers) {
			const { fetch } = fakeFetch(() => answer);
			const err = await refusal(() => ticketsFromRoute({ fetch })(["orders:a"]));
			assert.equal(err.code, "TICKET");
			assert.equal(err.status, 200);
			assert.ok(!err.message.includes(TICKET), err.message);
		}
	});

	it("is the reader's getTickets: the ticket goes into the subscribe call", async () => {
		const route = fakeFetch(() => json(200, { ticket: TICKET }));
		const subscribes: unknown[] = [];
		const host: typeof fetch = (input, init) => {
			if (urlOf(input).endsWith("/push/subscriptions")) {
				const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
				subscribes.push(body);
				return Promise.resolve(
					json(200, {
						streamToken: "st",
						expiresAt: "2030-01-01T00:00:00Z",
						granted: ["orders:a"],
						denied: [],
					}),
				);
			}
			// the stream: `subscribed`, then it stays open until the reader closes it
			const enc = new TextEncoder();
			return Promise.resolve(
				new Response(
					new ReadableStream<Uint8Array>({
						start(c) {
							c.enqueue(enc.encode(`event: subscribed\ndata: ${JSON.stringify({ granted: ["orders:a"], latest: 0 })}\n\n`));
						},
					}),
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				),
			);
		};
		const stream = new PushStream({
			baseUrl: "https://platform.test/api",
			topics: ["orders:a"],
			fetch: host,
			streamFetch: host,
			getTickets: ticketsFromRoute({ fetch: route.fetch }),
		});
		const subscribed = new Promise<void>((resolve) => {
			stream.addEventListener("subscribed", () => {
				resolve();
			});
		});
		stream.start();
		await subscribed;
		stream.stop();
		assert.equal(route.calls.length, 1);
		assert.deepEqual(subscribes, [{ topics: ["orders:a"], tickets: [TICKET] }]);
	});
});
