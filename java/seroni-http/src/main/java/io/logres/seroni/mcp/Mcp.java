package io.logres.seroni.mcp;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.config.SettingStatus;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.DeclarationCommand;
import io.logres.seroni.core.Declarations;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.openapi.OpenApiDocument;
import io.logres.seroni.pipeline.Middleware;
import java.io.PrintStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Linear Declare &rarr; Build entry point for the Model Context Protocol (MCP) endpoint (MCP
 * contract, {@code docs/contracts/mcp.md}). Module id {@code mcp}.
 */
public final class Mcp {

  /** The module id; it claims the configuration component {@code mcp}. */
  public static final String ID = "mcp";

  private static final String HTTPS_ONLY =
      "must be https (http is allowed only when APP_ENV is local or test)";
  private static final Pattern LITERAL_PATH = Pattern.compile("(/[A-Za-z0-9._~-]+)+");

  /** {@code mcp.enabled}: serve the endpoint. Off, its routes do not exist. */
  public static final Setting<Boolean> ENABLED =
      Setting.bool("mcp.enabled")
          .withDefault(false)
          .describedAs("Serve the application's tools to agents over MCP.");

  /** {@code mcp.path}: where the endpoint is served. */
  public static final Setting<String> PATH =
      Setting.string("mcp.path")
          .withDefault("/mcp")
          .describedAs("Path of the MCP endpoint: literal segments, no trailing slash.")
          .checked(
              p -> LITERAL_PATH.matcher(p).matches() ? null : "must be literal segments such as /mcp");

  /** {@code mcp.public-url}: the endpoint's public URL; defaults to {@code auth.public-base-url} and the path. */
  public static final Setting<String> PUBLIC_URL =
      Setting.string("mcp.public-url")
          .describedAs(
              "The MCP endpoint's public URL; defaults to auth.public-base-url followed by mcp.path.");

  /** {@code mcp.authorization-server}: the platform's base URL; defaults to {@code auth.issuer}. */
  public static final Setting<String> AUTHORIZATION_SERVER =
      Setting.string("mcp.authorization-server")
          .describedAs(
              "The FlowCatalyst platform's base URL, where an agent signs in; defaults to auth.issuer.");

  /**
   * {@code mcp.accept-issuer-audience}: the transition of MCP contract section 4.4. True, the
   * endpoint also accepts a token whose audience is the platform's issuer, as an agent held before
   * the platform issued tokens for a resource (RFC 8707). Off by default; removed in the release
   * after next, so an agent's service account must ask for a token with {@code resource} set to the
   * endpoint's URL.
   */
  public static final Setting<Boolean> ACCEPT_ISSUER_AUDIENCE =
      Setting.bool("mcp.accept-issuer-audience")
          .withDefault(false)
          .describedAs(
              "Transition, for one release: the MCP endpoint also accepts a token issued for the platform (audience the issuer), "
                  + "not for the endpoint. Removed in the release after next.");

  /** {@code mcp.allowed-origins}: origins a browser-based client may call from. */
  public static final Setting<List<String>> ALLOWED_ORIGINS =
      Setting.stringList("mcp.allowed-origins")
          .withDefault(List.of())
          .describedAs(
              "Origins (scheme://host[:port]) a browser-based MCP client may call from; a request with any other Origin is refused.")
          .checked(Mcp::checkOrigins);

  /** {@code mcp.max-result-bytes}: the largest tool result returned. */
  public static final Setting<Long> MAX_RESULT_BYTES =
      Setting.longValue("mcp.max-result-bytes")
          .withDefault(262_144L)
          .describedAs("Largest tool result returned, in bytes.")
          .checked(Setting.between(1024L, 4_194_304L));

  private Mcp() {}

  /**
   * Declares the endpoint to the platform as the application's protected resource (contract section
   * 4.5). The flowcatalyst module's {@code PlatformResources.sync()} is the one implementation; it
   * adds the resource to the definition sync.
   */
  @FunctionalInterface
  public interface Sync {

    /**
     * Declares the endpoint.
     *
     * @param declarer the module declarer
     * @param application the application's code
     */
    void declare(Declarer declarer, ApplicationCode application);
  }

