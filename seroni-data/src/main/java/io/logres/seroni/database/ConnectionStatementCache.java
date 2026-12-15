package io.logres.seroni.database;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Per-physical-connection bounded LRU cache of {@link PreparedStatement} instances.
 *
 * <p>Each {@link VirtualConnectionPool.PooledEntry} owns one cache. A borrowed connection is used
 * by one thread at a time, so synchronization is uncontended while still guarding against
 * concurrent pool retirement/shutdown and providing memory visibility across virtual threads
 * reusing the same physical connection. All JDBC driver calls ({@code prepareStatement}, {@code
 * clearParameters}, {@code clearBatch}, {@code close}) execute outside the monitor.
 */
final class ConnectionStatementCache {

  static final int DEFAULT_CAPACITY = 256;
  static final int MAX_SQL_LENGTH = 2048;

  static final class StatementSlot {
    final String sql;
    final PreparedStatement statement;
    final long epoch;
    boolean inUse;

    StatementSlot(String sql, PreparedStatement statement, long epoch, boolean inUse) {
      this.sql = sql;
      this.statement = statement;
      this.epoch = epoch;
      this.inUse = inUse;
    }
  }

  private final Connection physical;
  private final int capacity;
  private final LinkedHashMap<String, StatementSlot> entries;
  private long seenEpoch;
  private boolean closed;
  private long hits;
  private long misses;

  ConnectionStatementCache(Connection physical, int capacity, long epoch) {
    this.physical = physical;
    this.capacity = capacity;
    this.entries = new LinkedHashMap<>(Math.min(capacity, 32), 0.75f, true);
    this.seenEpoch = epoch;
  }

  /**
   * Borrows a cached statement for {@code sql}, preparing and inserting it on a miss.
   *
   * @return the borrowed slot, or {@code null} if this cache is closed or the same SQL is already
   *     checked out on this connection (in which case the caller prepares an uncached statement)
   */
  @Nullable StatementSlot borrow(String sql, long currentEpoch) throws SQLException {
    List<PreparedStatement> evicted = null;
    StatementSlot hit = null;
    boolean collision = false;
    long epochForPrepare = currentEpoch;
    synchronized (this) {
      if (closed) {
        return null;
      }
      if (seenEpoch != currentEpoch) {
        evicted = removeIdleEntries();
        seenEpoch = currentEpoch;
      }
      StatementSlot existing = entries.get(sql);
      if (existing != null) {
        if (existing.inUse) {
          // Concurrent/nested prepare of the same SQL on the same connection: let the caller
          // prepare an uncached statement so the two handles never collide.
          misses++;
          collision = true;
        } else {
          existing.inUse = true;
          hits++;
          hit = existing;
        }
      } else {
        misses++;
        epochForPrepare = seenEpoch;
      }
    }
    closeAllQuietly(evicted);
    if (hit != null) {
      return hit;
    }
    if (collision) {
      return null;
    }

    PreparedStatement ps = physical.prepareStatement(sql);
    StatementSlot slot = new StatementSlot(sql, ps, epochForPrepare, true);
    List<PreparedStatement> overflow = null;
    boolean discardPrepared = false;
    synchronized (this) {
      if (closed || entries.containsKey(sql)) {
        discardPrepared = true;
      } else {
        entries.put(sql, slot);
        if (entries.size() > capacity) {
          overflow = removeOverflowEntries();
        }
      }
    }
    closeAllQuietly(overflow);
    if (discardPrepared) {
      closeQuietly(ps);
      return null;
    }
    return slot;
  }

