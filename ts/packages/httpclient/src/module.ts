import {
  Setting,
  between,
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type StartupError,
} from "@seroni/core";
import { DEFAULT_CIRCUIT_BREAKER_POLICY } from "./circuit-breaker.ts";
import {
  DEFAULT_MAX_CONNECTIONS_PER_HOST,
  ServiceClients,
  fetchTransport,
  type FetchTransport,
  type ServiceClient,
  type ServiceClientOptions,
} from "./client.ts";

export const HTTP_CLIENT_MODULE_ID = "http-client";

/** The singleton engine setting (config-and-code contract section 3.9); named clients are code. */
export const httpClientSettings = {
  maxConnectionsPerHost: Setting.integer(
    "http-client.max-connections-per-host",
    "Most connections to one host (1 to 1000).",
  )
    .checked(between(1, 1000))
    .default(DEFAULT_MAX_CONNECTIONS_PER_HOST),
} as const;

/**
 * Bun runs at most this many fetches at a time in the whole process and holds the others back
 * without a word. It reads BUN_CONFIG_MAX_HTTP_REQUESTS from the process itself, so this does too.
 */
function runtimeRequestLimit(): number | undefined {
  if (process.versions["bun"] === undefined) return undefined;
  const raw = process.env["BUN_CONFIG_MAX_HTTP_REQUESTS"] ?? "";
  const n = /^\d+$/.test(raw) ? Number(raw) : 0;
  return n >= 1 && n <= 65_535 ? n : 256;
}

/**
 * The registry of named clients: `register` fills the clock, metrics, logger and health of the
 * application where the options leave them out, and every client is closed at shutdown. The
 * clients share one transport, so the connection limit holds for a host that several of them call.
 */
export class BootedServiceClients extends ServiceClients {
  readonly maxConnectionsPerHost: number;
  readonly #boot: Boot;
  readonly #transport: FetchTransport;

  constructor(boot: Boot, maxConnectionsPerHost: number) {
    super();
    this.#boot = boot;
    this.maxConnectionsPerHost = maxConnectionsPerHost;
    this.#transport = fetchTransport({ maxConnectionsPerHost });
  }

  override register(opts: ServiceClientOptions): ServiceClient {
    const { tls, ...rest } = opts;
    const own = tls !== undefined && rest.transport === undefined;
    return super.register({
      transport: own ? this.#transport.withTls(tls) : this.#transport,
      clock: this.#boot.clock,
      metrics: this.#boot.metrics,
      logger: this.#boot.logger,
      health: this.#boot.health,
      circuitBreaker: DEFAULT_CIRCUIT_BREAKER_POLICY,
      ...(own ? rest : opts),
    });
  }
}

export interface HttpClientDeclared {
  build(boot: Boot): Result<BootedServiceClients, StartupError>;
}

export const HttpClientModule: Module<HttpClientDeclared> = {
  id: HTTP_CLIENT_MODULE_ID,
  declare(d: Declarations): HttpClientDeclared {
    d.claimComponent("http-client");
    const max = d.setting(httpClientSettings.maxConnectionsPerHost);
    return {
      build(boot) {
        const limit = boot.read(max);
        const possible = runtimeRequestLimit();
        if (possible !== undefined && limit > possible) {
          const key = httpClientSettings.maxConnectionsPerHost.key;
          return err(
            startupError([
              {
                module: HTTP_CLIENT_MODULE_ID,
                key,
                message: `module '${HTTP_CLIENT_MODULE_ID}': key '${key}': Bun runs at most ${possible} requests at a time, so ${limit} cannot take effect; lower it, or start the process with BUN_CONFIG_MAX_HTTP_REQUESTS=${limit} or more`,
              },
            ]),
          );
        }
        const clients = new BootedServiceClients(boot, limit);
        boot.onShutdown("http-clients", async () => {
          clients.closeAll();
        });
        return ok(clients);
      },
    };
  },
};
