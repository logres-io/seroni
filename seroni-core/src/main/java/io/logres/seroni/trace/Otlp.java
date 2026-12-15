package io.logres.seroni.trace;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The framework's own exporter: OTLP over HTTP with JSON, on the JDK's HTTP client, so the core
 * gains no dependency (tracing contract, section 8). Its own calls are not traced.
 */
public final class Otlp implements Exporter {

  private static final String PATH = "/v1/traces";
  private static final String SCOPE = "github.com/logres-io/seroni";

  private final URI uri;
  private final Map<String, String> headers;
  private final List<Attr> resource;
  private final HttpClient client;

  private Otlp(URI uri, Map<String, String> headers, List<Attr> resource) {
    this.uri = uri;
    this.headers = headers;
    this.resource = resource;
    this.client = HttpClient.newBuilder().connectTimeout(ExportQueue.DEFAULT_EXPORT_TIMEOUT).build();
  }

  /**
   * Builds the exporter.
   *
   * @param endpoint the collector's absolute http or https URL; {@code /v1/traces} is used when it
   *     has no path. It carries no user, password, query or fragment.
   * @param headers sent with every export, for a collector that wants a key; they are a secret
   * @param resource what sends the spans: {@code service.name}, {@code service.version}, {@code
   *     deployment.environment.name}, {@code service.instance.id}
   * @return the exporter
   * @throws IllegalArgumentException saying what is wrong with the endpoint or the headers; the
   *     message never repeats either, since a deployment may have put a key in them
   */
  public static Otlp create(String endpoint, Map<String, String> headers, List<Attr> resource) {
    URI uri = endpoint(endpoint);
    Map<String, String> copy = new LinkedHashMap<>(headers);
    try {
      request(uri, copy, new byte[0], ExportQueue.DEFAULT_EXPORT_TIMEOUT);
    } catch (IllegalArgumentException e) {
      throw new IllegalArgumentException("trace: an OTLP header has a name or a value that cannot be sent");
    }
    return new Otlp(uri, copy, List.copyOf(resource));
  }

  /**
   * Checks an endpoint as {@link #create} does.
   *
   * @param endpoint the collector's URL
   * @return the URL exports are posted to
   * @throws IllegalArgumentException saying what is wrong, without repeating the endpoint
   */
  public static URI endpoint(String endpoint) {
    URI given;
    try {
      given = new URI(endpoint);
    } catch (URISyntaxException e) {
      throw new IllegalArgumentException("trace: the OTLP endpoint must be an absolute http or https URL");
    }
    String scheme = given.getScheme();
    if (given.getHost() == null || scheme == null || !(scheme.equals("http") || scheme.equals("https"))) {
      throw new IllegalArgumentException("trace: the OTLP endpoint must be an absolute http or https URL");
    }
    if (given.getRawUserInfo() != null || given.getRawQuery() != null || given.getRawFragment() != null) {
      throw new IllegalArgumentException("trace: the OTLP endpoint must carry no user, query or fragment");
    }
    String path = given.getRawPath();
    if (path == null || path.isEmpty() || path.equals("/")) {
      return given.resolve(PATH);
    }
    return given;
  }

  private static HttpRequest request(URI uri, Map<String, String> headers, byte[] body, Duration within) {
    HttpRequest.Builder request =
        HttpRequest.newBuilder(uri).timeout(within).POST(HttpRequest.BodyPublishers.ofByteArray(body));
    for (Map.Entry<String, String> h : headers.entrySet()) {
      request.setHeader(h.getKey(), h.getValue());
    }
    return request.setHeader("Content-Type", "application/json").build();
  }

