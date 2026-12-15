package io.logres.seroni.mcp;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Method;
import io.logres.seroni.http.OperationCall;
import io.logres.seroni.http.OperationCalls;
import io.logres.seroni.http.OperationResult;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.ResourceAudience;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.pipeline.Middleware;
import io.logres.seroni.pipeline.Next;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Trace;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.spi.LoggingEventBuilder;
import tools.jackson.core.JacksonException;
import tools.jackson.core.exc.StreamReadException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The endpoint (MCP contract sections 2.2 to 8): stateless, one JSON answer per request, the
 * protected resource metadata, and the guard that refuses an origin that is not allowed and a
 * request without a bearer token before the caller is resolved.
 */
final class McpEndpoint {

  private static final Logger LOG = LoggerFactory.getLogger(McpEndpoint.class);

  // the protocol revisions the endpoint serves (contract section 3.1)
  static final String STATELESS = "2026-07-28";
  static final String LATEST_OLD = "2025-11-25";
  static final List<String> OLD = List.of(LATEST_OLD, "2025-06-18", "2025-03-26");
  static final List<String> ALL = List.of(STATELESS, LATEST_OLD, "2025-06-18", "2025-03-26");

  // keys of a request's and a result's _meta in the 2026-07-28 revision
  private static final String META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
  private static final String META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
  private static final String META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

  // JSON-RPC and MCP error codes
  private static final int PARSE_ERROR = -32700;
  private static final int INVALID_REQUEST = -32600;
  private static final int METHOD_NOT_FOUND = -32601;
  private static final int INVALID_PARAMS = -32602;
  private static final int HEADER_MISMATCH = -32020;
  private static final int UNSUPPORTED_VERSION = -32022;

  private static final String HEADER_PROTOCOL_VERSION = "Mcp-Protocol-Version";
  private static final String HEADER_METHOD = "Mcp-Method";
  private static final String HEADER_NAME = "Mcp-Name";
  private static final int LIST_TTL_MILLIS = 300_000;
  static final String WELL_KNOWN = "/.well-known/oauth-protected-resource";
  static final String NO_CONTENT = "Done. The operation returned no content.";

  /**
   * What the endpoint is served with.
   *
   * @param application the application's code
   * @param path {@code mcp.path}
   * @param resource the canonical {@code mcp.public-url}: the audience a token must name (contract
   *     section 4.4)
   * @param issuerAllowedBy the transition setting's key when it is on, empty otherwise
   * @param issuer the authorization server
   * @param origins {@code mcp.allowed-origins}
   * @param maxResult {@code mcp.max-result-bytes}
   * @param instructions the instructions text, empty for none
   * @param version the server's version
   */
  record Settings(
      ApplicationCode application,
      String path,
      String resource,
      String issuerAllowedBy,
      String issuer,
      List<String> origins,
      long maxResult,
      String instructions,
      String version) {
    Settings {
      origins = List.copyOf(origins);
    }
  }

  private final Settings settings;
  private final List<ToolSpecs.Spec> specs;
  private final Map<String, ToolSpecs.Spec> byName = new LinkedHashMap<>();
  private final String door;
  private final ObjectNode serverInfo;
  private final byte[] metadata;
  private final String challenge;
  private final Middleware<Request, Response> limit;
  private final MonotonicClock clock;
  private final Counter requests;
  private final Counter calls;
  private final Timer durations;

