package io.logres.seroni.flowcatalyst;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.auth.PermissionMapper;
import io.logres.seroni.clientlifecycle.ClientRegistry;
import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.http.Routes;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.push.Pushes;
import java.io.PrintStream;
import java.net.URI;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Linear Declare &rarr; Build entry point for the Logres platform integration (module id {@code
 * flowcatalyst}, settings {@code logres.*}): client, receivers, definition catalog, definition sync (and the {@code sync} CLI
 * command), outbox backlog health check, and receiver mounting.
 *
 * <p>The platform is not on the request path, so a platform that cannot be reached at start-up does
 * not stop the application: the failure is logged and the health check reports it. Missing or
 * malformed settings do stop it, but only while {@code logres.enabled} is true.
 *
 * <pre>{@code
 * logres:
 *   base-url: https://platform.example.com
 *   application: orders
 *   client-id: orders-service
 *   client-secret: ...   # from the environment: LOGRES_CLIENT_SECRET
 * }</pre>
 *
 * <p>Every setting is also read under its older key {@code flowcatalyst.<key>} (and from {@code
 * FLOWCATALYST_<KEY>}), with one start-up warning per setting that uses it; a source that gives both
 * spellings fails start-up (config-and-code contract, sections 3.5 and 8a). The legacy keys are removed
 * in a major version.
 */
public final class FlowCatalyst {

  /** The module id. */
  public static final String ID = "flowcatalyst";

  /** The name of the outbox backlog health check. */
  public static final String OUTBOX_CHECK = "outbox";

  /** The CLI command name for syncing definitions. */
  public static final String SYNC_COMMAND = "sync";

  /** {@code logres.enabled}: whether the module talks to the platform at all. */
  public static final Setting<Boolean> ENABLED =
      Setting.bool("logres.enabled")
          .withLegacyKey("flowcatalyst.enabled")
          .withDefault(true)
          .describedAs(
              "Whether the Logres module is active; when false no setting below is needed.");

  /** {@code logres.base-url}: the platform's base URL. */
  public static final Setting<URI> BASE_URL =
      Setting.uri("logres.base-url")
          .withLegacyKey("flowcatalyst.base-url")
          .describedAs("Base URL of the Logres platform. Required while enabled.");

  /** {@code logres.application}: this application's code on the platform. */
  public static final Setting<String> APPLICATION =
      Setting.string("logres.application")
          .withLegacyKey("flowcatalyst.application")
          .describedAs(
              "This application's code on the platform, [a-z][a-z0-9-]*. Required while enabled.");

  /** {@code logres.client-id}: the service account's client id. */
  public static final Setting<String> CLIENT_ID =
      Setting.string("logres.client-id")
          .withLegacyKey("flowcatalyst.client-id")
          .describedAs(
              "OAuth client id of the application's service account. Required while enabled.");

  /** {@code logres.client-secret}: the service account's client secret. */
  public static final Setting<Secret> CLIENT_SECRET =
      Setting.secret("logres.client-secret")
          .withLegacyKey("flowcatalyst.client-secret")
          .describedAs(
              "OAuth client secret of the application's service account. Required while enabled.");

  /** {@code logres.timeout}: the timeout of calls to the platform. */
  public static final Setting<Duration> TIMEOUT =
      Setting.duration("logres.timeout")
          .withLegacyKey("flowcatalyst.timeout")
          .withDefault(Duration.ofSeconds(30))
          .checked(d -> d.isZero() || d.isNegative() ? "must be positive" : null)
          .describedAs("Timeout of requests to the platform.");

  /** {@code logres.subscription-target-base-url}: what path-style subscription targets resolve against. */
  public static final Setting<URI> SUBSCRIPTION_TARGET_BASE_URL =
      Setting.uri("logres.subscription-target-base-url")
          .withLegacyKey("flowcatalyst.subscription-target-base-url")
          .describedAs(
              "Base URL that subscription targets given as a path (/webhooks/orders) resolve against.");

  /** {@code logres.outbox.stale-after}: when the {@code outbox} health check goes down. */
  public static final Setting<Duration> OUTBOX_STALE_AFTER =
      Setting.duration("logres.outbox.stale-after")
          .withLegacyKey("flowcatalyst.outbox.stale-after")
          .withDefault(Duration.ofMinutes(5))
          .describedAs(
              "The 'outbox' health check is down when the oldest undelivered outbox row is older than this.");

