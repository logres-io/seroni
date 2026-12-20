// The <fc-push> element's logic against an in-test gateway that speaks the push wire
// (conformance/push/wire.json), the one ui/packages/push/test uses, and an in-test service that
// answers the ticket route.
import { strict as assert } from "node:assert";
import { describe, it } from "vitest";
import { COALESCE_MS, FALLBACK_POLL_MS, NOT_OPEN_MS, PushListener, RESTART_MS } from "../src/listener.ts";
import type { Timers } from "../src/listener.ts";

const GATEWAY = "https://platform.test/api";
const TICKET_URL = "/ui/push/ticket";
const TOPIC = "orders:long-run:prn_1:run_1";

// Values that must never reach the console. They are made up here and stand for nothing.
const TICKET = "ticket-eyJhbGciOiJFZERTQSJ9.e30.c2ln";
const STREAM_TOKEN = "stream-token-c2VjcmV0";

const enc = new TextEncoder();

function sse(id: string | null, type: string, data: unknown): string {
	return `${id === null ? "" : `id: ${id}\n`}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
const pushEv = (id: number, topic = TOPIC): string => sse(String(id), "long-run.changed", { topic, data: { id: "run_1" } });
const subscribedEv = (granted: string[] = [TOPIC]): string => sse(null, "subscribed", { granted, latest: 0 });
const resetEv = (latest: number): string => sse(String(latest), "reset", { reason: "retention", latest });

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type StreamScript = { status: number; body?: unknown } | { chunks: string[]; hold?: boolean } | Error;

/** A clock the test owns: timers fire only when the test advances it. */
class Clock implements Timers {
	now = 0;
	private seq = 0;
	private pending = new Map<number, { at: number; fn: () => void }>();

	set = (fn: () => void, ms: number): unknown => {
		const id = ++this.seq;
		this.pending.set(id, { at: this.now + ms, fn });
		return id;
	};

	clear = (handle: unknown): void => {
		this.pending.delete(handle as number);
	};

	/** Moves the clock, firing what is due in order. */
	advance(ms: number): void {
		const end = this.now + ms;
		for (;;) {
			let next: [number, { at: number; fn: () => void }] | undefined;
			for (const e of this.pending) {
				if (e[1].at <= end && (next === undefined || e[1].at < next[1].at)) next = e;
			}
			if (next === undefined) break;
			this.pending.delete(next[0]);
			this.now = next[1].at;
			next[1].fn();
		}
		this.now = end;
	}

	get size(): number {
		return this.pending.size;
	}
}

/** The service's ticket route and the gateway's two routes, scripted. */
class World {
	clock = new Clock();
	events = 0;
	warnings: string[] = [];
	hidden = false;

	ticketCalls: { url: string; init: RequestInit }[] = [];
	ticketScript: (Response | Error)[] = [];
	ticketsMinted = 0;

	subscribes: { topics: string[]; tickets: string[]; init: RequestInit }[] = [];
	subscribeScript: (Response | Error)[] = [];

	gets: { url: URL; init: RequestInit }[] = [];
	streamScript: StreamScript[] = [];
	controllers: ReadableStreamDefaultController<Uint8Array>[] = [];

	/** Resolvers of the reader's waits between attempts: a test lets one pass with `passWait`. */
	waits: { ms: number; pass: () => void }[] = [];

	fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (raw === TICKET_URL) {
			this.ticketCalls.push({ url: raw, init });
			const next = this.ticketScript.shift();
			if (next instanceof Error) return Promise.reject(next);
			if (next) return Promise.resolve(next);
			this.ticketsMinted++;
			return Promise.resolve(json(200, { ticket: `${TICKET}-${String(this.ticketsMinted)}` }));
		}
		const url = new URL(raw);
		if (url.pathname === "/api/push/subscriptions") {
			const body = JSON.parse(String(init.body)) as { topics: string[]; tickets: string[] };
			this.subscribes.push({ ...body, init });
			const next = this.subscribeScript.shift();
			if (next instanceof Error) return Promise.reject(next);
			if (next) return Promise.resolve(next);
			return Promise.resolve(
				json(200, { streamToken: `${STREAM_TOKEN}-${String(this.subscribes.length)}`, expiresAt: "2030-01-01T00:00:00Z", granted: body.topics, denied: [] }),
			);
		}
		assert.equal(url.pathname, "/api/push/stream");
		this.gets.push({ url, init });
		const script = this.streamScript.shift() ?? { chunks: [subscribedEv()], hold: true };
		if (script instanceof Error) return Promise.reject(script);
		if ("status" in script) return Promise.resolve(json(script.status, script.body ?? {}));
		const signal = init.signal;
		const stream = new ReadableStream<Uint8Array>({
			start: (c) => {
				this.controllers.push(c);
				for (const ch of script.chunks) c.enqueue(enc.encode(ch));
				if (!script.hold) c.close();
				signal?.addEventListener("abort", () => {
					try {
						c.error(new DOMException("aborted", "AbortError"));
					} catch {
						// already closed
					}
				});
			},
		});
		return Promise.resolve(new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
	};

	/** Sends bytes on the newest open stream. */
	send(text: string): void {
		const c = this.controllers.at(-1);
		assert.ok(c, "no open stream");
		c.enqueue(enc.encode(text));
	}

	listener(over: { topics?: string[]; gateway?: string; ticketUrl?: string } = {}): PushListener {
		return new PushListener({
			gateway: over.gateway ?? GATEWAY,
			topics: over.topics ?? [TOPIC],
			ticketUrl: over.ticketUrl ?? TICKET_URL,
			dispatch: () => {
				this.events++;
			},
			warn: (m) => {
				this.warnings.push(m);
			},
			fetch: this.fetch,
			timers: this.clock,
			hidden: () => this.hidden,
			random: () => 0.5,
			sleep: (ms, signal) =>
				new Promise<void>((resolve, reject) => {
					if (signal.aborted) {
						reject(new Error("aborted"));
						return;
					}
					signal.addEventListener("abort", () => {
						reject(new Error("aborted"));
					});
					this.waits.push({ ms, pass: resolve });
				}),
		});
	}

	/** Lets the reader's oldest wait between attempts pass. */
	async passWait(): Promise<void> {
		await until(() => this.waits.length > 0, "the reader to wait");
		this.waits.shift()?.pass();
	}
}

async function until(cond: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 500; i++) {
		if (cond()) return;
		await new Promise((r) => setImmediate(r));
	}
	assert.fail(`timed out waiting for ${what}`);
}

/** Lets everything already queued run. */
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

/** Starts a listener and waits for its stream to be open; the `subscribed` event is then consumed. */
async function open(w: World, l: PushListener): Promise<void> {
	l.start();
	await until(() => w.controllers.length > 0, "the stream");
	await settle();
	w.clock.advance(COALESCE_MS);
	assert.equal(w.events, 1, "subscribed gives one event");
	w.events = 0;
}

describe("the ticket and the subscription", () => {
	it("posts the topics to the service's ticket route, same-origin, and subscribes at the gateway with the ticket and no cookie", async () => {
		const w = new World();
		const l = w.listener({ topics: [TOPIC, "orders:board"] });
		l.start();
		await until(() => w.gets.length === 1, "the stream request");

		assert.equal(w.ticketCalls.length, 1);
		const t = w.ticketCalls[0]?.init;
		assert.equal(t?.method, "POST");
		assert.equal(t?.credentials, "same-origin");
		assert.equal(t?.redirect, "error");
		assert.deepEqual(t?.headers, { "Content-Type": "application/json", Accept: "application/json" });
		assert.deepEqual(JSON.parse(String(t?.body)), { topics: [TOPIC, "orders:board"] });

		assert.equal(w.subscribes.length, 1);
		assert.deepEqual(w.subscribes[0]?.topics, [TOPIC, "orders:board"]);
		assert.deepEqual(w.subscribes[0]?.tickets, [`${TICKET}-1`]);
		assert.equal(w.subscribes[0]?.init.credentials, "omit", "the gateway is never sent a cookie");
		assert.equal(w.subscribes[0]?.init.mode, "cors");

		const stream = w.gets[0];
		assert.ok(stream);
		assert.equal(stream.url.origin + stream.url.pathname, `${GATEWAY}/push/stream`);
		assert.equal(stream.init.credentials, "omit");
		l.stop();
	});

	it("gives one event when the stream reports subscribed, so state read before it opened is read again", async () => {
		const w = new World();
		const l = w.listener();
		l.start();
		await until(() => w.controllers.length > 0, "the stream");
		await settle();
		assert.equal(w.events, 0, "the event waits for the burst to end");
		w.clock.advance(COALESCE_MS - 1);
		assert.equal(w.events, 0);
		w.clock.advance(1);
		assert.equal(w.events, 1);
		assert.equal(l.inFallback, false);
		assert.deepEqual(w.warnings, []);
		l.stop();
	});
});

describe("pushes", () => {
	it("gives one event for a push", async () => {
		const w = new World();
		const l = w.listener();
		await open(w, l);
		w.send(pushEv(1));
		await settle();
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 1);
		w.clock.advance(60_000);
		assert.equal(w.events, 1, "nothing more without a push");
		l.stop();
	});

	it("gives one event for a burst, 150 ms after its first push, and another for a push after it", async () => {
		const w = new World();
		const l = w.listener();
		await open(w, l);
		for (let id = 1; id <= 20; id++) w.send(pushEv(id));
		await settle();
		w.clock.advance(100);
		w.send(pushEv(21));
		await settle();
		assert.equal(w.events, 0);
		w.clock.advance(50);
		assert.equal(w.events, 1, "the burst is one event; a late push does not postpone it");

		w.send(pushEv(22));
		await settle();
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 2);
		l.stop();
	});

	it("gives one event for a reset", async () => {
		const w = new World();
		const l = w.listener();
		await open(w, l);
		w.send(resetEv(40));
		await settle();
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 1);
		l.stop();
	});
});

describe("renewal", () => {
	it("asks for a fresh ticket and subscribes again when the stream's token expires", async () => {
		const w = new World();
		const l = w.listener();
		await open(w, l);
		w.send(sse(null, "auth-expired", {}));
		await until(() => w.gets.length === 2, "the second stream");
		await settle();

		assert.equal(w.ticketCalls.length, 2, "a ticket is never kept: each subscribe has its own");
		assert.deepEqual(w.subscribes[1]?.tickets, [`${TICKET}-2`]);
		assert.notEqual(w.gets[1]?.url.searchParams.get("st"), w.gets[0]?.url.searchParams.get("st"));
		// the new stream reports subscribed: one event, and no fallback in between
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 1);
		assert.equal(l.inFallback, false);
		assert.deepEqual(w.warnings, []);
		l.stop();
	});

	it("subscribes again with a fresh ticket when the gateway no longer knows the stream token", async () => {
		const w = new World();
		w.streamScript.push({ status: 401, body: { error: "STREAM_TOKEN_INVALID" } });
		const l = w.listener();
		l.start();
		await until(() => w.controllers.length === 1, "the stream after the 401");
		assert.equal(w.ticketCalls.length, 2);
		assert.equal(w.subscribes.length, 2);
		l.stop();
	});
});

describe("the fallback", () => {
	it("refreshes every 15 seconds while the gateway cannot be reached, warns once, and recovers", async () => {
		const w = new World();
		// what a browser reports for a refused CORS request, a blocked connect-src and a dead network alike
		w.subscribeScript.push(new TypeError("Failed to fetch"), new TypeError("Failed to fetch"));
		const l = w.listener();
		l.start();
		await until(() => l.inFallback, "the fallback");

		assert.equal(w.warnings.length, 1);
		assert.match(w.warnings[0] ?? "", /^fc-push: the push gateway cannot be reached \(network or CORS/);
		assert.match(w.warnings[0] ?? "", /refreshing every 15 seconds instead$/);
		// at once, then on the interval
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 1);
		w.clock.advance(FALLBACK_POLL_MS);
		assert.equal(w.events, 2);
		w.clock.advance(FALLBACK_POLL_MS);
		assert.equal(w.events, 3);

		// it keeps trying the gateway, with the reader's backoff: the second attempt fails too
		assert.equal(w.waits[0]?.ms, 3000);
		await w.passWait();
		await until(() => w.subscribes.length === 2, "the second attempt");
		await settle();
		assert.equal(w.waits[0]?.ms, 6000);
		assert.equal(w.warnings.length, 1, "the same reason is not logged twice");

		// the third succeeds: the stream opens, the fallback ends
		await w.passWait();
		await until(() => w.controllers.length === 1, "the stream");
		await settle();
		assert.equal(l.inFallback, false);
		const before = w.events;
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, before + 1, "subscribed gives its event");
		w.clock.advance(4 * FALLBACK_POLL_MS);
		assert.equal(w.events, before + 1, "and the interval has stopped");
		assert.equal(w.ticketCalls.length, 3, "a fresh ticket for every attempt");
		l.stop();
	});

	it("falls back when the gateway refuses the subscription, and starts the reader again later", async () => {
		const w = new World();
		w.subscribeScript.push(json(403, { error: "NO_TOPICS", message: "nothing was granted" }));
		const l = w.listener();
		l.start();
		await until(() => l.inFallback, "the fallback");
		assert.deepEqual(w.warnings, [
			"fc-push: the push gateway refused the subscription (HTTP 403 NO_TOPICS); refreshing every 15 seconds instead",
		]);
		// the reader has given up; the element starts it again after a minute
		w.clock.advance(NOT_OPEN_MS);
		assert.equal(w.warnings.length, 1, "no second warning for the same outage");
		assert.equal(w.subscribes.length, 1);
		w.clock.advance(RESTART_MS);
		await until(() => w.controllers.length === 1, "the stream after the restart");
		await settle();
		assert.equal(l.inFallback, false);
		assert.equal(w.subscribes.length, 2);
		l.stop();
	});

	it("falls back on a 4xx the gateway gives no code for, and on a rate limit", async () => {
		for (const [res, want] of [
			[new Response("", { status: 400 }), "HTTP 400 VALIDATION"],
			[json(429, { error: "PUSH_LIMIT" }), "HTTP 429 PUSH_LIMIT"],
			[json(401, { code: "UNAUTHORIZED" }), "HTTP 401 UNAUTHORIZED"],
		] as const) {
			const w = new World();
			w.subscribeScript.push(res);
			const l = w.listener();
			l.start();
			await until(() => l.inFallback, "the fallback");
			assert.deepEqual(w.warnings, [`fc-push: the push gateway refused the subscription (${want}); refreshing every 15 seconds instead`]);
			l.stop();
		}
	});

	it("falls back when the service refuses the ticket", async () => {
		const w = new World();
		w.ticketScript.push(json(403, { error: "TOPIC_FORBIDDEN", message: "not yours" }));
		const l = w.listener();
		l.start();
		await until(() => l.inFallback, "the fallback");
		assert.deepEqual(w.warnings, ["fc-push: the ticket request failed (HTTP 403); refreshing every 15 seconds instead"]);
		assert.equal(w.subscribes.length, 0, "nothing is sent to the gateway without a ticket");
		l.stop();
	});

	it("falls back when a stream that was open breaks, and leaves the fallback when it is open again", async () => {
		const w = new World();
		const l = w.listener();
		await open(w, l);
		w.controllers[0]?.error(new TypeError("network error"));
		await until(() => l.inFallback, "the fallback");
		assert.equal(w.warnings.length, 1);
		await w.passWait();
		await until(() => w.controllers.length === 2, "the stream again");
		await settle();
		assert.equal(l.inFallback, false);
		assert.equal(w.subscribes.length, 1, "a dropped stream resumes with its token: no new ticket");
		assert.equal(w.gets[1]?.url.searchParams.get("st"), w.gets[0]?.url.searchParams.get("st"));
		l.stop();
	});

	it("falls back when the stream never opens, though no request fails", async () => {
		const w = new World();
		// a gateway that answers 200 and closes before `subscribed`, every time
		for (let i = 0; i < 5; i++) w.streamScript.push({ chunks: [] });
		const l = w.listener();
		l.start();
		await until(() => w.gets.length === 1, "the first stream request");
		await settle();
		assert.equal(l.inFallback, false);
		w.clock.advance(NOT_OPEN_MS);
		assert.equal(l.inFallback, true);
		assert.deepEqual(w.warnings, ["fc-push: the push stream did not open; refreshing every 15 seconds instead"]);
		l.stop();
	});

	it("keeps the fallback while the gateway grants only some of the topics", async () => {
		const w = new World();
		w.subscribeScript.push(
			json(200, {
				streamToken: STREAM_TOKEN,
				expiresAt: "2030-01-01T00:00:00Z",
				granted: [TOPIC],
				denied: [{ topic: "orders:board", code: "TOPIC_FORBIDDEN" }],
			}),
		);
		w.streamScript.push({ chunks: [subscribedEv([TOPIC])], hold: true });
		const l = w.listener({ topics: [TOPIC, "orders:board"] });
		l.start();
		await until(() => l.inFallback, "the fallback");
		assert.deepEqual(w.warnings, ["fc-push: the push gateway granted only some of the element's topics; refreshing every 15 seconds instead"]);
		l.stop();
	});

	it("does not refresh a hidden page on the interval, and refreshes once when it is shown", async () => {
		const w = new World();
		for (let i = 0; i < 9; i++) w.subscribeScript.push(new TypeError("Failed to fetch"));
		const l = w.listener();
		l.start();
		await until(() => l.inFallback, "the fallback");
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 1);

		w.hidden = true;
		w.clock.advance(3 * FALLBACK_POLL_MS);
		assert.equal(w.events, 1, "a hidden page is not refreshed on the interval");
		w.hidden = false;
		l.shown();
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 2);
		l.shown();
		w.clock.advance(COALESCE_MS);
		assert.equal(w.events, 2, "once");
		l.stop();
	});

	it("only refreshes on the interval when the element lacks what it needs to subscribe", async () => {
		for (const over of [{ gateway: "" }, { gateway: "/api" }, { topics: [] }, { ticketUrl: "" }, { ticketUrl: "https://other.test/ticket" }, { ticketUrl: "//other.test/ticket" }]) {
			const w = new World();
			const l = w.listener(over);
			l.start();
			assert.equal(l.inFallback, true);
			assert.deepEqual(w.warnings, ["fc-push: the element has no gateway, no topics or no local ticket path; refreshing every 15 seconds instead"]);
			await settle();
			assert.equal(w.ticketCalls.length + w.subscribes.length + w.gets.length, 0, "no request is made");
			w.clock.advance(COALESCE_MS + FALLBACK_POLL_MS);
			assert.equal(w.events, 2);
			l.stop();
		}
	});
});

describe("stopping", () => {
	it("ends the stream and every timer when the element is removed, and gives no event after", async () => {
		const w = new World();
		const l = w.listener();
		await open(w, l);
		w.send(pushEv(1));
		await settle();
		l.stop();
		assert.equal(w.gets[0]?.init.signal?.aborted, true, "the stream request is aborted");
		assert.equal(w.clock.size, 0, "no timer is left");
		w.clock.advance(10 * FALLBACK_POLL_MS);
		await settle();
		assert.equal(w.events, 0, "the pending event is dropped");
		assert.equal(w.gets.length, 1, "and nothing reconnects");
	});

	it("stops in the fallback too", async () => {
		const w = new World();
		w.subscribeScript.push(new TypeError("Failed to fetch"));
		const l = w.listener();
		l.start();
		await until(() => l.inFallback, "the fallback");
		l.stop();
		assert.equal(w.clock.size, 0);
		w.clock.advance(10 * FALLBACK_POLL_MS);
		await settle();
		assert.equal(w.events, 0);
		assert.equal(w.subscribes.length, 1);
	});
});

describe("what is logged", () => {
	it("never puts a ticket, a stream token, a URL or the gateway's message in a warning", async () => {
		const secretish = [TICKET, STREAM_TOKEN, "st=", "http", "eyJ", "Bearer"];
		const scripts: ((w: World) => void)[] = [
			(w) => w.subscribeScript.push(new TypeError(`Failed to fetch ${GATEWAY}/push/subscriptions with ${TICKET}`)),
			(w) => w.subscribeScript.push(json(403, { error: "NO_TOPICS", message: `ticket ${TICKET} grants nothing` })),
			// a code that is not a code is not repeated
			(w) => w.subscribeScript.push(json(400, { error: `${TICKET} is malformed` })),
			(w) => w.ticketScript.push(json(500, { error: "INTERNAL", message: `could not sign ${TICKET}` })),
			(w) => w.ticketScript.push(new TypeError(`Failed to fetch ${TICKET}`)),
			(w) => w.streamScript.push({ status: 403, body: { error: "FORBIDDEN", message: `${STREAM_TOKEN} is not yours` } }),
			(w) => w.streamScript.push(new TypeError(`Failed to fetch ${GATEWAY}/push/stream?st=${STREAM_TOKEN}`)),
			(w) => w.streamScript.push({ chunks: [] }),
		];
		for (const script of scripts) {
			const w = new World();
			script(w);
			const l = w.listener();
			l.start();
			await settle();
			w.clock.advance(NOT_OPEN_MS);
			await until(() => w.warnings.length > 0, "a warning");
			for (const text of w.warnings) {
				for (const s of secretish) assert.ok(!text.includes(s), `a warning contains ${s}: ${text}`);
			}
			l.stop();
		}
	});
});
