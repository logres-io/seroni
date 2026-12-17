package io.logres.seroni.flowcatalyst;

import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.metering.CheckRefusedException;
import io.logres.seroni.metering.Meter;
import io.logres.seroni.metering.MeteringPlatform;
import io.logres.seroni.metering.Meters;
import io.logres.seroni.metering.Window;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceHeaders;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import tools.jackson.databind.JsonNode;

/**
 * The platform half of metering (metering contract sections 5 and 7): the quota check and the sync
 * of the declared meters.
 *
 * <pre>{@code
 * // Declare phase:
 * var metersDecl = Meters.declare(fw, SHIPMENTS_DISPATCHED);
 * PlatformMetering.declare(fc.declarer(), metersDecl.meters());
 *
 * // Build phase:
 * Meters.builder(boot, metersDecl, db)
 *     .platform(PlatformMetering.platform(fc.client()))
 *     .build()
 * }</pre>
 *
 * <p>A check is {@code POST /api/usage/check} with the platform token, one {@link Kind#CLIENT} span
 * named {@code POST flowcatalyst} carrying {@code traceparent}, and the wait of {@code
 * metering.check.timeout}. The platform's {@code 4xx} answer is a {@link CheckRefusedException} (the
 * module logs it at ERROR and treats the check as unavailable); any other failure is thrown as it
 * comes. The sync is the category {@link DefinitionSync.Category#METERS}: {@code POST
 * /api/applications/{application}/meters/sync}, after the feature flags; nothing is sent when no meter
 * is declared.
 *
 * <p>{@code framework-metering} is an optional dependency of this module: an application that meters
 * adds it, and an application that does not never loads this class.
 */
public final class PlatformMetering {

  /** The usage check's path on the platform. */
  public static final String CHECK_PATH = "/api/usage/check";

  /** {@code fw.http.service} of the check's span; the span is named {@code POST flowcatalyst}. */
  public static final String SERVICE = "flowcatalyst";

  private PlatformMetering() {}

  /** Contributes declared meters for platform definition sync during linear declaration. */
  public static void declare(Declarer declarer, List<Meter> meters) {
    for (Meter m : meters) {
      declarer.contribute(
          MeterDefinition.class,
          new MeterDefinition(m.code(), m.name(), m.description(), m.unit()));
    }
  }

  /** Creates a {@link MeteringPlatform} backed by the given {@link PlatformClient} for linear boot. */
  public static MeteringPlatform platform(PlatformClient client) {
    return new Checks(client);
  }

  /** Creates a {@link Meters.PlatformFactory} backed by the given {@link PlatformClient}. */
  public static Meters.PlatformFactory factory(PlatformClient client) {
    return new Meters.PlatformFactory() {
      @Override
      public MeteringPlatform create(Boot boot) {
        return new Checks(client);
      }

      @Override
      public void register(Declarer declarer, List<Meter> meters) {
        declare(declarer, meters);
      }
    };
  }

  /** A meter as the sync sends it; contributed by {@link #declare} for each declared meter. */
  record MeterDefinition(String code, String name, String description, String unit) {}

  /** The check over the platform client. */
  static final class Checks implements MeteringPlatform {

    private final PlatformClient client;

    Checks(PlatformClient client) {
      this.client = client;
    }

    @Override
    public String application() {
      return client.application().value();
    }

    @Override
    public boolean enabled() {
      return client.isEnabled();
    }

    @Override
    public Reply check(Question question, Duration timeout) {
      PlatformHttp http = client.http();
      Span span =
          Trace.current()
              .child(
                  Kind.CLIENT,
                  "POST " + SERVICE,
                  Attr.string("http.request.method", "POST"),
                  Attr.string("server.address", host(client)),
                  Attr.string("fw.http.service", SERVICE),
                  Attr.string("fw.http.path", CHECK_PATH),
                  Attr.integer("fw.http.attempt", 1));
      try {
        Map<String, String> headers = new LinkedHashMap<>();
        Optional<SpanContext> carried = span.context();
        if (carried.isPresent()) {
          headers.put(TraceHeaders.TRACEPARENT, carried.get().traceparent());
          String state = TraceHeaders.stateWithoutWrittenAt(carried.get().state());
          if (!state.isEmpty()) {
            headers.put(TraceHeaders.TRACESTATE, state);
          }
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("meter", question.meter());
        body.put("quantity", question.quantity());
        body.put("clientCode", question.clientCode());
        JsonNode answer;
        try {
          answer = http.call("POST", CHECK_PATH, Map.of(), body, headers, timeout);
        } catch (PlatformException e) {
          int status = e.status();
          if (status >= 400 && status < 500) {
            span.set(Attr.integer("http.response.status_code", status));
            span.failWith("answered " + status, null);
            String code = e.code();
            throw new CheckRefusedException(status, code == null ? "" : code);
          }
          span.failWith("the platform could not be asked", null);
          throw e;
        }
        span.set(Attr.integer("http.response.status_code", 200));
        try {
          return parse(answer);
        } catch (PlatformException e) {
          span.failWith("the answer cannot be read", null);
          throw e;
        }
      } finally {
        span.end();
      }
    }
  }