  /**
   * Sends one batch. Any answer but a 2xx is a failure that says the status and nothing else; a
   * collector that cannot be reached is a failure that names the kind of error, never the address.
   */
  @Override
  public void export(List<SpanData> spans, Duration within) throws IOException, InterruptedException {
    if (spans.isEmpty()) {
      return;
    }
    Duration bound = within.isPositive() ? within : Duration.ofMillis(1);
    byte[] body = encode(resource, spans).getBytes(StandardCharsets.UTF_8);
    HttpResponse<Void> response;
    try {
      response = client.send(request(uri, headers, body, bound), HttpResponse.BodyHandlers.discarding());
    } catch (IOException e) {
      // the exception's own message may name the address
      throw new IOException("trace: the collector could not be reached: " + e.getClass().getSimpleName());
    }
    int status = response.statusCode();
    if (status < 200 || status > 299) {
      throw new IOException("trace: the collector answered " + status);
    }
  }

  /** Closes the exporter's connections. */
  @Override
  public void shutdown() {
    client.shutdownNow();
  }

  /**
   * The body of an OTLP trace export in JSON: one resource, one scope, the spans in the order
   * given. The text is fixed for an input, so it can be pinned by a vector, and is the same the Go
   * implementation writes.
   *
   * @param resource the resource's attributes
   * @param spans the spans
   * @return the JSON document
   */
  public static String encode(List<Attr> resource, List<SpanData> spans) {
    StringBuilder b = new StringBuilder(256 + 512 * spans.size());
    b.append("{\"resourceSpans\":[{\"resource\":{\"attributes\":");
    attrs(b, resource);
    b.append("},\"scopeSpans\":[{\"scope\":{\"name\":");
    quote(b, SCOPE);
    b.append("},\"spans\":[");
    for (int i = 0; i < spans.size(); i++) {
      if (i > 0) {
        b.append(',');
      }
      span(b, spans.get(i));
    }
    return b.append("]}]}]}").toString();
  }

  private static void span(StringBuilder b, SpanData s) {
    b.append("{\"traceId\":\"").append(s.traceId()).append("\",\"spanId\":\"").append(s.spanId()).append('"');
    SpanId parent = s.parent();
    if (parent != null) {
      b.append(",\"parentSpanId\":\"").append(parent).append('"');
    }
    if (!s.state().isEmpty()) {
      b.append(",\"traceState\":");
      quote(b, s.state());
    }
    b.append(",\"name\":");
    quote(b, s.name());
    b.append(",\"kind\":").append(kind(s.kind()));
    b.append(",\"startTimeUnixNano\":");
    nanos(b, s.start());
    b.append(",\"endTimeUnixNano\":");
    nanos(b, s.end());
    if (!s.attrs().isEmpty()) {
      b.append(",\"attributes\":");
      attrs(b, s.attrs());
    }
    if (s.droppedAttrs() > 0) {
      b.append(",\"droppedAttributesCount\":").append(s.droppedAttrs());
    }
    if (!s.events().isEmpty()) {
      b.append(",\"events\":[");
      for (int i = 0; i < s.events().size(); i++) {
        Event e = s.events().get(i);
        if (i > 0) {
          b.append(',');
        }
        b.append("{\"timeUnixNano\":");
        nanos(b, e.time());
        b.append(",\"name\":");
        quote(b, e.name());
        if (!e.attrs().isEmpty()) {
          b.append(",\"attributes\":");
          attrs(b, e.attrs());
        }
        b.append('}');
      }
      b.append(']');
    }
    if (s.droppedEvents() > 0) {
      b.append(",\"droppedEventsCount\":").append(s.droppedEvents());
    }
    if (!s.links().isEmpty()) {
      b.append(",\"links\":[");
      for (int i = 0; i < s.links().size(); i++) {
        Link l = s.links().get(i);
        if (i > 0) {
          b.append(',');
        }
        b.append("{\"traceId\":\"").append(l.traceId()).append("\",\"spanId\":\"").append(l.spanId()).append("\"}");
      }
      b.append(']');
    }
    if (s.status() == Status.ERROR) {
      b.append(",\"status\":{\"code\":2"); // OTLP: 2 is ERROR
      if (!s.message().isEmpty()) {
        b.append(",\"message\":");
        quote(b, s.message());
      }
      b.append('}');
    }
    b.append('}');
  }

