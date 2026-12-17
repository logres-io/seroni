import {
  Setting,
  between,
  err,
  ok,
  permission,
  startupError,
  type Boot,
  type Command,
  type Declarations,
  type Module,
  type Result,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import type { HttpMiddleware, ResourceResolver, Route } from "@seroni/http";
import type { BoundOperation, OperationData } from "@seroni/openapi";
import { writeFile } from "node:fs/promises";
import { canonicalResource } from "./resource.ts";
import { compileTools, type ToolSpec } from "./schema.ts";
import { endpointRoutes, toolsDocument } from "./server.ts";
import type { Tool } from "./tool.ts";

export const MCP_MODULE_ID = "mcp";

/** The transition setting of contract section 4.4; it is removed in the release after next. */
export const ISSUER_AUDIENCE_SETTING = "mcp.accept-issuer-audience";

const LITERAL_PATH = /^(\/[A-Za-z0-9._~-]+)+$/;
const DEFAULT_MAX_BODY_BYTES = 5_242_880;

/** The `mcp.*` settings (MCP contract section 7). */
export const mcpSettings = {
  enabled: Setting.boolean("mcp.enabled", "Serve the application's tools to agents over MCP.").default(false),
  path: Setting.string("mcp.path", "Path of the MCP endpoint: literal segments, no trailing slash.")
    .checked((p) => (LITERAL_PATH.test(p) ? undefined : "must be literal segments such as /mcp"))
    .default("/mcp"),
  publicUrl: Setting.string(
    "mcp.public-url",
    "The MCP endpoint's public URL; defaults to auth.public-base-url followed by mcp.path.",
  ).optional(),
  authorizationServer: Setting.string(
    "mcp.authorization-server",
    "The platform's base URL, where an agent signs in; defaults to auth.issuer.",
  ).optional(),
  acceptIssuerAudience: Setting.boolean(
    ISSUER_AUDIENCE_SETTING,
    "Transition, for one release: the MCP endpoint also accepts a token issued for the platform (audience the issuer), not for the endpoint. Removed in the release after next.",
  ).default(false),
  allowedOrigins: Setting.stringList(
    "mcp.allowed-origins",
    "Origins (scheme://host[:port]) a browser-based MCP client may call from; a request with any other Origin is refused.",
  ).default([]),
  maxResultBytes: Setting.long("mcp.max-result-bytes", "Largest tool result returned, in bytes.")
    .checked(between(1024, 4_194_304))
    .default(262_144),
} as const;

export interface McpModuleOptions {
  /** Declared with the operations, so that `mcp-tools` needs no configuration or database. */
  readonly tools: readonly Tool[];
  /** What an application is and how its tools fit together; written in code, never from stored data. */
  readonly instructions?: string;
  /** The version an agent is told the server has (default `"0"`). */
  readonly version?: string;
}

export interface McpBuildOptions {
  /** The bound operations of the tools (`bind` of `@seroni/openapi`). */
  readonly operations: readonly BoundOperation[];
  /** Every operation the application declared; when given, a tool over another one is a start-up problem. */
  readonly declared?: readonly OperationData[];
  /** Checks the audience of a token (the auth module's `BearerContextResolver`). */
  readonly resolver?: ResourceResolver;
  /** The endpoint's rate limit, required: usually a `ratelimit` middleware keyed by principal. */
  readonly limit?: HttpMiddleware;
}

/** The endpoint as the platform registers it (contract section 4.5). */
export interface ProtectedResource {
  readonly uri: string;
  readonly name: string;
}

export interface McpServing {
  /** Empty when `mcp.enabled` is false. */
  readonly routes: readonly Route[];
}

export interface McpDeclared {
  readonly tools: readonly Tool[];
  /** Compiles the tools with no configuration: what `tools/list` answers a caller holding every permission. */
  toolsDocument(): Result<string, StartupError>;
  /** The `mcp-tools [--out <file>]` command. */
  toolsCommand(io?: McpCommandIo): Command;
  /** The canonical endpoint, or undefined when disabled (nothing is synced then); an error says what is wrong. */
  protectedResource(boot: Boot): Result<ProtectedResource | undefined, string>;
  build(boot: Boot, opts: McpBuildOptions): Result<McpServing, StartupError>;
}

export interface McpCommandIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly writeFile?: (path: string, text: string) => Promise<void>;
}

