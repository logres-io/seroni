package io.logres.seroni.workflow;

import java.time.Instant;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * Read-only metadata exposed to workflow state and signal handlers.
 *
 * @param id run identifier ({@code wfr_<TSID>})
 * @param workflow workflow kind name
 * @param version workflow definition version
 * @param state current state name
 * @param startedBy principal that started the run, or empty string
 * @param transitions number of transitions recorded so far
 * @param now injected clock instant for this step (never call {@code Instant.now()})
 * @param createdAt run creation timestamp
 * @param pinnedFlags flags pinned at workflow start
 * @param lastError permanent error that triggered an {@code onPermanentFailure} transition, or null
 * @param attributes current searchable attributes
 */
public record RunMeta(
    String id,
    String workflow,
    int version,
    StateName state,
    String startedBy,
    int transitions,
    Instant now,
    Instant createdAt,
    Map<String, Object> pinnedFlags,
    WorkflowExceptions.@Nullable LastError lastError,
    Map<String, String> attributes) {

  public RunMeta {
    pinnedFlags = Map.copyOf(pinnedFlags);
    attributes = Map.copyOf(attributes);
  }

  /** Returns a boolean feature flag pinned at workflow start, or {@code defaultValue} if absent. */
  public boolean pinnedBool(String key, boolean defaultValue) {
    Object v = pinnedFlags.get(key);
    return v instanceof Boolean b ? b : defaultValue;
  }

  /** Returns an enum feature flag pinned at workflow start, or {@code defaultValue} if absent. */
  public String pinnedEnum(String key, String defaultValue) {
    Object v = pinnedFlags.get(key);
    return v instanceof String s ? s : defaultValue;
  }

  /** Returns the permanent failure that triggered a compensation state, if any. */
  public Optional<WorkflowExceptions.LastError> lastErrorOptional() {
    return Optional.ofNullable(lastError);
  }
}
