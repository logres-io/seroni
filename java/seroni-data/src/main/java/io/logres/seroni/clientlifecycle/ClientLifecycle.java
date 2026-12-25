package io.logres.seroni.clientlifecycle;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.OperationRequest;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.locks.LockGate;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.longrun.RunView;
import io.logres.seroni.objectstore.Lister;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.protect.Protector;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import io.logres.seroni.validate.Rules;
import io.logres.seroni.validate.Validator;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.function.Function;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Linear Declare &rarr; Build entry point for the client lifecycle capability. */
public final class ClientLifecycle {

  /** The module's id. */
  public static final String ID = "client-lifecycle";

  /** How often the reconcile runs. */
  public static final Setting<Duration> RECONCILE_INTERVAL =
      Setting.duration("client-lifecycle.reconcile-interval")
          .withDefault(Duration.ofHours(1))
          .describedAs("How often the reconcile compares the registry with the platform's listing and repairs what a lost message left (1m to 24h).");

  /** How long a replica uses a client's state without reading the table. */
  public static final Setting<Duration> CACHE_TTL =
      Setting.duration("client-lifecycle.cache-ttl")
          .withDefault(Duration.ofSeconds(15))
          .describedAs("How long a replica may use a client's state without reading the table (1s to 5m).");

  /** The shortest time between two questions to the platform about one client with no row. */
  public static final Setting<Duration> UNKNOWN_RECHECK =
      Setting.duration("client-lifecycle.unknown-recheck")
          .withDefault(Duration.ofMinutes(1))
          .describedAs("The shortest time between two questions to the platform about one client that has no row (10s to 1h).");

  /** The delay answered to a delivery for a held client. */
  public static final Setting<Duration> SUSPENDED_DEFER =
      Setting.duration("client-lifecycle.suspended-defer")
          .withDefault(Duration.ofMinutes(15))
          .describedAs("The delay answered to a delivery for a client that is held (1m to 24h).");

  /** How often the reconcile starts a failed transition again. */
  public static final Setting<Integer> TRANSITION_ATTEMPTS =
      Setting.integer("client-lifecycle.transition-attempts")
          .withDefault(5)
          .describedAs("How often the reconcile starts a failed transition again before it waits for an operator (1 to 100).");

  /** How long before the platform's date the purge starts. */
  public static final Setting<Duration> PURGE_LEAD =
      Setting.duration("client-lifecycle.purge-lead")
          .withDefault(Duration.ofHours(72))
          .describedAs("How long before the platform's date the purge starts (1h to 30 days).");

  /** The shortest time between an announcement and a purge without an operator's confirmation. */
  public static final Setting<Duration> MIN_WAIT =
      Setting.duration("client-lifecycle.min-wait")
          .withDefault(Duration.ofDays(30))
          .describedAs(
              "The shortest time between an announcement and a purge without an operator's confirmation (0 to 90 days; 0 only when"
                  + " APP_ENV is local or test).");

  /** The retention of the application's own database backups. */
  public static final Setting<Duration> BACKUP_RETENTION =
      Setting.duration("client-lifecycle.backup-retention")
          .withDefault(Duration.ofDays(30))
          .describedAs("The retention of the application's own database backups, used for the proof's date (0 to 720h).");

  /** How long a signed URL of an export file is valid. */
  public static final Setting<Duration> EXPORT_LINK_EXPIRY =
      Setting.duration("client-lifecycle.export-link-expiry")
          .withDefault(Duration.ofMinutes(5))
          .describedAs("How long a signed URL of an export file is valid (1s to 1h).");

  /** How often the first listing is tried while the registry has never been filled. */
  static final Duration FILL_INTERVAL = Duration.ofSeconds(15);

  static final PathParam<String> CLIENT = PathParam.string("client");

  private static final Logger LOG = LoggerFactory.getLogger(ClientLifecycle.class);
  private static final Pattern LITERAL_PATH = Pattern.compile("(/[A-Za-z0-9._~-]+)+");
  private static final String ADMIN_BASE = "/api/admin/clients";

  private ClientLifecycle() {}

