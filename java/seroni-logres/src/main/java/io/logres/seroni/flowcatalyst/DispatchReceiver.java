package io.logres.seroni.flowcatalyst;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.ContextPlacement;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.http.Handler;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;

/**
 * {@code POST {prefix}/dispatch}: the platform delivering a dispatch job (flowcatalyst contract,
 * section 4).
 *
 * <ol>
 *   <li>Authenticate ({@link ReceiverGate}); refused: 401.
 *   <li>Validate the job headers and, for an envelope, its fields; malformed: 400. Nothing
 *       malformed reaches a handler.
 *   <li>Find the handler; none: 422 reject.
 *   <li>Resolve the application's service principal (contract section 4b); unavailable: 503, the
 *       platform retries, and no handler runs without it.
 *   <li>Run it on its own virtual thread, bounded by {@code dispatch-timeout}; a throw or a
 *       timeout (the thread is interrupted) is 503, the platform retries.
 *   <li>Map the result: ack 200, defer 200 with {@code ack:false}, reject 422 with
 *       {@code FlowCatalyst-Outcome: reject}.
 * </ol>
 *
 * <p>A delivery whose signature was checked, or that presented the configured bearer token, is a
 * verified caller: a trace its producer keeps is kept here too. The handler is a {@code CONSUMER}
 * span, {@code dispatch {pattern}} or {@code dispatch {endpoint} {pattern}}, inside the request's
 * span (tracing contract, sections 6.1 and 7).
 */
final class DispatchReceiver implements Handler {

  private static final Logger LOG = LoggerFactory.getLogger(DispatchReceiver.class);

  static final String JOB_ID_HEADER = "X-Dispatch-Job-Id";
  static final String EVENT_TYPE_HEADER = "X-Event-Type";
  static final String CLIENT_HEADER = "X-Logres-Client";
  static final String LEGACY_CLIENT_HEADER = "X-FlowCatalyst-Client";
  static final String OUTCOME_HEADER = "FlowCatalyst-Outcome";

  private static final Pattern JOB_ID = Pattern.compile("[A-Za-z0-9._:-]{1,128}");
  private static final Pattern EVENT_TYPE = Pattern.compile("[A-Za-z0-9._:-]{1,255}");
  private static final Pattern CLIENT = Pattern.compile("([A-Za-z0-9._-]{1,100}):([A-Za-z0-9._-]{1,100})");
  /** Printable ASCII without spaces: safe in a log line and a context. */
  static final Pattern CORRELATION = Pattern.compile("[\\x21-\\x7E]{1,200}");

  /** The 503 message when the service principal cannot be resolved (contract section 4b). */
  static final String NO_PRINCIPAL = "the application's service principal is not available";

  private final Receivers receivers;
  private final ReceiverGate gate;
  private final ApplicationCode application;
  private final Supplier<PrincipalId> servicePrincipal;
  private final Duration timeout;
  private final String route;
  private final boolean namedEndpoint;

  DispatchReceiver(
      Receivers receivers,
      ReceiverGate gate,
      ApplicationCode application,
      Supplier<PrincipalId> servicePrincipal,
      Duration timeout,
      String route) {
    this(receivers, gate, application, servicePrincipal, timeout, route, false);
  }

  DispatchReceiver(
      Receivers receivers,
      ReceiverGate gate,
      ApplicationCode application,
      Supplier<PrincipalId> servicePrincipal,
      Duration timeout,
      String route,
      boolean namedEndpoint) {
    this.receivers = receivers;
    this.gate = gate;
    this.application = application;
    this.servicePrincipal = servicePrincipal;
    this.timeout = timeout;
    this.route = route;
    this.namedEndpoint = namedEndpoint;
  }

