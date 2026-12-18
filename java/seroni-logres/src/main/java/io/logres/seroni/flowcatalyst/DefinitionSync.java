package io.logres.seroni.flowcatalyst;

import io.logres.seroni.config.Config;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.push.Pushes;
import io.logres.sdk.sync.DefinitionSyncException;
import io.logres.sdk.sync.Definitions.DefinitionSet;
import io.logres.sdk.sync.SyncOptions;
import io.logres.sdk.sync.SyncOptions.SyncCategory;
import io.logres.sdk.sync.SyncResult;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Function;
import java.util.function.Supplier;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Pushes the application's {@linkplain DefinitionCatalog definitions} to the platform with the
 * SDK's synchronizer. Idempotent: running it twice leaves the platform unchanged.
 *
 * <p>Categories are synced one at a time, in dependency order, and a failure in one does not stop
 * the next: {@link #run} attempts every category and then throws {@link SyncException} carrying the
 * full report. The sync never asks the platform to remove definitions that are no longer declared
 * (the SDK's {@code removeUnlisted} flag stays off); deleting is an operator action.
 *
 * <p>Order: roles (which carry the permissions), event types, connections, dispatch pools,
 * subscriptions (they refer to the three before them), processes, scheduled jobs, documentation,
 * then (with a push module handed to the flowcatalyst module) the push rules and ticket keys.
 */
public final class DefinitionSync {

  private static final Logger LOG = LoggerFactory.getLogger(DefinitionSync.class);

  /** Whether {@link #run} writes to the platform. */
  public enum Mode {
    /** Send every category to the platform. */
    APPLY,
    /**
     * Send nothing: validate and report what would be sent. The platform offers no preview, so a
     * dry run cannot say what would be created, updated or deleted, and does not contact the
     * platform at all.
     */
    DRY_RUN
  }

  /** A category of definitions, synced by one platform call (or one per client scope). */
  public enum Category {
    /** Roles, carrying the permissions they grant. */
    ROLES,
    /** Event types. */
    EVENT_TYPES,
    /** Mail message types declared on {@code Mails} with {@link PlatformMail#sync()}. */
    MAIL_TYPES,
    /** Connections. */
    CONNECTIONS,
    /** Dispatch pools. */
    DISPATCH_POOLS,
    /** Subscriptions. */
    SUBSCRIPTIONS,
    /** Processes. */
    PROCESSES,
    /** Scheduled jobs. */
    SCHEDULED_JOBS,
    /** Documentation pages, sent only when at least one page is declared. */
    DOCS,
    /**
     * The push gateway's topic rules and the JWKS of the ticket keys, declared on {@code Pushes}
     * and handed over with {@code FlowCatalyst.Builder#pushes}; synced after the definitions.
     */
    PUSH,
    /** Feature flags declared via {@code Flags}. */
    FLAGS,
    /** Meters declared on {@code Meters} with {@link PlatformMetering#declare}. */
    METERS,
    /**
     * The MCP endpoint as the application's protected resource, declared on {@code Mcp} with
     * {@link PlatformResources#sync()}; synced last (MCP contract section 4.5).
     */
    RESOURCES
  }

  private record Step(
      Category category,
      List<String> codes,
      @Nullable SyncCategory sdk,
      @Nullable Function<SyncResult, SyncResult.Category> pick) {}

  private final PlatformClient client;
  private final DefinitionCatalog catalog;
  private final Supplier<JobTargets> jobTargets;
  private final OperatorsOnlyGuard guard;
  private final List<FlagDefinition> flagDefinitions;
  private final List<PlatformMetering.MeterDefinition> meters;
  private final List<PlatformMail.MailTypeDefinition> mailTypes;
  private final List<PlatformResources.ResourceSource> resources;
  private final @Nullable Config config;
  private final @Nullable Pushes pushes;

  DefinitionSync(PlatformClient client, DefinitionCatalog catalog, Supplier<JobTargets> jobTargets) {
    this(client, catalog, jobTargets, OperatorsOnlyGuard.NONE, List.of());
  }

  DefinitionSync(PlatformClient client, DefinitionCatalog catalog, Supplier<JobTargets> jobTargets, OperatorsOnlyGuard guard) {
    this(client, catalog, jobTargets, guard, List.of());
  }

  DefinitionSync(
      PlatformClient client,
      DefinitionCatalog catalog,
      Supplier<JobTargets> jobTargets,
      OperatorsOnlyGuard guard,
      List<FlagDefinition> flagDefinitions) {
    this(client, catalog, jobTargets, guard, flagDefinitions, List.of(), List.of());
  }

  DefinitionSync(
      PlatformClient client,
      DefinitionCatalog catalog,
      Supplier<JobTargets> jobTargets,
      OperatorsOnlyGuard guard,
      List<FlagDefinition> flagDefinitions,
      List<PlatformMetering.MeterDefinition> meters,
      List<PlatformMail.MailTypeDefinition> mailTypes) {
    this(client, catalog, jobTargets, guard, flagDefinitions, meters, mailTypes, List.of(), null);
  }

  DefinitionSync(
      PlatformClient client,
      DefinitionCatalog catalog,
      Supplier<JobTargets> jobTargets,
      OperatorsOnlyGuard guard,
      List<FlagDefinition> flagDefinitions,
      List<PlatformMetering.MeterDefinition> meters,
      List<PlatformMail.MailTypeDefinition> mailTypes,
      List<PlatformResources.ResourceSource> resources,
      @Nullable Config config) {
    this(client, catalog, jobTargets, guard, flagDefinitions, meters, mailTypes, resources, config, null);
  }

  DefinitionSync(
      PlatformClient client,
      DefinitionCatalog catalog,
      Supplier<JobTargets> jobTargets,
      OperatorsOnlyGuard guard,
      List<FlagDefinition> flagDefinitions,
      List<PlatformMetering.MeterDefinition> meters,
      List<PlatformMail.MailTypeDefinition> mailTypes,
      List<PlatformResources.ResourceSource> resources,
      @Nullable Config config,
      @Nullable Pushes pushes) {
    this.pushes = pushes;
    this.resources = List.copyOf(resources);
    this.config = config;
    this.client = client;
    this.catalog = catalog;
    this.jobTargets = jobTargets;
    this.guard = guard;
    this.flagDefinitions = List.copyOf(flagDefinitions);
    this.meters = List.copyOf(meters);
    this.mailTypes = List.copyOf(mailTypes);
  }

  /**
   * Syncs every category.
   *
   * @param mode {@link Mode#APPLY} to write, {@link Mode#DRY_RUN} to only report
   * @return one result per category
   * @throws SyncException when any category failed, after every category was attempted
   * @throws IllegalStateException when the flowcatalyst module is disabled, or when a client-managed
   *     role holds the permission of an operators-only admin section (nothing is sent)
   */
  public SyncReport run(Mode mode) {
    // the same refusal as start-up, which makes it first; this holds the sync itself to it
    List<io.logres.seroni.core.Problem> refused = guard.problems(catalog);
    if (!refused.isEmpty()) {
      throw new IllegalStateException(
          "flowcatalyst: the definitions are not sent: "
              + refused.stream().map(io.logres.seroni.core.Problem::message).collect(java.util.stream.Collectors.joining("; ")));
    }
    if (!client.isEnabled()) {
      throw new IllegalStateException("the flowcatalyst module is disabled (flowcatalyst.enabled)");
    }
    warnAboutUnusedPermissions();
    DefinitionSet set = SdkMapping.toSet(client.application().value(), catalog, jobTargets.get());
    List<CategoryResult> results = new ArrayList<>();
    for (Step step : steps()) {
      CategoryResult result = mode == Mode.DRY_RUN ? dryRun(step) : apply(step, set);
      LOG.info("sync {}", result.describe());
      results.add(result);
      if (step.category() == Category.EVENT_TYPES && !mailTypes.isEmpty()) {
        // after the event types, as in Go; nothing is sent when no mail type is declared
        CategoryResult mailResult = PlatformMail.syncCategory(client, mailTypes, mode);
        LOG.info("sync {}", mailResult.describe());
        results.add(mailResult);
      }
    }
    Pushes push = pushes;
    if (push != null) {
      // after the definitions, as in Go; the keys go even when no rule is declared
      CategoryResult pushResult = PlatformPush.syncCategory(client, push, mode);
      LOG.info("sync {}", pushResult.describe());
      results.add(pushResult);
    }
    if (!flagDefinitions.isEmpty()) {
      CategoryResult flagResult = PlatformFlags.syncCategory(client, flagDefinitions, mode);
      LOG.info("sync {}", flagResult.describe());
      results.add(flagResult);
    }
    if (!meters.isEmpty()) {
      // after the flags, as in Go; nothing is sent when no meter is declared
      CategoryResult meterResult = PlatformMetering.syncCategory(client, meters, mode);
      LOG.info("sync {}", meterResult.describe());
      results.add(meterResult);
    }
    Config cfg = config;
    if (!resources.isEmpty() && cfg != null) {
      // last, as in Go; nothing is sent while the endpoint is disabled
      CategoryResult resourceResult = PlatformResources.syncCategory(client, cfg, resources.getFirst(), mode);
      LOG.info("sync {}", resourceResult.describe());
      results.add(resourceResult);
    }
    SyncReport report = new SyncReport(mode, results);
    if (report.hasFailures()) {
      throw new SyncException(report);
    }
    return report;
  }

  private List<Step> steps() {
    return List.of(
        new Step(
            Category.ROLES,
            catalog.roles().stream().map(Definition.Role::name).toList(),
            SyncCategory.ROLES,
            SyncResult::roles),
        new Step(
            Category.EVENT_TYPES,
            catalog.eventTypes().stream().map(Definition.EventType::code).toList(),
            SyncCategory.EVENT_TYPES,
            SyncResult::eventTypes),
        new Step(
            Category.CONNECTIONS,
            catalog.connections().stream().map(Definition.Connection::code).toList(),
            SyncCategory.CONNECTIONS,
            SyncResult::connections),
        new Step(
            Category.DISPATCH_POOLS,
            catalog.dispatchPools().stream().map(Definition.DispatchPool::code).toList(),
            SyncCategory.DISPATCH_POOLS,
            SyncResult::dispatchPools),
        new Step(
            Category.SUBSCRIPTIONS,
            catalog.subscriptions().stream().map(Definition.Subscription::code).toList(),
            SyncCategory.SUBSCRIPTIONS,
            SyncResult::subscriptions),
        new Step(
            Category.PROCESSES,
            catalog.processes().stream().map(Definition.Process::code).toList(),
            SyncCategory.PROCESSES,
            SyncResult::processes),
        new Step(
            Category.SCHEDULED_JOBS,
            catalog.scheduledJobs().stream().map(Definition.ScheduledJob::code).toList(),
            SyncCategory.SCHEDULED_JOBS,
            SyncResult::scheduledJobs),
        new Step(
            Category.DOCS,
            catalog.docs().stream().map(Definition.Doc::slug).toList(),
            SyncCategory.DOCS,
            SyncResult::docs));
  }

  private static CategoryResult dryRun(Step step) {
    if (step.codes().isEmpty()) {
      return new CategoryResult(step.category(), CategoryResult.Outcome.SKIPPED, 0, 0, 0, 0, List.of(), null);
    }
    return new CategoryResult(
        step.category(), CategoryResult.Outcome.WOULD_SYNC, step.codes().size(), 0, 0, 0, step.codes(), null);
  }

  private CategoryResult apply(Step step, DefinitionSet set) {
    if (step.codes().isEmpty()) {
      return new CategoryResult(step.category(), CategoryResult.Outcome.SKIPPED, 0, 0, 0, 0, List.of(), null);
    }
    SyncCategory sdkCategory = step.sdk();
    Function<SyncResult, SyncResult.Category> pick = step.pick();
    if (sdkCategory == null || pick == null) {
      throw new IllegalStateException("no SDK category for " + step.category());
    }
    Set<SyncCategory> skip = new HashSet<>(EnumSet.allOf(SyncCategory.class));
    skip.remove(sdkCategory);
    SyncOptions options = new SyncOptions(false, Set.copyOf(skip));
    try {
      return fromSdk(step, pick.apply(client.sdk().definitions().sync(set, options)));
    } catch (DefinitionSyncException e) {
      SyncResult partial = e.result();
      if (partial != null) {
        return fromSdk(step, pick.apply(partial));
      }
      return failed(step, e);
    } catch (RuntimeException e) {
      return failed(step, e);
    }
  }

  private static CategoryResult fromSdk(Step step, SyncResult.Category sdk) {
    return switch (sdk) {
      case SyncResult.Category.Synced s ->
          new CategoryResult(
              step.category(),
              CategoryResult.Outcome.SYNCED,
              step.codes().size(),
              s.created(),
              s.updated(),
              s.deleted(),
              s.syncedCodes(),
              null);
      case SyncResult.Category.Failed f ->
          new CategoryResult(
              step.category(),
              CategoryResult.Outcome.FAILED,
              step.codes().size(),
              f.created(),
              f.updated(),
              f.deleted(),
              f.syncedCodes(),
              f.error());
      case SyncResult.Category.PushSynced p ->
          new CategoryResult(
              step.category(),
              CategoryResult.Outcome.SYNCED,
              step.codes().size(),
              p.created(),
              p.updated(),
              p.deleted(),
              p.syncedPatterns(),
              null);
      case SyncResult.Category.Skipped s ->
          new CategoryResult(step.category(), CategoryResult.Outcome.SKIPPED, 0, 0, 0, 0, List.of(), null);
    };
  }

  private static CategoryResult failed(Step step, RuntimeException e) {
    String message = e.getMessage();
    return new CategoryResult(
        step.category(),
        CategoryResult.Outcome.FAILED,
        step.codes().size(),
        0,
        0,
        0,
        List.of(),
        message == null ? e.getClass().getSimpleName() : message);
  }

  /** Permissions reach the platform only through roles, so one no role grants is lost. */
  private void warnAboutUnusedPermissions() {
    Set<String> granted = new HashSet<>();
    for (Definition.Role role : catalog.roles()) {
      role.permissions().forEach(p -> granted.add(p.toLowerCase(java.util.Locale.ROOT)));
    }
    for (Definition.Permission p : catalog.permissions()) {
      if (!granted.contains(p.code())) {
        LOG.warn(
            "sync: permission '{}' is declared but no role grants it; permissions reach the"
                + " platform only through roles, so it is not sent",
            p.code());
      }
    }
  }
}
