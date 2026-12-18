// <fc-push>: tells the page that something it shows has changed, the moment a push arrives
// (docs/contracts/server-rendered-ui.md section 21; ui-kit/components/push-listener.md).
//
//   <fc-push id="orders-live" hidden
//            data-gateway="https://platform.example.com/api"
//            data-topics="orders:board orders:order:ord_1"
//            data-ticket-url="/ui/push/ticket"
//            data-event="fc-push"
//            data-refresh-url="/orders"
//            data-on:fc-push="@get(el.dataset.refreshUrl)"></fc-push>
//
// The element asks the service for a ticket (a same-origin POST to data-ticket-url), subscribes at
// the push gateway with it, and dispatches the event named by data-event on itself (it bubbles,
// and carries no data) on a push for one of its topics, when the stream reports `subscribed` and
// on `reset`: once per burst. The re-render is Datastar's: the data-on attribute fetches the
// fragment. When the gateway does not answer, the event is dispatched every 15 seconds instead,
// and one console warning says why. The logic is listener.ts.
import { PushListener } from "./listener.ts";

const DEFAULT_EVENT = "fc-push";
const WATCHED = ["data-gateway", "data-topics", "data-ticket-url", "data-event"];

class FCPush extends HTMLElement {
	static observedAttributes = WATCHED;

	#listener: PushListener | null = null;
	readonly #onVisibility = (): void => {
		if (document.visibilityState !== "hidden") this.#listener?.shown();
	};

	connectedCallback(): void {
		if (this.#listener) return; // moved inside the document: the stream stays as it is
		this.#start();
	}

	disconnectedCallback(): void {
		// A move is a disconnect followed at once by a connect: only stop when the element is gone.
		queueMicrotask(() => {
			if (!this.isConnected) this.#stop();
		});
	}

	attributeChangedCallback(_name: string, before: string | null, after: string | null): void {
		if (before === after || !this.#listener) return;
		this.#stop();
		if (this.isConnected) this.#start();
	}

	#start(): void {
		const event = this.dataset["event"] || DEFAULT_EVENT;
		const listener = new PushListener({
			gateway: this.dataset["gateway"] ?? "",
			topics: (this.dataset["topics"] ?? "").split(/\s+/).filter((t) => t !== ""),
			ticketUrl: this.dataset["ticketUrl"] ?? "",
			dispatch: () => {
				this.dispatchEvent(new CustomEvent(event, { bubbles: true }));
			},
			warn: (message) => {
				console.warn(message);
			},
			fetch: (input, init) => fetch(input, init),
			timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
			hidden: () => document.visibilityState === "hidden",
		});
		this.#listener = listener;
		document.addEventListener("visibilitychange", this.#onVisibility);
		listener.start();
	}

	#stop(): void {
		document.removeEventListener("visibilitychange", this.#onVisibility);
		this.#listener?.stop();
		this.#listener = null;
	}
}

if (!customElements.get("fc-push")) customElements.define("fc-push", FCPush);