  /** Starts declaring the client lifecycle capability on an application. */
  public static DeclarationBuilder declare(App app) {
    return new DeclarationBuilder(app);
  }

  /** Starts a linear builder for {@link ClientRegistry}. */
  public static Builder builder(
      Boot boot,
      Declared declared,
      Database database,
      LongRuns runs,
      UseCases useCases,
      Events events) {
    return new Builder(boot, declared, database, runs, useCases, events);
  }

  /** Declaration-phase options (basePath, exportPermission, admin section). */
  public static final class DeclarationBuilder {
    private final App app;
    private String basePath = ClientRegistry.DEFAULT_BASE_PATH;
    private @Nullable String exportPermission;
    private @Nullable ApplicationCode adminApplication;

    private DeclarationBuilder(App app) {
      this.app = app;
    }

    public DeclarationBuilder basePath(String basePath) {
      this.basePath = basePath;
      return this;
    }

    public DeclarationBuilder exportPermission(String permission) {
      this.exportPermission = permission;
      return this;
    }

    public DeclarationBuilder admin(ApplicationCode application) {
      this.adminApplication = application;
      return this;
    }

    /** Registers settings, migrations, export operations, and optional operators-only admin section. */
    public Declared register() {
      String base =
          LITERAL_PATH.matcher(basePath).matches() ? basePath : ClientRegistry.DEFAULT_BASE_PATH;
      Operation<NoBody, RunView> startOp = null;
      Operation<NoBody, ExportView> readOp = null;
      if (exportPermission != null) {
        startOp =
            Operation.post(base + "/client-export", RunView.class)
                .id("startClientExport")
                .summary("Export everything the application holds of the caller's client")
                .tag("client-export")
                .status(202)
                .requiresContext()
                .permission(exportPermission)
                .error(409, "CLIENT_NOT_EXPORTABLE", "the client's data cannot be exported in its state")
                .error(409, "LONG_RUN_LIMIT", "too many exports are already in progress")
                .build();
        readOp =
            Operation.get(base + "/client-export", ExportView.class)
                .id("getClientExport")
                .summary("Read the latest export of the caller's client: its state and its files")
                .tag("client-export")
                .requiresContext()
                .permission(exportPermission)
                .error(404, "NOT_FOUND", "the client has no export")
                .build();
      }
      AdminOps adminOps = adminApplication == null ? null : createAdminOps(adminApplication);
      Declarer d = app.module(ID);
      d.claimComponent("client-lifecycle");
      d.declare(RECONCILE_INTERVAL);
      d.declare(CACHE_TTL);
      d.declare(UNKNOWN_RECHECK);
      d.declare(SUSPENDED_DEFER);
      d.declare(TRANSITION_ATTEMPTS);
      d.declare(PURGE_LEAD);
      d.declare(MIN_WAIT);
      d.declare(BACKUP_RETENTION);
      d.declare(EXPORT_LINK_EXPIRY);
      MigrationSet.contribute(d, ClientLifecycle.class, "db/migration/client-lifecycle");
      if (startOp != null && readOp != null) {
        OpenApi.declare(d, startOp, readOp);
      }
      if (adminOps != null) {
        OpenApi.name(d, ClientView.class, "AdminClient");
        OpenApi.name(d, ClientList.class, "AdminClientList");
        OpenApi.name(d, ClientDetail.class, "AdminClientDetail");
        OpenApi.name(d, PurgeRecord.class, "AdminClientPurgeRecord");
        OpenApi.name(d, HookCount.class, "AdminClientHookCount");
        OpenApi.name(d, Reconciled.class, "AdminClientsReconciled");
        OpenApi.name(d, ConfirmDateBody.class, "AdminClientConfirmDateBody");
        OpenApi.name(d, PurgeWithoutExportBody.class, "AdminClientPurgeWithoutExportBody");
        Admin.section(d, adminOps.section());
      }
      return new Declared(basePath, base, exportPermission, adminApplication, startOp, readOp, adminOps);
    }
  }

