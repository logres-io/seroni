package com.example.samplegroup;

import com.example.samplegroup.SampleItemUseCases.CloseSampleItem;
import com.example.samplegroup.SampleItemUseCases.OpenSampleItem;
import com.example.samplegroup.SampleItemsApi.Page;
import com.example.samplegroup.SampleItemsApi.SampleItemView;
import com.example.samplegroup.SampleItemsApi.SampleItemsOverview;
import io.logres.seroni.admin.Admin;
import io.logres.seroni.auth.Auth;
import io.logres.seroni.auth.PermissionMapper;
import io.logres.seroni.auth.SessionStore;
import io.logres.seroni.auth.database.DatabaseSessionStore;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.flowcatalyst.Definitions;
import io.logres.seroni.flowcatalyst.FlowCatalyst;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCases;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Sample Title ({@code sample-app}): linear {@code App.create} -> declarations -> {@code Boot} ->
 * {@code Running<Services>} assembly and {@link App#launch} entry point.
 */
public final class Application {

  /** The application code on the FlowCatalyst platform. */
  public static final ApplicationCode APPLICATION = new ApplicationCode("sample-app");

  /** The aggregate's migration module id. */
  public static final String MODULE_ID = "sample-items";

  /**
   * Running services constructed during boot.
   *
   * @param databases database registry
   * @param db default database instance
   * @param useCases use-case runner
   * @param sampleItems sample item use cases
   * @param http HTTP server
   * @param auth authentication service
   * @param sessions session store
   * @param flowCatalyst FlowCatalyst platform integration
   */
  public record Services(
      Databases databases,
      Database db,
      UseCases useCases,
      SampleItemUseCases sampleItems,
      Http.Server http,
      Auth.Service auth,
      SessionStore sessions,
      FlowCatalyst.Service flowCatalyst) {}

  private record Declared(App app, Admin.Declared admin) {}

  private Application() {}

  /**
   * Declares the application without starting it (for OpenAPI generation and verification).
   *
   * @return the declared application
   */
  public static App declare() {
    return declareAll(AppOptions.builder().applicationDefaults(DEFAULTS).build()).app();
  }

  /**
   * The application's own defaults: the values that are the same in every deployment, by setting
   * key. They sit under {@code .env}, {@code .env.local} and the environment.
   */
  public static final Map<String, String> DEFAULTS = Map.of("logres.application", "sample-app");

  private static Declared declareAll(AppOptions options) {
    App app = App.create("sample-app", options);
    Databases.declare(app);
    UseCases.declare(app);

    Declarer domain = app.module(MODULE_ID);
    MigrationSet.contribute(domain, Application.class, "db/migration/sample-items");
    Definitions.in(domain)
        .eventType(
            SampleItemEvents.OPENED,
            "Sample item opened",
            "A new sample item was opened.")
        .eventType(
            SampleItemEvents.CLOSED,
            "Sample item closed",
            "A sample item was closed.")
        .permission(SampleItemsApi.READ, "List and read sample items.")
        .permission(SampleItemsApi.MANAGE, "Open and close sample items.")
        .permission(SampleItemsApi.ADMIN_VIEW, "Read the sample items admin overview.")
        .role("viewer", SampleItemsApi.READ)
        .role("editor", SampleItemsApi.READ, SampleItemsApi.MANAGE);

    Http.Declared http = Http.declare(app);
    DatabaseSessionStore.declare(app);
    Auth.declare(app);
    OpenApi.declare(
        http.declarer(),
        SampleItemsApi.LIST,
        SampleItemsApi.GET,
        SampleItemsApi.OPEN,
        SampleItemsApi.CLOSE);
    OpenApi.info(http.declarer(), "sample-app", "1");

    Admin.Declared admin = Admin.declare(app, APPLICATION);
    FlowCatalyst.declare(app);
    admin.config();
    admin.section(SampleItemsApi.ADMIN_SECTION);

    return new Declared(app, admin);
  }

  /**
   * Starts the service with the given options.
   *
   * @param options startup options
   * @return the running service handle
   */
  public static Running<Services> start(AppOptions options) {
    Declared declared = declareAll(options);
    return declared.app().start(boot -> build(boot, declared));
  }

  private static Services build(Boot boot, Declared declared) {
    Databases databases = Databases.build(boot);
    Database db = databases.defaultInstance();
    UseCases useCases = UseCases.build(boot, db);
    Events events = Events.create(boot);
    SampleItemRepository repository = new SampleItemRepository();
    SampleItemUseCases sampleItems =
        new SampleItemUseCases(repository, db, events, boot.ids(), boot.clock());

    Http.Server http = Http.build(boot);
    Routes routes = http.routes();
    DatabaseSessionStore sessions = DatabaseSessionStore.build(boot, db);
    PermissionMapper permissions = permissionMapper();
    Auth.Service auth =
        Auth.builder(boot)
            .sessions(sessions)
            .application(APPLICATION)
            .permissions(permissions)
            .build()
            .mount(http);

    bindApi(routes, db, useCases, repository, sampleItems);
    declared.admin().mount(boot, routes);
    FlowCatalyst.Service fc =
        FlowCatalyst.builder(boot)
            .database(db)
            .routes(routes)
            .permissionMapping(permissions)
            .build();
    bindAdmin(routes, db, repository);

    return new Services(databases, db, useCases, sampleItems, http, auth, sessions, fc);
  }

  private static PermissionMapper permissionMapper() {
    return PermissionMapper.scopes()
        .and(
            PermissionMapper.byRole(
                Map.of(
                    "sample-app:viewer", Set.of(SampleItemsApi.READ),
                    "sample-app:editor", Set.of(SampleItemsApi.READ, SampleItemsApi.MANAGE),
                    "sample-app:admin", Set.of("sample-app:admin:*:*"))));
  }

  private static void bindApi(
      Routes allRoutes,
      Database db,
      UseCases useCases,
      SampleItemRepository repository,
      SampleItemUseCases sampleItems) {
    Routes routes = allRoutes.forModule("sample-items-api");

    routes.bind(
        SampleItemsApi.LIST,
        r -> {
          SampleItemStatus status = r.query(SampleItemsApi.STATUS);
          String after = r.query(SampleItemsApi.AFTER);
          int limit = Math.max(1, Math.min(r.query(SampleItemsApi.LIMIT), 200));
          List<SampleItem> found =
              repository.page(db, r.context().client(), status, after, limit + 1);
          boolean more = found.size() > limit;
          List<SampleItemView> page =
              found.stream().limit(limit).map(SampleItemView::of).toList();
          String nextCursor = more ? page.getLast().id() : null;
          return Outcome.ok(new Page<>(page, nextCursor));
        });

    routes.bind(
        SampleItemsApi.GET,
        r -> view(repository, db, r.context(), r.path(SampleItemsApi.SAMPLE_ITEM_ID)));

    routes.bind(
        SampleItemsApi.OPEN,
        r -> {
          Context context = r.context();
          Outcome<SampleItemView> out =
              useCases
                  .run(
                      sampleItems.openSampleItem(),
                      context,
                      new OpenSampleItem(r.body().title()))
                  .fold(
                      opened -> view(repository, db, context, opened.sampleItemId()),
                      Outcome::failed);
          return out instanceof Outcome.Ok<SampleItemView> ok
              ? ok.header("Location", "/api/sample-items/" + ok.value().id())
              : out;
        });

    routes.bind(
        SampleItemsApi.CLOSE,
        r -> {
          Context context = r.context();
          String id = r.path(SampleItemsApi.SAMPLE_ITEM_ID);
          return useCases
              .run(sampleItems.closeSampleItem(), context, new CloseSampleItem(id))
              .fold(
                  closed -> view(repository, db, context, id),
                  reason -> view(repository, db, context, id),
                  Outcome::failed);
        });
  }

  private static Outcome<SampleItemView> view(
      SampleItemRepository repository, Database db, Context context, String id)
      throws SQLException {
    Optional<SampleItem> found = repository.find(db, context.client(), new SampleItemId(id));
    return found
        .<Outcome<SampleItemView>>map(item -> Outcome.ok(SampleItemView.of(item)))
        .orElseGet(
            () ->
                Outcome.failed(
                    UseCaseError.notFound(
                        "SAMPLE_ITEM_NOT_FOUND", "There is no such sample item.")));
  }

  private static void bindAdmin(
      Routes allRoutes, Database db, SampleItemRepository repository) {
    allRoutes
        .forModule("sample-items-admin")
        .bind(
            SampleItemsApi.ADMIN_OVERVIEW,
            r -> {
              Map<SampleItemStatus, Long> counts =
                  repository.countByStatus(db, r.context().client());
              return Outcome.ok(
                  new SampleItemsOverview(
                      counts.getOrDefault(SampleItemStatus.OPEN, 0L).intValue(),
                      counts.getOrDefault(SampleItemStatus.CLOSED, 0L).intValue()));
            });
  }

  /**
   * Serves the application or runs a framework CLI command ({@code openapi}, {@code list}, {@code
   * config-schema}, {@code sync}).
   *
   * @param args CLI arguments
   */
  public static void main(String[] args) {
    Declared declared = declareAll(AppOptions.builder().shutdownHook(true).applicationDefaults(DEFAULTS).build());
    switch (declared.app().launch(args, boot -> build(boot, declared))) {
      case App.LaunchResult.Ran<?> ran -> System.exit(ran.exitCode());
      case App.LaunchResult.Started<?> started -> {}
    }
  }
}