/** Declares the `mcp` module: its settings and the tools. */
export function mcpModule(options: McpModuleOptions): Module<McpDeclared> {
  const tools = [...options.tools];
  const instructions = options.instructions ?? "";
  const version = options.version ?? "0";
  return {
    id: MCP_MODULE_ID,
    declare(d: Declarations): McpDeclared {
      d.claimComponent("mcp");
      const h = {
        enabled: d.setting(mcpSettings.enabled),
        path: d.setting(mcpSettings.path),
        publicUrl: d.setting(mcpSettings.publicUrl),
        authServer: d.setting(mcpSettings.authorizationServer),
        issuerAudience: d.setting(mcpSettings.acceptIssuerAudience),
        origins: d.setting(mcpSettings.allowedOrigins),
        maxResult: d.setting(mcpSettings.maxResultBytes),
      };
      const declared: McpDeclared = {
        tools: Object.freeze(tools),
        toolsDocument() {
          const c = compileTools(tools);
          return c.problems.length > 0 ? err(startupError(c.problems)) : ok(toolsDocument(c.specs));
        },
        toolsCommand(io = {}) {
          const stdout = io.stdout ?? ((s: string): void => void process.stdout.write(s));
          const stderr = io.stderr ?? ((s: string): void => void process.stderr.write(s));
          const write = io.writeFile ?? ((p: string, text: string): Promise<void> => writeFile(p, text, "utf8"));
          return {
            name: "mcp-tools",
            description: "Print the MCP tools, as tools/list answers a caller holding every permission",
            async run(args) {
              const out = args.length === 2 && args[0] === "--out" ? args[1] : undefined;
              if (args.length !== 0 && out === undefined) {
                stdout("usage: mcp-tools [--out <file>]\n");
                return 2;
              }
              const doc = declared.toolsDocument();
              if (!doc.ok) {
                stderr(`the tools cannot be listed: ${doc.error.problems.length} problem(s)\n`);
                for (const p of doc.error.problems) stderr(`  - ${p.message}\n`);
                return 1;
              }
              if (out === undefined) {
                stdout(doc.value);
                return 0;
              }
              try {
                await write(out, doc.value);
              } catch (e: unknown) {
                stderr(`cannot write ${out}: ${e instanceof Error ? e.message : String(e)}\n`);
                return 1;
              }
              return 0;
            },
          };
        },
        protectedResource(boot) {
          if (!boot.read(h.enabled)) return ok(undefined);
          const r = resourceOf(boot, h);
          if (!r.ok) return err(`${mcpSettings.publicUrl.key} ${r.error}`);
          return ok({ uri: r.value, name: `${boot.appName} tools` });
        },
        build(boot, opts) {
          return build(boot, h, tools, instructions, version, opts);
        },
      };
      // `mcp-tools` runs before configuration is read, as Go's DeclarationCommand does
      d.declarationCommand("mcp-tools", (args, out) =>
        declared.toolsCommand({ stdout: (text) => out.write(text) }).run(args),
      );
      return declared;
    },
  };
}

interface Handles {
  readonly enabled: SettingHandle<boolean, "present">;
  readonly path: SettingHandle<string, "present">;
  readonly publicUrl: SettingHandle<string, "optional">;
  readonly authServer: SettingHandle<string, "optional">;
  readonly issuerAudience: SettingHandle<boolean, "present">;
  readonly origins: SettingHandle<readonly string[], "present">;
  readonly maxResult: SettingHandle<number, "present">;
}

const isLocal = (boot: Boot): boolean => boot.appEnv === "local" || boot.appEnv === "test";

/** What is wrong with an absolute http(s) URL, undefined when nothing is. */
function checkUrl(raw: string, local: boolean): string | undefined {
  if (raw === "") return "is required when mcp.enabled is true";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be an absolute http or https URL";
  }
  if (u.host === "" || (u.protocol !== "http:" && u.protocol !== "https:")) {
    return "must be an absolute http or https URL";
  }
  if (u.protocol === "http:" && !local) return "must be https (http is allowed only when APP_ENV is local or test)";
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || raw.includes("?") || raw.includes("#")) {
    return "must carry no user, query or fragment";
  }
  return undefined;
}

function checkOrigin(o: string): boolean {
  try {
    const u = new URL(o);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host !== "" && o === `${u.protocol}//${u.host}`;
  } catch {
    return false;
  }
}