  /** OTLP: 1 INTERNAL, 2 SERVER, 3 CLIENT, 4 PRODUCER, 5 CONSUMER. */
  private static int kind(Kind kind) {
    return switch (kind) {
      case INTERNAL -> 1;
      case SERVER -> 2;
      case CLIENT -> 3;
      case PRODUCER -> 4;
      case CONSUMER -> 5;
    };
  }

  private static void attrs(StringBuilder b, List<Attr> attrs) {
    b.append('[');
    for (int i = 0; i < attrs.size(); i++) {
      if (i > 0) {
        b.append(',');
      }
      Attr a = attrs.get(i);
      b.append("{\"key\":");
      quote(b, a.key());
      b.append(",\"value\":{");
      switch (a) {
        case Attr.Str s -> {
          b.append("\"stringValue\":");
          quote(b, s.value());
        }
        // a 64-bit integer is a string in OTLP's JSON
        case Attr.Int n -> b.append("\"intValue\":\"").append(n.value()).append('"');
        case Attr.Bool f -> b.append("\"boolValue\":").append(f.value());
        case Attr.Dbl d -> {
          b.append("\"doubleValue\":");
          number(b, d.value());
        }
      }
      b.append("}}");
    }
    b.append(']');
  }

  /**
   * Writes a number in its shortest form that reads back as the same value, or the string form
   * the protobuf JSON mapping gives a value JSON has no number for. The form is Go's {@code %g}:
   * an exponent below -4 or from 6 up is written with {@code e}.
   */
  static void number(StringBuilder b, double f) {
    if (Double.isNaN(f)) {
      b.append("\"NaN\"");
      return;
    }
    if (Double.isInfinite(f)) {
      b.append(f > 0 ? "\"Infinity\"" : "\"-Infinity\"");
      return;
    }
    if (f < 0 || (f == 0 && 1 / f < 0)) {
      b.append('-');
    }
    if (f == 0) {
      b.append('0');
      return;
    }
    BigDecimal value = new BigDecimal(Double.toString(Math.abs(f))).stripTrailingZeros();
    String digits = value.unscaledValue().toString();
    int nd = digits.length();
    int dp = nd - value.scale(); // the value is 0.digits times ten to the dp
    int exp = dp - 1;
    if (exp < -4 || exp >= 6) {
      b.append(digits.charAt(0));
      if (nd > 1) {
        b.append('.').append(digits, 1, nd);
      }
      b.append('e').append(exp < 0 ? '-' : '+');
      int abs = Math.abs(exp);
      if (abs < 10) {
        b.append('0');
      }
      b.append(abs);
      return;
    }
    if (dp > 0) {
      b.append(digits, 0, Math.min(nd, dp));
      for (int i = nd; i < dp; i++) {
        b.append('0');
      }
    } else {
      b.append('0');
    }
    int fraction = Math.max(nd - dp, 0);
    if (fraction > 0) {
      b.append('.');
      for (int i = 0; i < fraction; i++) {
        int at = dp + i;
        b.append(at >= 0 && at < nd ? digits.charAt(at) : '0');
      }
    }
  }

  /** Writes an instant as nanoseconds since 1970, a string in OTLP's JSON. */
  private static void nanos(StringBuilder b, Instant t) {
    b.append('"').append(Math.addExact(Math.multiplyExact(t.getEpochSecond(), 1_000_000_000L), t.getNano())).append('"');
  }

  private static void quote(StringBuilder b, String s) {
    b.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> b.append("\\\"");
        case '\\' -> b.append("\\\\");
        case '\b' -> b.append("\\b");
        case '\f' -> b.append("\\f");
        case '\n' -> b.append("\\n");
        case '\r' -> b.append("\\r");
        case '\t' -> b.append("\\t");
        default -> {
          if (c < 0x20) {
            b.append("\\u00").append(Character.forDigit(c >> 4, 16)).append(Character.forDigit(c & 0xf, 16));
          } else if (Character.isSurrogate(c)) {
            if (Character.isHighSurrogate(c) && i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))) {
              b.append(c).append(s.charAt(++i));
            } else {
              b.append('�'); // half a character: write what can be written
            }
          } else {
            b.append(c);
          }
        }
      }
    }
    b.append('"');
  }
}
