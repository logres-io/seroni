package io.logres.seroni.flowcatalyst;

import io.logres.seroni.core.Declarer;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.JobType;

/**
 * Where a module declares what its application contributes to the platform during linear
 * declaration:
 *
 * <pre>{@code
 * Definitions.in(declarer)
 *     .eventType("orders:sales:order:placed", "Order placed", "A customer placed an order.")
 *     .permission("orders:sales:order:read", "Read orders")
 *     .role("order-clerk", "orders:sales:order:read")
 *     .dispatchPool(new Definition.DispatchPool("orders-pool", "Orders", null, 300, 10));
 * }</pre>
 *
 * <p>Nothing is checked here: settings are not readable during declaration, and a code must be
 * compared with {@code flowcatalyst.application}. All definitions are validated together when the
 * application starts (see {@link DefinitionCatalog}), and every problem names the module that
 * contributed it.
 */
public final class Definitions {

  /** One definition and the module that contributed it. */
  record Contribution(String module, Definition definition) {}

  private final Declarer declarer;
  private final String module;

  private Definitions(Declarer declarer) {
    this.declarer = declarer;
    this.module = declarer.moduleId();
  }

  /** Starts contributing platform definitions through a linear {@link Declarer}. */
  public static Definitions in(Declarer declarer) {
    return new Definitions(declarer);
  }

  /**
   * Declares an event type.
   *
   * @param code {@code {application}:{domain}:{aggregate}:{action}}
   * @param name display name
   * @param description what it means
   * @return this
   */
  public Definitions eventType(String code, String name, String description) {
    return add(new Definition.EventType(code, name, description));
  }

  /**
   * Declares an event type from a typed {@link EventType}, avoiding manual {@code .type()} string
   * plumbing and drift between emitted events and synced platform definitions.
   *
   * @param type the event type
   * @param name display name
   * @param description what it means
   * @return this
   */
  public Definitions eventType(EventType type, String name, String description) {
    return eventType(type.type(), name, description);
  }

  /**
   * Declares a permission.
   *
   * @param code {@code {application}:{context}:{aggregate}:{action}}
   * @param description what it allows
   * @return this
   */
  public Definitions permission(String code, String description) {
    return add(new Definition.Permission(code, description));
  }

  /**
   * Declares a role.
   *
   * @param name the role name without the application prefix
   * @param permissions the permission codes it grants
   * @return this
   */
  public Definitions role(String name, String... permissions) {
    return add(Definition.Role.of(name, permissions));
  }

  /**
   * Declares a role with display name or description.
   *
   * @param role the role
   * @return this
   */
  public Definitions role(Definition.Role role) {
    return add(role);
  }

  /**
   * Declares a subscription.
   *
   * @param subscription the subscription
   * @return this
   */
  public Definitions subscription(Definition.Subscription subscription) {
    return add(subscription);
  }

  /**
   * Declares a connection.
   *
   * @param code the connection code
   * @param name display name
   * @return this
   */
  public Definitions connection(String code, String name) {
    return add(new Definition.Connection(code, name, null));
  }

  /**
   * Declares a connection with a description.
   *
   * @param code the connection code
   * @param name display name
   * @param description what the connection is for
   * @return this
   */
  public Definitions connection(String code, String name, String description) {
    return add(new Definition.Connection(code, name, description));
  }

  /**
   * Declares a dispatch pool.
   *
   * @param pool the pool
   * @return this
   */
  public Definitions dispatchPool(Definition.DispatchPool pool) {
    return add(pool);
  }

  /**
   * Declares a scheduled job.
   *
   * @param job the job
   * @return this
   */
  public Definitions scheduledJob(Definition.ScheduledJob job) {
    return add(job);
  }

  /**
   * Declares a process.
   *
   * @param process the process
   * @return this
   */
  public Definitions process(Definition.Process process) {
    return add(process);
  }

  /**
   * Declares a documentation page; the platform derives its title from the first heading.
   *
   * @param slug URL-safe kebab-case page id
   * @param content Markdown
   * @return this
   */
  public Definitions docs(String slug, String content) {
    return add(new Definition.Doc(slug, content, null));
  }

  /**
   * Declares a documentation page with a title.
   *
   * @param slug URL-safe kebab-case page id
   * @param content Markdown
   * @param title the page title
   * @return this
   */
  public Definitions docs(String slug, String content, String title) {
    return add(new Definition.Doc(slug, content, title));
  }

  /**
   * Declares the job types this application only sends (write-path contract section 7b), so that
   * {@link FlowCatalyst.Service#jobTypes} lists them. A job type the application receives is listed
   * by its {@link Receivers#onJob} registration and need not be declared as well. Each code must
   * start with the application's code (the platform creates a job only under the code of the
   * application that sends it), and a code has one payload type in the application: declaring it
   * twice, or receiving it with another payload type, fails start-up. Nothing is sent to the
   * platform for it.
   *
   * @param types the job types
   * @return this
   */
  public Definitions jobTypes(JobType<?>... types) {
    for (JobType<?> type : types) {
      add(new Definition.JobType(type.code(), type.payloadType()));
    }
    return this;
  }

  private Definitions add(Definition definition) {
    declarer.contribute(Contribution.class, new Contribution(module, definition));
    return this;
  }
}