  McpEndpoint(
      Settings settings,
      List<ToolSpecs.Spec> specs,
      Middleware<Request, Response> limit,
      Metrics metrics,
      MonotonicClock clock) {
    this.settings = settings;
    this.specs = List.copyOf(specs);
    this.limit = limit;
    this.clock = clock;
    for (ToolSpecs.Spec s : specs) {
      byName.put(s.tool().name(), s);
    }
    this.door = settings.application().value() + ":admin:mcp:call";
    this.serverInfo = JsonOut.object();
    serverInfo.put("name", settings.application().value());
    serverInfo.put("version", settings.version());

    URI publicUrl = URI.create(settings.resource());
    String path = publicUrl.getRawPath() == null ? "" : publicUrl.getRawPath();
    if (path.endsWith("/")) {
      path = path.substring(0, path.length() - 1);
    }
    this.challenge =
        "resource_metadata=\"" + publicUrl.getScheme() + "://" + publicUrl.getRawAuthority() + WELL_KNOWN + path + "\"";
    List<String> scopes = new ArrayList<>();
    scopes.add(door);
    for (ToolSpecs.Spec s : specs) {
      if (!scopes.contains(s.permission())) {
        scopes.add(s.permission());
      }
    }
    ObjectNode md = JsonOut.object();
    md.put("resource", settings.resource());
    md.putArray("authorization_servers").add(settings.issuer());
    ArrayNode supported = md.putArray("scopes_supported");
    scopes.forEach(supported::add);
    md.putArray("bearer_methods_supported").add("header");
    md.put("resource_name", settings.application().value());
    this.metadata = JsonOut.compact(md).getBytes(StandardCharsets.UTF_8);

    this.requests = metrics.counter("fw_mcp_requests_total", "MCP requests by method and outcome.", "method", "outcome");
    this.calls = metrics.counter("fw_mcp_tool_calls_total", "MCP tool calls by tool and outcome.", "tool", "outcome");
    this.durations = metrics.timer("fw_mcp_tool_call_duration_seconds", "MCP tool call duration by tool.", "tool");
  }

  /** Registers the guard, the endpoint behind the limit, and the protected resource metadata. */
  void mount(Routes routes) {
    routes.use(this::guard);
    ResourceAudience audience = new ResourceAudience(settings.resource(), settings.issuerAllowedBy());
    routes.post(settings.path(), this::serve, RouteOptions.forResource(audience).with(limit));
    routes.get(WELL_KNOWN + settings.path(), this::resourceMetadata);
    routes.get(WELL_KNOWN, this::resourceMetadata);
  }

  private Response resourceMetadata(Request request) {
    return Response.bytes(200, "application/json", metadata).header("Cache-Control", "public, max-age=300");
  }

  /**
   * Global middleware that acts on the endpoint's path only, before the caller is resolved: it
   * refuses an origin that is not allowed and a request without a bearer token, and adds the
   * challenge to every 401 (contract sections 3.3, 4.1 and 4.2).
   */
  private Response guard(Request request, Next<Request, Response> next) throws Exception {
    if (!request.path().equals(settings.path())) {
      return next.handle(request);
    }
    String origin = request.header("Origin");
    if (origin != null && !settings.origins().contains(origin)) {
      requests.labels("-", "refused").inc();
      return HttpErrors.forbidden("ORIGIN_NOT_ALLOWED", "this origin may not call the MCP endpoint");
    }
    if (request.method() == Method.POST && !hasBearer(request)) {
      requests.labels("-", "refused").inc();
      return HttpErrors.unauthenticated("a bearer token is required").header("WWW-Authenticate", "Bearer " + challenge);
    }
    Response response;
    try {
      response = next.handle(request);
    } catch (HttpException e) {
      if (e.status() != 401) {
        throw e;
      }
      response = e.toResponse();
    }
    if (response.status() == 401) {
      response = response.header("WWW-Authenticate", "Bearer " + challenge);
    }
    return response;
  }

  private static boolean hasBearer(Request request) {
    String authorization = request.header("Authorization");
    if (authorization == null) {
      return false;
    }
    int space = authorization.indexOf(' ');
    return space > 0
        && authorization.substring(0, space).equalsIgnoreCase("Bearer")
        && !authorization.substring(space + 1).isBlank();
  }

