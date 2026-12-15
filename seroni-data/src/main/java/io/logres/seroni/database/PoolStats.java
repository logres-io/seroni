package io.logres.seroni.database;

/**
 * Live snapshot of a {@link VirtualConnectionPool}'s occupancy and lifetime counters.
 *
 * <p>Every field is read in O(1) from atomic counters without scanning the pool or taking a lock,
 * making it safe to expose to health checks, Prometheus gauges, and operational dashboards.
 *
 * @param max configured maximum number of open connections
 * @param open physical connections currently open (active + idle)
 * @param active connections currently checked out to callers
 * @param idle connections currently sitting idle in the pool
 * @param waiting approximate number of callers currently waiting for a permit
 * @param totalBorrows cumulative successful connection checkouts
 * @param totalTimeouts cumulative checkouts that timed out waiting for a connection
 * @param totalCreated cumulative physical connections opened
 * @param totalRetired cumulative physical connections closed (expired, idle-evicted, failed, or
 *     shut down)
 * @param totalLeaks cumulative leak-detection warnings triggered
 */
public record PoolStats(
    int max,
    int open,
    int active,
    int idle,
    int waiting,
    long totalBorrows,
    long totalTimeouts,
    long totalCreated,
    long totalRetired,
    long totalLeaks) {}
