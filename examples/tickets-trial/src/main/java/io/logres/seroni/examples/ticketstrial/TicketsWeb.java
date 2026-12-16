package io.logres.seroni.examples.ticketstrial;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.auth.Auth;
import io.logres.seroni.auth.LoginFailureHandler;
import io.logres.seroni.auth.PermissionMapper;
import io.logres.seroni.auth.SessionStore;
import io.logres.seroni.auth.database.DatabaseSessionStore;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.examples.ticketstrial.Commands.AddComment;
import io.logres.seroni.examples.ticketstrial.Commands.AssignTicket;
import io.logres.seroni.examples.ticketstrial.Commands.ChangeStatus;
import io.logres.seroni.examples.ticketstrial.Commands.OpenTicket;
import io.logres.seroni.examples.ticketstrial.Commands.SetSlaPolicy;
import io.logres.seroni.examples.ticketstrial.TicketSettings.SlaMinutes;
import io.logres.seroni.examples.ticketstrial.TicketsApi.Page;
import io.logres.seroni.examples.ticketstrial.TicketsApi.SlaPolicyView;
import io.logres.seroni.examples.ticketstrial.TicketsApi.TicketSummaryView;
import io.logres.seroni.examples.ticketstrial.TicketsApi.TicketView;
import io.logres.seroni.flowcatalyst.Definition;
import io.logres.seroni.flowcatalyst.Definitions;
import io.logres.seroni.flowcatalyst.FlowCatalyst;
import io.logres.seroni.flowcatalyst.Receivers;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.Spa;
import io.logres.seroni.http.ratelimit.KeyResolvers;
import io.logres.seroni.http.ratelimit.MemoryRateLimiter;
import io.logres.seroni.http.ratelimit.RateLimit;
import io.logres.seroni.http.ratelimit.RateLimitPolicy;
import io.logres.seroni.httpclient.ServiceOptions;
import io.logres.seroni.httpclient.module.ServiceClients;
import io.logres.seroni.locks.LockGate;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.locks.database.DatabaseLockStores;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.secrets.SecretResolver;
import io.logres.seroni.secrets.SecretStores;
import io.logres.seroni.settings.ClientSettings;
import io.logres.seroni.settings.ClientSettingsRepository;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCases;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.UnaryOperator;

/**
 * The ticket service as a web application: the write path of {@link TicketsCore}, the HTTP server,
 * sessions and login against the platform, the typed API, the admin area, platform definitions and
 * receivers, gauges, and the single-page application built from {@code ui/apps/tickets}. {@code
 * java -jar ... openapi --out web/openapi.json} writes its OpenAPI document without a database or
 * configuration.
 */
public final class TicketsWeb {

  /** The application code. */
  static final ApplicationCode APPLICATION = new ApplicationCode(Permissions.APPLICATION);

  /** Comments per person: thirty a minute, a burst of ten. */
  public static final RateLimitPolicy COMMENT_LIMIT = new RateLimitPolicy(30, Duration.ofMinutes(1), 10);

  /** The code of the connection the subscription delivers through. */
  public static final String CONNECTION = "main";

  /** The scheduled job that flags tickets past their deadline. */
  public static final String SLA_SWEEP = "sla-sweep";

  /** The subscription that notifies the assignee. */
  public static final String NOTIFY_SUBSCRIPTION = "notify-assignee";

  /** The gauge of tickets somebody still has to resolve, across every client. */
  public static final String ACTIVE_GAUGE = "tickets_active_count";

  /** The gauge of active tickets the sweep has flagged, across every client. */
  public static final String OVERDUE_GAUGE = "tickets_overdue_count";

  /** How often the gauges are refreshed. */
  static final Duration GAUGE_INTERVAL = Duration.ofSeconds(30);

  /** Who may read the queue overview in the admin area. */
  public static final String ADMIN_VIEW = Permissions.APPLICATION + ":admin:tickets:view";

