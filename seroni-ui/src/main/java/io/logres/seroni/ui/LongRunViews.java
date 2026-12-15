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
import io.logres.seroni.push.Pushes;
import io.logres.seroni.ui.kit.Kit;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.sql.SQLException;
import java.util.List;
import java.util.Objects;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The long-run progress component on server-rendered pages (contract long-running-operations
 * section 18): it maps a run's view to the kit's {@code long-run} component ({@link Kit#longRun})
 * and serves the two routes the component calls, both requiring a {@link Context}:
 *
 * <ul>
 *   <li>{@code GET {prefix}/long-runs/{id}/live}: a Datastar stream ({@link PushLive}) watching the
 *       topic the view names; it renders the component on connect and after each burst of pushes,
 *       and ends after it rendered a final state. A run that is final when the stream is asked for
 *       is answered {@code 204}, which ends the browser's retries.
 *   <li>{@code POST {prefix}/long-runs/{id}/cancel}: {@link LongRuns#cancel}, then the component
 *       patched with the view it answers; a refusal is a flash message.
 * </ul>
 *
 * <p>Both read the run through {@link LongRuns#view} and {@link LongRuns#cancel}, so the read rule
 * ({@code 404}) and the cancel rule ({@code 403}) are the module's own. {@code framework-longrun} is
 * an optional dependency of {@code seroni-ui}: an application that uses this class declares it
 * (and {@code framework-push} for pushes) itself.
 *
 * <pre>{@code
 * LongRunViews runViews = LongRunViews.builder(views, app.get(LongRuns.class))
 *     .pushes(app.get(Pushes.class))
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
  private final @Nullable Pushes pushes;
  private final String prefix;
  private final @Nullable Function<String, String> title;
  private final PushLive.Options live;

  private LongRunViews(Builder b) {
    this.views = b.views;
    this.runs = b.runs;
    this.pushes = b.pushes;
    this.prefix = b.prefix;
    this.title = b.title;
    this.live = b.live;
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
    private @Nullable Pushes pushes;
    private String prefix = DEFAULT_PREFIX;
    private @Nullable Function<String, String> title;
    private PushLive.Options live = PushLive.Options.defaults();

    private Builder(Views views, LongRuns runs) {
      this.views = Objects.requireNonNull(views);
      this.runs = Objects.requireNonNull(runs);
    }

    /**
     * The push module the stream watches; without it the stream renders on the fallback interval.
     *
     * @param value the push module, or null
     * @return this builder
     */
    public Builder pushes(@Nullable Pushes value) {
      this.pushes = value;
      return this;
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
     * The stream's options (debounce, fallback poll); the default is {@link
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
     * Builds it.
     *
     * @return the component's views and routes
     */
    public LongRunViews build() {
      return new LongRunViews(this);
    }
  }

  /**
   * Binds the two routes, both requiring a context.
   *
   * @param routes the application's routes
   */
  public void routes(Routes routes) {
    Routes mine = routes.forModule(UiAssets.ID);
    mine.get(prefix + "/long-runs/{id}/live", this::live, RouteOptions.requiresContext());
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
   * only when the view's {@code canCancel} is true; the result link is the view's result route.
   *
   * @param view the run's view
   * @return the props
   */
  public Props.LongRun props(RunView view) {
    String runTitle = title == null ? null : title.apply(view.kind());
    RunView.RunObject object = view.resultObject();
    RunView.RunError error = view.error();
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
        livePath(view.id()),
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
    String topic = first.topic();
    Pushes watched = topic == null || topic.isEmpty() ? null : pushes;
    List<String> topics = watched == null ? List.of() : List.of(Objects.requireNonNull(topic));
    return PushLive.streamUntil(
        request,
        views,
        watched,
        cx,
        topics,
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
