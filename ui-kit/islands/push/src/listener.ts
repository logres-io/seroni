// The logic of the <fc-push> element, with no DOM (docs/contracts/server-rendered-ui.md section 21):
// it asks the service for a ticket, subscribes at the push gateway with the reader core, and tells
// its owner "something changed" once per burst. The element (fc-push.ts) is the DOM around it.
//
// Nothing here logs or keeps a ticket or a stream token: a ticket goes from the service's answer
// into the subscribe body, and a warning is built from a status and a code only.
import { PushCore, PushError } from "../../../../ui/packages/push/src/core.ts";
import type { PushStreamEventType, SubscribedDetail } from "../../../../ui/packages/push/src/core.ts";

/** A burst of pushes gives one event, this long after its first push. */
export const COALESCE_MS = 150;
/** How often the element says "changed" while the gateway does not answer. */
export const FALLBACK_POLL_MS = 15_000;
/** A stream that is not open after this long is treated as a gateway that does not answer. */
export const NOT_OPEN_MS = 10_000;
/** How long the element waits before it starts a reader again that gave up (403 NO_TOPICS). */
export const RESTART_MS = 60_000;

/** setTimeout and clearTimeout, so a test can own the clock. */
export interface Timers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export interface PushListenerOptions {
	/** The gateway's base URL, `{platform}/api`. */
	gateway: string;
	topics: string[];
	/** The service's ticket route, a local path. */
	ticketUrl: string;
	/** Tells the owner that something changed: the element dispatches its DOM event. */
	dispatch: () => void;
	/** One console warning. */
	warn: (message: string) => void;
	/** The page's fetch. */
	fetch: typeof fetch;
	timers: Timers;
	/** Whether the document is hidden; the fallback does not refresh a hidden page. */
	hidden?: () => boolean;
	/** For tests: the reader's wait between attempts and its jitter. */
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	random?: () => number;
}

const LOCAL_PATH = /^\/(?![/\\])[^\\\u0000-\u001f\u007f]*$/;
const CODE = /^[A-Za-z0-9_]{1,40}$/;

export class PushListener {
	private readonly opts: PushListenerOptions;
	private core: PushCore | null = null;
	private running = false;
	private fallback = false;
	private missed = false;
	private readonly warned = new Set<string>();
	private coalesce: unknown = null;
	private poll: unknown = null;
	private notOpen: unknown = null;
	private restart: unknown = null;

	constructor(opts: PushListenerOptions) {
		this.opts = opts;
	}

	/** Whether the element is refreshing on its 15-second fallback. */
	get inFallback(): boolean {
		return this.fallback;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		const { gateway, topics, ticketUrl } = this.opts;
		if (!/^https?:\/\/[^/]/.test(gateway) || topics.length === 0 || !LOCAL_PATH.test(ticketUrl)) {
			// Nothing to subscribe with: the page still refreshes, on the fallback.
			this.enterFallback("the element has no gateway, no topics or no local ticket path");
			return;
		}
		// The gateway is another origin: never a cookie, only the ticket (and then the stream token).
		const gatewayFetch: typeof fetch = (input, init) => this.opts.fetch(input, { ...init, credentials: "omit", mode: "cors" });
		const core = new PushCore(
			{
				baseUrl: gateway,
				topics,
				fetch: gatewayFetch,
				streamFetch: gatewayFetch,
				getTickets: (asked) => this.ticket(asked),
				...(this.opts.sleep ? { sleep: this.opts.sleep } : {}),
				...(this.opts.random ? { random: this.opts.random } : {}),
			},
			(type, detail) => {
				this.onReader(type, detail);
			},
		);
		core.onAny(() => {
			this.changed();
		});
		this.core = core;
		this.armNotOpen();
		core.start();
	}

	stop(): void {
		if (!this.running) return;
		this.running = false;
		const core = this.core;
		this.core = null;
		core?.stop();
		for (const h of [this.coalesce, this.poll, this.notOpen, this.restart]) {
			if (h !== null) this.opts.timers.clear(h);
		}
		this.coalesce = this.poll = this.notOpen = this.restart = null;
		this.fallback = false;
		this.missed = false;
	}

	/** The document is shown again: a fallback refresh that was skipped while it was hidden happens now. */
	shown(): void {
		if (!this.running || !this.missed) return;
		this.missed = false;
		this.changed();
	}

	// ── the ticket ───────────────────────────────────────────────────