  /** {@code logres.receivers.enabled}: whether the receiver routes exist at all. */
  public static final Setting<Boolean> RECEIVERS_ENABLED =
      Setting.bool("logres.receivers.enabled")
          .withLegacyKey("flowcatalyst.receivers.enabled")
          .withDefault(true)
          .describedAs(
              "Mount the receiver routes. False mounts neither /dispatch nor /scheduled-jobs even when"
                  + " handlers are registered (start-up warns). With true, a receiver that has no"
                  + " handler answers 404.");

  /** {@code logres.receivers.path}: where the receiver routes are mounted. */
  public static final Setting<String> RECEIVERS_PATH =
      Setting.string("logres.receivers.path")
          .withLegacyKey("flowcatalyst.receivers.path")
          .withDefault("/fc")
          .describedAs("Path prefix of the receivers: {path}/dispatch and {path}/scheduled-jobs.");

  /** {@code logres.receivers.signing-secret}: the secret the platform signs deliveries with. */
  public static final Setting<Secret> RECEIVERS_SIGNING_SECRET =
      Setting.secret("logres.receivers.signing-secret")
          .withLegacyKey("flowcatalyst.receivers.signing-secret")
          .describedAs(
              "The shared signing secret of the service account that signs deliveries to this application;"
                  + " used by each receiver without its own. Required for a receiver with handlers"
                  + " when require-signature is true and it has no secret of its own.");

  /** {@code logres.receivers.bearer-token}: an optional second gate on deliveries. */
  public static final Setting<Secret> RECEIVERS_BEARER_TOKEN =
      Setting.secret("logres.receivers.bearer-token")
          .withLegacyKey("flowcatalyst.receivers.bearer-token")
          .describedAs(
              "Shared bearer token; when set, deliveries must also carry 'Authorization: Bearer <token>' (AND-ed with the signature).");

  /** {@code logres.receivers.dispatch.signing-secret}: overrides the shared secret for dispatch jobs. */
  public static final Setting<Secret> RECEIVERS_DISPATCH_SIGNING_SECRET =
      Setting.secret("logres.receivers.dispatch.signing-secret")
          .withLegacyKey("flowcatalyst.receivers.dispatch.signing-secret")
          .describedAs(
              "Signing secret for deliveries to the dispatch receiver (the subscription's or"
                  + " connection's service account). Falls back to logres.receivers.signing-secret.");

  /** {@code logres.receivers.dispatch.bearer-token}: overrides the shared bearer token for dispatch jobs. */
  public static final Setting<Secret> RECEIVERS_DISPATCH_BEARER_TOKEN =
      Setting.secret("logres.receivers.dispatch.bearer-token")
          .withLegacyKey("flowcatalyst.receivers.dispatch.bearer-token")
          .describedAs(
              "Bearer token for the dispatch receiver. Falls back to logres.receivers.bearer-token.");

  /** {@code logres.receivers.scheduled-jobs.signing-secret}: overrides the shared secret for scheduled jobs. */
  public static final Setting<Secret> RECEIVERS_JOBS_SIGNING_SECRET =
      Setting.secret("logres.receivers.scheduled-jobs.signing-secret")
          .withLegacyKey("flowcatalyst.receivers.scheduled-jobs.signing-secret")
          .describedAs(
              "Signing secret for deliveries to the scheduled-job receiver (the application's service"
                  + " account). Falls back to logres.receivers.signing-secret.");

  /** {@code logres.receivers.scheduled-jobs.bearer-token}: overrides the shared bearer token for scheduled jobs. */
  public static final Setting<Secret> RECEIVERS_JOBS_BEARER_TOKEN =
      Setting.secret("logres.receivers.scheduled-jobs.bearer-token")
          .withLegacyKey("flowcatalyst.receivers.scheduled-jobs.bearer-token")
          .describedAs(
              "Bearer token for the scheduled-job receiver. Falls back to logres.receivers.bearer-token.");