  /** What the definition sync declares for the endpoint: {@link Off}, {@link Resource} or {@link Invalid}. */
  public sealed interface ProtectedResource permits Off, Resource, Invalid {}

  /** The endpoint is disabled ({@code mcp.enabled} false): nothing is declared. */
  public record Off() implements ProtectedResource {}

  /**
   * The endpoint as the platform registers it (the platform's MCP authorization specification,
   * section 2.1).
   *
   * @param uri the canonical {@code mcp.public-url}, which a resource token carries as {@code aud}
   * @param name {@code "{application} tools"}, shown to a person approving an agent
   */
  public record Resource(String uri, String name) implements ProtectedResource {}

  /**
   * The public URL is missing or not acceptable as a resource: the start-up problem the endpoint
   * reports.
   *
   * @param problem what is wrong, naming the setting
   */
  public record Invalid(String problem) implements ProtectedResource {}

  /**
   * The endpoint as the definition sync declares it: the canonical {@code mcp.public-url} (or its
   * default from {@code auth.public-base-url}) and {@code "{application} tools"}, while {@code
   * mcp.enabled} is true.
   *
   * @param config the configuration
   * @param application the application's code
   * @return {@link Off}, {@link Resource} or {@link Invalid}
   */
  public static ProtectedResource protectedResource(Config config, ApplicationCode application) {
    if (!config.get(ENABLED)) {
      return new Off();
    }
    return switch (resource(config)) {
      case ResourceUris.Accepted a -> new Resource(a.uri(), application.value() + " tools");
      case ResourceUris.Refused r -> new Invalid(PUBLIC_URL.key() + " " + r.reason());
    };
  }

  /**
   * The endpoint's canonical URI (contract section 4.4), from {@code mcp.public-url} or its
   * default; refused with the problem when the URL is missing or not acceptable.
   */
  static ResourceUris.Canonical resource(Config config) {
    String publicUrl = settingOr(config, PUBLIC_URL, "auth.public-base-url", config.get(PATH));
    boolean local = config.environment().equals("local") || config.environment().equals("test");
    if (publicUrl.isEmpty()) {
      return new ResourceUris.Refused("is required when mcp.enabled is true");
    }
    return switch (ResourceUris.canonical(publicUrl)) {
      case ResourceUris.Accepted a when a.uri().startsWith("http:") && !local ->
          new ResourceUris.Refused(HTTPS_ONLY);
      case ResourceUris.Accepted a -> a;
      case ResourceUris.Refused r ->
          switch (r.reason()) {
            case "has a query", "has a fragment", "has user information" ->
                new ResourceUris.Refused("must carry no user, query or fragment");
            case "is not an absolute URI with a host", "must use https" ->
                new ResourceUris.Refused("must be an absolute http or https URL");
            default ->
                r.reason().startsWith("must use https") && !local
                    ? new ResourceUris.Refused(HTTPS_ONLY)
                    : new ResourceUris.Refused(
                        "is not acceptable as a resource the platform can issue tokens for: it "
                            + r.reason());
          };
    };
  }

  /** Declares MCP settings, tools, and the {@code mcp-tools} declaration-phase command. */
  public static Declared declare(App app, ApplicationCode application, McpTool... tools) {
    return declare(app, application, List.of(tools));
  }

  /** Declares MCP settings, tools, and the {@code mcp-tools} declaration-phase command. */
  public static Declared declare(App app, ApplicationCode application, List<McpTool> tools) {
    List<McpTool> copy = List.copyOf(tools);
    Declarer d = app.module(ID);
    d.claimComponent("mcp");
    d.declare(ENABLED);
    d.declare(PATH);
    d.declare(PUBLIC_URL);
    d.declare(AUTHORIZATION_SERVER);
    d.declare(ACCEPT_ISSUER_AUDIENCE);
    d.declare(ALLOWED_ORIGINS);
    d.declare(MAX_RESULT_BYTES);
    Declared declared = new Declared(d, application, copy);
    d.contribute(Declared.class, declared);
    d.declarationCommand(new ToolsCommand());
    return declared;
  }