  private static String host(PlatformClient client) {
    String host = client.baseUrl().getHost();
    int port = client.baseUrl().getPort();
    if (host == null) {
      return "";
    }
    return port < 0 ? host : host + ":" + port;
  }

  /** Reads the platform's answer to a check. */
  static MeteringPlatform.Reply parse(JsonNode a) {
    String outcome = a.path("outcome").asString("");
    String windowText = a.path("window").asString("");
    String endsText = a.path("windowEndsAt").asString("");
    Instant ends = null;
    if (!endsText.isEmpty()) {
      try {
        ends = Instant.parse(endsText);
      } catch (DateTimeParseException e) {
        throw new PlatformException("the platform's answer to the usage check has a malformed windowEndsAt", e);
      }
    }
    Window window = null;
    if (!windowText.isEmpty()) {
      try {
        window = Window.valueOf(windowText);
      } catch (IllegalArgumentException e) {
        throw new PlatformException("the platform's answer to the usage check names the unknown window '" + LogSafe.clean(windowText, 40) + "'", e);
      }
    }
    MeteringPlatform.Reply reply;
    switch (outcome) {
      case "ALLOWED" -> {
        JsonNode remaining = a.get("remaining");
        boolean limited = remaining != null && !remaining.isNull();
        reply = new MeteringPlatform.Reply(false, limited, limited ? remaining.asLong() : 0, 0, 0, window, ends);
      }
      case "EXCEEDED" -> reply = new MeteringPlatform.Reply(true, false, 0, a.path("quota").asLong(0), a.path("used").asLong(0), window, ends);
      default ->
          throw new PlatformException(
              "the platform's answer to the usage check has the unknown outcome '" + LogSafe.clean(outcome, 40) + "'");
    }
    if ((reply.exceeded() || reply.limited()) && (window == null || ends == null)) {
      throw new PlatformException("the platform's answer to the usage check names no window");
    }
    return reply;
  }

  /** Syncs the declared meters as {@link DefinitionSync.Category#METERS}. */
  static CategoryResult syncCategory(PlatformClient client, List<MeterDefinition> defs, DefinitionSync.Mode mode) {
    if (defs.isEmpty()) {
      return new CategoryResult(DefinitionSync.Category.METERS, CategoryResult.Outcome.SKIPPED, 0, 0, 0, 0, List.of(), null);
    }
    List<String> codes = defs.stream().map(MeterDefinition::code).toList();
    if (mode == DefinitionSync.Mode.DRY_RUN) {
      return new CategoryResult(DefinitionSync.Category.METERS, CategoryResult.Outcome.WOULD_SYNC, codes.size(), 0, 0, 0, codes, null);
    }
    List<Map<String, Object>> items = new ArrayList<>(defs.size());
    for (MeterDefinition d : defs) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("code", d.code());
      m.put("name", d.name());
      m.put("description", d.description());
      m.put("unit", d.unit());
      items.add(m);
    }
    try {
      JsonNode out = client.http().call("POST", client.appPath() + "/meters/sync", Map.of(), Map.of("meters", items));
      List<String> synced = new ArrayList<>();
      JsonNode sc = out.get("syncedCodes");
      if (sc != null && sc.isArray()) {
        for (JsonNode n : sc) {
          if (n.isString()) {
            synced.add(n.asString());
          }
        }
      }
      return new CategoryResult(
          DefinitionSync.Category.METERS,
          CategoryResult.Outcome.SYNCED,
          codes.size(),
          out.path("created").asInt(0),
          out.path("updated").asInt(0),
          out.path("deleted").asInt(0),
          synced.isEmpty() ? codes : synced,
          null);
    } catch (RuntimeException e) {
      String msg = e.getMessage();
      return new CategoryResult(
          DefinitionSync.Category.METERS,
          CategoryResult.Outcome.FAILED,
          codes.size(),
          0,
          0,
          0,
          List.of(),
          msg == null ? e.getClass().getSimpleName() : msg);
    }
  }
}
