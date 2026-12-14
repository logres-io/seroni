export type Criticality = "critical" | "informational";

export type CheckResult =
  | { readonly status: "up" }
  | { readonly status: "down"; readonly reason: string }
  | { readonly status: "timed-out" };

export type HealthCheckFn = (signal: AbortSignal) => Promise<CheckResult>;

export type HealthCheckReport = {
  readonly status: "UP" | "DOWN" | "TIMED_OUT";
  readonly reason?: string;
  readonly informational?: true;
};

export type OverallHealthStatus = "UP" | "DEGRADED" | "DOWN";

export type HealthReport = {
  readonly status: OverallHealthStatus;
  readonly ready: boolean;
  readonly checks: Readonly<Record<string, HealthCheckReport>>;
};

interface RegisteredCheck {
  readonly name: string;
  readonly defaultCriticality: Criticality;
  readonly fn: HealthCheckFn;
}

export interface HealthOptions {
  readonly timeoutMs?: number;
  readonly criticalOverrides?: readonly string[];
  readonly informationalOverrides?: readonly string[];
}

export interface Health {
  add(name: string, criticality: Criticality, check: HealthCheckFn): void;
  check(): Promise<HealthReport>;
}

export class HealthRegistry implements Health {
  readonly #checks = new Map<string, RegisteredCheck>();
  readonly #timeoutMs: number;
  readonly #criticalOverrides: ReadonlySet<string>;
  readonly #informationalOverrides: ReadonlySet<string>;

  constructor(opts?: HealthOptions) {
    this.#timeoutMs = opts?.timeoutMs ?? 5000;
    this.#criticalOverrides = new Set(opts?.criticalOverrides ?? []);
    this.#informationalOverrides = new Set(opts?.informationalOverrides ?? []);
  }

  add(name: string, criticality: Criticality, check: HealthCheckFn): void {
    if (!name || name.trim().length === 0) {
      throw new Error("Health check name must not be blank");
    }
    if (this.#checks.has(name)) {
      throw new Error(`Health check '${name}' is already registered`);
    }
    this.#checks.set(name, { name, defaultCriticality: criticality, fn: check });
  }

  #effectiveCriticality(entry: RegisteredCheck): Criticality {
    if (this.#criticalOverrides.has(entry.name)) return "critical";
    if (this.#informationalOverrides.has(entry.name)) return "informational";
    return entry.defaultCriticality;
  }

  async check(): Promise<HealthReport> {
    const names = [...this.#checks.keys()].sort();
    const checks: Record<string, HealthCheckReport> = {};
    let anyCriticalNotUp = false;
    let anyInfoNotUp = false;

    await Promise.all(
      names.map(async (name) => {
        const entry = this.#checks.get(name)!;
        const crit = this.#effectiveCriticality(entry);
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let result: CheckResult;

        try {
          result = await Promise.race<CheckResult>([
            entry.fn(controller.signal).catch((e: unknown) => ({
              status: "down" as const,
              reason: e instanceof Error ? e.name : "Error",
            })),
            new Promise<CheckResult>((resolve) => {
              timer = setTimeout(() => {
                controller.abort();
                resolve({ status: "timed-out" });
              }, this.#timeoutMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }

        const isInfo = crit === "informational";
        if (result.status === "up") {
          checks[name] = isInfo ? { status: "UP", informational: true } : { status: "UP" };
        } else if (result.status === "down") {
          if (isInfo) anyInfoNotUp = true;
          else anyCriticalNotUp = true;
          checks[name] = isInfo
            ? { status: "DOWN", reason: result.reason, informational: true }
            : { status: "DOWN", reason: result.reason };
        } else {
          if (isInfo) anyInfoNotUp = true;
          else anyCriticalNotUp = true;
          checks[name] = isInfo
            ? { status: "TIMED_OUT", informational: true }
            : { status: "TIMED_OUT" };
        }
      }),
    );

    const status: OverallHealthStatus = anyCriticalNotUp
      ? "DOWN"
      : anyInfoNotUp
        ? "DEGRADED"
        : "UP";

    // Preserve sorted key order in checks object
    const sortedChecks: Record<string, HealthCheckReport> = {};
    for (const name of names) {
      sortedChecks[name] = checks[name]!;
    }

    return {
      status,
      ready: !anyCriticalNotUp,
      checks: sortedChecks,
    };
  }
}