  /**
   * Tickets of one status.
   *
   * @param status the status
   * @param count how many tickets
   * @param flagged how many of those the sweep has flagged as past their deadline
   */
  public record StatusCountView(TicketStatus status, long count, long flagged) {}

  /**
   * The queue overview in the admin area.
   *
   * @param statuses the tickets by status
   * @param active tickets somebody still has to resolve
   * @param flagged active tickets the sweep has flagged
   */
  public record TicketsOverview(List<StatusCountView> statuses, long active, long flagged) {}

  /** {@code GET /api/admin/tickets/overview}. */
  public static final Operation<NoBody, TicketsOverview> ADMIN_OVERVIEW =
      Operation.get("/api/admin/tickets/overview", TicketsOverview.class)
          .id("getAdminTicketsOverview")
          .summary("Count the client's tickets by status")
          .tag("admin")
          .permission(ADMIN_VIEW)
          .build();

  /** The service's own admin section. */
  static final AdminSection TICKETS_ADMIN_SECTION =
      AdminSection.of("tickets", "Queue overview", "/admin/tickets", ADMIN_VIEW)
          .icon("i-lucide-chart-no-axes-column")
          .description("How many tickets are in each status, and how many ran out of time.")
          .serving(ADMIN_OVERVIEW);

  /**
   * The numbers a test changes: how often one person may comment, and how often the gauges refresh.
   *
   * @param commentLimit how often one person may comment
   * @param gaugeInterval how often the gauges of active and overdue tickets are refreshed
   */
  public record Tuning(RateLimitPolicy commentLimit, Duration gaugeInterval) {

    /**
     * The numbers of a deployment.
     *
     * @return thirty comments a minute and a refresh every thirty seconds
     */
    public static Tuning defaults() {
      return new Tuning(COMMENT_LIMIT, GAUGE_INTERVAL);
    }
  }

  /**
   * Services constructed for the running web application.
   *
   * @param core the tickets write-path services
   * @param http the HTTP server
   * @param auth the auth service
   * @param sessions the backing session store
   * @param locks the lock registry
   * @param flowCatalyst the FlowCatalyst platform integration
   */
  public record Services(
      TicketsCore.Services core,
      Http.Server http,
      Auth.Service auth,
      SessionStore sessions,
      Locks locks,
      FlowCatalyst.Service flowCatalyst) {}

  private record Declared(App app, Admin.Declared admin) {}

  private TicketsWeb() {}

  /**
   * The SPA as served: the jar's {@code fw-spa} directory under the strict policy.
   *
   * @return the SPA
   */
  static Spa spa() {
    return Spa.classpath("fw-spa").build();
  }

  /**
   * Declares the complete web application without starting it (for OpenAPI checks).
   *
   * @return the declared application
   */
  public static App declare() {
    return declareAll(AppOptions.defaults()).app();
  }

  private static Declared declareAll(AppOptions options) {
    App app = App.create("tickets-trial", options);
    TicketsCore.declare(app);
    Http.Declared http = Http.declare(app);
    DatabaseSessionStore.declare(app);
    Auth.declare(app);
    // The admin area (M4d): the skeleton, the configuration page and the service's own section.
    Admin.Declared admin = Admin.declare(app, APPLICATION).config().section(TICKETS_ADMIN_SECTION);
    // The platform: the service account, the definitions the sync sends, the receivers.
    FlowCatalyst.Declared fc = FlowCatalyst.declare(app);
    declareDefinitions(fc.definitions());
    // The scheduled-job receiver takes an overlap lock; the database store is shared by replicas.
    Locks.declare(app);
    DatabaseLockStores.declare(app);
    // A client's key for the notification service: one environment variable per client
    // (TICKETS_NOTIFY_<CLIENT>__NOTIFY_KEY). The base URL of the service is configuration.
    SecretResolver.declare(app);
    ServiceClients.declare(app);
    app.module("tickets-web").declare(NotifyAssignee.BASE_URL);
    http.info("tickets-trial", "1")
        .declare(
            TicketsApi.LIST,
            TicketsApi.GET,
            TicketsApi.OPEN,
            TicketsApi.ASSIGN,
            TicketsApi.TRANSITION,
            TicketsApi.COMMENT,
            TicketsApi.GET_SLA,
            TicketsApi.SET_SLA);
    return new Declared(app, admin);
  }