  @Override
  public Response handle(Request request) {
    if (!receivers.isReady()) {
      return unavailable("the receivers are not ready");
    }
    String endpoint = namedEndpoint ? request.pathParam("endpoint") : "";
    if (!receivers.hasDispatchHandlers(endpoint)) {
      // An application that registered no dispatch handler on this endpoint does not take dispatch
      // jobs here: answer as for an unknown route, before any signature work.
      return HttpErrors.notFound("no route for this path");
    }
    String activeRoute = namedEndpoint ? route + "/" + endpoint : route;
    Optional<Response> refused = gate.refuse(request, activeRoute);
    if (refused.isPresent()) {
      return refused.get();
    }
    if (gate.proves(request)) {
      request.trustCaller(); // the platform sent it: a trace the producer keeps is kept here too
    }
    String jobId = single(request, JOB_ID_HEADER, JOB_ID);
    String type = single(request, EVENT_TYPE_HEADER, EVENT_TYPE);
    if (jobId == null || type == null) {
      return HttpErrors.validation(
          "the " + JOB_ID_HEADER + " and " + EVENT_TYPE_HEADER + " headers are required and must be well formed");
    }
    DispatchDelivery.Client client = null;
    List<String> clientValues = request.headers(CLIENT_HEADER);
    if (clientValues.isEmpty()) {
      clientValues = request.headers(LEGACY_CLIENT_HEADER);
    }
    if (!clientValues.isEmpty()) {
      Matcher m = clientValues.size() == 1 ? CLIENT.matcher(clientValues.getFirst()) : null;
      if (m == null || !m.matches()) {
        return HttpErrors.validation("the " + CLIENT_HEADER + " header must be {id}:{code}");
      }
      client = new DispatchDelivery.Client(m.group(1), new ClientId(m.group(2)));
    }

    // The same cached bytes the gate verified (or, unsigned, read now): never re-read.
    byte[] body = request.bodyBytes();
    DispatchDelivery delivery;
    try {
      delivery = parse(jobId, type, client, body);
    } catch (MalformedEnvelope e) {
      return HttpErrors.validation("the dispatch envelope is malformed: " + e.getMessage());
    } catch (ClientMismatch e) {
      // The signature covers the envelope's clientCode but not the client header: when they
      // disagree the header is not what the platform sent, so the job is refused for good.
      LOG.warn(
          "flowcatalyst: refused dispatch job {} ({}): the {} header names client {}, the signed envelope another (correlation {})",
          jobId,
          type,
          CLIENT_HEADER,
          client == null ? "" : client.code().value(),
          request.correlationId());
      return HttpErrors.error(
          400, "CLIENT_MISMATCH", "the " + CLIENT_HEADER + " header and the envelope's clientCode name different clients");
    }

    Optional<Receivers.DispatchMatch> handler = receivers.dispatchMatch(endpoint, type);
    if (handler.isEmpty()) {
      LOG.warn("flowcatalyst: no dispatch handler for {} on {} (job {}); rejected", type, activeRoute, jobId);
      return reject(new DispatchResult.Reject("no handler for " + type));
    }
    // Never run a handler without the application's service principal (owner ruling 2026-10-12).
    PrincipalId principal;
    try {
      principal = servicePrincipal.get();
    } catch (RuntimeException e) {
      LOG.error(
          "flowcatalyst: dispatch job {} ({}) was not run: {} ({}); answered 503, the platform retries",
          jobId,
          type,
          NO_PRINCIPAL,
          e.getMessage());
      return unavailable(NO_PRINCIPAL);
    }
    Context ctx =
        new Context(
            client == null ? Receivers.PLATFORM_CLIENT : client.code(),
            principal,
            PrincipalKind.SERVICE,
            application,
            delivery.correlationId(),
            jobId, // the delivered job caused this work
            jobId,
            Set.of());
    // the client lifecycle's gate (tenant-lifecycle contract section 8): a held client's delivery is
    // deferred and a closed client's acknowledged, before the handler
    Receivers.DeliveryGate gate = receivers.clientGate();
    if (gate != null && !ctx.client().equals(Receivers.PLATFORM_CLIENT) && !gate.exempt(endpoint, type)) {
      DispatchResult admitted;
      try {
        admitted = gate.admit(ctx);
      } catch (Exception e) {
        if (e instanceof InterruptedException) {
          Thread.currentThread().interrupt();
        }
        ErrorLog.add(LOG.atError(), e)
            .log(
                "flowcatalyst: dispatch job {} ({}) was not run: the client's state could not be read; answered 503,"
                    + " the platform retries",
                jobId,
                type);
        return unavailable("the client's state could not be read");
      }
      if (admitted != null) {
        return respond(admitted);
      }
    }
    String pattern = handler.get().pattern();
    return run(
        handler.get().handler(),
        "dispatch " + (endpoint.isEmpty() ? pattern : endpoint + " " + pattern),
        ctx,
        delivery);
  }

