package io.logres.seroni.push;

import io.logres.seroni.context.Context;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.validate.Validator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The ready-made push ticket route (push contract 6.4a): {@code POST {prefix}/push/ticket} for a
 * browser front end that holds a session, so an application does not write its own endpoint and
 * remember the access check. The route calls {@link Pushes#checkedTicket} and nothing else.
 *
 * <pre>{@code
 * PushTicketRoutes.mount(routes, pushes); // POST /api/push/ticket
 * }</pre>
 *
 * <p>Body {@code {"topics": ["..."]}}, at most 64 KiB; an unknown member is refused. Answers:
 * {@code 200 {"ticket": "..."}} with {@code Cache-Control: no-store}; {@code 400 VALIDATION} for a
 * body that is not that JSON, no topic or more than 100, or a topic that is not a well-formed
 * concrete topic of this application; {@code 401} without a {@code Context}; {@code 403
 * TOPIC_FORBIDDEN}, which names no topic, when one topic is not allowed by any declared rule.
 * Under a cookie session the framework's cross-origin guard applies as to any post. A refusal is
 * logged with the caller and the count of topics, never a topic or a ticket.
 */
public final class PushTicketRoutes {

  /** The default API prefix. */
  public static final String DEFAULT_API_PREFIX = "/api";

  /** The most a ticket request may weigh: 100 topics of 255 characters, with their JSON. */
  public static final long MAX_BODY_BYTES = 64L << 10;

  private static final Logger LOG = LoggerFactory.getLogger(PushTicketRoutes.class);

  /** The route's body; an unknown member is refused by the decoder. */
  record TicketRequest(@Nullable List<@Nullable String> topics) {
    static final Validator<TicketRequest> V = Validator.of(TicketRequest.class);
  }

  private PushTicketRoutes() {}

  /**
   * Mounts {@code POST /api/push/ticket}.
   *
   * @param routes the application's routes
   * @param pushes the push module
   */
  public static void mount(Routes routes, Pushes pushes) {
    mount(routes, pushes, DEFAULT_API_PREFIX);
  }

  /**
   * Mounts {@code POST {apiPrefix}/push/ticket}, requiring a context.
   *
   * @param routes the application's routes
   * @param pushes the push module
   * @param apiPrefix the service's API prefix, literal segments or empty, without a trailing slash
   */
  public static void mount(Routes routes, Pushes pushes, String apiPrefix) {
    Objects.requireNonNull(pushes);
    routes
        .forModule(Pushes.ID)
        .post(path(apiPrefix), request -> handle(pushes, request), RouteOptions.requiresContext().maxBodyBytes(MAX_BODY_BYTES));
  }

  /**
   * The path of the route under a prefix.
   *
   * @param prefix the prefix
   * @return {@code {prefix}/push/ticket}
   */
  public static String path(String prefix) {
    if (!prefix.matches("(/[A-Za-z0-9_-]+)*")) {
      throw new IllegalArgumentException("invalid prefix (want literal path segments, no trailing /)");
    }
    return prefix + "/push/ticket";
  }

  /**
   * Answers one ticket request as the route does: what the server-rendered UI's ticket route (under
   * the UI prefix) calls too, so the check exists once. The request must carry a context.
   *
   * @param pushes the push module
   * @param request the request
   * @return the answer
   */
  public static Response handle(Pushes pushes, Request request) {
    Context cx = request.context();
    TicketRequest body = request.json(TicketRequest.V);
    List<@Nullable String> asked = body.topics() == null ? List.of() : body.topics();
    return switch (pushes.checkedTicket(cx, asked)) {
      case Pushes.CheckedTicket.Issued issued ->
          Response.json(200, Map.of("ticket", issued.ticket())).header("Cache-Control", "no-store");
      case Pushes.CheckedTicket.InvalidTopics invalid -> {
        LOG.info("push ticket refused: invalid topics, client={} topics={}", cx.client().value(), asked.size());
        yield HttpErrors.validation(
            asked.isEmpty() || asked.size() > Pushes.MAX_TICKET_TOPICS
                ? "A ticket is for 1 to " + Pushes.MAX_TICKET_TOPICS + " topics."
                : "A topic is not a push topic of this application.");
      }
      case Pushes.CheckedTicket.Forbidden forbidden -> {
        LOG.info("push ticket refused: topic forbidden, client={} topics={}", cx.client().value(), asked.size());
        yield HttpErrors.forbidden("TOPIC_FORBIDDEN", "You may not follow one of these topics.");
      }
    };
  }
}