  /** Declared client-lifecycle operations returned by {@link DeclarationBuilder#register()}. */
  public static final class Declared {
    private final String rawBasePath;
    private final String base;
    private final @Nullable String exportPermission;
    private final @Nullable ApplicationCode adminApplication;
    private final @Nullable Operation<NoBody, RunView> startOp;
    private final @Nullable Operation<NoBody, ExportView> readOp;
    private final @Nullable AdminOps admin;

    private Declared(
        String rawBasePath,
        String base,
        @Nullable String exportPermission,
        @Nullable ApplicationCode adminApplication,
        @Nullable Operation<NoBody, RunView> startOp,
        @Nullable Operation<NoBody, ExportView> readOp,
        @Nullable AdminOps admin) {
      this.rawBasePath = rawBasePath;
      this.base = base;
      this.exportPermission = exportPermission;
      this.adminApplication = adminApplication;
      this.startOp = startOp;
      this.readOp = readOp;
      this.admin = admin;
    }
  }

  /** Linear builder for {@link ClientRegistry}. */
  public static final class Builder {
    private final Boot boot;
    private final Declared declared;
    private final Database database;
    private final LongRuns runs;
    private final UseCases useCases;
    private final Events events;
    private @Nullable ObjectStores objectStores;
    private @Nullable Protector protector;
    private @Nullable LockStore lockStore;
    private @Nullable String exportStore;
    private final List<TransitionRuns.PurgePrefix> prefixes = new ArrayList<>();
    private boolean adopt;
    private @Nullable List<ClientId> statics;

    private Builder(
        Boot boot,
        Declared declared,
        Database database,
        LongRuns runs,
        UseCases useCases,
        Events events) {
      this.boot = boot;
      this.declared = declared;
      this.database = database;
      this.runs = runs;
      this.useCases = useCases;
      this.events = events;
    }

    public Builder objectStores(@Nullable ObjectStores stores) {
      this.objectStores = stores;
      return this;
    }

    public Builder exportStore(@Nullable String store) {
      this.exportStore = store;
      return this;
    }

    public Builder purgePrefix(String store, Function<ClientId, String> prefix) {
      this.prefixes.add(new TransitionRuns.PurgePrefix(store, prefix));
      return this;
    }

    public Builder protector(@Nullable Protector protector) {
      this.protector = protector;
      return this;
    }

    public Builder locks(@Nullable LockStore lockStore) {
      this.lockStore = lockStore;
      return this;
    }

    public Builder adoptExistingClients() {
      this.adopt = true;
      return this;
    }

    public Builder staticClients(ClientId... clients) {
      this.statics = Arrays.asList(clients);
      return this;
    }