  /**
   * Returns a previously borrowed slot to the cache after resetting its parameters (and batch if
   * used), or closes and evicts it if unhealthy, stale, over capacity, or reset failed.
   */
  void release(StatementSlot slot, boolean healthy, boolean clearBatch, long currentEpoch) {
    boolean keep = healthy && !closed && slot.epoch == currentEpoch;
    if (keep) {
      try {
        if (clearBatch) {
          slot.statement.clearBatch();
        }
        slot.statement.clearParameters();
      } catch (SQLException | RuntimeException e) {
        keep = false;
      }
    }
    PreparedStatement toClose = null;
    synchronized (this) {
      if (!keep
          || closed
          || slot.epoch != currentEpoch
          || slot.epoch != seenEpoch
          || entries.size() > capacity) {
        removeIfSame(slot);
        slot.inUse = false;
        toClose = slot.statement;
      } else {
        slot.inUse = false;
      }
    }
    if (toClose != null) {
      closeQuietly(toClose);
    }
  }

  /** Evicts and closes all currently idle statements (e.g. after a session schema/catalog change). */
  void evictIdle() {
    List<PreparedStatement> evicted;
    synchronized (this) {
      evicted = removeIdleEntries();
    }
    closeAllQuietly(evicted);
  }

  /** Closes and removes all cached statements when the physical connection is retired. */
  void closeAll() {
    List<PreparedStatement> toClose;
    synchronized (this) {
      closed = true;
      if (entries.isEmpty()) {
        return;
      }
      toClose = new ArrayList<>(entries.size());
      for (StatementSlot slot : entries.values()) {
        toClose.add(slot.statement);
      }
      entries.clear();
    }
    closeAllQuietly(toClose);
  }

  synchronized int size() {
    return entries.size();
  }

  synchronized long hits() {
    return hits;
  }

  synchronized long misses() {
    return misses;
  }

  /**
   * Whether {@code sql} is eligible for per-connection caching: a bounded-length single DML
   * statement ({@code SELECT}, {@code INSERT}, {@code UPDATE}, {@code DELETE}, {@code WITH},
   * {@code MERGE}, or {@code VALUES}), skipping leading whitespace and SQL comments (such as
   * checked-SQL {@code -- name: ...} headers).
   */
  static boolean isCacheable(String sql) {
    if (sql.isEmpty() || sql.length() > MAX_SQL_LENGTH) {
      return false;
    }
    int start = skipWhitespaceAndComments(sql);
    if (start >= sql.length()) {
      return false;
    }
    if (!isDmlKeyword(sql, start)) {
      return false;
    }
    return !hasMultipleStatements(sql);
  }

  /**
   * Whether {@code sql} could change the database schema or session search path (DDL, {@code SET},
   * {@code RESET}, or multi-statement scripts). Single DML, transaction control, and read-only
   * session statements do not invalidate cached statements.
   */
  static boolean mayChangeSchema(String sql) {
    if (hasMultipleStatements(sql)) {
      return true;
    }
    int start = skipWhitespaceAndComments(sql);
    if (start >= sql.length()) {
      return false;
    }
    return !(isDmlKeyword(sql, start)
        || startsWithKeyword(sql, start, "begin")
        || startsWithKeyword(sql, start, "commit")
        || startsWithKeyword(sql, start, "rollback")
        || startsWithKeyword(sql, start, "savepoint")
        || startsWithKeyword(sql, start, "release")
        || startsWithKeyword(sql, start, "show")
        || startsWithKeyword(sql, start, "explain")
        || startsWithKeyword(sql, start, "listen")
        || startsWithKeyword(sql, start, "unlisten")
        || startsWithKeyword(sql, start, "notify"));
  }

  private static boolean isDmlKeyword(String sql, int start) {
    return startsWithKeyword(sql, start, "select")
        || startsWithKeyword(sql, start, "insert")
        || startsWithKeyword(sql, start, "update")
        || startsWithKeyword(sql, start, "delete")
        || startsWithKeyword(sql, start, "with")
        || startsWithKeyword(sql, start, "merge")
        || startsWithKeyword(sql, start, "values");
  }

