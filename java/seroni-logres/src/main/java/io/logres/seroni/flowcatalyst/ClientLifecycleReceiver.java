package io.logres.seroni.flowcatalyst;

import io.logres.seroni.clientlifecycle.Admission;
import io.logres.seroni.clientlifecycle.ClaimAnswer;
import io.logres.seroni.clientlifecycle.ClientEvent;
import io.logres.seroni.clientlifecycle.ClientRegistry;
import io.logres.seroni.clientlifecycle.LifecycleJob;
import io.logres.seroni.clientlifecycle.PlatformOffboarding;
import io.logres.seroni.clientlifecycle.PlatformSource;
import io.logres.seroni.clientlifecycle.PlatformState;
import io.logres.seroni.clientlifecycle.Proof;
import io.logres.seroni.config.Config;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.longrun.Disposition;
import io.logres.seroni.longrun.LongRuns;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * The platform's half of the client lifecycle (tenant-lifecycle contract sections 4 and 18a): it
 * connects the {@link ClientRegistry} to the platform's client states, handles the platform's
 * announcements and the module's own timers on the named dispatch endpoint {@code
 * client-lifecycle}, declares the subscription to the announcements and the module's 14 event
 * types, and places the client lifecycle's gate on every dispatch receiver (the module's own
 * endpoint and its long-run kinds excepted). The Go build's {@code
 * flowcatalyst.ServeClientLifecycle}.
 *
 * <p>Start-up refuses it for a registry that names its clients in code, with the platform disabled,
 * without {@code flowcatalyst.subscription-target-base-url}, and with the receivers disabled.
 */
public final class ClientLifecycleReceiver {

  /** The module's id. */
  public static final String ID = "client-lifecycle-receiver";

  /** The code of the subscription to the platform's announcements. */
  public static final String SUBSCRIPTION = "client-lifecycle";

  private ClientLifecycleReceiver() {}

  private static StartupException refused(String key, String message) {
    return new StartupException(List.of(Problem.of(FlowCatalyst.ID, key, message)));
  }

  /** Declares the 14 client-lifecycle event types and announcement subscription for linear assembly. */
  public static void declare(App app) {
    Declarer d = app.module(ID);
    for (String what : ClientEvent.NAMES) {
      d.contribute(
          ApplicationEventType.class,
          new ApplicationEventType(
              ID,
              ":lifecycle:client:" + what,
              "Client " + what.replace('-', ' '),
              "The client lifecycle of this application: "
                  + what
                  + ". The data names the client, its states, the offboarding and the runs by id; never a reason, a name or customer"
                  + " data."));
    }
    d.contribute(
        ApplicationSubscription.class,
        new ApplicationSubscription(
            ID,
            SUBSCRIPTION,
            "Client lifecycle",
            "The platform's announcements that this application's answer about a client changed, delivered to the named dispatch"
                + " endpoint 'client-lifecycle'.",
            ClientRegistry.ENDPOINT_NAME,
            List.of(ClientRegistry.ANNOUNCEMENT_TYPE)));
  }

  /** Connects {@code registry} to the platform and gates dispatch deliveries during linear boot. */
  public static void mount(
      Boot boot, PlatformClient client, Receivers receivers, ClientRegistry registry) {
    Config config = boot.config();
    if (registry.isStatic()) {
      throw refused(
          "ClientLifecycleReceiver",
          "the client lifecycle names its clients in code (staticClients); it cannot also take them from the platform");
    }
    if (!client.isEnabled()) {
      throw refused(
          FlowCatalyst.ENABLED.key(),
          "must be true for the client lifecycle to take its clients from the platform; without the platform, build it with"
              + " ClientLifecycle.builder(...).staticClients(...)");
    }
    List<Problem> problems = new ArrayList<>();
    if (config.find(FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL).isEmpty()) {
      problems.add(
          Problem.of(
              FlowCatalyst.ID,
              FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key(),
              "required by the client lifecycle: the platform delivers its announcements and the module's timers to this service's own"
                  + " receiver"));
    }
    if (!config.get(FlowCatalyst.RECEIVERS_ENABLED)) {
      problems.add(
          Problem.of(
              FlowCatalyst.ID,
              FlowCatalyst.RECEIVERS_ENABLED.key(),
              "must be true for the client lifecycle: its announcements and timers are delivered to the receivers"));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }
    String application = client.application().value();
    try {
      URI target = receivers.dispatchTarget(ClientRegistry.ENDPOINT_NAME);
      registry.connectPlatform(new Source(client), application, target);
    } catch (IllegalStateException | IllegalArgumentException e) {
      throw refused(FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key(), String.valueOf(e.getMessage()));
    }
    receivers.onDispatch(
        ClientRegistry.ENDPOINT_NAME,
        ClientRegistry.ANNOUNCEMENT_TYPE,
        (cx, delivery) -> {
          JsonNode data = delivery.data().orElse(null);
          String id = data == null ? "" : data.path("clientId").asString("");
          if (!id.startsWith("clt_")) {
            return DispatchResult.reject("the announcement names no client id");
          }
          return answer(registry.announced(cx, id));
        });
    receivers.onDispatch(
        ClientRegistry.ENDPOINT_NAME,
        ClientRegistry.jobCodePattern(application),
        (cx, delivery) -> {
          if (cx.client().equals(ClientId.PLATFORM)) {
            return DispatchResult.reject("a job of the client lifecycle names no client");
          }
          Optional<JsonNode> data = delivery.data();
          JsonNode json =
              data.isPresent()
                  ? data.get()
                  : io.logres.seroni.http.Json.mapper().readTree(new String(delivery.rawBody(), StandardCharsets.UTF_8));
          LifecycleJob job =
              new LifecycleJob(json.path("kind").asString(""), text(json.path("offboardingId")), text(json.path("proofId")));
          return answer(registry.deliver(cx, job));
        });
    Set<String> exempt = new HashSet<>();
    for (String kind : ClientRegistry.runKinds()) {
      exempt.add(application + ":long-run:" + kind);
    }
    receivers.gateClients(
        new Receivers.DeliveryGate() {
          @Override
          public boolean exempt(String endpoint, String eventType) {
            return endpoint.equals(ClientRegistry.ENDPOINT_NAME) || (endpoint.equals(LongRuns.ENDPOINT_NAME) && exempt.contains(eventType));
          }

          @Override
          public @Nullable DispatchResult admit(Context cx) throws Exception {
            return switch (registry.admit(cx)) {
              case Admission.Admit a -> null;
              case Admission.Hold h -> DispatchResult.defer(h.delay());
              case Admission.Drop d -> DispatchResult.ack();
              case Admission.Refuse r -> DispatchResult.reject(r.reason());
            };
          }
        });
  }

