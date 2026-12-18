package io.logres.seroni.ui;

import gg.jte.Content;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.push.PushTicketRoutes;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.ui.kit.Kit;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * What lets a server-rendered page update the moment a push arrives (server-rendered-ui contract
 * section 21): the service's ticket route and the kit's {@link Kit#pushListener} with the views'
 * gateway and that route filled in. The service holds no stream. The element listens at the
 * platform's push gateway from the browser with a ticket from the ticket route; a push is only the
 * signal, and the fragment comes from an ordinary request that applies the normal access checks.
 *
 * <pre>{@code
 * Views views = Views.builder(assets).pushGateway(platform.client().pushBaseUrl()).build();
 * PushListeners live = PushListeners.builder(views, pushes).build();
 * live.routes(routes);
 * // in a page: the page asks for itself again when the board changes
 * live.listener("board-live", "/orders", "orders:board")
 * }</pre>
 *
 * <p>The ticket route is {@code POST {prefix}/push/ticket}. It requires a signed-in {@link
 * Context} ({@code 401} without one) and answers {@code 200 {"ticket": "..."}} with {@code
 * Cache-Control: no-store} for 1 to 100 concrete topics of this application. {@code 400
 * VALIDATION} refuses a malformed request, a topic that is not a push topic, a pattern or another
 * application's; {@code 403 TOPIC_FORBIDDEN}, which names no topic, refuses a request with one
 * topic that no declared rule allows the {@code Context}: the route applies the rules the
 * application declared with {@link Pushes} itself, by the checked mint ({@link
 * Pushes#checkedTicket}), because the plain mint ({@link Pushes#ticket}) applies none and the
 * gateway applies none to a subscriber that presents only a ticket. The route is {@link
 * PushTicketRoutes#handle}, the same one the API route ({@link PushTicketRoutes#mount}) answers
 * with, so the check exists once. The sessions' guard (cross-origin and content-type refusals) applies as to any
 * cookie-authenticated post.
 *
 * <p>{@code framework-data}, which holds {@link Pushes}, is an optional dependency of {@code
 * seroni-ui}: an application that uses this class declares it itself.
 */
public final class PushListeners {

  /** The default prefix of the ticket route. */
  public static final String DEFAULT_PREFIX = "/ui";

  private final Views views;
  private final Pushes pushes;
  private final String prefix;

  private PushListeners(Builder b) {
    this.views = b.views;
    this.pushes = b.pushes;
    this.prefix = b.prefix;
  }

  /**
   * Starts a builder.
   *
   * @param views the views the listeners' gateway comes from ({@link Views.Builder#pushGateway})
   * @param pushes the push module, which mints the tickets and holds the declared topic rules
   * @return the builder
   */
  public static Builder builder(Views views, Pushes pushes) {
    return new Builder(views, pushes);
  }

  /** Builds {@link PushListeners}. */
  public static final class Builder {
    private final Views views;
    private final Pushes pushes;
    private String prefix = DEFAULT_PREFIX;

    private Builder(Views views, Pushes pushes) {
      this.views = Objects.requireNonNull(views);
      this.pushes = Objects.requireNonNull(pushes);
    }

    /**
     * The path the ticket route hangs off (default {@code /ui}): {@code POST {prefix}/push/ticket}.
     *
     * @param value literal segments ({@code /[A-Za-z0-9/_-]*}), without a trailing {@code /}
     * @return this builder
     * @throws IllegalArgumentException when it is not literal segments
     */
    public Builder prefix(String value) {
      Markup.path(value);
      if (value.length() > 1 && value.endsWith("/")) {
        throw new IllegalArgumentException("invalid prefix (no trailing /)");
      }
      this.prefix = value.equals("/") ? "" : value;
      return this;
    }

    /**
     * Builds it.
     *
     * @return the ticket route and the listener
     */
    public PushListeners build() {
      return new PushListeners(this);
    }
  }

  /**
   * Binds the ticket route, which requires a context. It is bound whether the views have a gateway
   * or not.
   *
   * @param routes the application's routes
   */
  public void routes(Routes routes) {
    routes
        .forModule(UiAssets.ID)
        .post(
            ticketPath(),
            request -> PushTicketRoutes.handle(pushes, request),
            RouteOptions.requiresContext().maxBodyBytes(PushTicketRoutes.MAX_BODY_BYTES));
  }

  /**
   * The path of the ticket route.
   *
   * @return {@code {prefix}/push/ticket}
   */
  public String ticketPath() {
    return prefix + "/push/ticket";
  }

  /**
   * Whether the views have a gateway. Without one {@link #listener} renders nothing and the
   * components that can use the gateway use their stream.
   *
   * @return true when {@link Views.Builder#pushGateway} was given a URL
   */
  public boolean enabled() {
    return views.pushGateway().isPresent();
  }

  /**
   * The gateway, the ticket route's path and the loopback choice, for a component that is live in
   * gateway mode.
   *
   * @return the two, or empty when the views have no gateway
   */
  Optional<GatewayMode> gatewayMode() {
    return views.pushGateway().map(gateway -> new GatewayMode(gateway, ticketPath(), views.pushGatewayLoopback()));
  }

  /**
   * What a component in gateway mode needs besides its topic and its refresh path: the gateway, the
   * ticket route, and whether the gateway is a loopback one (the component's {@code allowLoopback}).
   */
  record GatewayMode(String gateway, String ticketUrl, boolean allowLoopback) {}

  /**
   * The kit's props of a listener with an id that follows topics and, when one arrives, fetches
   * {@code refresh}.
   *
   * @param id the element id
   * @param refresh a local path; null or empty for a listener that only dispatches its event
   * @param topics the topics, 1 to 100
   * @return the props, or empty when the views have no gateway
   */
  public Optional<Props.PushListener> props(String id, @Nullable String refresh, String... topics) {
    return gatewayMode()
        .map(
            mode ->
                new Props.PushListener(
                    id,
                    mode.gateway(),
                    List.of(topics),
                    mode.ticketUrl(),
                    null,
                    refresh == null || refresh.isEmpty() ? null : refresh,
                    mode.allowLoopback()));
  }

  /**
   * The element for a page: it follows topics and fetches {@code refresh} when a push arrives (the
   * page's own path is the usual one: a page handler answers a Datastar request with the page
   * fragment). It renders nothing when the views have no gateway. The topics are the server's
   * choice for this reader; the ticket route still checks each against the declared rules.
   *
   * @param id the element id
   * @param refresh a local path; null or empty for a listener that only dispatches its event
   * @param topics the topics, 1 to 100
   * @return the component, empty without a gateway
   */
  public Content listener(String id, @Nullable String refresh, String... topics) {
    Optional<Props.PushListener> props = props(id, refresh, topics);
    return out -> {
      if (props.isPresent()) {
        Kit.pushListener(props.get()).writeTo(out);
      }
    };
  }
}
