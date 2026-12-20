// The <fc-push> element itself, with the few pieces of a DOM it touches stood in for: its
// attributes, the event it dispatches, a move inside the document and its removal. The logic is
// tested in listener.test.ts; a browser check of the built file is described in ../../README.md.
import { strict as assert } from "node:assert";
import { afterEach, beforeAll, beforeEach, describe, it, vi } from "vitest";

const enc = new TextEncoder();

class FakeElement extends EventTarget {
	dataset: Record<string, string> = {};
	isConnected = false;
}

interface FCPushElement extends FakeElement {
	connectedCallback(): void;
	disconnectedCallback(): void;
	attributeChangedCallback(name: string, before: string | null, after: string | null): void;
}

const registry = new Map<string, new () => FCPushElement>();
const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
const warnings: string[] = [];

interface Call {
	url: string;
	init: RequestInit;
}
let calls: Call[] = [];
let gatewayDown = false;

function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	calls.push({ url, init });
	if (url === "/ui/push/ticket") {
		return Promise.resolve(new Response(JSON.stringify({ ticket: "a-ticket" }), { status: 200, headers: { "Content-Type": "application/json" } }));
	}
	if (gatewayDown) return Promise.reject(new TypeError("Failed to fetch"));
	if (url.endsWith("/push/subscriptions")) {
		const topics = (JSON.parse(String(init.body)) as { topics: string[] }).topics;
		return Promise.resolve(
			new Response(JSON.stringify({ streamToken: "a-stream-token", granted: topics, denied: [] }), { status: 200, headers: { "Content-Type": "application/json" } }),
		);
	}
	const topics = (calls.find((c) => c.url.endsWith("/push/subscriptions"))?.init.body as string | undefined) ?? "{}";
	const granted = (JSON.parse(topics) as { topics?: string[] }).topics ?? [];
	const body = new ReadableStream<Uint8Array>({
		start: (c) => {
			c.enqueue(enc.encode(`event: subscribed\ndata: ${JSON.stringify({ granted, latest: 0 })}\n\n`));
			init.signal?.addEventListener("abort", () => {
				try {
					c.error(new DOMException("aborted", "AbortError"));
				} catch {
					// closed
				}
			});
		},
	});
	return Promise.resolve(new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
}

async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

function element(data: Record<string, string>): { el: FCPushElement; events: Event[] } {
	const Ctor = registry.get("fc-push");
	assert.ok(Ctor, "fc-push is defined");
	const el = new Ctor();
	el.dataset = data;
	const events: Event[] = [];
	for (const name of ["fc-push", "orders-changed"]) el.addEventListener(name, (e) => events.push(e));
	return { el, events };
}

const DATA = { gateway: "https://platform.test/api", topics: " orders:board\n orders:order:ord_1 ", ticketUrl: "/ui/push/ticket" };

beforeAll(async () => {
	Object.assign(globalThis, {
		HTMLElement: FakeElement,
		customElements: {
			get: (name: string) => registry.get(name),
			define: (name: string, ctor: new () => FCPushElement) => registry.set(name, ctor),
		},
		document: doc,
	});
	await import("../src/fc-push.ts");
});

