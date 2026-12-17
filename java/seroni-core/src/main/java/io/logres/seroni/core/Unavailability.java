package io.logres.seroni.core;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.jspecify.annotations.Nullable;

/**
 * Recognises failures that mean "a service this work needs is unavailable" (resilience contract,
 * section 1.8). A module whose failures carry that meaning registers a {@link Detector} in its
 * {@code boot}; the HTTP layer asks {@link #find} for a failure a handler did not handle and
 * answers {@code 503 UNAVAILABLE} with {@code Retry-After} instead of {@code 500 INTERNAL}.
 *
 * <p>It exists so that a library that depends on no framework module (the HTTP client) can still
 * be understood by the HTTP layer: the module that adapts the library supplies the detector, and
 * neither the library nor the HTTP layer depends on the other. Provided by the framework itself;
 * look it up with {@code app.get(Unavailability.class)}.
 */
public final class Unavailability {

  private static final int MAX_CAUSE_DEPTH = 10;

  /**
   * What a detector found.
   *
   * @param retryAfter how long to wait before trying again, or null when not known
   */
  public record Result(@Nullable Duration retryAfter) {}

  /** Says whether one failure means a service is unavailable. */
  @FunctionalInterface
  public interface Detector {

    /**
     * Looks at one failure (not its causes: {@link Unavailability#find} walks those).
     *
     * @param failure the failure
     * @return the result when the failure means a service is unavailable, else null
     */
    @Nullable Result detect(Throwable failure);
  }

  private final List<Detector> detectors = new CopyOnWriteArrayList<>();

  Unavailability() {}

  /**
   * Adds a detector.
   *
   * @param detector the detector
   */
  public void add(Detector detector) {
    detectors.add(detector);
  }

  /**
   * Looks for a failure that means unavailable in {@code failure} and its causes (outermost first,
   * at most ten deep); the first detector to say so wins.
   *
   * @param failure the failure a handler did not handle
   * @return the result, or null when nothing in the chain means unavailable
   */
  public @Nullable Result find(Throwable failure) {
    if (detectors.isEmpty()) {
      return null;
    }
    Throwable t = failure;
    for (int depth = 0; t != null && depth < MAX_CAUSE_DEPTH; depth++) {
      for (Detector d : detectors) {
        Result r = d.detect(t);
        if (r != null) {
          return r;
        }
      }
      Throwable cause = t.getCause();
      t = cause == t ? null : cause;
    }
    return null;
  }

  /**
   * An empty registry, for tests and for code that runs without an application (an application's
   * own is {@code app.get(Unavailability.class)}).
   *
   * @return a registry with no detectors
   */
  public static Unavailability create() {
    return new Unavailability();
  }
}