	/** One fresh ticket for the topics, from the service; the reader asks before every subscribe. */
	private async ticket(topics: string[]): Promise<string[]> {
		let res: Response;
		try {
			res = await this.opts.fetch(this.opts.ticketUrl, {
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
			ticket = ((await res.json()) as { ticket?: unknown }).ticket;
		} catch (err) {
			throw new PushError("TICKET", "the ticket answer is not JSON", { status: res.status, cause: err });
		}
		if (typeof ticket !== "string" || ticket === "") {
			throw new PushError("TICKET", "the ticket answer has no ticket", { status: res.status });
		}
		return [ticket];
	}

	// ── the reader's events ──────────────────────────────────────────

	private onReader(type: PushStreamEventType, detail: unknown): void {
		if (!this.running) return;
		switch (type) {
			case "subscribed": {
				// The state the page shows was read before the stream was open: read it again.
				const granted = (detail as SubscribedDetail).granted;
				if (this.opts.topics.every((t) => granted.includes(t))) this.leaveFallback();
				else this.enterFallback("the push gateway granted only some of the element's topics");
				this.changed();
				return;
			}
			case "reset":
				this.changed();
				return;
			case "error": {
				const err = detail as PushError;
				if (err.code === "HANDLER") return;
				// Bad data in one event of a stream that stays open is not an outage.
				if (this.core?.state === "open" && err.code !== "NETWORK") return;
				this.enterFallback(reasonOf(err));
				return;
			}
			case "state":
				if (detail === "open") {
					this.clear("notOpen");
				} else {
					this.armNotOpen();
					// The reader gives up on 403 NO_TOPICS. The cause may pass (keys not synced yet): try again later.
					if (detail === "stopped") this.armRestart();
				}
				return;
			default:
				return;
		}
	}

	// ── one event per burst ──────────────────────────────────────────

	private changed(): void {
		if (!this.running || this.coalesce !== null) return;
		this.coalesce = this.opts.timers.set(() => {
			this.coalesce = null;
			if (this.running) this.opts.dispatch();
		}, COALESCE_MS);
	}

	// ── the fallback ─────────────────────────────────────────────────

	private enterFallback(reason: string): void {
		if (!this.warned.has(reason)) {
			this.warned.add(reason);
			this.opts.warn(`fc-push: ${reason}; refreshing every ${String(FALLBACK_POLL_MS / 1000)} seconds instead`);
		}
		if (this.fallback) return;
		this.fallback = true;
		this.changed(); // nobody was listening: read the state now
		this.armPoll();
	}

	private leaveFallback(): void {
		this.fallback = false;
		this.missed = false;
		this.clear("poll");
	}

	private armPoll(): void {
		this.clear("poll");
		this.poll = this.opts.timers.set(() => {
			this.poll = null;
			if (!this.running || !this.fallback) return;
			if (this.opts.hidden?.()) this.missed = true;
			else this.changed();
			this.armPoll();
		}, FALLBACK_POLL_MS);
	}

	private armNotOpen(): void {
		if (this.notOpen !== null) return;
		this.notOpen = this.opts.timers.set(() => {
			this.notOpen = null;
			// An outage already reported by an error is not reported a second time.
			if (this.running && !this.fallback && this.core?.state !== "open") this.enterFallback("the push stream did not open");
		}, NOT_OPEN_MS);
	}

	private armRestart(): void {
		if (this.restart !== null) return;
		this.restart = this.opts.timers.set(() => {
			this.restart = null;
			if (this.running) this.core?.start();
		}, RESTART_MS);
	}

	private clear(which: "poll" | "notOpen"): void {
		const h = this[which];
		if (h !== null) this.opts.timers.clear(h);
		this[which] = null;
	}
}

/** Why the gateway is not used, for the console: a status and a code, never a message, a URL or a credential. */
function reasonOf(err: PushError): string {
	const status = err.status === undefined ? "" : `HTTP ${String(err.status)}`;
	if (err.code === "TICKET") {
		return `the ticket request failed (${status || "network"})`;
	}
	if (err.code === "NETWORK") {
		return "the push gateway cannot be reached (network or CORS: is this page's origin one of the gateway's allowed origins, and the gateway's origin in the page's connect-src?)";
	}
	const code = CODE.test(err.code) ? err.code : "";
	const what = [status, code].filter((s) => s !== "").join(" ");
	return `the push gateway refused the subscription (${what || "no status"})`;
}
