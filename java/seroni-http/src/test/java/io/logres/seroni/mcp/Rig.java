package io.logres.seroni.mcp;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.pipeline.Middleware;
import io.logres.seroni.trace.CollectingExporter;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** The things application with the MCP endpoint on a real server on port 0, and a client for it. */
final class Rig implements AutoCloseable {

  static final JsonMapper JSON = JsonMapper.builder().build();
  private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

  /** What a test changes about the application. */
  static final class Options {
    final Map<String, String> env = new HashMap<>();
    @Nullable List<McpTool> tools;
    @Nullable Middleware<Request, Response> limit = (request, next) -> next.handle(request);
    @Nullable Middleware<Request, Response> listLimit;
    int big;
    boolean odd;

    Options env(String... kv) {
      for (int i = 0; i + 1 < kv.length; i += 2) {
        env.put(kv[i], kv[i + 1]);
      }
      return this;
    }

    Options tools(McpTool... values) {
      this.tools = List.of(values);
      return this;
    }

    Options limit(@Nullable Middleware<Request, Response> value) {
      this.limit = value;
      return this;
    }

    Options listLimit(Middleware<Request, Response> value) {
      this.listLimit = value;
      return this;
    }

    Options big(int value) {
      this.big = value;
      return this;
    }

    Options odd() {
      this.odd = true;
      return this;
    }
  }

  record Prepared(App fw, Mcp.Declared mcp) {}

  final Running<Http.Server> app;
  final Things.Handlers handlers;
  final CollectingExporter exporter;
  private boolean closed;

  private Rig(Running<Http.Server> app, Things.Handlers handlers, CollectingExporter exporter) {
    this.app = app;
    this.handlers = handlers;
    this.exporter = exporter;
  }

  /** The declared application, not started. */
  static Prepared prepare(Path dir, Options o, CollectingExporter exporter) {
    Map<String, String> env = new HashMap<>();
    env.put("APP_ENV", "test");
    env.put("HTTP_HOST", "127.0.0.1");
    env.put("HTTP_PORT", "0");
    env.put("MCP_ENABLED", "true");
    env.put("MCP_PUBLIC_URL", "https://things.example.com/mcp");
    env.put("MCP_AUTHORIZATION_SERVER", "https://platform.example.com");
    env.put("TRACING_SAMPLE_RATIO", "1");
    env.putAll(o.env);
    App fw =
        App.create(
            "things",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(env)
                .traceExporter(exporter)
                .build());
    Things.declare(fw, o.odd);
    Http.declare(fw);
    Mcp.Declared mcp =
        Mcp.declare(fw, new ApplicationCode("things"), o.tools == null ? Things.goodTools() : o.tools);
    return new Prepared(fw, mcp);
  }

  static App declare(Path dir, Options o, CollectingExporter exporter) {
    return prepare(dir, o, exporter).fw();
  }

  static Rig start(Path dir, Options o) {
    Things.Handlers handlers = new Things.Handlers(o.big);
    CollectingExporter exporter = new CollectingExporter();
    Prepared p = prepare(dir, o, exporter);
    Running<Http.Server> running =
        p.fw()
            .start(
                boot -> {
                  Http.Server http = Http.build(boot);
                  http.contextResolver(Things.RESOLVER);
                  handlers.bind(http.routes().forModule("things"), o.listLimit, o.odd);
                  Mcp.Builder mcp =
                      Mcp.builder(boot, p.mcp())
                          .instructions("Things is a list of things.")
                          .version("1.2.3");
                  Middleware<Request, Response> limit = o.limit;
                  if (limit != null) {
                    mcp.limit(limit);
                  }
                  mcp.mount(http.routes());
                  return http;
                });
    return new Rig(running, handlers, exporter);
  }

  /** Shuts the application down, once: what is left in the export queue is sent. */
  @Override
  public void close() {
    if (!closed) {
      closed = true;
      app.close();
    }
  }

  /**
   * An HTTP answer of the endpoint.
   *
   * @param status the status
   * @param headers the headers
   * @param body the body text
   * @param json the body as JSON, or null when it is not
   */
  record Answer(int status, HttpHeaders headers, String body, @Nullable JsonNode json) {

    @Nullable String header(String name) {
      return headers.firstValue(name).orElse(null);
    }

    /** The JSON-RPC result, failing the test when there is none. */
    JsonNode result() {
      JsonNode r = json == null ? null : json.get("result");
      if (r == null) {
        throw new AssertionError("no result: " + status + " " + body);
      }
      return r;
    }

    /** The JSON-RPC error's code. */
    int errorCode() {
      JsonNode e = json == null ? null : json.get("error");
      if (e == null) {
        throw new AssertionError("no error: " + status + " " + body);
      }
      return e.get("code").asInt();
    }
  }

  Answer send(String method, String path, @Nullable String token, String body, String... headers) {
    HttpRequest.Builder b =
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + app.services().port() + path))
            .timeout(Duration.ofSeconds(20))
            .method(method, body.isEmpty() ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
    if (!body.isEmpty()) {
      b.header("Content-Type", "application/json");
    }
    if (token != null) {
      b.header("Authorization", "Bearer " + token);
    }
    for (int i = 0; i + 1 < headers.length; i += 2) {
      b.setHeader(headers[i], headers[i + 1]);
    }
    try {
      HttpResponse<String> res = HTTP.send(b.build(), HttpResponse.BodyHandlers.ofString());
      JsonNode json = null;
      try {
        json = res.body().isEmpty() ? null : JSON.readTree(res.body());
      } catch (RuntimeException e) {
        // not JSON
      }
      return new Answer(res.statusCode(), res.headers(), res.body(), json);
    } catch (IOException e) {
      throw new java.io.UncheckedIOException(e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  /** A request by the rules of the older revisions. */
  Answer old(String token, String method, String params) {
    String body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"" + method + "\"";
    if (!params.isEmpty()) {
      body += ",\"params\":" + params;
    }
    return send("POST", "/mcp", token, body + "}");
  }

  /**
   * A request by the 2026-07-28 rules; params is the JSON object's members without the braces, to
   * which _meta is added.
   */
  Answer modern(String token, String method, String name, String params) {
    String meta =
        "\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{}}";
    if (!params.isEmpty()) {
      meta = params + "," + meta;
    }
    String[] headers =
        name.isEmpty()
            ? new String[] {"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", method}
            : new String[] {"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", method, "Mcp-Name", name};
    return send(
        "POST",
        "/mcp",
        token,
        "{\"jsonrpc\":\"2.0\",\"id\":\"a\",\"method\":\"" + method + "\",\"params\":{" + meta + "}}",
        headers);
  }

  /** Calls a tool by the older rules and returns the tool result. */
  JsonNode call(String token, String tool, String arguments) {
    return old(token, "tools/call", "{\"name\":\"" + tool + "\",\"arguments\":" + arguments + "}").result();
  }

  /** The text of a tool result's content block. */
  static String text(JsonNode result, int i) {
    JsonNode block = result.path("content").get(i);
    if (block == null) {
      throw new AssertionError("no content block " + i + " in " + result);
    }
    return block.path("text").asString();
  }

  static List<String> toolNames(JsonNode result) {
    List<String> names = new java.util.ArrayList<>();
    for (JsonNode t : result.path("tools")) {
      names.add(t.path("name").asString());
    }
    return names;
  }
}