  /** Starts a linear builder to validate and mount the MCP endpoint. */
  public static Builder builder(Boot boot, Declared declared) {
    return new Builder(boot, declared);
  }

  /** The tools checked against what the modules declared. */
  static ToolSpecs.Compiled compiled(
      List<McpTool> tools, List<Operation<?, ?>> declared, OpenApiDocument doc) {
    return switch (doc) {
      case OpenApiDocument.Written w -> ToolSpecs.compile(tools, declared, w.json(), List.of());
      case OpenApiDocument.Refused r -> ToolSpecs.compile(tools, declared, null, r.problems());
    };
  }

  /**
   * The tools of an application checked against what its modules declared, from the declarations
   * alone (no configuration, no service).
   *
   * @param declarations what the modules declared
   * @return the compiled tools, or the problems
   */
  static ToolSpecs.Compiled compiled(Declarations declarations) {
    List<Declared> declared = declarations.contributions(Declared.class);
    if (declared.isEmpty()) {
      return new ToolSpecs.Compiled(List.of(), List.of("no Mcp is declared"));
    }
    return compiled(
        declared.getFirst().tools(),
        OpenApi.operations(declarations),
        OpenApi.operationsDocument(declarations));
  }

  /**
   * The setting's value, or the value of another module's setting followed by {@code suffix}, or
   * "". The other module's setting is read by its key from what the configuration reports, so that
   * this module does not depend on the auth module.
   */
  static String settingOr(Config config, Setting<String> own, String fallbackKey, String suffix) {
    String v = config.find(own).orElse("");
    if (!v.isBlank()) {
      return v;
    }
    for (SettingStatus s : config.statuses()) {
      String value = s.value();
      if (s.key().equals(fallbackKey) && value != null && !value.isEmpty()) {
        return (value.endsWith("/") ? value.substring(0, value.length() - 1) : value) + suffix;
      }
    }
    return "";
  }

  /** What is wrong with an absolute http(s) URL, null when nothing is. */
  static @Nullable String checkUrl(String raw, boolean local) {
    if (raw.isEmpty()) {
      return "is required when mcp.enabled is true";
    }
    URI u;
    try {
      u = new URI(raw);
    } catch (URISyntaxException e) {
      return "must be an absolute http or https URL";
    }
    String scheme = u.getScheme();
    if (scheme == null
        || u.getHost() == null
        || !(scheme.equals("http") || scheme.equals("https"))) {
      return "must be an absolute http or https URL";
    }
    if (scheme.equals("http") && !local) {
      return HTTPS_ONLY;
    }
    if (u.getRawUserInfo() != null || u.getRawQuery() != null || u.getRawFragment() != null) {
      return "must carry no user, query or fragment";
    }
    return null;
  }

  private static @Nullable String checkOrigins(List<String> origins) {
    for (String o : origins) {
      String problem = "'" + o + "' is not an origin: scheme://host[:port], nothing after it";
      URI u;
      try {
        u = new URI(o);
      } catch (URISyntaxException e) {
        return problem;
      }
      String scheme = u.getScheme();
      if (scheme == null
          || !(scheme.equals("http") || scheme.equals("https"))
          || u.getRawAuthority() == null
          || u.getHost() == null
          || !o.equals(scheme + "://" + u.getRawAuthority())) {
        return problem;
      }
    }
    return null;
  }

  /** {@code mcp-tools [--out <file>]}: the tools after declaration only (contract section 7). */
  static final class ToolsCommand implements DeclarationCommand {

    @Override
    public String name() {
      return "mcp-tools";
    }

    @Override
    public int run(Declarations declarations, List<String> args, PrintStream out) throws Exception {
      Path file = null;
      if (args.size() == 2 && args.getFirst().equals("--out")) {
        file = Path.of(args.get(1));
      } else if (!args.isEmpty()) {
        out.println("usage: mcp-tools [--out <file>]");
        return 2;
      }
      ToolSpecs.Compiled compiled = compiled(declarations);
      if (!compiled.problems().isEmpty()) {
        out.println(
            "mcp-tools: the tools cannot be listed (" + compiled.problems().size() + " problems)");
        for (String p : compiled.problems()) {
          out.println("  - " + p);
        }
        return 1;
      }
      String json = ToolSpecs.document(compiled.specs());
      if (file == null) {
        out.print(json);
        return 0;
      }
      Path parent = file.toAbsolutePath().getParent();
      if (parent != null) {
        Files.createDirectories(parent);
      }
      Files.writeString(file, json, StandardCharsets.UTF_8);
      out.println("mcp-tools: wrote " + file);
      return 0;
    }
  }

