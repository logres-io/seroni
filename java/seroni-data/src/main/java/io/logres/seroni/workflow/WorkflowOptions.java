package io.logres.seroni.workflow;

import io.logres.seroni.usecase.ModuleStep;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/** Options and step wrappers for starting, resuming, and cancelling durable workflows. */
public final class WorkflowOptions {

  private WorkflowOptions() {}

  /** Options for starting a workflow run. */
  public static final class StartOptions {
    private @Nullable String uniqueKey;
    private boolean uniqueSkipIfActive;
    private final List<String> claims = new ArrayList<>();
    private final Map<String, String> attrs = new LinkedHashMap<>();
    private final Map<String, Object> pinnedFlags = new LinkedHashMap<>();
    private @Nullable Duration runTimeout;

    private StartOptions() {}

    public static StartOptions create() {
      return new StartOptions();
    }

    /** Enforces at most one active run per client with {@code key} (fails with {@code WORKFLOW_ALREADY_ACTIVE}). */
    public StartOptions unique(String key) {
      if (key.isBlank() || key.length() > 255) {
        throw new IllegalArgumentException("unique key must be 1 to 255 non-blank characters");
      }
      this.uniqueKey = key;
      this.uniqueSkipIfActive = false;
      return this;
    }

    /** Skips inserting a duplicate run if an active run already holds {@code key}. */
    public StartOptions uniqueSkipIfActive(String key) {
      unique(key);
      this.uniqueSkipIfActive = true;
      return this;
    }

    /**
     * Claims a wait token at start: the run holds it from the start until the wait on it ends (then
     * the token is released, unless that wait {@linkplain WaitSpec#keepTokens() keeps its tokens}),
     * so a signal sent before the run reaches the wait is stored and taken when it gets there.
     */
    public StartOptions claim(TokenRef<?> token) {
      this.claims.add(Objects.requireNonNull(token, "token").raw());
      return this;
    }

    /** Attaches a searchable attribute to the run ({@code fw_workflow_attributes}). */
    public StartOptions attr(String key, String value) {
      if (key.isBlank() || key.length() > 64) {
        throw new IllegalArgumentException("attribute key must be 1 to 64 non-blank characters");
      }
      if (value.length() > 255) {
        throw new IllegalArgumentException("attribute value must be at most 255 characters");
      }
      this.attrs.put(key, value);
      return this;
    }

    /** Pins a resolved boolean feature flag onto the run at start. */
    public StartOptions pinBoolFlag(String key, boolean value) {
      this.pinnedFlags.put(Objects.requireNonNull(key, "key"), value);
      return this;
    }

    /** Pins a resolved enum feature flag onto the run at start. */
    public StartOptions pinEnumFlag(String key, String value) {
      this.pinnedFlags.put(
          Objects.requireNonNull(key, "key"), Objects.requireNonNull(value, "value"));
      return this;
    }

    /** Overrides the workflow kind's default overall deadline for this run. */
    public StartOptions runTimeout(Duration timeout) {
      Objects.requireNonNull(timeout, "timeout");
      if (timeout.isZero() || timeout.isNegative()) {
        throw new IllegalArgumentException("runTimeout must be positive");
      }
      this.runTimeout = timeout;
      return this;
    }

    @Nullable String uniqueKey() {
      return uniqueKey;
    }

    boolean uniqueSkipIfActive() {
      return uniqueSkipIfActive;
    }

    List<String> claims() {
      return claims;
    }

    Map<String, String> attrs() {
      return attrs;
    }

    Map<String, Object> pinnedFlags() {
      return pinnedFlags;
    }

    @Nullable Duration runTimeout() {
      return runTimeout;
    }
  }

  /** Options for resuming a workflow run on a wait token. */
  public static final class ResumeOptions {
    private boolean requireActive;

    private ResumeOptions() {}

    public static ResumeOptions create() {
      return new ResumeOptions();
    }

    /**
     * Refuses the resume with {@code NOT_FOUND / WORKFLOW_WAIT_NOT_FOUND} when no active run holds
     * the token: not yet claimed or waited on, or released when its wait ended.
     */
    public ResumeOptions requireActive() {
      this.requireActive = true;
      return this;
    }

    boolean isRequireActive() {
      return requireActive;
    }
  }

  /** Prepared start step returned by {@link Workflows#start} for inclusion in a use-case {@code Plan}. */
  public record Started(String id, ModuleStep step) {}

  /** Prepared resume step returned by {@link Workflows#resume} for inclusion in a use-case {@code Plan}. */
  public record Resumed(String token, ModuleStep step) {}
}
