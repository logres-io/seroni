package io.logres.seroni.context;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * Who is acting, for which client, in which application, and what it may do. Passed explicitly to
 * use cases and handlers; the framework never stores it in a static or a thread-local.
 *
 * @param client the client (tenant); always present
 * @param principal the acting principal, or null when none
 * @param principalKind what kind of principal it is, or null when there is no principal or its kind
 *     is unknown (the constructors that predate the kind); never present without a principal
 * @param application the application, or null when none
 * @param correlationId follows the request into logs and jobs; always present
 * @param causationId the id of the event or message that caused this work, or null
 * @param executionId the id of the job or run this work belongs to, or null
 * @param actor who is acting as the principal (an impersonated field request: the principal is the
 *     worker, the actor the operator), or null
 * @param permissions what the principal may do; empty when nothing was granted. Entries follow the
 *     platform's form, {@code :}-separated segments where a held segment may be {@code *}; check
 *     them with {@link #hasPermission(String)}
 * @param subjectName the principal's display name, or null when unknown: the field worker's name, or
 *     the user's name when the token carries one. It describes the principal, never the actor (the
 *     actor has its own name)
 * @param tier the principal's tier as its token said ({@code ANCHOR}, {@code PARTNER} or {@code
 *     CLIENT}), or null when the auth layer did not know it; it is for gates about who the
 *     principal is, not what it may do ({@link #isPlatformOperator()}), and grants nothing
 */
public record Context(
    ClientId client,
    @Nullable PrincipalId principal,
    @Nullable PrincipalKind principalKind,
    @Nullable ApplicationCode application,
    CorrelationId correlationId,
    @Nullable String causationId,
    @Nullable String executionId,
    Set<String> permissions,
    @Nullable Actor actor,
    @Nullable String subjectName,
    @Nullable String tier) {

  /** The tier of a platform operator: the token said exactly {@code ANCHOR}. */
  public static final String TIER_ANCHOR = "ANCHOR";

  /** The tier of a partner principal with access to a granted set of clients. */
  public static final String TIER_PARTNER = "PARTNER";

  /** The tier of a client principal scoped to one tenant. */
  public static final String TIER_CLIENT = "CLIENT";

  /**
   * Copies the permissions.
   *
   * @throws IllegalArgumentException when a principal kind, a subject name or a tier is given
   *     without a principal
   */
  public Context {
    if (tier != null && principal == null) {
      throw new IllegalArgumentException("a tier needs a principal");
    }
    if (principalKind != null && principal == null) {
      throw new IllegalArgumentException("a principal kind needs a principal");
    }
    if (subjectName != null && principal == null) {
      throw new IllegalArgumentException("a subject name needs a principal");
    }
    permissions = Set.copyOf(permissions);
  }

  /**
   * A context without a tier.
   *
   * @param client the client
   * @param principal the acting principal, or null
   * @param principalKind the principal's kind, or null
   * @param application the application, or null
   * @param correlationId the correlation id
   * @param causationId the causation id, or null
   * @param executionId the execution id, or null
   * @param permissions what the principal may do
   * @param actor who is acting as the principal, or null
   * @param subjectName the principal's display name, or null
   */
  public Context(
      ClientId client,
      @Nullable PrincipalId principal,
      @Nullable PrincipalKind principalKind,
      @Nullable ApplicationCode application,
      CorrelationId correlationId,
      @Nullable String causationId,
      @Nullable String executionId,
      Set<String> permissions,
      @Nullable Actor actor,
      @Nullable String subjectName) {
    this(client, principal, principalKind, application, correlationId, causationId, executionId, permissions, actor, subjectName, null);
  }

  /**
   * A context without a subject name.
   *
   * @param client the client
   * @param principal the acting principal, or null
   * @param principalKind the principal's kind, or null
   * @param application the application, or null
   * @param correlationId the correlation id
   * @param causationId the causation id, or null
   * @param executionId the execution id, or null
   * @param permissions what the principal may do
   * @param actor who is acting as the principal, or null
   */
  public Context(
      ClientId client,
      @Nullable PrincipalId principal,
      @Nullable PrincipalKind principalKind,
      @Nullable ApplicationCode application,
      CorrelationId correlationId,
      @Nullable String causationId,
      @Nullable String executionId,
      Set<String> permissions,
      @Nullable Actor actor) {
    this(client, principal, principalKind, application, correlationId, causationId, executionId, permissions, actor, null, null);
  }

  /**
   * A context with no actor.
   *
   * @param client the client
   * @param principal the acting principal, or null
   * @param principalKind the principal's kind, or null
   * @param application the application, or null
   * @param correlationId the correlation id
   * @param causationId the causation id, or null
   * @param executionId the execution id, or null
   * @param permissions what the principal may do
   */
  public Context(
      ClientId client,
      @Nullable PrincipalId principal,
      @Nullable PrincipalKind principalKind,
      @Nullable ApplicationCode application,
      CorrelationId correlationId,
      @Nullable String causationId,
      @Nullable String executionId,
      Set<String> permissions) {
    this(client, principal, principalKind, application, correlationId, causationId, executionId, permissions, null, null, null);
  }

  /**
   * A context whose principal's kind is unknown (the form before the kind existed).
   *
   * @param client the client
   * @param principal the acting principal, or null
   * @param application the application, or null
   * @param correlationId the correlation id
   * @param causationId the causation id, or null
   * @param executionId the execution id, or null
   * @param permissions what the principal may do
   */
  public Context(
      ClientId client,
      @Nullable PrincipalId principal,
      @Nullable ApplicationCode application,
      CorrelationId correlationId,
      @Nullable String causationId,
      @Nullable String executionId,
      Set<String> permissions) {
    this(client, principal, null, application, correlationId, causationId, executionId, permissions, null, null, null);
  }

  /**
   * A context without permissions.
   *
   * @param client the client
   * @param principal the acting principal, or null
   * @param application the application, or null
   * @param correlationId the correlation id
   * @param causationId the causation id, or null
   * @param executionId the execution id, or null
   */
  public Context(
      ClientId client,
      @Nullable PrincipalId principal,
      @Nullable ApplicationCode application,
      CorrelationId correlationId,
      @Nullable String causationId,
      @Nullable String executionId) {
    this(client, principal, application, correlationId, causationId, executionId, Set.of());
  }

  /**
   * A context without causation or execution ids and without permissions.
   *
   * @param client the client
   * @param principal the acting principal, or null
   * @param application the application, or null
   * @param correlationId the correlation id
   */
  public Context(
      ClientId client,
      @Nullable PrincipalId principal,
      @Nullable ApplicationCode application,
      CorrelationId correlationId) {
    this(client, principal, application, correlationId, null, null, Set.of());
  }

  /**
   * A context for a client with a generated correlation id.
   *
   * @param client the client
   * @return the context
   */
  public static Context of(ClientId client) {
    return new Context(client, null, null, CorrelationId.generate());
  }

  /**
   * A context for a service acting for a client, with a generated correlation id: for work that
   * has no platform principal of its own, such as an inbound provider webhook the application
   * verified itself. Same as {@code Context.of(client).withPrincipal(principal, PrincipalKind.SERVICE)}.
   *
   * @param client the client the work is for
   * @param principal the service's principal id, for example the application's own service
   *     principal ({@code PlatformClient.servicePrincipal()}) or a stable id naming the provider
   * @return the context
   */
  public static Context ofService(ClientId client, PrincipalId principal) {
    return of(client).withPrincipal(principal, PrincipalKind.SERVICE);
  }

  /**
   * Copies for another client, keeping everything else: principal, kind, application, correlation,
   * causation and execution ids, and permissions. For work that is not a request and has no client
   * of its own (a scheduled job, a background loop, a receiver's context for the platform) and
   * acts for one client after another: each step gets the context of its client, so a use case's
   * client scoping and authorization apply as for any caller. The permissions are the same set;
   * the check that a principal may act for the client is the use case's {@code authorize}, as ever.
   *
   * @param value the client the work is for
   * @return the new context
   */
  public Context forClient(ClientId value) {
    return new Context(value, principal, principalKind, application, correlationId, causationId, executionId, permissions, actor, subjectName, tier);
  }

  /**
   * Copies with a principal whose kind is unknown; any kind, subject name and tier held before are
   * cleared, so they never describe another principal.
   *
   * @param value the principal
   * @return the new context
   */
  public Context withPrincipal(PrincipalId value) {
    return new Context(client, value, null, application, correlationId, causationId, executionId, permissions, null, null, null);
  }

  /**
   * Copies with a principal and its kind; any subject name and tier held before are cleared.
   *
   * @param value the principal
   * @param kind what kind of principal it is
   * @return the new context
   */
  public Context withPrincipal(PrincipalId value, PrincipalKind kind) {
    return new Context(client, value, kind, application, correlationId, causationId, executionId, permissions, null, null, null);
  }

  /**
   * Copies with the principal's display name ({@link #subjectName()}).
   *
   * @param value the name, for example the field worker's
   * @return the new context
   * @throws IllegalArgumentException when the context has no principal
   */
  public Context withSubjectName(String value) {
    return new Context(client, principal, principalKind, application, correlationId, causationId, executionId, permissions, actor, value, tier);
  }

  /**
   * Copies with the principal's tier ({@link #tier()}); set it after the principal, because a new
   * principal drops it.
   *
   * @param value {@code ANCHOR}, {@code PARTNER} or {@code CLIENT}, as the principal's token said
   * @return the new context
   * @throws IllegalArgumentException when the value is blank or the context has no principal
   */
  public Context withTier(String value) {
    if (value.isBlank()) {
      throw new IllegalArgumentException("a tier must not be blank");
    }
    return new Context(client, principal, principalKind, application, correlationId, causationId, executionId, permissions, actor, subjectName, value);
  }

  /**
   * Whether the principal is a platform operator: its tier is exactly {@link #TIER_ANCHOR}. A
   * {@code PARTNER}, a {@code CLIENT}, any other spelling (lower-case {@code anchor}) and a context
   * with no tier are not.
   *
   * @return true for a platform operator
   */
  public boolean isPlatformOperator() {
    return TIER_ANCHOR.equals(tier);
  }

  /**
   * The tier as an optional return value.
   *
   * @return the tier, if the auth layer knew it
   */
  public Optional<String> findTier() {
    return Optional.ofNullable(tier);
  }

  /**
   * The acting principal, throwing when this context has none.
   *
   * @return the non-null principal id
   * @throws IllegalStateException when {@link #principal()} is null
   */
  public PrincipalId requirePrincipal() {
    if (principal == null) {
      throw new IllegalStateException("context has no principal");
    }
    return principal;
  }

  /**
   * Copies with the actor who is acting as the principal. A new principal drops it ({@link
   * #withPrincipal}): an actor acts as one principal.
   *
   * @param value the actor
   * @return the new context
   */
  public Context withActor(Actor value) {
    return new Context(client, principal, principalKind, application, correlationId, causationId, executionId, permissions, value, subjectName, tier);
  }

  /**
   * Copies with an application.
   *
   * @param value the application
   * @return the new context
   */
  public Context withApplication(ApplicationCode value) {
    return new Context(client, principal, principalKind, value, correlationId, causationId, executionId, permissions, actor, subjectName, tier);
  }

  /**
   * Copies with a correlation id, for example one received from a caller.
   *
   * @param value the correlation id
   * @return the new context
   */
  public Context withCorrelationId(CorrelationId value) {
    return new Context(client, principal, principalKind, application, value, causationId, executionId, permissions, actor, subjectName, tier);
  }

  /**
   * Copies with a causation id.
   *
   * @param value the id of the event or message that caused this work
   * @return the new context
   */
  public Context withCausationId(String value) {
    return new Context(client, principal, principalKind, application, correlationId, value, executionId, permissions, actor, subjectName, tier);
  }

  /**
   * Copies with an execution id.
   *
   * @param value the id of the job or run this work belongs to
   * @return the new context
   */
  public Context withExecutionId(String value) {
    return new Context(client, principal, principalKind, application, correlationId, causationId, value, permissions, actor, subjectName, tier);
  }

  /**
   * Copies with permissions, replacing any held before.
   *
   * @param value the permissions
   * @return the new context
   */
  public Context withPermissions(Set<String> value) {
    return new Context(client, principal, principalKind, application, correlationId, causationId, executionId, value, actor, subjectName, tier);
  }

  /**
   * The fields a log line about work for this context carries: {@code client}, {@code
   * correlation_id}, and when present {@code principal}, {@code principal_kind}, {@code actor} with
   * {@code actor_type}, {@code application}, {@code causation_id} and {@code execution_id}. The
   * framework places them beside the active span where it makes the context ({@link
   * ContextPlacement}), so a call site does not add them by hand (tracing contract, section 9).
   *
   * @return the fields in the order they are written
   */
  public Map<String, String> logFields() {
    Map<String, String> out = new LinkedHashMap<>();
    out.put("client", client.value());
    out.put("correlation_id", correlationId.value());
    if (principal != null) {
      out.put("principal", principal.value());
    }
    if (principalKind != null) {
      out.put("principal_kind", principalKind.name());
    }
    if (actor != null) {
      out.put("actor", actor.id());
      out.put("actor_type", actor.type());
    }
    if (application != null) {
      out.put("application", application.value());
    }
    if (causationId != null) {
      out.put("causation_id", causationId);
    }
    if (executionId != null) {
      out.put("execution_id", executionId);
    }
    return Collections.unmodifiableMap(out);
  }

  /**
   * Whether a held permission matches the required one: the same number of {@code :}-separated
   * segments, each held segment {@code *} or equal to the required one (the platform's rule). A
   * blank requirement never matches.
   *
   * @param required the permission needed, for example {@code ingestor:ingestion:manage}
   * @return true when some held permission matches
   */
  public boolean hasPermission(String required) {
    if (required.isBlank()) {
      return false;
    }
    String[] wanted = required.split(":", -1);
    for (String held : permissions) {
      if (matches(held.split(":", -1), wanted)) {
        return true;
      }
    }
    return false;
  }

  private static boolean matches(String[] held, String[] wanted) {
    if (held.length != wanted.length) {
      return false;
    }
    for (int i = 0; i < held.length; i++) {
      if (!held[i].equals("*") && !held[i].equals(wanted[i])) {
        return false;
      }
    }
    return true;
  }

  /**
   * The principal as an optional return value.
   *
   * @return the principal, if present
   */
  public Optional<PrincipalId> findPrincipal() {
    return Optional.ofNullable(principal);
  }

  /**
   * The principal's kind as an optional return value.
   *
   * @return the kind, if known
   */
  public Optional<PrincipalKind> findPrincipalKind() {
    return Optional.ofNullable(principalKind);
  }

  /**
   * The actor as an optional return value.
   *
   * @return the actor, if someone is acting as the principal
   */
  public Optional<Actor> findActor() {
    return Optional.ofNullable(actor);
  }

  /**
   * The subject's display name as an optional return value.
   *
   * @return the name, if known
   */
  public Optional<String> findSubjectName() {
    return Optional.ofNullable(subjectName);
  }

  /**
   * The application as an optional return value.
   *
   * @return the application, if present
   */
  public Optional<ApplicationCode> findApplication() {
    return Optional.ofNullable(application);
  }
}