    /** Validates settings, wires long-run handlers/health/loops, mounts routes, and returns {@link ClientRegistry}. */
    public ClientRegistry mount(Routes routes) throws Exception {
      Config config = boot.config();
      List<Problem> problems = new ArrayList<>();
      if (!LITERAL_PATH.matcher(declared.rawBasePath).matches()) {
        problems.add(
            Problem.of(
                ID,
                null,
                "the base path \"" + declared.rawBasePath + "\" must be literal segments such as /api"));
      }
      ClientRegistry.Settings settings =
          new ClientRegistry.Settings(
              config.get(RECONCILE_INTERVAL),
              config.get(CACHE_TTL),
              config.get(UNKNOWN_RECHECK),
              config.get(SUSPENDED_DEFER),
              config.get(TRANSITION_ATTEMPTS),
              config.get(PURGE_LEAD),
              config.get(MIN_WAIT),
              config.get(BACKUP_RETENTION),
              config.get(EXPORT_LINK_EXPIRY));
      range(problems, RECONCILE_INTERVAL, settings.reconcileEvery(), Duration.ofMinutes(1), Duration.ofHours(24));
      range(problems, CACHE_TTL, settings.cacheTtl(), Duration.ofSeconds(1), Duration.ofMinutes(5));
      range(problems, UNKNOWN_RECHECK, settings.unknownRecheck(), Duration.ofSeconds(10), Duration.ofHours(1));
      range(problems, SUSPENDED_DEFER, settings.suspendedDefer(), Duration.ofMinutes(1), Duration.ofHours(24));
      if (settings.attempts() < 1 || settings.attempts() > 100) {
        problems.add(
            Problem.of(
                ID,
                TRANSITION_ATTEMPTS.key(),
                "must be 1 to 100, was " + settings.attempts()));
      }
      range(problems, PURGE_LEAD, settings.purgeLead(), Duration.ofHours(1), Duration.ofDays(30));
      range(problems, MIN_WAIT, settings.minWait(), Duration.ZERO, Duration.ofDays(90));
      range(problems, BACKUP_RETENTION, settings.backupRetention(), Duration.ZERO, Duration.ofDays(30));
      range(problems, EXPORT_LINK_EXPIRY, settings.linkExpiry(), Duration.ofSeconds(1), Duration.ofHours(1));
      String env = config.environment();
      if (settings.minWait().isZero() && !env.equals("local") && !env.equals("test")) {
        problems.add(
            Problem.of(
                ID,
                MIN_WAIT.key(),
                "may be 0s only when APP_ENV is local or test (it is '" + env + "')"));
      }
      if (exportStore != null
          && (objectStores == null || !objectStores.names().contains(exportStore))) {
        problems.add(
            Problem.of(ID, null, "the export store '" + exportStore + "' is not a configured object store"));
      }
      ClientId probe = new ClientId("c1");
      for (TransitionRuns.PurgePrefix prefix : prefixes) {
        String key = "purgePrefix " + prefix.store();
        if (objectStores == null || !objectStores.names().contains(prefix.store())) {
          problems.add(
              Problem.of(ID, key, "the store '" + prefix.store() + "' is not a configured object store"));
          continue;
        }
        ObjectStore store = objectStores.get(prefix.store());
        if (!(store instanceof Lister)) {
          problems.add(
              Problem.of(
                  ID, key, "the store cannot list its keys, so the purge cannot find what to delete"));
        }
        String prob = ClientRegistry.checkPrefix(prefix.of().apply(probe), probe);
        if (prob != null) {
          problems.add(Problem.of(ID, key, prob));
        }
      }
      // Clients named in code are never offboarded (contract section 4.5), so no purge runs and the
      // key step is never needed.
      if (protector == null
          && statics == null
          && boot.declarations().moduleIds().contains(Protector.ID)) {
        problems.add(
            Problem.of(
                ID,
                null,
                "the application has the data-protection module but no protector was handed to the client lifecycle"
                    + " module: a purge would report success and leave the client's data key. Pass it with"
                    + " ClientLifecycle.builder(...).protector(protector)"));
      }
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }
      ClientRegistry registry =
          new ClientRegistry(
              new ClientRegistry.Parts(
                  database,
                  runs,
                  useCases,
                  boot.clock(),
                  boot.ids(),
                  events,
                  boot.metrics(),
                  objectStores,
                  protector,
                  exportStore,
                  List.copyOf(prefixes),
                  adopt,
                  statics,
                  declared.exportPermission,
                  declared.adminApplication == null ? "app" : declared.adminApplication.value(),
                  settings));
      registry.nameApplication(boot.appName());
      TransitionRuns t = registry.transitions();
      runs.handle(TransitionRuns.TRANSITION_KIND, t::transitionStep);
      runs.handle(TransitionRuns.EXPORT_KIND, t::exportStep);
      int n = registry.countRows();
      if (n > 0) {
        registry.markFilled();
      }
      boot.health()
          .add(
              ID,
              () -> {
                if (!registry.filled()) {
                  throw new IllegalStateException(
                      "the registry of clients has never been filled from the platform");
                }
              },
              Criticality.CRITICAL);
      boot.health().add(ID + "-freshness", registry::freshness, Criticality.INFORMATIONAL);
      bindRoutes(routes.forModule(ID), declared, registry, runs);
      if (!registry.isStatic()) {
        if (n > 0) {
          LOG.atInfo()
              .addKeyValue("clients", n)
              .log(
                  "client lifecycle: starting with the registry as it is; the platform has not been asked yet");
        }
        boot.background()
            .loop(
                ClientRegistry.FILL_LOOP_NAME,
                LoopOptions.every(FILL_INTERVAL),
                tick -> {
                  if (!registry.filled()) {
                    registry.reconcile();
                  }
                });
        Duration every = settings.reconcileEvery();
        Duration first = every.compareTo(Duration.ofMinutes(1)) < 0 ? every : Duration.ofMinutes(1);
        LoopOptions opts =
            LoopOptions.every(every).initialDelay(first).jitter(every.dividedBy(10));
        if (lockStore != null) {
          opts =
              opts.gatedBy(
                  LockGate.of(
                      lockStore,
                      LockKey.service(ClientRegistry.RECONCILE_LOCK_NAME),
                      every.multipliedBy(2)));
        }
        boot.background().loop(ClientRegistry.RECONCILE_LOOP_NAME, opts, tick -> registry.reconcile());
      }
      boot.onStarted(
          ID,
          () -> {
            if (registry.isStatic()) {
              registry.startStatic();
            } else {
              registry.seal();
            }
          });
      return registry;
    }
  }

  private record AdminOps(
      ApplicationCode application,
      Operation<NoBody, ClientList> list,
      Operation<NoBody, ClientDetail> get,
      Operation<NoBody, ClientView> retry,
      Operation<ConfirmDateBody, ClientView> confirm,
      Operation<NoBody, Reconciled> reconcile,
      Operation<NoBody, RunView> export,
      Operation<NoBody, ExportView> readExport,
      Operation<PurgeWithoutExportBody, ClientView> purge,
      AdminSection section) {}

  private static AdminOps createAdminOps(ApplicationCode app) {
    String view = ClientRegistry.viewPermission(app);
    String manage = ClientRegistry.managePermission(app);
    Operation<NoBody, ClientList> list =
        Operation.get(ADMIN_BASE, ClientList.class)
            .id("listAdminClients")
            .summary("List the clients the application serves and their states")
            .tag("admin")
            .permission(view)
            .operatorsOnly()
            .build();
    Operation<NoBody, ClientDetail> get =
        Operation.get(ADMIN_BASE + "/{client}", ClientDetail.class)
            .id("getAdminClient")
            .summary("Read one client's row and the proofs of its purges")
            .tag("admin")
            .path(CLIENT)
            .permission(view)
            .operatorsOnly()
            .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
            .build();
    Operation<NoBody, ClientView> retry =
        Operation.post(ADMIN_BASE + "/{client}/retry", ClientView.class)
            .id("retryAdminClientTransition")
            .summary("Start a failed transition of a client again")
            .tag("admin")
            .path(CLIENT)
            .permission(manage)
            .operatorsOnly()
            .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
            .error(409, "NOTHING_TO_RESTART", "no failed transition waits for an operator")
            .build();
    Operation<ConfirmDateBody, ClientView> confirm =
        Operation.post(
                ADMIN_BASE + "/{client}/confirm-date",
                Validator.of(ConfirmDateBody.class)
                    .field("confirm", ConfirmDateBody::confirm, Rules.maxLength(100)),
                ClientView.class)
            .id("confirmAdminClientPurgeDate")
            .summary("Confirm an offboarding date nearer than the minimum wait")
            .tag("admin")
            .path(CLIENT)
            .permission(manage)
            .operatorsOnly()
            .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
            .error(422, "CONFIRMATION_MISMATCH", "the confirmation is not the client's code")
            .error(409, "NOTHING_TO_CONFIRM", "no offboarding date waits for a confirmation")
            .build();
    Operation<NoBody, Reconciled> reconcile =
        Operation.post(ADMIN_BASE + "/reconcile", Reconciled.class)
            .id("reconcileAdminClients")
            .summary("Compare the registry with the platform's listing now")
            .tag("admin")
            .permission(manage)
            .operatorsOnly()
            .build();
    Operation<NoBody, RunView> export =
        Operation.post(ADMIN_BASE + "/{client}/export", RunView.class)
            .id("startAdminClientExport")
            .summary("Start an export of everything the application holds of a client")
            .tag("admin")
            .path(CLIENT)
            .permission(manage)
            .operatorsOnly()
            .status(202)
            .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
            .error(409, "CLIENT_NOT_EXPORTABLE", "the client's data cannot be exported in its state")
            .build();
    Operation<NoBody, ExportView> readExport =
        Operation.get(ADMIN_BASE + "/{client}/export", ExportView.class)
            .id("getAdminClientExport")
            .summary("Read the latest export of a client: its state and its files")
            .tag("admin")
            .path(CLIENT)
            .permission(manage)
            .operatorsOnly()
            .error(404, "NOT_FOUND", "the client has no export")
            .build();
    Operation<PurgeWithoutExportBody, ClientView> purge =
        Operation.post(
                ADMIN_BASE + "/{client}/purge-without-export",
                Validator.of(PurgeWithoutExportBody.class)
                    .field("confirm", PurgeWithoutExportBody::confirm, Rules.maxLength(100)),
                ClientView.class)
            .id("purgeAdminClientWithoutExport")
            .summary("Let the purge of an offboarding start without its export")
            .tag("admin")
            .path(CLIENT)
            .permission(manage)
            .operatorsOnly()
            .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
            .error(422, "CONFIRMATION_MISMATCH", "the confirmation is not the client's code")
            .error(409, "NOTHING_TO_FORCE", "the client is not offboarding without an export")
            .build();
    AdminSection section =
        AdminSection.of(ClientRegistry.SECTION_ID, "Clients", "/admin/clients", view)
            .icon("i-lucide-building-2")
            .description(
                "The clients the application serves, their states, failed transitions, exports and the proofs of purges.")
            .operatorsOnly()
            .serving(list, get, retry, confirm, reconcile, export, readExport, purge);
    return new AdminOps(app, list, get, retry, confirm, reconcile, export, readExport, purge, section);
  }

  private static void range(
      List<Problem> problems, Setting<Duration> setting, Duration value, Duration min, Duration max) {
    if (value.compareTo(min) < 0 || value.compareTo(max) > 0) {
      problems.add(Problem.of(ID, setting.key(), "must be " + min + " to " + max + ", was " + value));
    }
  }

  private static <R> Outcome<R> failed(UseCaseResult<ClientEvent> result) {
    if (result instanceof UseCaseResult.Failed<ClientEvent> f) {
      return Outcome.failed(f.error());
    }
    throw new IllegalStateException("not a failure");
  }

  private static ClientId clientIn(OperationRequest<?> request) {
    try {
      ClientId client = new ClientId(request.path(CLIENT));
      if (client.equals(ClientId.PLATFORM)) {
        throw new HttpException(404, "CLIENT_NOT_FOUND", "There is no such client.");
      }
      return client;
    } catch (IllegalArgumentException e) {
      throw new HttpException(404, "CLIENT_NOT_FOUND", "There is no such client.");
    }
  }

  private static Outcome<ClientView> view(ClientRegistry registry, ClientId client)
      throws SQLException {
    registry.forget(client);
    return registry
        .state(client)
        .<Outcome<ClientView>>map(c -> Outcome.ok(ClientView.of(c)))
        .orElseGet(() -> Outcome.failed(404, "CLIENT_NOT_FOUND", "There is no such client."));
  }

  private static Outcome<RunView> accepted(
      ClientRegistry registry, LongRuns runs, Context cx, UseCaseResult<ClientEvent> result)
      throws SQLException {
    if (result instanceof UseCaseResult.Committed<ClientEvent> c && c.event().exportRunId() != null) {
      return runs.accepted(cx, c.event().exportRunId());
    }
    if (result instanceof UseCaseResult.Failed<ClientEvent>) {
      return failed(result);
    }
    return Outcome.failed(409, "NOTHING_TO_EXPORT", "This application exports nothing.");
  }

  private static void bindRoutes(
      Routes routes, Declared declared, ClientRegistry registry, LongRuns runs) {
    Operation<NoBody, RunView> start = declared.startOp;
    Operation<NoBody, ExportView> read = declared.readOp;
    String perm = declared.exportPermission;
    if (start != null && read != null && perm != null) {
      RouteOptions open = RouteOptions.openToHeldClients();
      routes.bind(
          start, r -> accepted(registry, runs, r.context(), registry.startExport(r.context())), open);
      routes.bind(
          read,
          r ->
              registry
                  .latestExport(r.context())
                  .<Outcome<ExportView>>map(Outcome::ok)
                  .orElseGet(() -> Outcome.failed(404, "NOT_FOUND", "There is no export.")),
          open);
      routes.get(
          declared.base + "/client-export/files/{hook}/{name}",
          r -> {
            Context cx = r.context();
            if (!cx.hasPermission(perm)) {
              throw new HttpException(403, "FORBIDDEN", "this needs the permission " + perm);
            }
            return registry.file(cx, r.pathParam("hook"), r.pathParam("name"));
          },
          open);
    }
    AdminOps a = declared.admin;
    if (a == null) {
      return;
    }
    routes.bind(
        a.list(),
        r -> Outcome.ok(new ClientList(registry.readAll().stream().map(ClientView::of).toList())));
    routes.bind(
        a.get(),
        r -> {
          ClientId client = clientIn(r);
          Outcome<ClientView> v = view(registry, client);
          if (v instanceof Outcome.Ok<ClientView> ok) {
            return Outcome.ok(new ClientDetail(ok.value(), registry.proofs(client)));
          }
          return Outcome.failed(404, "CLIENT_NOT_FOUND", "There is no such client.");
        });
    routes.bind(
        a.retry(),
        r -> {
          ClientId client = clientIn(r);
          UseCaseResult<ClientEvent> out = registry.retryTransition(r.context(), client);
          return out instanceof UseCaseResult.Failed<ClientEvent> ? failed(out) : view(registry, client);
        });
    routes.bind(
        a.confirm(),
        r -> {
          ClientId client = clientIn(r);
          if (!client.value().equals(r.body().confirm())) {
            return Outcome.failed(422, "CONFIRMATION_MISMATCH", "Type the client's code to confirm.");
          }
          UseCaseResult<ClientEvent> out = registry.confirmPurgeDate(r.context(), client);
          return out instanceof UseCaseResult.Failed<ClientEvent> ? failed(out) : view(registry, client);
        });
    routes.bind(a.reconcile(), r -> Outcome.ok(registry.reconcile()));
    routes.bind(
        a.export(),
        r -> {
          ClientId client = clientIn(r);
          Context ocx = r.context().forClient(client);
          return accepted(registry, runs, ocx, registry.startExport(ocx));
        });
    routes.bind(
        a.readExport(),
        r ->
            registry
                .latestExport(r.context().forClient(clientIn(r)))
                .<Outcome<ExportView>>map(Outcome::ok)
                .orElseGet(() -> Outcome.failed(404, "NOT_FOUND", "There is no export.")));
    routes.bind(
        a.purge(),
        r -> {
          ClientId client = clientIn(r);
          if (!client.value().equals(r.body().confirm())) {
            return Outcome.failed(422, "CONFIRMATION_MISMATCH", "Type the client's code to confirm.");
          }
          UseCaseResult<ClientEvent> out = registry.purgeWithoutExport(r.context(), client);
          return out instanceof UseCaseResult.Failed<ClientEvent> ? failed(out) : view(registry, client);
        });
    String manage = ClientRegistry.managePermission(a.application());
    routes.get(
        ADMIN_BASE + "/{client}/export/files/{hook}/{name}",
        r -> {
          Context cx = r.context();
          if (!cx.isPlatformOperator() || !cx.hasPermission(manage)) {
            throw new HttpException(403, "FORBIDDEN", "this is for platform operators with " + manage);
          }
          ClientId client;
          try {
            client = new ClientId(r.pathParam("client"));
          } catch (IllegalArgumentException e) {
            throw new HttpException(404, "CLIENT_NOT_FOUND", "There is no such client.");
          }
          return registry.file(cx.forClient(client), r.pathParam("hook"), r.pathParam("name"));
        },
        RouteOptions.requiresContext());
  }
}