  /** Declared MCP configuration returned by {@link #declare}. */
  public static final class Declared {
    private final Declarer declarer;
    private final ApplicationCode application;
    private final List<McpTool> tools;

    private Declared(Declarer declarer, ApplicationCode application, List<McpTool> tools) {
      this.declarer = declarer;
      this.application = application;
      this.tools = tools;
    }

    public ApplicationCode application() {
      return application;
    }

    public List<McpTool> tools() {
      return tools;
    }

    /** Declares the endpoint to the platform with the other definitions (contract section 4.5). */
    public Declared sync(Sync sync) {
      Objects.requireNonNull(sync, "sync").declare(declarer, application);
      return this;
    }
  }

  /** Linear builder for mounting the MCP endpoint. */
  public static final class Builder {
    private final Boot boot;
    private final Declared declared;
    private String instructions = "";
    private String version = "0";
    private @Nullable Middleware<Request, Response> limit;

    private Builder(Boot boot, Declared declared) {
      this.boot = boot;
      this.declared = declared;
    }

    public Builder instructions(String instructions) {
      this.instructions = Objects.requireNonNull(instructions, "instructions");
      return this;
    }

    public Builder version(String version) {
      this.version = Objects.requireNonNull(version, "version");
      return this;
    }

    public Builder limit(Middleware<Request, Response> limit) {
      this.limit = Objects.requireNonNull(limit, "limit");
      return this;
    }

    /** Validates tools and settings and, when {@code mcp.enabled} is true, mounts the endpoint. */
    public void mount(Routes routes) {
      List<Problem> problems = new ArrayList<>();
      ToolSpecs.Compiled compiled =
          compiled(declared.tools(), OpenApi.operations(boot), OpenApi.operationsDocument(boot));
      for (String p : compiled.problems()) {
        problems.add(Problem.of(ID, "tools", p));
      }
      Config config = boot.config();
      if (!config.get(ENABLED)) {
        if (!problems.isEmpty()) {
          throw new StartupException(problems);
        }
        return;
      }
      Middleware<Request, Response> middleware = limit;
      if (middleware == null) {
        problems.add(
            Problem.of(ID, "limit", "the MCP endpoint needs a rate limit (Mcp.Builder.limit)"));
      }
      String path = config.get(PATH);
      boolean local = config.environment().equals("local") || config.environment().equals("test");
      String resource = "";
      switch (resource(config)) {
        case ResourceUris.Accepted a -> resource = a.uri();
        case ResourceUris.Refused r ->
            problems.add(Problem.of(ID, PUBLIC_URL.key(), r.reason()));
      }
      String issuer = settingOr(config, AUTHORIZATION_SERVER, "auth.issuer", "");
      String issuerProblem = checkUrl(issuer, local);
      if (issuerProblem != null) {
        problems.add(Problem.of(ID, AUTHORIZATION_SERVER.key(), issuerProblem));
      }
      if (!problems.isEmpty() || middleware == null) {
        throw new StartupException(problems);
      }
      McpEndpoint.Settings settings =
          new McpEndpoint.Settings(
              declared.application(),
              path,
              resource,
              config.get(ACCEPT_ISSUER_AUDIENCE) ? ACCEPT_ISSUER_AUDIENCE.key() : "",
              issuer,
              config.get(ALLOWED_ORIGINS),
              config.get(MAX_RESULT_BYTES),
              instructions,
              version);
      McpEndpoint endpoint =
          new McpEndpoint(
              settings, compiled.specs(), middleware, boot.metrics(), boot.monotonicClock());
      endpoint.mount(routes.forModule(ID));
    }
  }
}