  /**
   * Starts the web application with default auth and tuning.
   *
   * @param options the application options
   * @return the running application
   */
  public static Running<Services> start(AppOptions options) {
    return start(options, auth -> auth, Tuning.defaults());
  }

  /**
   * Starts the web application with the auth builder adjusted and custom tuning (the end-to-end
   * launcher switches the sign-in rate limit off, a test makes the comment limit small).
   *
   * @param options the application options
   * @param customise changes to the auth builder
   * @param tuning the numbers a test changes
   * @return the running application
   */
  public static Running<Services> start(
      AppOptions options, UnaryOperator<Auth.Builder> customise, Tuning tuning) {
    Declared declared = declareAll(options);
    return declared.app().start(boot -> build(boot, declared, customise, tuning));
  }

  private static Services build(
      Boot boot,
      Declared declared,
      UnaryOperator<Auth.Builder> customise,
      Tuning tuning) {
    TicketsCore.Services core = TicketsCore.build(boot);
    Database db = core.db();
    Http.Server http = Http.build(boot);
    Routes routes = http.routes();
    DatabaseSessionStore sessions = DatabaseSessionStore.build(boot, db);
    // The roles are written once (Roles) and shared between sync and sign-in.
    PermissionMapper permissions =
        PermissionMapper.scopes()
            .and(PermissionMapper.fromRoles(APPLICATION, Roles.ALL))
            .and(
                PermissionMapper.byRole(
                    Map.of(
                        Permissions.APPLICATION + ":admin",
                        Set.of(Permissions.APPLICATION + ":admin:*:*"))));
    Auth.Service auth =
        customise
            .apply(Auth.builder(boot))
            .sessions(sessions)
            .application(APPLICATION)
            .postLogoutRedirect("/signed-out")
            // A failed sign-in lands on the SPA's page for it, not on the JSON envelope.
            .loginFailure(LoginFailureHandler.redirectTo("/sign-in-failed"))
            .permissions(permissions)
            .build()
            .mount(http);

    declared.admin().mount(boot, routes);
    bindTicketsAdmin(routes, db);

    Locks locks = Locks.builder().store("main", DatabaseLockStores.store(db, boot)).build();
    SecretResolver secrets =
        SecretResolver.builder(boot).store("env", SecretStores.env("TICKETS_NOTIFY_")).build();
    ServiceClients serviceClients = ServiceClients.build(boot);
    serviceClients.register(
        ServiceOptions.builder(NotifyAssignee.CLIENT, boot.config().get(NotifyAssignee.BASE_URL))
            .build());
    FlowCatalyst.Service fc =
        FlowCatalyst.builder(boot)
            .database(db)
            .routes(routes)
            .locks(locks)
            .permissionMapping(permissions)
            .build();

    bindReceiversAndGauges(
        boot, core, fc.receivers(), locks, serviceClients, secrets, tuning.gaugeInterval());
    bindTicketsApi(routes, boot, core, tuning.commentLimit());
    routes.forModule("tickets-spa").spa(spa());

    return new Services(core, http, auth, sessions, locks, fc);
  }