  /** 403 for a missing permission, with the challenge that names it as a scope. */
  private Response insufficient(String permission) {
    return HttpErrors.forbidden("FORBIDDEN", "this needs the permission " + permission)
        .header(
            "WWW-Authenticate",
            "Bearer error=\"insufficient_scope\", scope=\"" + permission + "\", " + challenge);
  }

  /** One request being served. */
  private static final class Call {
    final Request request;
    final Context context;
    @Nullable JsonNode id;
    String method = "";
    @Nullable JsonNode params;
    ObjectNode meta = JsonOut.object();
    boolean modern;

    Call(Request request, Context context) {
      this.request = request;
      this.context = context;
    }
  }

  private Response serve(Request request) {
    Context cx = request.context();
    if (!cx.hasPermission(door)) {
      requests.labels("-", "refused").inc();
      return insufficient(door);
    }
    byte[] body = request.bodyBytes();
    Call c = new Call(request, cx);
    if (firstNonSpace(body) == '[') {
      return fail(c, "-", 400, INVALID_REQUEST, "a batch is not accepted; send one message", null);
    }
    JsonNode root;
    try {
      root = JsonOut.MAPPER.readTree(body);
    } catch (StreamReadException e) {
      return fail(c, "-", 400, PARSE_ERROR, "the body is not valid JSON", null);
    } catch (JacksonException e) {
      return fail(c, "-", 400, INVALID_REQUEST, "the body is not a JSON-RPC message", null);
    }
    if (root == null || root.isMissingNode()) {
      return fail(c, "-", 400, PARSE_ERROR, "the body is not valid JSON", null);
    }
    if (!root.isObject()) {
      return fail(c, "-", 400, INVALID_REQUEST, "the body is not a JSON-RPC message", null);
    }
    JsonNode jsonrpc = root.get("jsonrpc");
    JsonNode method = root.get("method");
    if ((jsonrpc != null && !jsonrpc.isString() && !jsonrpc.isNull())
        || (method != null && !method.isString() && !method.isNull())) {
      return fail(c, "-", 400, INVALID_REQUEST, "the body is not a JSON-RPC message", null);
    }
    c.id = root.get("id");
    c.method = method != null && method.isString() ? method.asString() : "";
    c.params = root.get("params");
    String header = text(request.header(HEADER_PROTOCOL_VERSION));
    if (jsonrpc == null || !"2.0".equals(jsonrpc.asString()) || !validId(c.id)) {
      return fail(c, "-", 400, INVALID_REQUEST, "the body is not a JSON-RPC 2.0 message", null);
    }
    if (c.method.isEmpty()) {
      // a response sent by the client: there is nothing it could answer
      if ((!root.has("result") && !root.has("error")) || header.equals(STATELESS)) {
        return fail(c, "-", 400, INVALID_REQUEST, "the message has no method", null);
      }
      return accepted("notification");
    }
    if (c.id == null) {
      return accepted("notification");
    }
    String label = methodLabel(c.method);
    Trace.current().set(Attr.string("fw.mcp.method", label));
    JsonNode params = c.params;
    if (params != null && !params.isNull()) {
      JsonNode meta = params.get("_meta");
      if (!params.isObject() || (meta != null && !meta.isNull() && !meta.isObject())) {
        return fail(c, label, 200, INVALID_PARAMS, "params must be an object", null);
      }
      if (meta instanceof ObjectNode m) {
        c.meta = m;
      }
    }
    c.modern = c.meta.has(META_PROTOCOL_VERSION) && !c.method.equals("initialize");
    if (c.modern) {
      Response refused = checkModern(c, label, header);
      if (refused != null) {
        return refused;
      }
    } else if (!header.isEmpty() && !ALL.contains(header)) {
      return fail(c, label, 400, INVALID_REQUEST, "Unsupported protocol version", supported(header));
    }
    switch (c.method) {
      case "server/discover" -> {
        if (c.modern) {
          return discover(c);
        }
      }
      case "initialize" -> {
        return initialize(c);
      }
      case "ping" -> {
        if (!c.modern) {
          return reply(c, label, JsonOut.object());
        }
      }
      case "tools/list" -> {
        return listTools(c);
      }
      case "tools/call" -> {
        return callTool(c);
      }
      default -> {}
    }
    return fail(c, label, c.modern ? 404 : 200, METHOD_NOT_FOUND, "Method not found", null);
  }