  /** {@code logres.receivers.require-signature}: whether unsigned deliveries are refused. */
  public static final Setting<Boolean> RECEIVERS_REQUIRE_SIGNATURE =
      Setting.bool("logres.receivers.require-signature")
          .withLegacyKey("flowcatalyst.receivers.require-signature")
          .withDefault(true)
          .describedAs(
              "Refuse unsigned deliveries. False accepts them (start-up logs a warning).");

  /** {@code logres.receivers.dispatch-timeout}: how long a dispatch handler may run. */
  public static final Setting<Duration> RECEIVERS_DISPATCH_TIMEOUT =
      Setting.duration("logres.receivers.dispatch-timeout")
          .withLegacyKey("flowcatalyst.receivers.dispatch-timeout")
          .withDefault(Duration.ofSeconds(25))
          .describedAs(
              "How long a dispatch-job handler may run before it is interrupted and the platform is"
                  + " answered 503. Keep it below the job's timeout (platform default 30s).");

  /** {@code logres.receivers.job-timeout}: how long a scheduled job may run by default. */
  public static final Setting<Duration> RECEIVERS_JOB_TIMEOUT =
      Setting.duration("logres.receivers.job-timeout")
          .withLegacyKey("flowcatalyst.receivers.job-timeout")
          .withDefault(Duration.ofMinutes(10))
          .describedAs(
              "How long a scheduled job may run when its firing has no timeoutSeconds; then its"
                  + " thread is interrupted and a tracked job is reported as failed.");

  /** {@code logres.receivers.job-lock-lease}: the lease of the scheduled-job overlap lock. */
  public static final Setting<Duration> RECEIVERS_JOB_LOCK_LEASE =
      Setting.duration("logres.receivers.job-lock-lease")
          .withLegacyKey("flowcatalyst.receivers.job-lock-lease")
          .withDefault(Duration.ofMinutes(10))
          .describedAs(
              "Lease of the scheduled-job overlap lock, refreshed every third of it while the job"
                  + " runs: how long a crashed run blocks the next one.");

  /** {@code logres.receivers.completion-retry-delay}: the first wait before retrying a completion. */
  public static final Setting<Duration> RECEIVERS_COMPLETION_RETRY_DELAY =
      Setting.duration("logres.receivers.completion-retry-delay")
          .withLegacyKey("flowcatalyst.receivers.completion-retry-delay")
          .withDefault(Duration.ofSeconds(1))
          .describedAs(
              "Wait before the first retry of a failed scheduled-job completion call; it doubles"
                  + " for each of the 3 retries.");

  /** {@code logres.receivers.once-retention}: how long {@code fw_dispatch_once} rows are kept. */
  public static final Setting<Duration> RECEIVERS_ONCE_RETENTION =
      Setting.duration("logres.receivers.once-retention")
          .withLegacyKey("flowcatalyst.receivers.once-retention")
          .withDefault(Duration.ofDays(30))
          .describedAs(
              "How long DispatchDelivery.once keeps its records; older rows are purged. Keep it longer"
                  + " than the platform can redeliver a job.");

  /** {@code logres.receivers.once-purge-interval}: how often old {@code fw_dispatch_once} rows are purged. */
  public static final Setting<Duration> RECEIVERS_ONCE_PURGE_INTERVAL =
      Setting.duration("logres.receivers.once-purge-interval")
          .withLegacyKey("flowcatalyst.receivers.once-purge-interval")
          .withDefault(Duration.ofHours(1))
          .describedAs("How often the background purge of old fw_dispatch_once rows runs.");

  /** {@code logres.sync.on-boot}: whether start-up also syncs definitions. */
  public static final Setting<Boolean> SYNC_ON_BOOT =
      Setting.bool("logres.sync.on-boot")
          .withLegacyKey("flowcatalyst.sync.on-boot")
          .withDefault(false)
          .describedAs(
              "Sync definitions to the platform at start-up. Normally the deploy runs 'sync' instead.");

  private static final Logger LOG = LoggerFactory.getLogger(FlowCatalyst.class);
  private static final String SYNC_USAGE = "usage: sync [--dry-run]";

  private FlowCatalyst() {}