  private Response run(DispatchHandler handler, String spanName, Context ctx, DispatchDelivery delivery) {
    String jobId = delivery.jobId();
    // the Context goes on the request's span and its log lines; the handler is a CONSUMER span
    // inside it, bound on the handler's own thread (tracing contract, section 6.1)
    ContextPlacement.place(ctx);
    Span span =
        Trace.current()
            .child(
                Kind.CONSUMER,
                spanName,
                Attr.string("fw.dispatch.job_id", jobId),
                Attr.string("fw.dispatch.event_type", delivery.eventType()));
    FutureTask<DispatchResult> task =
        new FutureTask<>(
            () -> {
              DispatchResult answered = null;
              Throwable failure = null;
              try {
                answered = span.call(() -> handler.handle(ctx, delivery));
                return answered;
              } catch (Exception | Error e) {
                failure = e;
                throw e;
              } finally {
                ended(span, answered, failure);
              }
            });
    Thread worker = Thread.ofVirtual().name("fc-dispatch-" + jobId).unstarted(task);
    worker.start();
    DispatchResult result;
    try {
      result = task.get(timeout.toNanos(), TimeUnit.NANOSECONDS);
    } catch (TimeoutException e) {
      worker.interrupt();
      span.failWith("the handler did not finish in time", null);
      span.end();
      LOG.error(
          "flowcatalyst: dispatch handler for {} did not finish within {} (job {}, correlation {});"
              + " interrupted it and answered 503, the platform retries",
          delivery.eventType(),
          timeout,
          jobId,
          ctx.correlationId());
      return unavailable("the handler did not finish in time");
    } catch (ExecutionException e) {
      Throwable cause = e.getCause();
      ErrorLog.add(LOG.atError(), cause == null ? e : cause)
          .log(
              "flowcatalyst: dispatch handler for {} failed (job {}, correlation {}); answered 503,"
                  + " the platform retries",
              delivery.eventType(),
              jobId,
              ctx.correlationId());
      return unavailable("the handler failed");
    } catch (InterruptedException e) {
      worker.interrupt();
      Thread.currentThread().interrupt();
      return unavailable("the receiver was interrupted");
    }
    if (result == null) {
      LOG.error(
          "flowcatalyst: dispatch handler for {} returned null (job {}, correlation {}); answered 503",
          delivery.eventType(),
          jobId,
          ctx.correlationId());
      return unavailable("the handler failed");
    }
    return respond(result);
  }

  /** The answer the platform reads for a result. */
  private static Response respond(DispatchResult result) {
    return switch (result) {
      case DispatchResult.Ack ack -> Response.json(200, Map.of("ack", true));
      case DispatchResult.Defer defer -> {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ack", false);
        body.put("delaySeconds", defer.delaySeconds());
        yield Response.json(200, body);
      }
      case DispatchResult.Reject r -> reject(r);
    };
  }

  /**
   * Records how a handler ended. A handler that threw, or returned nothing, is an error named by
   * the exception's class and never by its text; an ack, a deferral and a rejection are outcomes.
   */
  private static void ended(Span span, @Nullable DispatchResult result, @Nullable Throwable failure) {
    switch (result) {
      case DispatchResult.Ack ack -> span.set(Attr.string("fw.dispatch.result", "ack"));
      case DispatchResult.Defer defer -> span.set(Attr.string("fw.dispatch.result", "defer"));
      case DispatchResult.Reject reject -> span.set(Attr.string("fw.dispatch.result", "reject"));
      case null -> span.failWith("the handler failed", failure);
    }
    span.end();
  }

  private static Response reject(DispatchResult.Reject reject) {
    return HttpErrors.error(422, "REJECTED", reject.reason()).header(OUTCOME_HEADER, "reject");
  }

  static Response unavailable(String message) {
    return HttpErrors.error(503, "UNAVAILABLE", message);
  }

