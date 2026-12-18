package io.logres.seroni.ui;

import gg.jte.Content;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.ServiceError;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.longrun.RunView;
import io.logres.seroni.ui.kit.Kit;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.sql.SQLException;
import java.util.Objects;
import java.util.Optional;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The long-run progress component on server-rendered pages (contract long-running-operations
 * section 18): it maps a run's view to the kit's {@code long-run} component ({@link Kit#longRun})
 * and serves the routes the component calls, all requiring a {@link Context}:
 *
 * <ul>
 *   <li>{@code GET {prefix}/long-runs/{id}/live}: a Datastar stream ({@link PushLive}); it renders
 *       the component on connect and on each fallback poll (a service does not host push streams,
 *       push contract section 18), and ends after it rendered a final state. A run that is final when the stream is asked for
 *       is answered {@code 204}, which ends the browser's retries.
 *   <li>{@code GET {prefix}/long-runs/{id}/refresh}: one render of the component as a Datastar
 *       patch, and the response ends. It holds no connection; it is what a push listener's event
 *       fetches in gateway mode.
 *   <li>{@code POST {prefix}/long-runs/{id}/cancel}: {@link LongRuns#cancel}, then the component
 *       patched with the view it answers; a refusal is a flash message.
 * </ul>
 *
 * <p>The component stays live in one of two ways (long-run.md, "Two ways to stay live"). With
 * {@link Builder#push} and views that have a push gateway ({@link Views.Builder#pushGateway}) it
 * is gateway mode for a run whose view names a topic: the component holds a push listener, the
 * browser listens at the gateway, and each push fetches one render from the refresh route.
 * Otherwise it is stream mode: the stream renders the run again on the fallback poll. A service
 * does not host push streams (push contract section 18) in either. The reader's ticket is minted
 * under the declared push rules, so declare the runs' topics with the push module ({@link
 * LongRuns#ownTopicPattern}, {@link LongRuns#anyTopicPattern}): a reader no rule allows gets the
 * element's 15 second fallback.
 *
 * <p>All read the run through {@link LongRuns#view} and {@link LongRuns#cancel}, so the read rule
 * ({@code 404}) and the cancel rule ({@code 403}) are the module's own. {@code framework-longrun} is
 * an optional dependency of {@code seroni-ui}: an application that uses this class declares it
 * itself.
 *
 * <pre>{@code
 * LongRunViews runViews = LongRunViews.builder(views, app.get(LongRuns.class))
 *     .title(kind -> kind.equals("orders-export") ? "Orders export" : "Background work")
 *     .build();
 * runViews.routes(routes);
 * // in a page handler, for the run the request has just started
 * switch (runViews.show(request.context(), id)) { ... }
 * }</pre>
 */
public final class LongRunViews {

  /** What a refusal shows for a failure that is not the caller's (its message may name internals). */
  private static final String GENERIC_FAILURE = "The request could not be completed. Try again, or reload the page.";

  /** The default prefix of the two routes. */
  public static final String DEFAULT_PREFIX = "/ui";

  private final Views views;
  private final LongRuns runs;
  private final String prefix;
  private final @Nullable Function<String, String> title;
  private final PushLive.Options live;
  private final @Nullable PushListeners push;

  private LongRunViews(Builder b) {
    this.views = b.views;
    this.runs = b.runs;
    this.prefix = b.prefix;
    this.title = b.title;
    this.live = b.live;
    this.push = b.push;
  }

  /**
   * Starts a builder.
   *
   * @param views the views the routes answer with
   * @param runs the long-run module
   * @return the builder
   */
  public static Builder builder(Views views, LongRuns runs) {
    return new Builder(views, runs);
  }

  /** Builds {@link LongRunViews}. */
  public static final class Builder {
    private final Views views;
    private final LongRuns runs;
    private String prefix = DEFAULT_PREFIX;
    private @Nullable Function<String, String> title;
    private PushLive.Options live = PushLive.Options.defaults();
    private @Nullable PushListeners push;

    private Builder(Views views, LongRuns runs) {
      this.views = Objects.requireNonNull(views);
      this.runs = Objects.requireNonNull(runs);
    }

    /**
     * The path the two routes hang off (default {@code /ui}).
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
     * Names a run's kind for the reader. It is called while the component renders, so it may use
     * the rendering's messages ({@link Kit#t}); an empty answer is the kit's {@code
     * kit.long_run.title}.
     *
     * @param value kind name to title
     * @return this builder
     */
    public Builder title(Function<String, String> value) {
      this.title = Objects.requireNonNull(value);
      return this;
    }

    /**
     * The stream's options (the fallback poll); the default is {@link
     * PushLive.Options#defaults()}. {@code withoutInitialRender} is ignored: the stream always
     * renders on connect.
     *
     * @param value the options
     * @return this builder
     */
    public Builder live(PushLive.Options value) {
      this.live = new PushLive.Options(value.debounce(), value.fallbackPoll(), true);
      return this;
    }

    /**
     * Puts the component in gateway mode when the listeners' views have a push gateway and the
     * run's view names a topic: the page then shows a change the moment its push arrives. Without
     * a gateway, and for a run without a topic, the component keeps its stream.
     *
     * @param listeners the push listeners built over the same views
     * @return this builder
     */
    public Builder push(PushListeners listeners) {
      this.push = Objects.requireNonNull(listeners);
      return this;
    }

    /**
     * Builds it.
     *
     * @return the component's views and routes
     */
    public LongRunViews build() {
      return new LongRunViews(this);
    }
  }

  /**
   * Binds the routes (the stream, the one render and the cancel), all requiring a context.
   *
   * @param routes the application's routes
   */
  public void routes(Routes routes) {
    Routes mine = routes.forModule(UiAssets.ID);
    mine.get(prefix + "/long-runs/{id}/live", this::live, RouteOptions.requiresContext());
    mine.get(refreshPath("{id}"), this::refresh, RouteOptions.requiresContext());
    mine.post(prefix + "/long-runs/{id}/cancel", this::cancel, RouteOptions.requiresContext());
  }

  /**
   * The path of a run's stream.
   *
   * @param id the run's id
   * @return {@code {prefix}/long-runs/{id}/live}
   */
  public String livePath(String id) {
    return prefix + "/long-runs/" + id + "/live";
  }

  /**
   * The path that answers one render of a run's component: what a push listener's event fetches.
   *
   * @param id the run's id
   * @return {@code {prefix}/long-runs/{id}/refresh}
   */
  public String refreshPath(String id) {
    return prefix + "/long-runs/" + id + "/refresh";
  }

  /**
   * The path a run's cancel button posts to.
   *
   * @param id the run's id
   * @return {@code {prefix}/long-runs/{id}/cancel}
   */
  public String cancelPath(String id) {
    return prefix + "/long-runs/" + id + "/cancel";
  }

  /**
   * Reads a run as the caller and answers its component: a 404 for a run the caller may not read,
   * as {@link LongRuns#view}.
   *
   * @param context the caller
   * @param id the run's id
   * @return the component, or the read's failure
   * @throws SQLException on a database error
   */
  public Outcome<Content> show(Context context, String id) throws SQLException {
    return switch (runs.view(context, id)) {
      case Outcome.Ok<RunView> ok -> Outcome.ok(component(ok.value()));
      case Outcome.Failed<RunView> f -> Outcome.failed(f.error());
    };
  }

  /**
   * The component of a view in hand (the view a start, a read or a cancel answered to the caller).
   * The props are made when the content is written, so the title is in the rendering's language.
   *
   * @param view the run's view
   * @return the component
   */
  public Content component(RunView view) {
    return out -> Kit.longRun(props(view)).writeTo(out);
  }

  /**
   * The kit's props for a view: its fields, mapped (contract section 18). The cancel path is given
   * only when the view's {@code canCancel} is true; the result link is the view's result route. In
   * gateway mode ({@link Builder#push}) the props name the gateway, the run's topic, the ticket
   * route and the refresh route in place of the stream.
   *
   * @param view the run's view
   * @return the props
   */
  public Props.LongRun props(RunView view) {
    String runTitle = title == null ? null : title.apply(view.kind());
    RunView.RunObject object = view.resultObject();
    RunView.RunError error = view.error();
    // gateway mode: the module has a gateway and the run names a topic; stream mode otherwise
    Optional<PushListeners.GatewayMode> gateway =
        view.topic() == null || view.topic().isEmpty() || push == null ? Optional.empty() : push.gatewayMode();
    return new Props.LongRun(
        elementId(view.id()),
        runTitle == null || runTitle.isEmpty() ? null : runTitle,
        view.state().name(),
        view.progress().done(),
        view.progress().total(),
        view.nextAttemptAt() != null,
        view.cancelRequested(),
        error == null ? null : error.message(),
        object == null ? null : object.href(),
        object == null ? null : object.fileName(),
        view.canCancel() ? cancelPath(view.id()) : null,
        gateway.isPresent() ? null : livePath(view.id()),
        gateway.map(PushListeners.GatewayMode::gateway).orElse(null),
        gateway.isPresent() ? view.topic() : null,
        gateway.map(PushListeners.GatewayMode::ticketUrl).orElse(null),
        gateway.isPresent() ? refreshPath(view.id()) : null,
        gateway.map(PushListeners.GatewayMode::allowLoopback).orElse(false),
        null);
  }

  /**
   * The element id of a run's component: what a patch replaces.
   *
   * @param id the run's id
   * @return {@code long-run-{id}}
   */
  public static String elementId(String id) {
    return "long-run-" + id;
  }

  // ---- the routes ----------------------------------------------------------------------------

  private Response live(Request request) throws SQLException {
    Context cx = request.context();
    String id = request.pathParam("id");
    RunView first;
    switch (runs.view(cx, id)) {
      case Outcome.Ok<RunView> ok -> first = ok.value();
      case Outcome.Failed<RunView> f -> {
        return HttpErrors.of(f.error());
      }
    }
    if (first.state().terminal()) {
      return Response.noContent();
    }
    return PushLive.streamUntil(
        request,
        views,
        patches ->
            switch (runs.view(cx, id)) {
              case Outcome.Ok<RunView> ok -> {
                patches.outer(component(ok.value()));
                yield !ok.value().state().terminal();
              }
              // the run is gone or no longer the caller's: the stream ends, the page keeps what it showed
              case Outcome.Failed<RunView> f -> false;
            },
        live);
  }

  /** One render of the component and the end of the response: no connection is held. */
  private Response refresh(Request request) throws SQLException {
    switch (runs.view(request.context(), request.pathParam("id"))) {
      case Outcome.Ok<RunView> ok -> {
        return views.stream(request, patches -> patches.outer(component(ok.value())));
      }
      case Outcome.Failed<RunView> f -> {
        return HttpErrors.of(f.error());
      }
    }
  }

  private Response cancel(Request request) throws SQLException {
    Context cx = request.context();
    switch (runs.cancel(cx, request.pathParam("id"))) {
      case Outcome.Ok<RunView> ok -> {
        return views.stream(request, patches -> patches.outer(component(ok.value())));
      }
      case Outcome.Failed<RunView> f -> {
        ServiceError error = f.error();
        if (!Views.isDatastar(request)) {
          return HttpErrors.of(error);
        }
        // Datastar applies only a 200's patches: the refusal is a flash message
        int status = error.httpStatus();
        String message = status >= 400 && status < 500 ? error.message() : GENERIC_FAILURE;
        return views.stream(request, patches -> patches.flash("error", failureTitle(status), message));
      }
    }
  }

  /** The flash headline of a refused cancel, as Go's {@code fwui.Failure.Title}. */
  private static String failureTitle(int status) {
    if (status == 401 || status == 403) {
      return "Not allowed.";
    }
    if (status == 404) {
      return "Not found.";
    }
    if (status == 409) {
      return "That could not be done.";
    }
    return status >= 400 && status < 500 ? "Check the details." : "Something went wrong.";
  }
}