beforeEach(() => {
	calls = [];
	gatewayDown = false;
	warnings.length = 0;
	doc.visibilityState = "visible";
	vi.stubGlobal("fetch", fakeFetch);
	vi.spyOn(console, "warn").mockImplementation((m: unknown) => {
		warnings.push(String(m));
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("<fc-push>", () => {
	it("defines the element once", () => {
		assert.ok(registry.get("fc-push"));
		assert.deepEqual((registry.get("fc-push") as unknown as { observedAttributes: string[] }).observedAttributes, [
			"data-gateway",
			"data-topics",
			"data-ticket-url",
			"data-event",
		]);
	});

	it("reads its attributes and dispatches one bubbling event without data, named fc-push by default", async () => {
		const { el, events } = element(DATA);
		el.isConnected = true;
		el.connectedCallback();
		await settle();

		assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { topics: ["orders:board", "orders:order:ord_1"] });
		assert.equal(calls[1]?.url, "https://platform.test/api/push/subscriptions");
		assert.deepEqual((JSON.parse(String(calls[1]?.init.body)) as { tickets: string[] }).tickets, ["a-ticket"]);

		assert.equal(events.length, 0);
		vi.advanceTimersByTime(150);
		assert.equal(events.length, 1);
		const ev = events[0];
		assert.ok(ev instanceof CustomEvent);
		assert.equal(ev.type, "fc-push");
		assert.equal(ev.bubbles, true);
		assert.equal(ev.detail, null);
		assert.deepEqual(warnings, []);

		el.isConnected = false;
		el.disconnectedCallback();
		await settle();
	});

	it("names the event as data-event says", async () => {
		const { el, events } = element({ ...DATA, event: "orders-changed" });
		el.isConnected = true;
		el.connectedCallback();
		await settle();
		vi.advanceTimersByTime(150);
		assert.deepEqual(events.map((e) => e.type), ["orders-changed"]);
		el.isConnected = false;
		el.disconnectedCallback();
		await settle();
	});

	it("keeps its stream when it is moved, and ends it when it is removed", async () => {
		const { el, events } = element(DATA);
		el.isConnected = true;
		el.connectedCallback();
		await settle();
		const stream = calls.find((c) => c.url.includes("/push/stream"));
		assert.ok(stream);

		// a move: disconnected and connected in the same task
		el.disconnectedCallback();
		el.connectedCallback();
		await settle();
		assert.equal(stream.init.signal?.aborted, false, "a moved element keeps its stream");
		assert.equal(calls.filter((c) => c.url === "/ui/push/ticket").length, 1, "and asks for no second ticket");

		el.isConnected = false;
		el.disconnectedCallback();
		await settle();
		assert.equal(stream.init.signal?.aborted, true, "a removed element ends its stream");
		const before = events.length;
		vi.advanceTimersByTime(120_000);
		await settle();
		assert.equal(events.length, before, "and dispatches nothing more");
		assert.equal(calls.filter((c) => c.url === "/ui/push/ticket").length, 1);
	});

	it("subscribes again when an attribute changes", async () => {
		const { el } = element(DATA);
		el.isConnected = true;
		el.connectedCallback();
		await settle();
		el.attributeChangedCallback("data-topics", "orders:board", "orders:board"); // a morph that changes nothing
		await settle();
		assert.equal(calls.filter((c) => c.url === "/ui/push/ticket").length, 1);

		el.dataset = { ...DATA, topics: "orders:board" };
		el.attributeChangedCallback("data-topics", DATA.topics, "orders:board");
		await settle();
		const tickets = calls.filter((c) => c.url === "/ui/push/ticket");
		assert.equal(tickets.length, 2);
		assert.deepEqual(JSON.parse(String(tickets[1]?.init.body)), { topics: ["orders:board"] });
		el.isConnected = false;
		el.disconnectedCallback();
		await settle();
	});

	it("warns once on the console and refreshes on the interval when the gateway cannot be reached", async () => {
		gatewayDown = true;
		const { el, events } = element(DATA);
		el.isConnected = true;
		el.connectedCallback();
		await settle();
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /^fc-push: the push gateway cannot be reached/);
		vi.advanceTimersByTime(150);
		assert.equal(events.length, 1);

		// hidden: the interval skips; shown again: one refresh
		doc.visibilityState = "hidden";
		vi.advanceTimersByTime(15_000);
		assert.equal(events.length, 1);
		doc.visibilityState = "visible";
		doc.dispatchEvent(new Event("visibilitychange"));
		vi.advanceTimersByTime(150);
		assert.equal(events.length, 2);

		el.isConnected = false;
		el.disconnectedCallback();
		await settle();
	});
});