  /** The header rules of the 2026-07-28 revision (contract section 3.3); null when they hold. */
  private @Nullable Response checkModern(Call c, String label, String header) {
    JsonNode v = c.meta.get(META_PROTOCOL_VERSION);
    String version = v != null && v.isString() ? v.asString() : "";
    if (header.isEmpty() || !header.equals(version)) {
      return fail(
          c, label, 400, HEADER_MISMATCH, "the MCP-Protocol-Version header does not match the request's protocol version", null);
    }
    if (!version.equals(STATELESS)) {
      return fail(c, label, 400, UNSUPPORTED_VERSION, "Unsupported protocol version", supported(version));
    }
    if (!c.method.equals(text(c.request.header(HEADER_METHOD)))) {
      return fail(c, label, 400, HEADER_MISMATCH, "the Mcp-Method header does not match the request's method", null);
    }
    if (!c.meta.has(META_CLIENT_CAPABILITIES)) {
      return fail(c, label, 400, INVALID_PARAMS, "Missing " + META_CLIENT_CAPABILITIES, null);
    }
    return null;
  }

  private static ObjectNode supported(String requested) {
    ObjectNode o = JsonOut.object();
    ArrayNode all = o.putArray("supported");
    ALL.forEach(all::add);
    o.put("requested", clip(requested, 32));
    return o;
  }

  private Response discover(Call c) {
    ObjectNode o = JsonOut.object();
    ArrayNode versions = o.putArray("supportedVersions");
    ALL.forEach(versions::add);
    o.putObject("capabilities").putObject("tools");
    if (!settings.instructions().isEmpty()) {
      o.put("instructions", settings.instructions());
    }
    o.put("ttlMs", LIST_TTL_MILLIS);
    o.put("cacheScope", "public");
    return result(c, "server/discover", o);
  }

  private Response initialize(Call c) {
    String requested = "";
    JsonNode params = c.params;
    if (params != null && params.isObject()) {
      JsonNode v = params.get("protocolVersion");
      if (v != null && !v.isNull() && !v.isString()) {
        return fail(c, "initialize", 200, INVALID_PARAMS, "params must be an object", null);
      }
      requested = v != null && v.isString() ? v.asString() : "";
    }
    ObjectNode o = JsonOut.object();
    o.put("protocolVersion", OLD.contains(requested) ? requested : LATEST_OLD);
    o.putObject("capabilities").putObject("tools");
    o.set("serverInfo", serverInfo);
    if (!settings.instructions().isEmpty()) {
      o.put("instructions", settings.instructions());
    }
    return reply(c, "initialize", o);
  }

  private Response listTools(Call c) {
    JsonNode params = c.params;
    if (params != null && params.isObject()) {
      JsonNode cursor = params.get("cursor");
      if (cursor != null && !cursor.isNull()) {
        return fail(c, "tools/list", 200, INVALID_PARAMS, "Invalid cursor", null);
      }
    }
    List<ToolSpecs.Spec> visible = new ArrayList<>();
    for (ToolSpecs.Spec s : specs) {
      if (c.context.hasPermission(s.permission())) {
        visible.add(s);
      }
    }
    ObjectNode o = JsonOut.object();
    o.set("tools", ToolSpecs.array(visible));
    if (c.modern) {
      o.put("ttlMs", LIST_TTL_MILLIS);
      o.put("cacheScope", "private");
    }
    return result(c, "tools/list", o);
  }

  // ---- tools/call (contract sections 2 and 6) ---------------------------------------------------