  private static @Nullable String text(JsonNode n) {
    String s = n.asString("");
    return s.isEmpty() ? null : s;
  }

  private static DispatchResult answer(Disposition d) {
    return d instanceof Disposition.Retry retry ? DispatchResult.defer(retry.in()) : DispatchResult.ack();
  }

  // ---- the platform's client states (contract section 18a) -------------------------------------

  /** The platform's answers, read through the application's service account. */
  static final class Source implements PlatformSource {

    private final PlatformClient client;

    Source(PlatformClient client) {
      this.client = client;
    }

    @Override
    public List<PlatformState> list() {
      JsonNode answer = client.http().call("GET", client.appPath() + "/client-states", Map.of(), null);
      List<PlatformState> out = new ArrayList<>();
      for (JsonNode item : answer.path("items")) {
        out.add(state(item));
      }
      return out;
    }

    @Override
    public Optional<PlatformState> one(String platformId) {
      try {
        return Optional.of(state(client.http().call("GET", client.appPath() + "/client-states/" + PlatformHttp.enc(platformId), Map.of(), null)));
      } catch (PlatformException e) {
        if (e.status() == 404 && "CLIENT_STATE_NOT_FOUND".equals(e.code())) {
          return Optional.empty();
        }
        throw e;
      }
    }

    @Override
    public ClaimAnswer claim(String offboardingId) {
      JsonNode answer =
          client.http().call("POST", client.appPath() + "/client-offboardings/" + PlatformHttp.enc(offboardingId) + "/claim", Map.of(), Map.of());
      String result = answer.path("result").asString("");
      return switch (result) {
        case "ACCEPTED" -> ClaimAnswer.ACCEPTED;
        case "CANCELLED" -> ClaimAnswer.CANCELLED;
        case "UNKNOWN" -> ClaimAnswer.UNKNOWN;
        default ->
            throw new PlatformException("the platform answered a claim with '" + LogSafe.clean(result, 40) + "', which this version does not know");
      };
    }

    @Override
    public Instant report(String offboardingId, Proof proof) {
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("purgeStartedAt", proof.purgeStartedAt().toString());
      body.put("purgedAt", proof.purgedAt().toString());
      body.put("noCopyAfter", proof.noCopyAfter().toString());
      Instant key = proof.keyDestroyedAt();
      if (key != null) {
        body.put("keyDestroyedAt", key.toString());
      }
      JsonNode answer =
          client.http().call("POST", client.appPath() + "/client-offboardings/" + PlatformHttp.enc(offboardingId) + "/report", Map.of(), body);
      Instant at = instant(answer.path("reportedAt"));
      if (at == null) {
        throw new PlatformException("the platform answered a report without reportedAt");
      }
      return at;
    }

    private static @Nullable Instant instant(JsonNode n) {
      String s = n.asString("");
      if (s.isEmpty()) {
        return null;
      }
      try {
        return Instant.parse(s);
      } catch (DateTimeParseException e) {
        throw new PlatformException("the platform answered an instant that is not one");
      }
    }

    /** One client state of the platform's answer (spec section 3.1). */
    static PlatformState state(JsonNode w) {
      String identifier = w.path("identifier").asString("");
      ClientId code;
      try {
        code = new ClientId(identifier);
      } catch (IllegalArgumentException e) {
        throw new PlatformException("the platform answered a client whose identifier is not a client code");
      }
      String id = w.path("clientId").asString("");
      if (id.isEmpty()) {
        throw new PlatformException("the platform answered a client without its id");
      }
      String status = w.path("status").asString("");
      switch (status) {
        case PlatformState.ACTIVE, PlatformState.SUSPENDED, PlatformState.INACTIVE -> {}
        default ->
            throw new PlatformException("the platform answered a client status '" + LogSafe.clean(status, 40) + "' this version does not know");
      }
      Instant entitled = instant(w.path("entitledAt"));
      PlatformOffboarding offboarding = null;
      JsonNode o = w.path("offboarding");
      if (o.isObject()) {
        String oid = o.path("id").asString("");
        Instant announced = instant(o.path("announcedAt"));
        Instant date = instant(o.path("offboardDate"));
        if (oid.isEmpty() || announced == null || date == null) {
          throw new PlatformException("the platform answered an offboarding without its id, announcement or date");
        }
        offboarding = new PlatformOffboarding(oid, announced, date, instant(o.path("claimedAt")));
      }
      return new PlatformState(
          id, code, status, w.path("enabled").asBoolean(false), entitled == null ? Instant.EPOCH : entitled, offboarding, w.path("revision").asLong(0));
    }
  }
}