  /**
   * Declares all {@code logres.*} settings, the {@code fw_dispatch_once} migration, and the
   * {@code sync} CLI command.
   */
  public static Declared declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("logres");
    d.claimLegacyComponent("flowcatalyst");
    d.declare(ENABLED);
    d.declare(BASE_URL);
    d.declare(APPLICATION);
    d.declare(CLIENT_ID);
    d.declare(CLIENT_SECRET);
    d.declare(TIMEOUT);
    d.declare(SUBSCRIPTION_TARGET_BASE_URL);
    d.declare(SYNC_ON_BOOT);
    d.declare(OUTBOX_STALE_AFTER);
    d.declare(RECEIVERS_ENABLED);
    d.declare(RECEIVERS_PATH);
    d.declare(RECEIVERS_SIGNING_SECRET);
    d.declare(RECEIVERS_BEARER_TOKEN);
    d.declare(RECEIVERS_DISPATCH_SIGNING_SECRET);
    d.declare(RECEIVERS_DISPATCH_BEARER_TOKEN);
    d.declare(RECEIVERS_JOBS_SIGNING_SECRET);
    d.declare(RECEIVERS_JOBS_BEARER_TOKEN);
    d.declare(RECEIVERS_REQUIRE_SIGNATURE);
    d.declare(RECEIVERS_DISPATCH_TIMEOUT);
    d.declare(RECEIVERS_JOB_TIMEOUT);
    d.declare(RECEIVERS_JOB_LOCK_LEASE);
    d.declare(RECEIVERS_COMPLETION_RETRY_DELAY);
    d.declare(RECEIVERS_ONCE_RETENTION);
    d.declare(RECEIVERS_ONCE_PURGE_INTERVAL);
    MigrationSet.contribute(d, FlowCatalyst.class, "db/migration/flowcatalyst");
    d.command(SYNC_COMMAND, "Sync application definitions to the Logres platform.");
    return new Declared(d);
  }

  /** Starts a linear builder for the FlowCatalyst service. */
  public static Builder builder(Boot boot) {
    return new Builder(boot);
  }

  static PlatformClient buildClient(Config config) {
    if (!config.get(ENABLED)) {
      return PlatformClient.disabled();
    }
    List<Problem> problems = new ArrayList<>();
    Optional<URI> baseUrl = config.find(BASE_URL);
    Optional<String> application = config.find(APPLICATION);
    Optional<String> clientId = config.find(CLIENT_ID);
    Optional<Secret> clientSecret = config.find(CLIENT_SECRET);
    Duration timeout = config.get(TIMEOUT);

    require(problems, BASE_URL, baseUrl.isPresent());
    require(problems, APPLICATION, application.isPresent());
    require(problems, CLIENT_ID, clientId.isPresent());
    require(problems, CLIENT_SECRET, clientSecret.isPresent());
    baseUrl.ifPresent(
        u -> {
          String scheme = u.getScheme();
          if (!("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
              || u.getHost() == null) {
            problems.add(
                Problem.of(ID, BASE_URL.key(), "must be an absolute http or https URL"));
          }
        });
    if (timeout.isZero() || timeout.isNegative()) {
      problems.add(Problem.of(ID, TIMEOUT.key(), "must be positive"));
    }
    ApplicationCode code = null;
    if (application.isPresent()) {
      try {
        code = new ApplicationCode(application.get());
      } catch (IllegalArgumentException e) {
        problems.add(Problem.of(ID, APPLICATION.key(), "must match [a-z][a-z0-9-]*"));
      }
    }
    if (!problems.isEmpty() || code == null) {
      throw new StartupException(problems);
    }
    return PlatformClient.create(
        baseUrl.orElseThrow(),
        code,
        clientId.orElseThrow(),
        clientSecret.orElseThrow(),
        timeout,
        config.find(SUBSCRIPTION_TARGET_BASE_URL).orElse(null));
  }

  private static void require(List<Problem> problems, Setting<?> setting, boolean present) {
    if (!present) {
      problems.add(Problem.of(ID, setting.key(), "required while logres.enabled is true"));
    }
  }

  /** Declaration-phase handle returned by {@link #declare(App)}. */
  public static final class Declared {
    private final Declarer declarer;

    private Declared(Declarer declarer) {
      this.declarer = declarer;
    }

    public Declarer declarer() {
      return declarer;
    }

    /** Convenience accessor for declaring platform definitions on this module. */
    public Definitions definitions() {
      return Definitions.in(declarer);
    }
  }

  /** Built FlowCatalyst platform integration returned by {@link Builder#build()}. */
  public static final class Service {
    private final Boot boot;
    private final PlatformClient client;
    private final Receivers receivers;
    private final DefinitionCatalog catalog;
    private final DefinitionSync sync;

    private Service(
        Boot boot,
        PlatformClient client,
        Receivers receivers,
        DefinitionCatalog catalog,
        DefinitionSync sync) {
      this.boot = boot;
      this.client = client;
      this.receivers = receivers;
      this.catalog = catalog;
      this.sync = sync;
    }

    public PlatformClient client() {
      return client;
    }

    public Receivers receivers() {
      return receivers;
    }

    public DefinitionCatalog catalog() {
      return catalog;
    }

    /**
     * The application's declared job types (write-path contract section 7b), sorted by code, one
     * entry per code: those its definitions declare ({@link Definitions#jobTypes}; none while the
     * module is disabled, since nothing is validated then) and those its receivers take ({@link
     * Receivers#onJob}). Complete once the receivers are sealed, when {@code boot} has run.
     *
     * @return the entries, each with its code, payload class name, declaring module and endpoints
     */
    public List<JobTypeEntry> jobTypes() {
      return receivers.jobTypeList();
    }

    public DefinitionSync sync() {
      return sync;
    }

    /** Connects {@link LongRuns} to the platform's {@code long-runs} dispatch receiver. */
    public Service serveLongRuns(LongRuns runs) {
      LongRunReceiver.mount(boot, client, receivers, runs);
      return this;
    }

    /** Connects {@link ClientRegistry} to the platform's {@code client-lifecycle} dispatch receiver. */
    public Service serveClientLifecycle(ClientRegistry registry) {
      ClientLifecycleReceiver.mount(boot, client, receivers, registry);
      return this;
    }

    /** Registers a mail-outcomes handler on {@code endpoint}. */
    public Service serveMailOutcomes(String endpoint, MailOutcomes.Handler handler) {
      MailOutcomes.mount(receivers, endpoint, handler);
      return this;
    }
  }

  /** Linear builder for {@link Service}. */
  public static final class Builder {
    private final Boot boot;
    private @Nullable Database database;
    private @Nullable Routes routes;
    private @Nullable Locks locks;
    private AdminDefinitions.Options adminRole = AdminDefinitions.Options.DEFAULTS;
    private @Nullable PermissionMapper permissionMapping;
    private @Nullable Pushes pushes;

    private Builder(Boot boot) {
      this.boot = boot;
    }

    public Builder database(@Nullable Database database) {
      this.database = database;
      return this;
    }

    public Builder routes(@Nullable Routes routes) {
      this.routes = routes;
      return this;
    }

    public Builder locks(@Nullable Locks locks) {
      this.locks = locks;
      return this;
    }

    /**
     * Hands over the push module whose topic rules and ticket keys the sync sends the push gateway
     * (category {@link DefinitionSync.Category#PUSH}), by the {@code sync} command and, when {@code
     * flowcatalyst.sync.on-boot} is set, at start-up. With the module disabled they are not synced
     * (one warning at start-up).
     *
     * @param pushes the push module, or null for none
     * @return this builder
     */
    public Builder pushes(@Nullable Pushes pushes) {
      this.pushes = pushes;
      return this;
    }

    public Builder permissionMapping(@Nullable PermissionMapper mapping) {
      this.permissionMapping = mapping;
      return this;
    }

    public Builder adminRoleName(String name) {
      this.adminRole =
          new AdminDefinitions.Options(name, adminRole.displayName(), adminRole.withoutRole());
      return this;
    }

    public Builder adminRoleDisplayName(String text) {
      this.adminRole =
          new AdminDefinitions.Options(adminRole.roleName(), text, adminRole.withoutRole());
      return this;
    }

    public Builder withoutAdminRole() {
      this.adminRole =
          new AdminDefinitions.Options(adminRole.roleName(), adminRole.displayName(), true);
      return this;
    }

    public Service build() {
      Config config = boot.config();
      Receivers receivers =
          new Receivers(
              config.find(SUBSCRIPTION_TARGET_BASE_URL).orElse(null),
              config.get(RECEIVERS_PATH));
      PlatformClient client = buildClient(config);
      List<AdminSection> sections = Admin.sections(boot);
      OperatorsOnlyGuard guard = OperatorsOnlyGuard.of(sections, permissionMapping);
      DefinitionCatalog catalog = buildCatalog(boot, config, client, guard, sections, adminRole);
      receivers.declareJobTypes(catalog.jobTypes());
      DefinitionSync sync =
          new DefinitionSync(
              client,
              catalog,
              () ->
                  new JobTargets(
                      config.find(SUBSCRIPTION_TARGET_BASE_URL).orElse(null),
                      config.get(RECEIVERS_ENABLED),
                      receivers.hasJobHandlers(),
                      config.get(RECEIVERS_PATH)),
              guard,
              boot.contributions(FlagDefinition.class),
              boot.contributions(PlatformMetering.MeterDefinition.class),
              boot.contributions(PlatformMail.MailTypeDefinition.class),
              boot.contributions(PlatformResources.ResourceSource.class),
              config,
              pushes);

      boot.command(
          new Boot.BootCommand() {
            @Override
            public String name() {
              return SYNC_COMMAND;
            }

            @Override
            public String description() {
              return "Sync application definitions to the Logres platform.";
            }

            @Override
            public int run(List<String> args, PrintStream out) {
              DefinitionSync.Mode mode = DefinitionSync.Mode.APPLY;
              for (String arg : args) {
                if ("--dry-run".equals(arg)) {
                  mode = DefinitionSync.Mode.DRY_RUN;
                } else {
                  out.println("unknown argument: " + arg);
                  out.println(SYNC_USAGE);
                  return 2;
                }
              }
              if (!client.isEnabled()) {
                out.println("logres is disabled (logres.enabled=false); nothing to sync");
                return 2;
              }
              try {
                SyncReport report = sync.run(mode);
                report.describe().forEach(out::println);
                out.println(
                    mode == DefinitionSync.Mode.DRY_RUN
                        ? "dry run: nothing was sent"
                        : "sync complete");
                return 0;
              } catch (SyncException e) {
                e.report().describe().forEach(out::println);
                out.println("sync failed");
                return 1;
              }
            }
          });

      if (!client.isEnabled()) {
        LOG.info("logres is disabled (logres.enabled=false)");
        if (pushes != null) {
          LOG.warn(
              "logres is disabled (logres.enabled=false): the push rules and ticket keys are not synced to the push gateway");
        }
        boot.onStarted(ID, () -> ReceiverMount.open(boot, client, receivers, locks));
        return new Service(boot, client, receivers, catalog, sync);
      }

      boot.health()
          .add(
              ID,
              () -> {
                client.verifyCredentials();
                if (receivers.isReady()
                    && (receivers.hasDispatchHandlers() || receivers.hasJobHandlers())) {
                  client.servicePrincipal();
                }
              },
              Criticality.INFORMATIONAL);
      addOutboxCheck(boot, database);
      ScheduledJobRunner runner = ReceiverMount.mount(boot, client, receivers, routes, locks);
      OncePurge purge = ReceiverMount.startOncePurge(boot, database, locks);
      Thread.ofVirtual()
          .name("flowcatalyst-first-token")
          .start(
              () -> {
                try {
                  client.verifyCredentials();
                  LOG.info("logres: platform reachable, credentials accepted");
                } catch (RuntimeException e) {
                  LOG.warn(
                      "logres: platform not usable at start-up ({}); the application continues"
                          + " and the '{}' health check reports it",
                      e.getMessage(),
                      ID);
                }
              });

      boot.onStarted(
          ID,
          () -> {
            ReceiverMount.open(boot, client, receivers, locks);
            if (!config.get(SYNC_ON_BOOT)) {
              return;
            }
            try {
              sync.run(DefinitionSync.Mode.APPLY);
            } catch (SyncException e) {
              LOG.error(
                  "logres: sync on boot failed; the application continues. {}",
                  e.getMessage());
            } catch (RuntimeException e) {
              LOG.error("logres: sync on boot failed; the application continues", e);
            }
          });
      boot.onShutdown(
          ID,
          () -> {
            if (purge != null) {
              purge.stop(boot.shutdownDrain());
            }
            if (runner != null) {
              runner.stop(boot.shutdownDrain());
            }
          });

      return new Service(boot, client, receivers, catalog, sync);
    }

    private static DefinitionCatalog buildCatalog(
        Boot boot,
        Config config,
        PlatformClient client,
        OperatorsOnlyGuard guard,
        List<AdminSection> sections,
        AdminDefinitions.Options adminRole) {
      List<Definitions.Contribution> contributions =
          new ArrayList<>(boot.contributions(Definitions.Contribution.class));
      contributions.addAll(
          AdminDefinitions.contributions(sections, List.copyOf(contributions), adminRole));
      List<Problem> guarded = new ArrayList<>(AdminDefinitions.problems(adminRole));
      guarded.addAll(guard.problems(contributions));
      if (adminRole.withoutRole() && !sections.isEmpty()) {
        String warning = guard.consoleViewWarning(contributions);
        if (warning != null) {
          LOG.warn(warning);
        }
      }
      if (!client.isEnabled()) {
        if (!guarded.isEmpty()) {
          throw new StartupException(guarded);
        }
        return DefinitionCatalog.empty();
      }
      String appCode = client.application().value();
      for (ApplicationEventType t : boot.contributions(ApplicationEventType.class)) {
        Definition.EventType def = t.definition(appCode);
        boolean already = false;
        for (Definitions.Contribution c : contributions) {
          already |= c.definition() instanceof Definition.EventType e && e.code().equals(def.code());
        }
        if (!already) {
          contributions.add(new Definitions.Contribution(t.module(), def));
        }
      }
      String receiversPath = config.get(RECEIVERS_PATH);
      contributions.addAll(MailOutcomes.subscriptions(boot, receiversPath));
      for (ApplicationSubscription s : boot.contributions(ApplicationSubscription.class)) {
        contributions.add(new Definitions.Contribution(s.module(), s.definition(receiversPath)));
      }
      List<Problem> problems = new ArrayList<>();
      List<PlatformMail.MailTypeDefinition> mailTypes =
          boot.contributions(PlatformMail.MailTypeDefinition.class);
      if (!mailTypes.isEmpty()) {
        problems.addAll(PlatformMail.problems(mailTypes, appCode));
      }
      DefinitionCatalog catalog = null;
      try {
        catalog =
            DefinitionCatalog.build(
                contributions,
                client.application(),
                config.find(SUBSCRIPTION_TARGET_BASE_URL).isPresent());
      } catch (StartupException e) {
        problems.addAll(e.problems());
      }
      problems.addAll(guarded);
      if (!problems.isEmpty() || catalog == null) {
        throw new StartupException(problems);
      }
      return catalog;
    }

    private static void addOutboxCheck(Boot boot, @Nullable Database db) {
      Duration staleAfter = boot.config().get(OUTBOX_STALE_AFTER);
      if (staleAfter.isZero() || staleAfter.isNegative()) {
        throw new StartupException(
            List.of(Problem.of(ID, OUTBOX_STALE_AFTER.key(), "must be positive")));
      }
      if (db == null) {
        LOG.debug("logres: no database instance, so no '{}' health check", OUTBOX_CHECK);
        return;
      }
      boolean present;
      try {
        present = db.tableExists(OutboxHealthCheck.TABLE);
      } catch (SQLException e) {
        LOG.warn(
            "logres: could not look for table {} in database instance '{}': {}",
            OutboxHealthCheck.TABLE,
            db.name(),
            e.getMessage());
        present = true;
      }
      if (!present) {
        LOG.info(
            "logres: database instance '{}' has no {} table, so no '{}' health check",
            db.name(),
            OutboxHealthCheck.TABLE,
            OUTBOX_CHECK);
        return;
      }
      boot.health()
          .add(
              OUTBOX_CHECK,
              new OutboxHealthCheck(db, staleAfter, boot.clock()),
              Criticality.INFORMATIONAL);
    }
  }
}
