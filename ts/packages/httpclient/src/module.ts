import {
  Setting,
  between,
  ok,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type StartupError,
} from "@seroni/core";
import { DEFAULT_CIRCUIT_BREAKER_POLICY } from "./circuit-breaker.ts";
import { ServiceClients, type ServiceClient, type ServiceClientOptions } from "./client.ts";

export const HTTP_CLIENT_MODULE_ID = "http-client";

/** The singleton engine setting (config-and-code contract section 3.9); named clients are code. */
export const httpClientSettings = {
  maxConnectionsPerHost: Setting.integer(
    "http-client.max-connections-per-host",
    "Most connections to one host (1 to 1000).",
  )
    .checked(between(1, 1000))
    .default(50),
} as const;

/**
 * The registry of named clients: `register` fills the clock, metrics, logger and health of the
 * application where the options leave them out, and every client is closed at shutdown.
 */
export class BootedServiceClients extends ServiceClients {
  /**
   * The configured limit. The fetch transport keeps no pool of its own, so it is reported
   * (and range-checked) here but applied only by a transport that has one.
   */
  readonly maxConnectionsPerHost: number;
  readonly #boot: Boot;

  constructor(boot: Boot, maxConnectionsPerHost: number) {
    super();
    this.#boot = boot;
    this.maxConnectionsPerHost = maxConnectionsPerHost;
  }

  override register(opts: ServiceClientOptions): ServiceClient {
    return super.register({
      clock: this.#boot.clock,
      metrics: this.#boot.metrics,
      logger: this.#boot.logger,
      health: this.#boot.health,
      circuitBreaker: DEFAULT_CIRCUIT_BREAKER_POLICY,
      ...opts,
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
        const clients = new BootedServiceClients(boot, boot.read(max));
        boot.onShutdown("http-clients", async () => {
          clients.closeAll();
        });
        return ok(clients);
      },
    };
  },
};