  private static void declareDefinitions(Definitions definitions) {
    definitions
        .eventType(TicketEvents.OPENED, "Ticket opened", "A requester opened a ticket.")
        .eventType(TicketEvents.ASSIGNED, "Ticket assigned", "A ticket was given to an agent.")
        .eventType(TicketEvents.STATUS_CHANGED, "Ticket status changed", "A ticket moved along its status machine.")
        .eventType(TicketEvents.COMMENTED, "Ticket commented", "A comment was posted on a ticket.")
        .eventType(TicketEvents.SLA_BREACHED, "Ticket SLA breached", "A ticket ran out of time.")
        .eventType(TicketEvents.POLICY_CHANGED, "SLA policy changed", "A client changed its SLA policy.")
        .connection(CONNECTION, "Tickets")
        .subscription(
            Definition.Subscription.of(
                    NOTIFY_SUBSCRIPTION, "Notify the assignee", "/fc/dispatch", TicketEvents.ASSIGNED.type())
                .viaConnection(CONNECTION)
                .withDescription("Tells the agent a ticket was given to them."))
        // Every minute, seconds first (six fields). The platform reports each firing's completion.
        .scheduledJob(Definition.ScheduledJob.of(SLA_SWEEP, "SLA sweep", "0 * * * * *").tracking(true));
    for (Roles.RoleDefinition role : Roles.ALL) {
      definitions.role(
          Definition.Role.of(role.name(), role.permissions().stream().sorted().toArray(String[]::new))
              .withDescription(role.description()));
    }
  }

  private static void bindReceiversAndGauges(
      Boot boot,
      TicketsCore.Services core,
      Receivers receivers,
      Locks locks,
      ServiceClients serviceClients,
      SecretResolver secrets,
      Duration gaugeInterval) {
    Database db = core.db();
    receivers.onDispatch(
        TicketEvents.ASSIGNED.type(), new NotifyAssignee(serviceClients, secrets));
    receivers.onScheduledJob(
        SLA_SWEEP, new SlaSweep(db, core.useCases(), core.tickets(), boot.clock()));

    // One replica refreshes the gauges at a time; each replica exports what the last run found.
    Metrics metrics = boot.metrics();
    AtomicLong active = new AtomicLong();
    AtomicLong overdue = new AtomicLong();
    metrics.gauge(ACTIVE_GAUGE, "Tickets somebody still has to resolve, across every client.", active::doubleValue);
    metrics.gauge(OVERDUE_GAUGE, "Active tickets the SLA sweep flagged, across every client.", overdue::doubleValue);
    boot.background()
        .loop(
            "ticket-gauges",
            LoopOptions.every(gaugeInterval)
                .gatedBy(LockGate.service(locks, "ticket-gauges", Duration.ofMinutes(1))),
            tick -> {
              long[] totals = TicketQueries.totals(db);
              active.set(totals[0]);
              overdue.set(totals[1]);
            });
  }

