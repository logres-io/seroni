package io.logres.seroni.flowcatalyst;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.JobType;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * Where modules register handlers for what the platform delivers to this application, in
 * {@code boot} (flowcatalyst contract, section 4). Provided by {@link FlowCatalyst}, which mounts
 * the receiver routes under {@code flowcatalyst.receivers.path} (default {@code /fc}).
 *
 * <pre>{@code
 * Receivers receivers = app.get(Receivers.class);
 * receivers.onDispatch("orders:billing:invoice:created", (ctx, delivery) -> DispatchResult.ack());
 * receivers.onDispatch("orders:billing:*", (ctx, delivery) -> DispatchResult.defer());
 * receivers.onScheduledJob("nightly-export", (ctx, firing) -> JobResult.of(Map.of("rows", 42)));
 * }</pre>
 *
 * <p>Registration closes when the module's {@code started} hook runs; registering later throws
 * {@link IllegalStateException}. A duplicate or malformed registration throws at once, which
 * fails start-up.
 *
 * <p>{@link #dispatchTarget} gives the absolute URL of a dispatch endpoint of this service, for a
 * dispatch job the application sends to an endpoint of its own.
 */
public final class Receivers {

  /**
   * The client in a handler's {@code Context} when the delivery names none: a platform-scoped
   * dispatch job, or a scheduled job. Platform client identifiers match
   * {@code [a-z0-9][a-z0-9-]*}, so this value can never be a real client.
   */
  public static final ClientId PLATFORM_CLIENT = ClientId.PLATFORM;

  private static final Pattern SEGMENT = Pattern.compile("[A-Za-z0-9._-]+");
  private static final Pattern ENDPOINT = Pattern.compile("[a-z0-9][a-z0-9._-]{0,63}");

  /** A job code; at most 186 characters so that {@code scheduled-job:{code}} is a valid lock name. */
  static final Pattern JOB_CODE = Pattern.compile("[A-Za-z0-9._:-]{1,186}");

  /**
   * A handler found for a delivery, with the pattern it was registered under: the pattern, never
   * the delivered type, names the handler's span (tracing contract, section 6.1).
   *
   * @param pattern the registered pattern: a type, a family ending in {@code :*}, or {@code *}
   * @param handler the handler
   */
  record DispatchMatch(String pattern, DispatchHandler handler) {}

  private static final class DispatchTable {
    final Map<String, DispatchHandler> exact = new HashMap<>();
    final Map<String, DispatchHandler> prefix = new HashMap<>();

    boolean hasHandlers() {
      return !exact.isEmpty() || !prefix.isEmpty();
    }

    Optional<DispatchMatch> match(String type) {
      DispatchHandler h = exact.get(type);
      if (h != null) {
        return Optional.of(new DispatchMatch(type, h));
      }
      String p = type;
      int colon;
      while ((colon = p.lastIndexOf(':')) > 0) {
        p = p.substring(0, colon);
        DispatchHandler fam = prefix.get(p);
        if (fam != null) {
          return Optional.of(new DispatchMatch(p + ":*", fam));
        }
      }
      DispatchHandler all = prefix.get("");
      return all == null ? Optional.empty() : Optional.of(new DispatchMatch("*", all));
    }

    List<String> patterns() {
      List<String> out = new ArrayList<>(exact.keySet());
      for (String p : prefix.keySet()) {
        out.add(p.isEmpty() ? "*" : p + ":*");
      }
      return out;
    }
  }

  private final ReentrantLock lock = new ReentrantLock();
  private final DispatchTable defaultDispatch = new DispatchTable();
  private final Map<String, DispatchTable> namedDispatch = new HashMap<>();
  private final Map<String, JobRegistration> jobs = new HashMap<>();
  private final Map<String, KnownJobType> jobTypes = new HashMap<>();
  private final @Nullable String targetBase;
  private final String receiversPath;
  private boolean sealed;
  private volatile boolean mounted;
  private volatile boolean ready;
  private volatile @Nullable DeliveryGate gate;

  /**
   * The client lifecycle's gate of the dispatch receivers (tenant-lifecycle contract section 8):
   * {@link #admit} answers the result to give without running the handler, or null to run it.
   */
  interface DeliveryGate {

    /**
     * Whether a delivery on this endpoint, of this type, passes without the gate: the lifecycle's own
     * and its long-run kinds'.
     *
     * @param endpoint the endpoint's name, empty for the default
     * @param eventType the delivery's event type or job code
     * @return true when the gate does not apply
     */
    boolean exempt(String endpoint, String eventType);

    /**
     * The answer for a delivery to a client the application holds, closed or does not serve.
     *
     * @param cx the delivery's Context (never the platform client)
     * @return the result to give without running the handler, or null to run it
     * @throws Exception when the client's state cannot be read (the receiver answers 503)
     */
    @Nullable DispatchResult admit(Context cx) throws Exception;
  }

  /**
   * Creates an empty registry. Normally provided by the module; public for tests. A registry made
   * this way knows no base URL, so {@link #dispatchTarget} throws.
   */
  public Receivers() {
    this(null, "/fc");
  }

  /**
   * Creates an empty registry that knows where this service's receivers are reached.
   *
   * @param targetBase {@code flowcatalyst.subscription-target-base-url}, when set
   * @param receiversPath {@code flowcatalyst.receivers.path}
   */
  Receivers(@Nullable URI targetBase, String receiversPath) {
    String base = targetBase == null ? "" : targetBase.toString().trim().replaceAll("/+$", "");
    this.targetBase = base.isEmpty() ? null : base;
    this.receiversPath = receiversPath;
  }

  /**
   * The absolute URL of a dispatch endpoint of this service, as the platform must be given it:
   * {@code {flowcatalyst.subscription-target-base-url}{flowcatalyst.receivers.path}/dispatch/{endpoint}}
   * for a named endpoint (the base without its trailing slashes), and {@code .../dispatch}, the
   * default endpoint, when the name is empty. It is the target of a dispatch job the application
   * sends to an endpoint of its own: ask for it in {@code boot} and give the result to the use case
   * as a value, for {@code DispatchJob.builder(code, target)}.
   *
   * <pre>{@code
   * Receivers receivers = app.get(Receivers.class);
   * receivers.onDispatch("reminders", "orders:reminders:*", handler);
   * URI target = receivers.dispatchTarget("reminders");
   * }</pre>
   *
   * <p>The base is used as it is configured; {@code DispatchJob} checks that the result is an http
   * or https URL. It works whether or not the module is enabled, before and after start-up, and it
   * does not look at the handlers: nothing ties a job's target to a registered endpoint (owner
   * ruling 2026-12-03), so a name no handler is registered on gives a URL the platform is answered
   * 404 at.
   *
   * @param endpoint the endpoint's name, matching {@code [a-z0-9][a-z0-9._-]{0,63}}, or the empty
   *     string for the default endpoint
   * @return the URL to give a dispatch job as its target
   * @throws IllegalArgumentException when the name is malformed
   * @throws IllegalStateException when {@code flowcatalyst.subscription-target-base-url} is not set
   *     (a job's target must be an absolute URL), or when it and {@code flowcatalyst.receivers.path}
   *     do not make a URL
   */
  public URI dispatchTarget(String endpoint) {
    if (!endpoint.isEmpty()) {
      requireEndpoint(endpoint);
    }
    String base = targetBase;
    if (base == null) {
      throw new IllegalStateException(
          FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key()
              + " is not set: a dispatch job's target must be an absolute URL, so set it to the"
              + " address the platform reaches this service at");
    }
    String target = base + receiversPath + "/dispatch" + (endpoint.isEmpty() ? "" : "/" + endpoint);
    try {
      return new URI(target);
    } catch (URISyntaxException e) {
      throw new IllegalStateException(
          FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key()
              + " and "
              + FlowCatalyst.RECEIVERS_PATH.key()
              + " do not make a URL: "
              + e.getReason(),
          e);
    }
  }

  /**
   * Refuses a malformed name of a named dispatch endpoint.
   *
   * @param endpoint the name
   * @throws IllegalArgumentException unless it matches {@code [a-z0-9][a-z0-9._-]{0,63}}
   */
  static void requireEndpoint(String endpoint) {
    if (!ENDPOINT.matcher(endpoint).matches()) {
      throw new IllegalArgumentException(
          "dispatch endpoint '"
              + LogSafe.clean(endpoint, 200)
              + "' is malformed: use [a-z0-9][a-z0-9._-]{0,63}");
    }
  }

  /**
   * Registers a dispatch-job handler on the default endpoint ({@code POST {prefix}/dispatch}).
   *
   * <p>The pattern is an exact type ({@code orders:billing:invoice:created}), a family ending in
   * {@code :*} on a segment boundary ({@code orders:billing:*} matches every type that starts with
   * {@code orders:billing:}), or {@code *} for everything. The most specific wins: an exact type,
   * then the longest family. Segments are {@code [A-Za-z0-9._-]+}, separated by {@code :}.
   *
   * <p>When multiple independent subscriptions or process managers in this application listen to
   * the same event types, use {@link #onDispatch(String, String, DispatchHandler)} so each gets its
   * own endpoint ({@code POST {prefix}/dispatch/{endpoint}}), subscription, dispatch pool, and
   * retry budget.
   *
   * @param pattern the event type or family
   * @param handler the handler
   * @throws IllegalArgumentException when the pattern is malformed or already registered
   * @throws IllegalStateException after start-up
   */
  public void onDispatch(String pattern, DispatchHandler handler) {
    registerDispatch("", pattern, handler);
  }

  /**
   * Registers a dispatch-job handler on a named endpoint ({@code POST {prefix}/dispatch/{endpoint}}).
   * Each named endpoint has its own pattern table, so any number of independent FlowCatalyst
   * subscriptions and process managers can subscribe to the same event types without chaining
   * handlers inside one closure.
   *
   * @param endpoint the endpoint name, matching {@code [a-z0-9][a-z0-9._-]{0,63}}
   * @param pattern the event type or family
   * @param handler the handler
   * @throws IllegalArgumentException when the endpoint or pattern is malformed, or the pattern is
   *     already registered on that endpoint
   * @throws IllegalStateException after start-up
   */
  public void onDispatch(String endpoint, String pattern, DispatchHandler handler) {
    requireEndpoint(endpoint);
    registerDispatch(endpoint, pattern, handler);
  }

  /**
   * What the receivers know of one job type's code: its payload class, the module that declared it
   * (null when only received) and the endpoints that receive it.
   */
  private static final class KnownJobType {
    final Class<?> payload;
    final @Nullable String module;
    final List<String> endpoints = new ArrayList<>();

    KnownJobType(Class<?> payload, @Nullable String module) {
      this.payload = payload;
      this.module = module;
    }

    String origin() {
      if (module != null) {
        return "declared by module '" + module + "'";
      }
      List<String> names = new ArrayList<>();
      for (String e : endpoints) {
        names.add(e.isEmpty() ? "the default endpoint" : "endpoint '" + e + "'");
      }
      return "received on " + String.join(", ", names);
    }
  }

  /**
   * Registers a handler for a declared job type on the default endpoint ({@code POST
   * {prefix}/dispatch}). It registers exactly the job type's code (never a family) and decodes the
   * delivery's data into the job type's payload class, so the sender's {@link
   * io.logres.seroni.usecase.JobType#builder} and this handler cannot disagree on the code or the
   * payload. Data that does not decode, or is absent or {@code null}, is rejected as a pattern
   * handler's typed data is: {@code reject} with "the data of {code} does not decode into
   * {payload class}".
   *
   * <p>A code has one payload class in the application: a code declared in the definitions
   * ({@link Definitions#jobTypes}) or received elsewhere with another class is an error, and so is
   * a second handler for the code on the same endpoint. The job type is listed by {@link
   * FlowCatalyst.Service#jobTypes} with its endpoint; it need not be declared as well.
   *
   * @param <T> the payload type
   * @param jobType the job type
   * @param handler the handler
   * @throws IllegalArgumentException when the code has another payload class, or already has a
   *     handler on this endpoint
   * @throws IllegalStateException after start-up
   */
  public <T> void onJob(JobType<T> jobType, JobHandler<T> handler) {
    registerJob("", jobType, handler);
  }

  /**
   * {@link #onJob(JobType, JobHandler)} on a named endpoint ({@code POST
   * {prefix}/dispatch/{endpoint}}, the name as {@link #onDispatch(String, String, DispatchHandler)}
   * takes it). A durable timer's or a process manager's job is received on a named endpoint of its
   * own.
   *
   * @param <T> the payload type
   * @param endpoint the endpoint name, matching {@code [a-z0-9][a-z0-9._-]{0,63}}
   * @param jobType the job type
   * @param handler the handler
   * @throws IllegalArgumentException as {@link #onJob(JobType, JobHandler)}, and when the endpoint
   *     is malformed
   * @throws IllegalStateException after start-up
   */
  public <T> void onJob(String endpoint, JobType<T> jobType, JobHandler<T> handler) {
    requireEndpoint(endpoint);
    registerJob(endpoint, jobType, handler);
  }

  private <T> void registerJob(String endpoint, JobType<T> jobType, JobHandler<T> handler) {
    String code = jobType.code();
    Class<T> payload = jobType.payloadType();
    DispatchHandler wrapped =
        (ctx, delivery) -> {
          JsonNode data = delivery.data().orElse(null);
          T value = null;
          if (data != null) {
            try {
              value = jobType.decode(data);
            } catch (IllegalArgumentException e) {
              value = null;
            }
          }
          if (value == null) {
            return DispatchResult.reject(
                "the data of " + delivery.eventType() + " does not decode into " + payload.getName());
          }
          return handler.handle(ctx, delivery, value);
        };
    lock.lock();
    try {
      requireOpen();
      KnownJobType known = jobTypes.get(code);
      if (known != null && !known.payload.equals(payload)) {
        throw new IllegalArgumentException(
            "job type '"
                + code
                + "' is "
                + known.origin()
                + " with payload "
                + known.payload.getName()
                + " and cannot be received with payload "
                + payload.getName()
                + ": one code has one payload type");
      }
      registerDispatch(endpoint, code, wrapped);
      if (known == null) {
        known = new KnownJobType(payload, null);
        jobTypes.put(code, known);
      }
      known.endpoints.add(endpoint);
    } finally {
      lock.unlock();
    }
  }

  /** Records the job types of the validated definitions, before any handler is registered. */
  void declareJobTypes(List<DefinitionCatalog.DeclaredJobType> declared) {
    lock.lock();
    try {
      for (DefinitionCatalog.DeclaredJobType d : declared) {
        jobTypes.put(d.type().code(), new KnownJobType(d.type().payloadType(), d.module()));
      }
    } finally {
      lock.unlock();
    }
  }

  /** The application's job types, one entry per code, sorted by code. */
  List<JobTypeEntry> jobTypeList() {
    lock.lock();
    try {
      List<JobTypeEntry> out = new ArrayList<>();
      for (Map.Entry<String, KnownJobType> e : jobTypes.entrySet()) {
        List<String> endpoints = new ArrayList<>(e.getValue().endpoints);
        endpoints.sort(null);
        out.add(
            new JobTypeEntry(
                e.getKey(), e.getValue().payload.getName(), e.getValue().module, endpoints));
      }
      out.sort(java.util.Comparator.comparing(JobTypeEntry::code));
      return List.copyOf(out);
    } finally {
      lock.unlock();
    }
  }

  private void registerDispatch(String endpoint, String pattern, DispatchHandler handler) {
    boolean family = pattern.equals("*") || pattern.endsWith(":*");
    String key = family ? pattern.substring(0, Math.max(0, pattern.length() - 2)) : pattern;
    if (!pattern.equals("*")) {
      for (String segment : key.split(":", -1)) {
        if (!SEGMENT.matcher(segment).matches()) {
          throw new IllegalArgumentException(
              "dispatch handler pattern '"
                  + LogSafe.clean(pattern, 200)
                  + "' is malformed: use a type, a family ending in ':*', or '*'");
        }
      }
    }
    lock.lock();
    try {
      requireOpen();
      DispatchTable table =
          endpoint.isEmpty()
              ? defaultDispatch
              : namedDispatch.computeIfAbsent(endpoint, ignored -> new DispatchTable());
      Map<String, DispatchHandler> target = family ? table.prefix : table.exact;
      if (target.putIfAbsent(key, handler) != null) {
        if (!endpoint.isEmpty()) {
          throw new IllegalArgumentException(
              "a dispatch handler for '" + pattern + "' on endpoint '" + endpoint + "' is already registered");
        }
        throw new IllegalArgumentException(
            "a dispatch handler for '" + pattern + "' is already registered");
      }
    } finally {
      lock.unlock();
    }
  }

  /**
   * Registers a handler for the platform's field-identity revocations (sessions-and-login contract
   * section 15.7): {@code platform:iam:field-worker:suspended}, {@code
   * platform:iam:field-device:revoked} and {@code platform:iam:field-session:revoked}. The handler
   * receives a {@link FieldRevocation}. A delivery whose data lacks what its event type needs is
   * rejected (terminal), since a retry cannot fix it. The application must also have a subscription
   * to these events ({@link FieldRevocation#subscription}).
   *
   * @param handler the handler
   * @throws IllegalArgumentException when one of the three types already has a handler
   * @throws IllegalStateException after start-up
   */
  public void onFieldRevocation(FieldRevocation.Handler handler) {
    for (String type : FieldRevocation.EVENT_TYPES) {
      onDispatch(
          type,
          (ctx, delivery) -> {
            java.util.Optional<FieldRevocation> event = FieldRevocation.parse(type, delivery.data().orElse(null));
            if (event.isEmpty()) {
              return DispatchResult.reject("the " + type + " event data is not in the shape the platform writes");
            }
            handler.handle(ctx, event.get());
            return DispatchResult.ack();
          });
    }
  }

  /**
   * Registers the handler of a scheduled job. The platform POSTs the job's firings to
   * {@code {prefix}/scheduled-jobs}; the job's {@code targetUrl} must point there.
   *
   * <p>Unless a firing says {@code concurrent}, the handler runs only while this application holds
   * the lock {@code scheduled-job:{jobCode}} (service scope) from the default lock instance, so
   * start-up fails when such a job handler is registered and no lock instance is configured. Use
   * {@link #onScheduledJob(String, ScheduledJobHandler, JobOptions)} with {@link
   * JobOptions#alwaysConcurrent()} to opt out.
   *
   * @param jobCode the job's code, {@code [A-Za-z0-9._:-]{1,186}}
   * @param handler the handler
   * @throws IllegalArgumentException when the code is malformed or already registered
   * @throws IllegalStateException after start-up
   */
  public void onScheduledJob(String jobCode, ScheduledJobHandler handler) {
    onScheduledJob(jobCode, handler, JobOptions.exclusive());
  }

  /**
   * Registers the handler of a scheduled job with options. With {@link JobOptions#alwaysConcurrent()}
   * the handler never takes the overlap lock, so it does not need a lock instance; a firing that
   * asks for exclusion ({@code concurrent=false}) is then not run.
   *
   * @param jobCode the job's code, {@code [A-Za-z0-9._:-]{1,186}}
   * @param handler the handler
   * @param options how the handler runs
   * @throws IllegalArgumentException when the code is malformed or already registered
   * @throws IllegalStateException after start-up
   */
  public void onScheduledJob(String jobCode, ScheduledJobHandler handler, JobOptions options) {
    if (!JOB_CODE.matcher(jobCode).matches()) {
      throw new IllegalArgumentException(
          "scheduled job code '"
              + LogSafe.clean(jobCode, 200)
              + "' is malformed: use [A-Za-z0-9._:-], at most 186 characters");
    }
    lock.lock();
    try {
      requireOpen();
      if (jobs.putIfAbsent(jobCode, new JobRegistration(handler, options)) != null) {
        throw new IllegalArgumentException(
            "a handler for scheduled job '" + jobCode + "' is already registered");
      }
    } finally {
      lock.unlock();
    }
  }

  /**
   * A registered scheduled job.
   *
   * @param handler the handler
   * @param options how it runs
   */
  record JobRegistration(ScheduledJobHandler handler, JobOptions options) {}

  /**
   * The registration of a job.
   *
   * @param jobCode the job's code
   * @return the handler, if any
   */
  Optional<JobRegistration> jobHandler(String jobCode) {
    lock.lock();
    try {
      return Optional.ofNullable(jobs.get(jobCode));
    } finally {
      lock.unlock();
    }
  }

  /**
   * Whether any scheduled-job handler is registered.
   *
   * @return true when at least one is
   */
  boolean hasJobHandlers() {
    lock.lock();
    try {
      return !jobs.isEmpty();
    } finally {
      lock.unlock();
    }
  }

  /**
   * The codes of the jobs that may need the overlap lock (those not registered always-concurrent).
   *
   * @return codes, unordered
   */
  List<String> exclusiveJobCodes() {
    lock.lock();
    try {
      return jobs.entrySet().stream()
          .filter(e -> !e.getValue().options().concurrentOnly())
          .map(Map.Entry::getKey)
          .toList();
    } finally {
      lock.unlock();
    }
  }

  /**
   * The registered job codes, for the start-up log.
   *
   * @return codes, unordered
   */
  List<String> jobCodes() {
    lock.lock();
    try {
      return new ArrayList<>(jobs.keySet());
    } finally {
      lock.unlock();
    }
  }

  /**
   * The handler for a type on the default endpoint: exact, then the longest family, then {@code *}.
   *
   * @param type the job's event type
   * @return the handler, if any
   */
  Optional<DispatchHandler> dispatchHandler(String type) {
    return dispatchHandler("", type);
  }

  /**
   * The handler for a type on the given endpoint (empty string for default).
   *
   * @param endpoint the endpoint name, or empty for the default endpoint
   * @param type the job's event type
   * @return the handler, if any
   */
  Optional<DispatchHandler> dispatchHandler(String endpoint, String type) {
    return dispatchMatch(endpoint, type).map(DispatchMatch::handler);
  }

  /**
   * The handler for a type on the given endpoint, with the pattern it was registered under.
   *
   * @param endpoint the endpoint name, or empty for the default endpoint
   * @param type the job's event type
   * @return the handler and its pattern, if any
   */
  Optional<DispatchMatch> dispatchMatch(String endpoint, String type) {
    lock.lock();
    try {
      DispatchTable table = endpoint.isEmpty() ? defaultDispatch : namedDispatch.get(endpoint);
      return table == null ? Optional.empty() : table.match(type);
    } finally {
      lock.unlock();
    }
  }

  /** Whether any dispatch handler is registered on any endpoint (default or named). */
  boolean hasDispatchHandlers() {
    lock.lock();
    try {
      if (defaultDispatch.hasHandlers()) {
        return true;
      }
      for (DispatchTable t : namedDispatch.values()) {
        if (t.hasHandlers()) {
          return true;
        }
      }
      return false;
    } finally {
      lock.unlock();
    }
  }

  /** Whether any dispatch handler is registered on the given endpoint (empty string for default). */
  boolean hasDispatchHandlers(String endpoint) {
    lock.lock();
    try {
      DispatchTable table = endpoint.isEmpty() ? defaultDispatch : namedDispatch.get(endpoint);
      return table != null && table.hasHandlers();
    } finally {
      lock.unlock();
    }
  }

  /**
   * The registered dispatch patterns across default and named endpoints, for the start-up log.
   *
   * @return patterns, unordered
   */
  List<String> dispatchPatterns() {
    lock.lock();
    try {
      List<String> out = new ArrayList<>(defaultDispatch.patterns());
      for (Map.Entry<String, DispatchTable> e : namedDispatch.entrySet()) {
        for (String pat : e.getValue().patterns()) {
          out.add(e.getKey() + ":" + pat);
        }
      }
      return out;
    } finally {
      lock.unlock();
    }
  }

  /** Records that the receiver routes are mounted. */
  void markMounted() {
    mounted = true;
  }

  /**
   * Whether the receiver routes are mounted.
   *
   * @return true once the module mounted them
   */
  boolean isMounted() {
    return mounted;
  }

  /** Opens the receivers to deliveries, once start-up checks passed. */
  void markReady() {
    ready = true;
  }

  /**
   * Whether deliveries are accepted. Until the module's {@code started} hook has checked the
   * registrations (the server may already be listening), deliveries are answered 503.
   *
   * @return true once ready
   */
  boolean isReady() {
    return ready;
  }

  /** Installs the client lifecycle's gate; a second call replaces the first. */
  void gateClients(@Nullable DeliveryGate value) {
    this.gate = value;
  }

  /** The client lifecycle's gate, or null. */
  @Nullable DeliveryGate clientGate() {
    return gate;
  }

  /** Closes registration. */
  void seal() {
    lock.lock();
    try {
      sealed = true;
    } finally {
      lock.unlock();
    }
  }

  private void requireOpen() {
    if (sealed) {
      throw new IllegalStateException("receivers cannot be registered after start-up; register in boot");
    }
  }
}