  /** One entry of a VALIDATION failure the adapter makes itself, in the framework's form. */
  private record Detail(String field, String text) {}

  private Response callTool(Call c) {
    String label = "tools/call";
    JsonNode params = c.params;
    JsonNode nameNode = params == null ? null : params.get("name");
    if (params == null || !params.isObject() || nameNode == null || !nameNode.isString() || nameNode.asString().isEmpty()) {
      return fail(
          c, label, 200, INVALID_PARAMS, "a tool call needs a name and, when the tool takes any, an arguments object", null);
    }
    String name = nameNode.asString();
    ToolSpecs.Spec spec = byName.get(name);
    if (spec == null) {
      return fail(c, label, 200, INVALID_PARAMS, "Unknown tool: " + clip(name, 64), null);
    }
    if (c.modern && !name.equals(headerValue(text(c.request.header(HEADER_NAME))))) {
      return fail(c, label, 400, HEADER_MISMATCH, "the Mcp-Name header does not match the tool's name", null);
    }
    Trace.current().set(Attr.string("fw.mcp.tool", name));
    if (!c.context.hasPermission(spec.permission())) {
      requests.labels(label, "refused").inc();
      return insufficient(spec.permission());
    }
    JsonNode arguments = params.get("arguments");
    ObjectNode args = JsonOut.object();
    if (arguments != null && !arguments.isNull()) {
      if (!(arguments instanceof ObjectNode given)) {
        return fail(c, label, 200, INVALID_PARAMS, "arguments must be an object", null);
      }
      args = given;
    }
    long start = clock.nanos();
    List<Detail> problems = new ArrayList<>();
    OperationCall call = request(spec, args, problems);
    OperationResult res = null;
    if (problems.isEmpty()) {
      res = OperationCalls.call(c.request, spec.tool().operation(), call);
    }
    long took = clock.nanos() - start;

    ObjectNode out = JsonOut.object();
    String code = null;
    if (res == null) {
      code = "VALIDATION";
      out.set("content", textBlocks(JsonOut.compact(validationEnvelope(problems))));
    } else if (res.tooLarge()) {
      code = "RESULT_TOO_LARGE";
      out.set("content", textBlocks(JsonOut.compact(tooLargeEnvelope(spec, settings.maxResult()))));
    } else if (res.status() < 200 || res.status() > 299) {
      code = envelopeCode(res.body());
      List<String> texts = new ArrayList<>();
      texts.add(new String(res.body(), StandardCharsets.UTF_8));
      String retry = res.header("Retry-After");
      if (retry != null) {
        try {
          int seconds = Integer.parseInt(retry.trim());
          if (seconds > 0) {
            texts.add("Retry after " + seconds + " seconds.");
          }
        } catch (NumberFormatException e) {
          // a date, or nothing a model can use: the envelope says enough
        }
      }
      out.set("content", textBlocks(texts.toArray(String[]::new)));
    } else if (res.body().length == 0) {
      out.set("content", textBlocks(NO_CONTENT));
    } else {
      out.set("content", textBlocks(new String(res.body(), StandardCharsets.UTF_8)));
      if (spec.hasOutput()) {
        JsonNode structured = parse(res.body());
        if (structured != null) {
          out.set("structuredContent", structured);
        }
      }
    }
    boolean failed = code != null;
    if (failed) {
      out.put("isError", true);
    }
    String outcome = failed ? "error" : "ok";
    calls.labels(name, outcome).inc();
    durations.labels(name).record(Duration.ofNanos(took));
    LoggingEventBuilder line =
        LOG.atInfo()
            .addKeyValue("tool", name)
            .addKeyValue("operation", spec.operationId())
            .addKeyValue("status", res == null ? 0 : res.status())
            .addKeyValue("took_ms", took / 1_000_000);
    if (code != null) {
      line = line.addKeyValue("error_code", code);
    }
    line.log("tool call");
    return result(c, label, out);
  }