/** A string setting, else another module's string setting followed by `suffix`, else "". */
function settingOr(boot: Boot, own: string | undefined, fallbackKey: string, suffix: string): string {
  if (own !== undefined && own.trim() !== "") return own;
  const v = boot.config.getRaw(fallbackKey);
  return typeof v === "string" && v !== "" ? v.replace(/\/$/, "") + suffix : "";
}

function resourceOf(boot: Boot, h: Handles): Result<string, string> {
  const pub = settingOr(boot, boot.read(h.publicUrl), "auth.public-base-url", boot.read(h.path));
  const bad = checkUrl(pub, isLocal(boot));
  if (bad !== undefined) return err(bad);
  const c = canonicalResource(pub);
  return c.ok ? c : err(`is not acceptable as a resource the platform can issue tokens for: it ${c.error}`);
}

function build(
  boot: Boot,
  h: Handles,
  tools: readonly Tool[],
  instructions: string,
  version: string,
  opts: McpBuildOptions,
): Result<McpServing, StartupError> {
  const problems: StartupProblem[] = [];
  const add = (key: string, message: string): void => {
    problems.push({ module: MCP_MODULE_ID, key, message: `module '${MCP_MODULE_ID}': key '${key}': ${message}` });
  };
  const compiled = compileTools(tools);
  for (const p of compiled.problems) add("tools", p);
  const enabled = boot.read(h.enabled);
  if (!enabled) {
    // the tools are checked all the same: a mistake is found where the endpoint is off
    return problems.length > 0 ? err(startupError(problems)) : ok({ routes: [] });
  }
  if (opts.limit === undefined) add("limit", "the MCP endpoint needs a rate limit (limit)");
  if (opts.resolver === undefined) {
    add("resolver", "the MCP endpoint needs a resolver that checks the audience of a token (resolver)");
  }
  const bound = new Map<string, BoundOperation>();
  for (const b of opts.operations) bound.set(b.operation.id, b);
  for (const t of tools) {
    if (!bound.has(t.operation.id)) {
      add("tools", `tool '${t.name}': its operation ${t.operation.method} ${t.operation.path} is not bound (operations)`);
    } else if (opts.declared !== undefined && !opts.declared.includes(t.operation)) {
      add("tools", `tool '${t.name}': its operation ${t.operation.method} ${t.operation.path} is not declared (declared)`);
    }
  }
  const path = boot.read(h.path);
  const resource = resourceOf(boot, h);
  if (!resource.ok) add(h.publicUrl.key, resource.error);
  const issuer = settingOr(boot, boot.read(h.authServer), "auth.issuer", "");
  const badIssuer = checkUrl(issuer, isLocal(boot));
  if (badIssuer !== undefined) add(h.authServer.key, badIssuer);
  const origins = boot.read(h.origins).map((o) => o.trim()).filter((o) => o !== "");
  for (const o of origins) {
    if (!checkOrigin(o)) {
      add(h.origins.key, `'${o}' is not an origin: scheme://host[:port], nothing after it`);
      break;
    }
  }
  let door = `${boot.appName}:admin:mcp:call`;
  try {
    door = permission(door);
  } catch (e: unknown) {
    add("permission", `the application's name cannot be the first part of a permission: ${e instanceof Error ? e.message : String(e)}`);
  }
  const maxBody = boot.config.getRaw("http.max-body-bytes");
  if (problems.length > 0 || !resource.ok || opts.resolver === undefined) return err(startupError(problems));

  const metrics = boot.metrics;
  const specs: readonly ToolSpec[] = compiled.specs;
  const routes = endpointRoutes(
    {
      path,
      issuer,
      resource: resource.value,
      issuerAllowedBy: boot.read(h.issuerAudience) ? ISSUER_AUDIENCE_SETTING : "",
      origins,
      maxResultBytes: boot.read(h.maxResult),
      maxBodyBytes: typeof maxBody === "number" ? maxBody : DEFAULT_MAX_BODY_BYTES,
      door,
      appName: boot.appName,
      version,
      instructions,
      specs,
    },
    {
      logger: boot.logger,
      clock: boot.clock,
      requests: metrics.counter("fw_mcp_requests_total", "MCP requests by method and outcome.", "method", "outcome"),
      calls: metrics.counter("fw_mcp_tool_calls_total", "MCP tool calls by tool and outcome.", "tool", "outcome"),
      durations: metrics.timer("fw_mcp_tool_call_duration_seconds", "MCP tool call duration by tool.", ["tool"]),
      resolver: opts.resolver,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      bound,
    },
  );
  return ok({ routes });
}
