package io.logres.seroni.flowcatalyst;

import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Receives the platform's mail outcome events (mail contract section 9) on a named dispatch endpoint
 * of the application's own, never chained inside another handler:
 *
 * <pre>{@code
 * // Declare phase:
 * MailOutcomes.declare(fc.declarer(), MailOutcomes.ENDPOINT);
 *
 * // Build phase:
 * fcService.serveMailOutcomes(MailOutcomes.ENDPOINT, (cx, delivery, outcome) -> switch (outcome) {
 *   case MailOutcome.Bounced b when b.permanent() -> markUndeliverable(cx, delivery, b);
 *   default -> DispatchResult.ack();
 * });
 * }</pre>
 *
 * <p>The handler is registered on {@code POST {flowcatalyst.receivers.path}/dispatch/{endpoint}}
 * for {@link MailOutcome#PATTERN} and declares the subscription that delivers the outcomes: code
 * {@code mail-outcomes} for the endpoint of that name and {@code mail-outcomes-{endpoint}} otherwise (a
 * dot becomes a dash), to the event types of {@link MailOutcome#EVENT_TYPES}, targeted at the
 * endpoint's path. The platform delivers an application the outcomes of its own mails only, each for
 * the mail's client, so the handler runs in that client's context. A delivery is handled at least
 * once: do the work inside {@code delivery.once(...)}, as every receiver does.
 *
 * <p>The data is decoded into the outcome's type before the handler runs; data that does not decode
 * is rejected. An outcome event type this version does not know is acknowledged and logged at WARN,
 * without its data, so a new platform event does not fill the dead-letter queue.
 *
 * <p>With {@code flowcatalyst.enabled} true it needs {@code flowcatalyst.subscription-target-base-url};
 * with the module disabled it registers the handler and declares nothing. It needs no {@code
 * framework-mail}: an application can receive outcomes in a service other than the one that sends.
 */
public final class MailOutcomes {

  /** The named dispatch endpoint an application usually receives its mail outcomes on. */
  public static final String ENDPOINT = "mail-outcomes";

  private static final Logger LOG = LoggerFactory.getLogger(MailOutcomes.class);

  private static final JsonMapper JSON = JsonMapper.builder().build();

  /** Handles one mail outcome; answers like a dispatch handler. */
  @FunctionalInterface
  public interface Handler {

    /**
     * Handles one outcome.
     *
     * @param context the delivery's context (the mail's client)
     * @param delivery the delivery, for {@code once} and its metadata
     * @param outcome the decoded outcome
     * @return ack, defer or reject
     * @throws Exception a failure that may pass: answered 503, and the platform delivers again
     */
    DispatchResult handle(Context context, DispatchDelivery delivery, MailOutcome outcome) throws Exception;
  }

  /** The endpoint a module receives on; contributed so the catalog declares its subscription. */
  record Endpoint(String name) {}

  private final Handler handler;

  private MailOutcomes(Handler handler) {
    this.handler = handler;
  }

  /** Declares a mail-outcomes subscription endpoint during linear declaration. */
  public static void declare(Declarer declarer, String endpoint) {
    declarer.contribute(Endpoint.class, new Endpoint(endpoint));
  }

  /** Registers a mail-outcomes dispatch handler on {@code receivers} during linear boot. */
  public static void mount(Receivers receivers, String endpoint, Handler handler) {
    MailOutcomes mo = new MailOutcomes(handler);
    receivers.onDispatch(endpoint, MailOutcome.PATTERN, mo::deliver);
  }

  /**
   * The code of the subscription that delivers the outcomes to {@code endpoint}.
   *
   * @param endpoint the endpoint's name
   * @return {@code mail-outcomes}, or {@code mail-outcomes-{endpoint}} with a dot as a dash
   */
  public static String subscriptionCode(String endpoint) {
    return endpoint.equals(ENDPOINT) ? ENDPOINT : ENDPOINT + "-" + endpoint.replace('.', '-');
  }

  private DispatchResult deliver(Context context, DispatchDelivery delivery) throws Exception {
    Optional<JsonNode> given = delivery.data();
    JsonNode data;
    if (given.isPresent()) {
      data = given.get();
    } else {
      byte[] raw = delivery.rawBody();
      data = raw.length == 0 ? JSON.createObjectNode() : JSON.readTree(new String(raw, StandardCharsets.UTF_8));
    }
    Optional<MailOutcome> outcome;
    try {
      outcome = MailOutcome.decode(delivery.eventType(), data);
    } catch (IllegalArgumentException e) {
      return DispatchResult.reject("the data of " + delivery.eventType() + " does not decode into its mail outcome");
    }
    if (outcome.isEmpty()) {
      LOG.atWarn()
          .addKeyValue("event_type", delivery.eventType())
          .addKeyValue("job_id", delivery.jobId())
          .log("flowcatalyst: a mail outcome of a type this version does not know was acknowledged");
      return DispatchResult.ack();
    }
    return handler.handle(context, delivery, outcome.get());
  }

  /** The subscriptions of the contributed endpoints, targeted at {@code {receiversPath}/dispatch/{endpoint}}. */
  static List<Definitions.Contribution> subscriptions(Boot boot, String receiversPath) {
    List<Definitions.Contribution> out = new ArrayList<>();
    for (Endpoint e : boot.contributions(Endpoint.class)) {
      out.add(
          new Definitions.Contribution(
              "mail-outcomes:" + e.name(),
              Definition.Subscription.of(
                      subscriptionCode(e.name()),
                      "Mail outcomes (" + e.name() + ")",
                      receiversPath + "/dispatch/" + e.name(),
                      MailOutcome.EVENT_TYPES.toArray(String[]::new))
                  .withDescription(
                      "The platform's mail outcome events for this application's mails, delivered to its named dispatch endpoint '"
                          + e.name()
                          + "'.")));
    }
    return out;
  }
}
