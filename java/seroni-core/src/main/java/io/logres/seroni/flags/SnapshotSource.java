package io.logres.seroni.flags;

import io.logres.seroni.flags.FlagModel.FlagSnapshot;
import java.util.Optional;
import java.util.function.BooleanSupplier;
import org.jspecify.annotations.Nullable;

/** Read-path driver contract feeding immutable snapshots to {@link Flags}. */
public interface SnapshotSource {

  /**
   * Loads the latest snapshot; returns empty when {@code sinceRevision} already matches the current
   * revision.
   *
   * @param sinceRevision the active revision, or null/empty on initial load
   * @return the new snapshot, or empty when unchanged
   */
  Optional<FlagSnapshot> load(@Nullable String sinceRevision);

  /**
   * Optional blocking watch loop invoking {@code onChange} whenever revisions advance. Returns
   * {@code false} when this driver does not support push notifications (module falls back to
   * polling).
   *
   * @param running returns false once shutdown begins
   * @param onChange callback triggering an immediate refresh
   * @return true if watch ran until stopped; false if unsupported
   */
  default boolean watch(BooleanSupplier running, Runnable onChange) {
    return false;
  }
}
