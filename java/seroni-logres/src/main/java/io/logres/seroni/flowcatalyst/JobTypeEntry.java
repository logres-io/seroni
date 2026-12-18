package io.logres.seroni.flowcatalyst;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * One job type of the application, as {@link FlowCatalyst.Service#jobTypes} lists it (write-path
 * contract, section 7b).
 *
 * @param code the job type's code
 * @param payloadType the payload class's name, as {@code Class.getName()} gives it
 * @param module the module that declared it with {@link Definitions#jobTypes}, or null when it is
 *     only received
 * @param endpoints the dispatch endpoints that receive it ({@link Receivers#onJob}), sorted, the
 *     empty string for the default endpoint; empty for a job type the application only sends
 */
public record JobTypeEntry(
    String code, String payloadType, @Nullable String module, List<String> endpoints) {

  /** Copies the endpoints. */
  public JobTypeEntry {
    endpoints = List.copyOf(endpoints);
  }
}