  private static void bindTicketsApi(
      Routes allRoutes, Boot boot, TicketsCore.Services core, RateLimitPolicy commentLimit) {
    UseCases useCases = core.useCases();
    TicketUseCases tickets = core.tickets();
    InstantSource clock = boot.clock();
    Database db = core.db();
    TicketRepository repository = new TicketRepository();
    ClientSettingsRepository settings = core.settings();
    Routes routes = allRoutes.forModule("tickets-api");

    routes.bind(
        TicketsApi.LIST,
        r -> {
          TicketQueries.Page page =
              TicketQueries.list(
                  db,
                  r.context().client(),
                  r.query(TicketsApi.STATUS),
                  r.query(TicketsApi.ASSIGNEE),
                  r.query(TicketsApi.REQUESTER),
                  r.query(TicketsApi.AFTER),
                  r.query(TicketsApi.LIMIT));
          Instant now = clock.instant();
          List<TicketSummaryView> items = page.items().stream().map(s -> TicketSummaryView.of(s, now)).toList();
          return Outcome.ok(new Page<>(items, page.nextCursor()));
        });

    routes.bind(TicketsApi.GET, r -> view(repository, db, clock, r.context(), r.path(TicketsApi.TICKET_ID)));

    routes.bind(
        TicketsApi.OPEN,
        r -> {
          Context context = r.context();
          Outcome<TicketView> out =
              useCases
                  .run(
                      tickets.openTicket(),
                      context,
                      new OpenTicket(r.body().subject(), r.body().description(), r.body().priority()))
                  .fold(opened -> view(repository, db, clock, context, opened.ticketId()), Outcome::failed);
          return out instanceof Outcome.Ok<TicketView> ok ? ok.header("Location", "/api/tickets/" + ok.value().id()) : out;
        });

    routes.bind(
        TicketsApi.ASSIGN,
        r -> {
          String id = r.path(TicketsApi.TICKET_ID);
          return useCases
              .run(tickets.assignTicket(), r.context(), new AssignTicket(id, r.body().assigneeId()))
              .fold(done -> view(repository, db, clock, r.context(), id), Outcome::failed);
        });

    routes.bind(
        TicketsApi.TRANSITION,
        r -> {
          String id = r.path(TicketsApi.TICKET_ID);
          return useCases
              .run(tickets.changeStatus(), r.context(), new ChangeStatus(id, r.body().action(), r.body().note()))
              .fold(done -> view(repository, db, clock, r.context(), id), Outcome::failed);
        });

    // The limiter is built here, in code, with its policy as a constructor argument: a limiter is a
    // thing an application can have many of (config-and-code ruling), so it is not a setting.
    routes.bind(
        TicketsApi.COMMENT,
        r -> {
          String id = r.path(TicketsApi.TICKET_ID);
          return useCases
              .run(tickets.addComment(), r.context(), new AddComment(id, r.body().body()))
              .fold(done -> view(repository, db, clock, r.context(), id), Outcome::failed);
        },
        RouteOptions.none()
            .with(RateLimit.by(MemoryRateLimiter.create("ticket-comments", commentLimit), KeyResolvers.principal()).build()));

    routes.bind(TicketsApi.GET_SLA, r -> Outcome.ok(slaView(settings, db, r.context())));

    routes.bind(
        TicketsApi.SET_SLA,
        r -> {
          TicketsApi.SetSlaPolicyBody b = r.body();
          return useCases
              .run(
                  tickets.setSlaPolicy(),
                  r.context(),
                  new SetSlaPolicy(b.lowMinutes(), b.normalMinutes(), b.highMinutes(), b.urgentMinutes()))
              .fold(done -> Outcome.ok(slaView(settings, db, r.context())), Outcome::failed);
        });
  }

  private static SlaPolicyView slaView(ClientSettingsRepository settings, Database db, Context context) throws SQLException {
    ClientSettings own = settings.forClient(db, context.client());
    SlaMinutes sla = own.get(TicketSettings.SLA);
    return new SlaPolicyView(sla.low(), sla.normal(), sla.high(), sla.urgent(), own.isSet(TicketSettings.SLA), own.version());
  }

  private static Outcome<TicketView> view(TicketRepository repository, Database db, InstantSource clock, Context context, String id)
      throws SQLException {
    return repository
        .find(db, context.client(), new TicketId(id))
        .<Outcome<TicketView>>map(t -> Outcome.ok(TicketView.of(t, clock.instant())))
        .orElseGet(() -> Outcome.failed(UseCaseError.notFound("TICKET_NOT_FOUND", "There is no such ticket.")));
  }

  private static void bindTicketsAdmin(Routes routes, Database db) {
    routes
        .forModule("tickets-admin")
        .bind(
            ADMIN_OVERVIEW,
            r -> {
              List<StatusCountView> statuses =
                  TicketQueries.counts(db, r.context().client()).stream()
                      .map(c -> new StatusCountView(c.status(), c.count(), c.flagged()))
                      .toList();
              long active = statuses.stream().filter(s -> s.status().isActive()).mapToLong(StatusCountView::count).sum();
              long flagged = statuses.stream().filter(s -> s.status().isActive()).mapToLong(StatusCountView::flagged).sum();
              return Outcome.ok(new TicketsOverview(statuses, active, flagged));
            });
  }

  /**
   * Serves the application, or runs a command ({@code openapi}, {@code sync}).
   *
   * @param args the program arguments
   */
  public static void main(String[] args) {
    Declared declared = declareAll(AppOptions.builder().shutdownHook(true).build());
    switch (declared.app().launch(args, boot -> build(boot, declared, auth -> auth, Tuning.defaults()))) {
      case App.LaunchResult.Ran<?> ran -> System.exit(ran.exitCode());
      case App.LaunchResult.Started<?> started -> {}
    }
  }
}