  /**
   * Turns a tool call's arguments into the operation's request. What it cannot place (an unknown
   * argument, a value that is not text, a number or a boolean where a parameter is expected, a
   * missing path parameter or body) is added to {@code problems}; everything else is the route's to
   * validate, as for an HTTP request.
   */
  private OperationCall request(ToolSpecs.Spec spec, ObjectNode args, List<Detail> problems) {
    Map<String, String> path = new LinkedHashMap<>();
    Map<String, List<String>> query = new LinkedHashMap<>();
    byte[] body = new byte[0];
    List<String> known = new ArrayList<>();
    for (ToolSpecs.Param p : spec.params()) {
      known.add(p.name());
      JsonNode v = args.get(p.name());
      if (v == null || v.isNull()) {
        if (p.inPath()) {
          problems.add(new Detail(p.name(), "REQUIRED: is required"));
        }
        continue; // an absent query parameter is the route's to accept or refuse
      }
      List<String> values = scalars(v, p.list());
      if (values == null && p.list()) {
        problems.add(new Detail(p.name(), "INVALID: must be a list of strings, numbers or booleans"));
      } else if (values == null) {
        problems.add(new Detail(p.name(), "INVALID: must be a string, a number or a boolean"));
      } else if (p.inPath() && values.getFirst().isEmpty()) {
        problems.add(new Detail(p.name(), "REQUIRED: is required"));
      } else if (p.inPath()) {
        path.put(p.name(), values.getFirst());
      } else {
        query.put(p.name(), values);
      }
    }
    if (spec.hasBody()) {
      known.add("body");
      JsonNode given = args.get("body");
      if (given != null) {
        body = JsonOut.compact(given).getBytes(StandardCharsets.UTF_8);
      } else {
        problems.add(new Detail("body", "REQUIRED: is required"));
      }
    }
    for (String name : new TreeSet<>(args.propertyNames())) {
      if (!known.contains(name)) {
        problems.add(new Detail(clip(name, 100), "UNKNOWN: the tool takes no such argument"));
      }
    }
    return new OperationCall(path, query, body, settings.maxResult());
  }

  /**
   * The text of a JSON string, number or boolean, or of each element of an array of them when
   * {@code list} is true; null for anything else.
   */
  private static @Nullable List<String> scalars(JsonNode v, boolean list) {
    if (list && v.isArray()) {
      List<String> out = new ArrayList<>();
      for (JsonNode item : v) {
        List<String> one = scalars(item, false);
        if (one == null) {
          return null;
        }
        out.add(one.getFirst());
      }
      return out;
    }
    if (v.isString()) {
      return List.of(v.asString());
    }
    if (v.isNumber()) {
      return List.of(v.numberValue().toString());
    }
    if (v.isBoolean()) {
      return List.of(Boolean.toString(v.booleanValue()));
    }
    return null;
  }

  private static ArrayNode textBlocks(String... texts) {
    ArrayNode out = JsonOut.MAPPER.createArrayNode();
    for (String t : texts) {
      ObjectNode b = out.addObject();
      b.put("type", "text");
      b.put("text", t);
    }
    return out;
  }

  /** The framework's error envelope for a VALIDATION failure, the first text per field. */
  private static ObjectNode validationEnvelope(List<Detail> problems) {
    ObjectNode details = JsonOut.object();
    for (Detail p : problems) {
      if (!details.has(p.field())) {
        details.put(p.field(), p.text());
      }
    }
    ObjectNode o = JsonOut.object();
    o.put("error", "VALIDATION");
    o.put("message", "request is invalid");
    o.set("details", details);
    return o;
  }

  private static ObjectNode tooLargeEnvelope(ToolSpecs.Spec spec, long limit) {
    String message =
        "the result is larger than " + limit + " bytes and was not returned; ask for less (a filter or a smaller page)";
    if (spec.tool().marksWrites()) {
      message = "the operation ran and its change was made, but " + message;
    }
    ObjectNode o = JsonOut.object();
    o.put("error", "RESULT_TOO_LARGE");
    o.put("message", message);
    return o;
  }