  /** The header's only value when it matches, else null (absent, repeated or malformed). */
  private static @Nullable String single(Request request, String name, Pattern pattern) {
    List<String> values = request.headers(name);
    if (values.size() != 1 || !pattern.matcher(values.getFirst()).matches()) {
      return null;
    }
    return values.getFirst();
  }

  /** The client header and the envelope's {@code clientCode} name different clients. */
  static final class ClientMismatch extends Exception {
    private static final long serialVersionUID = 1L;

    ClientMismatch() {
      super(null, null, false, false);
    }
  }

  static DispatchDelivery parse(
      String jobId, String type, DispatchDelivery.@Nullable Client client, byte[] body)
      throws MalformedEnvelope, ClientMismatch {
    // Recognise the envelope leniently, then require it to be unambiguous: a body shaped like an
    // envelope with duplicate keys is malformed, never a data-only payload.
    JsonNode shape = Envelopes.readTree(body, false);
    if (shape == null
        || !shape.isObject()
        || !jobId.equals(Envelopes.text(shape, "id"))
        || !type.equals(Envelopes.text(shape, "type"))) {
      return new DispatchDelivery(
          jobId,
          type,
          null,
          null,
          null,
          null,
          CorrelationId.generate(),
          client,
          List.of(),
          true,
          Envelopes.readTree(body, true),
          body);
    }
    JsonNode root = Envelopes.readTree(body, true);
    if (root == null) {
      throw new MalformedEnvelope("it has duplicate keys");
    }
    JsonNode attempt = root.get("attemptNumber");
    if (attempt == null || !attempt.isIntegralNumber() || !attempt.canConvertToInt() || attempt.asInt() < 1) {
      throw new MalformedEnvelope("attemptNumber must be a positive integer");
    }
    String source = optionalString(root, "source");
    String subject = optionalString(root, "subject");
    String messageGroup = optionalString(root, "messageGroup");
    String correlation = optionalString(root, "correlationId");
    optionalString(root, "clientId");
    String clientCode = optionalString(root, "clientCode");
    List<DispatchDelivery.ContextEntry> contextData = contextData(root);
    if (client != null && clientCode != null && !clientCode.isEmpty() && !clientCode.equals(client.code().value())) {
      throw new ClientMismatch();
    }
    CorrelationId correlationId =
        correlation != null && CORRELATION.matcher(correlation).matches()
            ? new CorrelationId(correlation)
            : CorrelationId.generate();
    JsonNode data = root.get("data");
    return new DispatchDelivery(
        jobId,
        type,
        attempt.asInt(),
        source,
        subject,
        messageGroup,
        correlationId,
        client,
        contextData,
        false,
        data,
        body);
  }

  /**
   * The envelope's optional {@code contextData} (flowcatalyst contract section 4a, "Context data"):
   * absent or null is none; otherwise an array of objects, each with a string {@code key} and a
   * string {@code value} (other members of an entry are ignored, so the platform may add some).
   * Anything else refuses the delivery, as a bad {@code source} or {@code subject} does.
   */
  private static List<DispatchDelivery.ContextEntry> contextData(JsonNode root) throws MalformedEnvelope {
    JsonNode node = root.get("contextData");
    if (node == null || node.isNull()) {
      return List.of();
    }
    String malformed = "contextData must be an array of objects with a string key and a string value";
    if (!node.isArray()) {
      throw new MalformedEnvelope(malformed);
    }
    List<DispatchDelivery.ContextEntry> out = new ArrayList<>(node.size());
    for (JsonNode item : node) {
      JsonNode key = item.isObject() ? item.get("key") : null;
      JsonNode value = item.isObject() ? item.get("value") : null;
      if (key == null || !key.isString() || value == null || !value.isString()) {
        throw new MalformedEnvelope(malformed);
      }
      out.add(new DispatchDelivery.ContextEntry(key.asString(), value.asString()));
    }
    return out;
  }

  private static @Nullable String optionalString(JsonNode root, String field) throws MalformedEnvelope {
    JsonNode node = root.get(field);
    if (node == null || node.isNull()) {
      return null;
    }
    if (!node.isString()) {
      throw new MalformedEnvelope(field + " must be a string");
    }
    return node.asString();
  }
}
