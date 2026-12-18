import { err, ok, type Result } from "@seroni/core";
import { loopbackPushGatewayOrigin, pushGatewayOrigin, PushListener, type PushListenerProps } from "@seroni/kit";
import type { Pushes } from "@seroni/push-server";
import type { Route } from "@seroni/http";
import { fragment, type Html } from "@seroni/views";
import type { Ui } from "./module.ts";

/** The asset name of the island that defines the `<fc-push>` element (contract section 21 rule 5). */
export const PUSH_SCRIPT = "fc-push.js";

/** The path the ticket route hangs off unless `prefix` says otherwise (contract section 21 rule 4). */
export const DEFAULT_PUSH_PREFIX = "/ui";

/** What {@link checkPushGateway} decided: the gateway to use (empty for none), its origin, and whether it is a plain-http loopback gateway. */
export interface PushGatewayChoice {
  readonly gateway: string;
  readonly origin: string;
  readonly loopback: boolean;
}

const NO_GATEWAY: PushGatewayChoice = { gateway: "", origin: "", loopback: false };

/**
 * The environment table of contract section 21 rule 6, over the push gateway's base URL (`baseUrl`) and `APP_ENV`
 * (`environment`, from `Boot.appEnv`):
 *
 * - empty: no gateway, in every environment;
 * - `https://host[:port]` and path segments: the gateway, in every environment;
 * - `http://localhost[:port]` or `http://127.0.0.1[:port]` and path segments: a loopback gateway in `local` and
 *   `test`, an error everywhere else;
 * - plain http on any other host: in `local` and `test` one warning (`warn`) and no gateway, an error elsewhere;
 * - anything else: an error (the message differs in `local` and `test`, which may write `[::1]` as `localhost`).
 *
 * The messages are contract text.
 */
export function checkPushGateway(environment: string, baseUrl: string, warn: (message: string) => void): Result<PushGatewayChoice, string> {
  if (baseUrl === "") return ok(NO_GATEWAY);
  const https = pushGatewayOrigin(baseUrl);
  if (https !== undefined) return ok({ gateway: baseUrl, origin: https, loopback: false });
  const local = environment === "local" || environment === "test";
  const loopback = loopbackPushGatewayOrigin(baseUrl);
  if (loopback !== undefined) {
    if (local) return ok({ gateway: baseUrl, origin: loopback, loopback: true });
    return err(
      "ui: a plain-http push gateway on a loopback host is for the local and test environments only; " +
        "the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api",
    );
  }
  if (local && baseUrl.startsWith("http://") && pushGatewayOrigin(`https://${baseUrl.slice("http://".length)}`) !== undefined) {
    warn("ui: the push gateway is plain http on a host that is not localhost or 127.0.0.1, which the page policy does not allow; pages use the polling bridge");
    return ok(NO_GATEWAY);
  }
  if (local) {
    return err(
      "ui: the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api, " +
        "or in local and test http://localhost[:port] or http://127.0.0.1[:port] followed by path segments (write [::1] as localhost)",
    );
  }
  return err("ui: the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api");
}

/** The literal path segments a route prefix may be (the push, long-run and workflow prefixes): `^(/[A-Za-z0-9_-]+)*$`. */
export const LITERAL_PREFIX = /^(\/[A-Za-z0-9_-]+)*$/;

/** The options of {@link PushListeners.create}. */
export interface PushListenersOptions {
  /** The path the ticket route hangs off (default `/ui`): `POST {prefix}/push/ticket`. Literal segments; empty is the root. */
  readonly prefix?: string;
}

/**
 * What lets a server-rendered page update the moment a push arrives (contract section 21): the service's ticket
 * route, and the kit's `PushListener` with the module's gateway and that route filled in.
 *
 * ```ts
 * const live = must(PushListeners.create(ui, pushes));   // mount live.routes() with the server's routes
 * ...
 * live.listener("board-live", "/orders", "orders:board") // in a page: it asks for itself again when the board changes
 * ```
 *
 * The service holds no stream. The element listens at the gateway from the browser with a ticket from the ticket
 * route; a push is only the signal, and the fragment comes from an ordinary request that applies the normal access
 * checks.
 */
export class PushListeners {
  readonly #ui: Ui;
  readonly #prefix: string;
  readonly #routes: readonly Route[];

  private constructor(ui: Ui, prefix: string, routes: readonly Route[]) {
    this.#ui = ui;
    this.#prefix = prefix;
    this.#routes = routes;
  }

  /**
   * Builds the ticket route over the push module, which mints the tickets and holds the declared topic rules
   * (contract section 21 rule 4: `Pushes.routes({ prefix })` is the checked mint, and nothing else answers there).
   * The route is registered whether the module has a gateway or not.
   */
  static create(ui: Ui | undefined, pushes: Pushes | undefined, opts: PushListenersOptions = {}): Result<PushListeners, string> {
    if (ui === undefined || pushes === undefined) return err("ui: PushListeners.create needs the UI module and the push module");
    const prefix = opts.prefix ?? DEFAULT_PUSH_PREFIX;
    if (!LITERAL_PREFIX.test(prefix)) return err(`ui: push prefix ${JSON.stringify(prefix)} is not literal path segments`);
    return ok(new PushListeners(ui, prefix, pushes.routes({ prefix })));
  }

  /** The ticket route, for the server's route list. */
  routes(): readonly Route[] {
    return this.#routes;
  }

  /** The path of the ticket route: `{prefix}/push/ticket`. */
  ticketPath(): string {
    return `${this.#prefix}/push/ticket`;
  }

  /** Whether the module has a gateway. Without one {@link PushListeners.listener} renders nothing and the components that can use the gateway use their stream. */
  enabled(): boolean {
    return this.#ui.pushGateway !== "";
  }

  /**
   * The kit's props of a listener with `id` that follows `topics` and, when one arrives, fetches `refresh` (a local
   * path; empty for a listener that only dispatches its event). `undefined` when the module has no gateway.
   */
  props(id: string, refresh: string, ...topics: string[]): PushListenerProps | undefined {
    if (!this.enabled()) return undefined;
    return { id, gateway: this.#ui.pushGateway, topics, ticketUrl: this.ticketPath(), refresh, allowLoopback: this.#ui.pushLoopback };
  }

  /**
   * The element for a page: it follows `topics` and fetches `refresh` when a push arrives (the page's own path is
   * the usual one: a page handler answers a Datastar request with the page fragment). It renders nothing when the
   * module has no gateway. The topics are the server's choice for this reader; the ticket route still checks each
   * against the declared rules.
   */
  listener(id: string, refresh: string, ...topics: string[]): Html {
    const p = this.props(id, refresh, ...topics);
    return p === undefined ? fragment() : PushListener(p);
  }

  /**
   * The three values a component in gateway mode needs besides its topic and its refresh path: the gateway, the
   * ticket route, and whether the gateway is a loopback one (the component's `allowLoopback`). `undefined` when the
   * module has no gateway. For the components of the long-run and workflow parts (live through the gateway).
   */
  gatewayMode(): { readonly gateway: string; readonly ticketPath: string; readonly loopback: boolean } | undefined {
    if (!this.enabled()) return undefined;
    return { gateway: this.#ui.pushGateway, ticketPath: this.ticketPath(), loopback: this.#ui.pushLoopback };
  }
}