  /** The {@code error} value of an error envelope, "" when the body is not one. */
  private static String envelopeCode(byte[] body) {
    JsonNode n = parse(body);
    JsonNode e = n == null ? null : n.get("error");
    return e != null && e.isString() ? e.asString() : "";
  }

  private static @Nullable JsonNode parse(byte[] body) {
    try {
      JsonNode n = JsonOut.MAPPER.readTree(body);
      return n == null || n.isMissingNode() ? null : n;
    } catch (JacksonException e) {
      return null;
    }
  }

  // ---- answers --------------------------------------------------------------------------------

  /** Answers with a result object; by the 2026-07-28 rules it is complete and names the server. */
  private Response result(Call c, String label, ObjectNode o) {
    if (!c.modern) {
      return reply(c, label, o);
    }
    ObjectNode full = JsonOut.object();
    full.put("resultType", "complete");
    full.setAll(o);
    full.putObject("_meta").set(META_SERVER_INFO, serverInfo);
    return reply(c, label, full);
  }

  private Response reply(Call c, String label, ObjectNode result) {
    requests.labels(label, "ok").inc();
    ObjectNode o = JsonOut.object();
    o.put("jsonrpc", "2.0");
    JsonNode id = c.id;
    if (id != null) {
      o.set("id", id);
    }
    o.set("result", result);
    return json(200, o);
  }

  /** Answers with a JSON-RPC error. */
  private Response fail(Call c, String label, int status, int code, String message, @Nullable ObjectNode data) {
    requests.labels(label, "error").inc();
    ObjectNode e = JsonOut.object();
    e.put("code", code);
    e.put("message", message);
    if (data != null) {
      e.set("data", data);
    }
    ObjectNode o = JsonOut.object();
    o.put("jsonrpc", "2.0");
    JsonNode id = c.id;
    if (id != null && validId(id)) {
      o.set("id", id);
    } else {
      o.putNull("id");
    }
    o.set("error", e);
    return json(status, o);
  }

  private Response accepted(String label) {
    requests.labels(label, "ok").inc();
    return Response.empty(202);
  }

  private static Response json(int status, JsonNode body) {
    return Response.bytes(status, "application/json", JsonOut.compact(body).getBytes(StandardCharsets.UTF_8));
  }

  // ---- small things ---------------------------------------------------------------------------

  /** Whether an id is absent, a string or a number. */
  private static boolean validId(@Nullable JsonNode id) {
    return id == null || id.isString() || id.isNumber();
  }

  /**
   * A method as a metric label and a span attribute: one of the methods served, else {@code
   * other}, so that a caller cannot make label values.
   */
  static String methodLabel(String method) {
    return switch (method) {
      case "server/discover", "initialize", "ping", "tools/list", "tools/call" -> method;
      default -> "other";
    };
  }

  private static String text(@Nullable String header) {
    return header == null ? "" : header;
  }

  private static String clip(String s, int n) {
    return s.length() > n ? s.substring(0, n) : s;
  }

  private static int firstNonSpace(byte[] body) {
    for (byte b : body) {
      if (b != ' ' && b != '\t' && b != '\n' && b != '\r') {
        return b;
      }
    }
    return -1;
  }

  /** A header that mirrors a request value: plain, or {@code =?base64?...?=} for one that is not ASCII. */
  static String headerValue(String v) {
    if (v.startsWith("=?base64?") && v.endsWith("?=") && v.length() >= 11) {
      try {
        return new String(Base64.getDecoder().decode(v.substring(9, v.length() - 2)), StandardCharsets.UTF_8);
      } catch (IllegalArgumentException e) {
        return v;
      }
    }
    return v;
  }
}
