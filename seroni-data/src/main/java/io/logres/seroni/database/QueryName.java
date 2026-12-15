package io.logres.seroni.database;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import org.jspecify.annotations.Nullable;

/**
 * What a statement is called on its span and in the {@code query} label of the database metrics
 * (tracing contract, section 6.4): the name in the {@code -- name: X} comment the text starts with,
 * else the statement's first keyword, else {@code OTHER}. The keywords are a fixed set, so the name
 * is safe as a metric label; a name from a comment is letters, digits and underscores, at most 100.
 *
 * <p>A JDBC call escape ({@code {call f(?)}}, {@code {? = call f(?)}}) is named {@code CALL}.
 */
final class QueryName {

  private static final String PREFIX = "-- name: ";
  private static final int LONGEST_WORD = 16;
  private static final int LONGEST_NAME = 100;
  static final int CACHE_MAX_ENTRIES = 512;
  static final int CACHE_MAX_SQL_LENGTH = 2048;

  private static final ConcurrentHashMap<String, QueryName> CACHE = new ConcurrentHashMap<>(64);
  private static final AtomicInteger CACHE_SIZE = new AtomicInteger();

  /** A statement that starts with nothing the framework names. */
  static final QueryName OTHER = new QueryName("OTHER");

  static final QueryName COMMIT = new QueryName("COMMIT");
  static final QueryName ROLLBACK = new QueryName("ROLLBACK");
  static final QueryName SAVEPOINT = new QueryName("SAVEPOINT");
  static final QueryName RELEASE = new QueryName("RELEASE");
  private static final QueryName CALL = new QueryName("CALL");

  /** The first words a statement is named by when it has no name of its own. */
  private static final QueryName[] KEYWORDS = {
    new QueryName("SELECT"),
    new QueryName("INSERT"),
    new QueryName("UPDATE"),
    new QueryName("DELETE"),
    new QueryName("WITH"),
    new QueryName("MERGE"),
    new QueryName("BEGIN"),
    COMMIT,
    ROLLBACK,
    SAVEPOINT,
    RELEASE,
    new QueryName("START"),
    new QueryName("SET"),
    new QueryName("SHOW"),
    new QueryName("RESET"),
    new QueryName("LOCK"),
    new QueryName("COPY"),
    CALL,
    new QueryName("DO"),
    new QueryName("CREATE"),
    new QueryName("ALTER"),
    new QueryName("DROP"),
    new QueryName("TRUNCATE"),
    new QueryName("COMMENT"),
    new QueryName("GRANT"),
    new QueryName("REVOKE"),
    new QueryName("LISTEN"),
    new QueryName("UNLISTEN"),
    new QueryName("NOTIFY"),
    new QueryName("EXPLAIN"),
    new QueryName("ANALYZE"),
    new QueryName("VACUUM"),
    new QueryName("PREPARE"),
    new QueryName("EXECUTE"),
    new QueryName("DEALLOCATE"),
    new QueryName("DECLARE"),
    new QueryName("FETCH"),
    new QueryName("CLOSE"),
    new QueryName("VALUES"),
  };

  private final String label;
  private final String span;

  private QueryName(String label) {
    this.label = label;
    this.span = "db " + label;
  }

  /**
   * The value of the {@code query} label.
   *
   * @return the name
   */
  String label() {
    return label;
  }

  /**
   * The span's name.
   *
   * @return {@code db {name}}
   */
  String span() {
    return span;
  }

  /**
   * Names a statement from its text. Results for SQL up to {@value #CACHE_MAX_SQL_LENGTH}
   * characters are cached in a bounded map so repeated statements skip re-parsing and allocation.
   *
   * @param sql the statement as written; null (which the driver refuses) is {@link #OTHER}
   * @return its name
   */
  static QueryName of(@Nullable String sql) {
    if (sql == null) {
      return OTHER;
    }
    if (sql.length() <= CACHE_MAX_SQL_LENGTH) {
      QueryName cached = CACHE.get(sql);
      if (cached != null) {
        return cached;
      }
      QueryName computed = compute(sql);
      if (CACHE_SIZE.get() < CACHE_MAX_ENTRIES) {
        QueryName raced = CACHE.putIfAbsent(sql, computed);
        if (raced != null) {
          return raced;
        }
        CACHE_SIZE.incrementAndGet();
      }
      return computed;
    }
    return compute(sql);
  }

  static int cacheSize() {
    return CACHE.size();
  }

  static void clearCacheForTests() {
    CACHE.clear();
    CACHE_SIZE.set(0);
  }

  private static QueryName compute(String sql) {
    int from = skipSpace(sql, 0);
    if (sql.startsWith(PREFIX, from)) {
      int start = from + PREFIX.length();
      int end = start;
      while (end < sql.length() && !isSpace(sql.charAt(end))) {
        end++;
      }
      return validName(sql, start, end) ? new QueryName(sql.substring(start, end)) : OTHER;
    }
    if (from < sql.length() && sql.charAt(from) == '{') {
      return isCallEscape(sql, from + 1) ? CALL : OTHER;
    }
    int end = from;
    while (end < sql.length() && end - from < LONGEST_WORD && isLetter(sql.charAt(end))) {
      end++;
    }
    return keyword(sql, from, end - from);
  }

  private static QueryName keyword(String sql, int from, int length) {
    for (QueryName k : KEYWORDS) {
      if (k.label.length() == length && sql.regionMatches(true, from, k.label, 0, length)) {
        return k;
      }
    }
    return OTHER;
  }

  /** Whether what follows the brace is {@code call} or {@code ? = call}. */
  private static boolean isCallEscape(String sql, int from) {
    int at = skipSpace(sql, from);
    if (at < sql.length() && sql.charAt(at) == '?') {
      at = skipSpace(sql, at + 1);
      if (at >= sql.length() || sql.charAt(at) != '=') {
        return false;
      }
      at = skipSpace(sql, at + 1);
    }
    return sql.regionMatches(true, at, "call", 0, 4)
        && (at + 4 >= sql.length() || !isLetter(sql.charAt(at + 4)));
  }

  private static boolean validName(String sql, int start, int end) {
    if (end == start || end - start > LONGEST_NAME) {
      return false;
    }
    for (int i = start; i < end; i++) {
      char c = sql.charAt(i);
      if (!isLetter(c) && (c < '0' || c > '9') && c != '_') {
        return false;
      }
    }
    return true;
  }

  private static int skipSpace(String sql, int from) {
    int at = from;
    while (at < sql.length() && isSpace(sql.charAt(at))) {
      at++;
    }
    return at;
  }

  private static boolean isSpace(char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
  }

  private static boolean isLetter(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
  }
}