  private static int skipWhitespaceAndComments(String sql) {
    int len = sql.length();
    int i = 0;
    while (i < len) {
      char c = sql.charAt(i);
      if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
        i++;
        continue;
      }
      if (c == '-' && i + 1 < len && sql.charAt(i + 1) == '-') {
        i += 2;
        while (i < len && sql.charAt(i) != '\n') {
          i++;
        }
        continue;
      }
      if (c == '/' && i + 1 < len && sql.charAt(i + 1) == '*') {
        int end = sql.indexOf("*/", i + 2);
        if (end < 0) {
          return len;
        }
        i = end + 2;
        continue;
      }
      break;
    }
    return i;
  }

  private static boolean startsWithKeyword(String sql, int start, String keyword) {
    int klen = keyword.length();
    if (!sql.regionMatches(true, start, keyword, 0, klen)) {
      return false;
    }
    int next = start + klen;
    if (next >= sql.length()) {
      return true;
    }
    char c = sql.charAt(next);
    return c == ' '
        || c == '\t'
        || c == '\r'
        || c == '\n'
        || c == '('
        || c == ';'
        || c == '*';
  }

  static boolean hasMultipleStatements(String sql) {
    if (sql.indexOf(';') < 0) {
      return false;
    }
    int len = sql.length();
    boolean inSingle = false;
    boolean inDouble = false;
    boolean afterSemicolon = false;
    for (int i = 0; i < len; i++) {
      char c = sql.charAt(i);
      if (inSingle) {
        if (c == '\'') {
          if (i + 1 < len && sql.charAt(i + 1) == '\'') {
            i++;
          } else {
            inSingle = false;
          }
        }
        continue;
      }
      if (inDouble) {
        if (c == '"') {
          if (i + 1 < len && sql.charAt(i + 1) == '"') {
            i++;
          } else {
            inDouble = false;
          }
        }
        continue;
      }
      if (c == '-' && i + 1 < len && sql.charAt(i + 1) == '-') {
        i += 2;
        while (i < len && sql.charAt(i) != '\n') {
          i++;
        }
        continue;
      }
      if (c == '/' && i + 1 < len && sql.charAt(i + 1) == '*') {
        int end = sql.indexOf("*/", i + 2);
        if (end < 0) {
          return false;
        }
        i = end + 1;
        continue;
      }
      if (afterSemicolon) {
        if (c != ' ' && c != '\t' && c != '\r' && c != '\n' && c != ';') {
          return true;
        }
        continue;
      }
      if (c == '\'') {
        inSingle = true;
      } else if (c == '"') {
        inDouble = true;
      } else if (c == ';') {
        afterSemicolon = true;
      }
    }
    return false;
  }

  private @Nullable List<PreparedStatement> removeIdleEntries() {
    List<PreparedStatement> evicted = null;
    Iterator<Map.Entry<String, StatementSlot>> it = entries.entrySet().iterator();
    while (it.hasNext()) {
      StatementSlot slot = it.next().getValue();
      if (!slot.inUse) {
        it.remove();
        if (evicted == null) {
          evicted = new ArrayList<>();
        }
        evicted.add(slot.statement);
      }
    }
    return evicted;
  }

  private @Nullable List<PreparedStatement> removeOverflowEntries() {
    List<PreparedStatement> evicted = null;
    Iterator<Map.Entry<String, StatementSlot>> it = entries.entrySet().iterator();
    while (entries.size() > capacity && it.hasNext()) {
      StatementSlot candidate = it.next().getValue();
      if (!candidate.inUse) {
        it.remove();
        if (evicted == null) {
          evicted = new ArrayList<>();
        }
        evicted.add(candidate.statement);
      }
    }
    return evicted;
  }

  private void removeIfSame(StatementSlot slot) {
    StatementSlot current = entries.get(slot.sql);
    if (current == slot) {
      entries.remove(slot.sql);
    }
  }

  private static void closeAllQuietly(@Nullable List<PreparedStatement> statements) {
    if (statements == null) {
      return;
    }
    for (PreparedStatement ps : statements) {
      closeQuietly(ps);
    }
  }

  private static void closeQuietly(PreparedStatement ps) {
    try {
      ps.close();
    } catch (SQLException ignored) {
      // Closing during eviction, error invalidation, or connection retirement.
    }
  }
}
