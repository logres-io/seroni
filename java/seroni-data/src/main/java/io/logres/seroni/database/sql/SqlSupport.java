package io.logres.seroni.database.sql;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.usecase.AggregateId;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.RecordComponent;
import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * Runtime execution, parameter binding, {@code IN (:ids)} expansion, and typed column reading
 * helpers used by generated {@link SqlQueries} implementations.
 */
public final class SqlSupport {

  private SqlSupport() {}

  /**
   * Marker wrapper for a {@link Collection} parameter bound into an {@code IN (:ids)} clause.
   *
   * @param values the collection elements to expand into placeholders
   */
  public record InList(Collection<?> values) {
    /** Rejects a null collection. */
    public InList {
      Objects.requireNonNull(values, "IN-list collection parameter cannot be null");
    }
  }

  /**
   * Wraps a collection parameter for {@code IN (:ids)} placeholder expansion.
   *
   * @param values the collection of elements
   * @return an {@link InList} wrapper
   */
  public static InList inList(Collection<?> values) {
    return new InList(values);
  }

  /**
   * Prepends the Seroni statement-naming header ({@code -- name: <methodName>\n}) so tracing spans
   * and database metrics report the query by its Java method name.
   *
   * @param methodName the query method name
   * @param sql the SQL text
   * @return the named SQL text
   */
  public static String namedSql(String methodName, String sql) {
    String trimmed = sql.stripLeading();
    if (trimmed.startsWith("-- name: ")) {
      return sql;
    }
    return "-- name: " + methodName + "\n" + sql;
  }

  /**
   * Wraps a {@link SQLException} as an {@link UncheckedSqlException}.
   *
   * @param e the SQL exception
   * @return an unchecked wrapper preserving {@code e} as its cause
   */
  public static UncheckedSqlException unchecked(SQLException e) {
    return new UncheckedSqlException(e);
  }

  // ---- preparation & execution ---------------------------------------------------------------

  /**
   * Prepares a statement, expanding any {@link InList} collection parameters and binding every
   * parameter value in positional order.
   *
   * @param connection the JDBC connection
   * @param sql the SQL with {@code ?} placeholders
   * @param params parameter values (may include {@link InList} wrappers and nulls)
   * @return the prepared and bound statement
   * @throws SQLException on a database error
   */
  public static PreparedStatement prepare(
      Connection connection, String sql, @Nullable Object... params) throws SQLException {
    boolean hasInList = false;
    for (Object p : params) {
      if (p instanceof InList) {
        hasInList = true;
        break;
      }
    }
    if (!hasInList) {
      PreparedStatement ps = connection.prepareStatement(sql);
      try {
        for (int i = 0; i < params.length; i++) {
          bindValue(ps, i + 1, params[i]);
        }
        return ps;
      } catch (SQLException | RuntimeException e) {
        closeQuietly(ps, e);
        throw e;
      }
    }

    List<@Nullable Object> flatParams = new ArrayList<>(params.length + 4);
    String expandedSql = expandInLists(sql, params, flatParams);
    PreparedStatement ps = connection.prepareStatement(expandedSql);
    try {
      for (int i = 0; i < flatParams.size(); i++) {
        bindValue(ps, i + 1, flatParams.get(i));
      }
      return ps;
    } catch (SQLException | RuntimeException e) {
      closeQuietly(ps, e);
      throw e;
    }
  }

  /**
   * Executes a query expected to return at most one row.
   *
   * @param <T> row type
   * @param connection the JDBC connection
   * @param queryName the query name (for error messages)
   * @param sql the SQL with {@code ?} placeholders
   * @param mapper maps a row
   * @param params parameter values
   * @return the single row, or empty when no rows match
   * @throws SQLException on a database error
   * @throws IllegalStateException when more than one row is returned
   */
  public static <T> Optional<T> queryOptional(
      Connection connection,
      String queryName,
      String sql,
      SqlRowMapper<T> mapper,
      @Nullable Object... params)
      throws SQLException {
    try (PreparedStatement ps = prepare(connection, sql, params);
        ResultSet rs = ps.executeQuery()) {
      if (!rs.next()) {
        return Optional.empty();
      }
      SqlRowMapper<T> bound = mapper.bind(rs);
      T row = bound.map(rs);
      if (rs.next()) {
        throw new IllegalStateException(queryName + ": expected at most one row, got more");
      }
      return Optional.of(row);
    }
  }

  /**
   * Executes a query expected to return exactly one row.
   *
   * @param <T> row type
   * @param connection the JDBC connection
   * @param queryName the query name (for error messages)
   * @param sql the SQL with {@code ?} placeholders
   * @param mapper maps a row
   * @param params parameter values
   * @return the single row
   * @throws SQLException on a database error
   * @throws IllegalStateException when zero or more than one row is returned
   */
  public static <T> T queryOne(
      Connection connection,
      String queryName,
      String sql,
      SqlRowMapper<T> mapper,
      @Nullable Object... params)
      throws SQLException {
    return queryOptional(connection, queryName, sql, mapper, params)
        .orElseThrow(
            () -> new IllegalStateException(queryName + ": expected exactly one row, got none"));
  }

  /**
   * Executes a query expected to return at most one row, returning {@code null} when none match.
   *
   * @param <T> row type
   * @param connection the JDBC connection
   * @param queryName the query name (for error messages)
   * @param sql the SQL with {@code ?} placeholders
   * @param mapper maps a row
   * @param params parameter values
   * @return the single row, or {@code null}
   * @throws SQLException on a database error
   * @throws IllegalStateException when more than one row is returned
   */
  public static <T> @Nullable T queryNullable(
      Connection connection,
      String queryName,
      String sql,
      SqlRowMapper<T> mapper,
      @Nullable Object... params)
      throws SQLException {
    try (PreparedStatement ps = prepare(connection, sql, params);
        ResultSet rs = ps.executeQuery()) {
      if (!rs.next()) {
        return null;
      }
      SqlRowMapper<T> bound = mapper.bind(rs);
      T row = bound.map(rs);
      if (rs.next()) {
        throw new IllegalStateException(queryName + ": expected at most one row, got more");
      }
      return row;
    }
  }

  /**
   * Executes a query and maps every returned row.
   *
   * @param <T> row type
   * @param connection the JDBC connection
   * @param sql the SQL with {@code ?} placeholders
   * @param mapper maps a row
   * @param params parameter values
   * @return the mapped rows, in database order
   * @throws SQLException on a database error
   */
  public static <T> List<T> queryList(
      Connection connection, String sql, SqlRowMapper<T> mapper, @Nullable Object... params)
      throws SQLException {
    try (PreparedStatement ps = prepare(connection, sql, params);
        ResultSet rs = ps.executeQuery()) {
      if (!rs.next()) {
        return List.of();
      }
      SqlRowMapper<T> bound = mapper.bind(rs);
      List<T> rows = new ArrayList<>();
      do {
        rows.add(bound.map(rs));
      } while (rs.next());
      return rows;
    }
  }

  /**
   * Executes an {@code INSERT}, {@code UPDATE}, or {@code DELETE} statement and returns the
   * affected row count.
   *
   * @param connection the JDBC connection
   * @param sql the SQL with {@code ?} placeholders
   * @param params parameter values
   * @return affected row count
   * @throws SQLException on a database error
   */
  public static int execute(Connection connection, String sql, @Nullable Object... params)
      throws SQLException {
    try (PreparedStatement ps = prepare(connection, sql, params)) {
      return ps.executeUpdate();
    }
  }

  /**
   * Executes an {@code INSERT}, {@code UPDATE}, or {@code DELETE} statement and returns the
   * affected row count as a {@code long}.
   *
   * @param connection the JDBC connection
   * @param sql the SQL with {@code ?} placeholders
   * @param params parameter values
   * @return affected row count
   * @throws SQLException on a database error
   */
  public static long executeLong(Connection connection, String sql, @Nullable Object... params)
      throws SQLException {
    try (PreparedStatement ps = prepare(connection, sql, params)) {
      return ps.executeLargeUpdate();
    }
  }

  // ---- parameter binding ---------------------------------------------------------------------

  /**
   * Binds one parameter value to a {@link PreparedStatement} at 1-based position {@code index}.
   *
   * @param ps the prepared statement
   * @param index 1-based parameter index
   * @param value the value to bind (may be {@code null})
   * @throws SQLException on a JDBC error
   */
  public static void bindValue(PreparedStatement ps, int index, @Nullable Object value)
      throws SQLException {
    switch (value) {
      case null -> ps.setObject(index, null);
      case String v -> ps.setString(index, v);
      case Integer v -> ps.setInt(index, v);
      case Long v -> ps.setLong(index, v);
      case Short v -> ps.setShort(index, v);
      case Byte v -> ps.setByte(index, v);
      case Boolean v -> ps.setBoolean(index, v);
      case Double v -> ps.setDouble(index, v);
      case Float v -> ps.setFloat(index, v);
      case BigDecimal v -> ps.setBigDecimal(index, v);
      case Instant v -> ps.setObject(index, OffsetDateTime.ofInstant(v, ZoneOffset.UTC));
      case OffsetDateTime v -> ps.setObject(index, v);
      case LocalDate v -> ps.setObject(index, v);
      case LocalDateTime v -> ps.setObject(index, v);
      case UUID v -> ps.setObject(index, v);
      case byte[] v -> ps.setBytes(index, v);
      case Enum<?> v -> ps.setString(index, v.name());
      case AggregateId v -> ps.setString(index, v.value());
      case ClientId v -> ps.setString(index, v.value());
      case PrincipalId v -> ps.setString(index, v.value());
      case CorrelationId v -> ps.setString(index, v.value());
      case Record v -> {
        RecordComponent[] components = v.getClass().getRecordComponents();
        if (components != null && components.length == 1) {
          bindValue(ps, index, readRecordComponent(v, components[0]));
        } else {
          ps.setString(index, v.toString());
        }
      }
      default -> ps.setString(index, value.toString());
    }
  }

  private static @Nullable Object readRecordComponent(Record record, RecordComponent component) {
    Method accessor = component.getAccessor();
    try {
      if (!accessor.canAccess(record)) {
        accessor.setAccessible(true);
      }
      return accessor.invoke(record);
    } catch (IllegalAccessException | InvocationTargetException e) {
      throw new IllegalStateException(
          "Failed to read component '"
              + component.getName()
              + "' of value record "
              + record.getClass().getName(),
          e);
    }
  }

  private static String expandInLists(
      String sql, @Nullable Object[] params, List<@Nullable Object> flatParams) {
    StringBuilder out = new StringBuilder(sql.length() + 32);
    int n = sql.length();
    int i = 0;
    int paramIndex = 0;

    while (i < n) {
      char c = sql.charAt(i);
      if (c == '-' && i + 1 < n && sql.charAt(i + 1) == '-') {
        int start = i;
        i += 2;
        while (i < n && sql.charAt(i) != '\n') {
          i++;
        }
        out.append(sql, start, i);
        continue;
      }
      if (c == '/' && i + 1 < n && sql.charAt(i + 1) == '*') {
        int start = i;
        i += 2;
        int depth = 1;
        while (i < n && depth > 0) {
          if (sql.charAt(i) == '/' && i + 1 < n && sql.charAt(i + 1) == '*') {
            depth++;
            i += 2;
          } else if (sql.charAt(i) == '*' && i + 1 < n && sql.charAt(i + 1) == '/') {
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
        out.append(sql, start, i);
        continue;
      }
      if (c == '\'' || c == '"') {
        int start = i++;
        while (i < n) {
          if (sql.charAt(i) == c) {
            i++;
            if (i < n && sql.charAt(i) == c) {
              i++;
              continue;
            }
            break;
          }
          i++;
        }
        out.append(sql, start, i);
        continue;
      }
      if (c == '$') {
        int tagEnd = matchDollarQuoteTag(sql, i);
        if (tagEnd > i) {
          String tag = sql.substring(i, tagEnd);
          int close = sql.indexOf(tag, tagEnd);
          int end = close >= 0 ? close + tag.length() : n;
          out.append(sql, i, end);
          i = end;
          continue;
        }
      }
      if (c == '?' && paramIndex < params.length) {
        Object param = params[paramIndex++];
        if (param instanceof InList(Collection<?> values)) {
          if (values.isEmpty()) {
            out.append("NULL");
          } else {
            int k = 0;
            for (Object item : values) {
              if (k++ > 0) {
                out.append(", ");
              }
              out.append('?');
              flatParams.add(item);
            }
          }
        } else {
          out.append('?');
          flatParams.add(param);
        }
        i++;
        continue;
      }
      out.append(c);
      i++;
    }
    return out.toString();
  }

  private static int matchDollarQuoteTag(String sql, int start) {
    int n = sql.length();
    int j = start + 1;
    if (j < n && sql.charAt(j) == '$') {
      return j + 1;
    }
    if (j < n && isTagStart(sql.charAt(j))) {
      j++;
      while (j < n && isTagPart(sql.charAt(j))) {
        j++;
      }
      if (j < n && sql.charAt(j) == '$') {
        return j + 1;
      }
    }
    return start;
  }

  private static boolean isTagStart(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
  }

  private static boolean isTagPart(char c) {
    return isTagStart(c) || (c >= '0' && c <= '9');
  }

  private static void closeQuietly(PreparedStatement ps, Throwable primary) {
    try {
      ps.close();
    } catch (SQLException suppressed) {
      primary.addSuppressed(suppressed);
    }
  }

  // ---- column resolution for records ---------------------------------------------------------

  /**
   * Resolves 1-based {@link ResultSet} column indices for each component of a target Java record,
   * matching by snake_case label or exact component name (case-insensitive) and falling back to
   * positional mapping when the column count matches the record's component count.
   *
   * @param rs the result set
   * @param recordName simple name of the target record (for error messages)
   * @param exactNames lowercased Java component names
   * @param snakeNames lowercased snake_case component names
   * @return 1-based column indices aligned with the record components
   * @throws SQLException if a component cannot be resolved to a column
   */
  public static int[] resolveColumns(
      ResultSet rs, String recordName, String[] exactNames, String[] snakeNames)
      throws SQLException {
    ResultSetMetaData md = rs.getMetaData();
    int colCount = md.getColumnCount();
    Map<String, Integer> byLabel = new HashMap<>(colCount * 2);
    List<String> labels = new ArrayList<>(colCount);
    for (int i = 1; i <= colCount; i++) {
      String label = md.getColumnLabel(i);
      labels.add(label);
      byLabel.putIfAbsent(label.toLowerCase(Locale.ROOT), i);
    }

    int compCount = exactNames.length;
    int[] indices = new int[compCount];
    boolean[] claimed = new boolean[colCount + 1];

    for (int k = 0; k < compCount; k++) {
      Integer idx = byLabel.get(snakeNames[k]);
      if (idx == null) {
        idx = byLabel.get(exactNames[k]);
      }
      if (idx != null) {
        indices[k] = idx;
        claimed[idx] = true;
      }
    }

    for (int k = 0; k < compCount; k++) {
      if (indices[k] != 0) {
        continue;
      }
      if (colCount == compCount && !claimed[k + 1]) {
        indices[k] = k + 1;
        claimed[k + 1] = true;
      } else {
        throw new SQLException(
            recordName
                + ": no column matching component '"
                + exactNames[k]
                + "' (or '"
                + snakeNames[k]
                + "'); available columns: "
                + labels);
      }
    }
    return indices;
  }

  // ---- typed column readers ------------------------------------------------------------------

  public static String getString(ResultSet rs, int col) throws SQLException {
    String v = rs.getString(col);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable String getStringOrNull(ResultSet rs, int col) throws SQLException {
    return rs.getString(col);
  }

  public static int getInt(ResultSet rs, int col) throws SQLException {
    int v = rs.getInt(col);
    if (rs.wasNull()) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable Integer getIntOrNull(ResultSet rs, int col) throws SQLException {
    int v = rs.getInt(col);
    return rs.wasNull() ? null : v;
  }

  public static long getLong(ResultSet rs, int col) throws SQLException {
    long v = rs.getLong(col);
    if (rs.wasNull()) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable Long getLongOrNull(ResultSet rs, int col) throws SQLException {
    long v = rs.getLong(col);
    return rs.wasNull() ? null : v;
  }

  public static short getShort(ResultSet rs, int col) throws SQLException {
    short v = rs.getShort(col);
    if (rs.wasNull()) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable Short getShortOrNull(ResultSet rs, int col) throws SQLException {
    short v = rs.getShort(col);
    return rs.wasNull() ? null : v;
  }

  public static double getDouble(ResultSet rs, int col) throws SQLException {
    double v = rs.getDouble(col);
    if (rs.wasNull()) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable Double getDoubleOrNull(ResultSet rs, int col) throws SQLException {
    double v = rs.getDouble(col);
    return rs.wasNull() ? null : v;
  }

  public static float getFloat(ResultSet rs, int col) throws SQLException {
    float v = rs.getFloat(col);
    if (rs.wasNull()) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable Float getFloatOrNull(ResultSet rs, int col) throws SQLException {
    float v = rs.getFloat(col);
    return rs.wasNull() ? null : v;
  }

  public static boolean getBoolean(ResultSet rs, int col) throws SQLException {
    boolean v = rs.getBoolean(col);
    if (rs.wasNull()) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable Boolean getBooleanOrNull(ResultSet rs, int col) throws SQLException {
    boolean v = rs.getBoolean(col);
    return rs.wasNull() ? null : v;
  }

  public static BigDecimal getBigDecimal(ResultSet rs, int col) throws SQLException {
    BigDecimal v = rs.getBigDecimal(col);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable BigDecimal getBigDecimalOrNull(ResultSet rs, int col)
      throws SQLException {
    return rs.getBigDecimal(col);
  }

  public static Instant getInstant(ResultSet rs, int col) throws SQLException {
    Instant v = getInstantOrNull(rs, col);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable Instant getInstantOrNull(ResultSet rs, int col) throws SQLException {
    OffsetDateTime odt = rs.getObject(col, OffsetDateTime.class);
    if (odt != null) {
      return odt.toInstant();
    }
    Timestamp ts = rs.getTimestamp(col);
    return ts == null ? null : ts.toInstant();
  }

  public static OffsetDateTime getOffsetDateTime(ResultSet rs, int col) throws SQLException {
    OffsetDateTime v = rs.getObject(col, OffsetDateTime.class);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable OffsetDateTime getOffsetDateTimeOrNull(ResultSet rs, int col)
      throws SQLException {
    return rs.getObject(col, OffsetDateTime.class);
  }

  public static LocalDate getLocalDate(ResultSet rs, int col) throws SQLException {
    LocalDate v = rs.getObject(col, LocalDate.class);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable LocalDate getLocalDateOrNull(ResultSet rs, int col) throws SQLException {
    return rs.getObject(col, LocalDate.class);
  }

  public static LocalDateTime getLocalDateTime(ResultSet rs, int col) throws SQLException {
    LocalDateTime v = rs.getObject(col, LocalDateTime.class);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable LocalDateTime getLocalDateTimeOrNull(ResultSet rs, int col)
      throws SQLException {
    return rs.getObject(col, LocalDateTime.class);
  }

  public static UUID getUuid(ResultSet rs, int col) throws SQLException {
    UUID v = getUuidOrNull(rs, col);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static @Nullable UUID getUuidOrNull(ResultSet rs, int col) throws SQLException {
    Object raw = rs.getObject(col);
    if (raw == null) {
      return null;
    }
    if (raw instanceof UUID u) {
      return u;
    }
    return UUID.fromString(raw.toString());
  }

  public static byte[] getBytes(ResultSet rs, int col) throws SQLException {
    byte[] v = rs.getBytes(col);
    if (v == null) {
      throw nullColumn(rs, col);
    }
    return v;
  }

  public static byte @Nullable [] getBytesOrNull(ResultSet rs, int col) throws SQLException {
    return rs.getBytes(col);
  }

  public static <E extends Enum<E>> E getEnum(ResultSet rs, int col, Class<E> enumType)
      throws SQLException {
    return parseEnum(getString(rs, col), enumType);
  }

  public static <E extends Enum<E>> @Nullable E getEnumOrNull(
      ResultSet rs, int col, Class<E> enumType) throws SQLException {
    String raw = rs.getString(col);
    return raw == null ? null : parseEnum(raw, enumType);
  }

  private static <E extends Enum<E>> E parseEnum(String raw, Class<E> enumType) {
    try {
      return Enum.valueOf(enumType, raw);
    } catch (IllegalArgumentException ignored) {
      E[] constants = enumType.getEnumConstants();
      if (constants != null) {
        for (E constant : constants) {
          if (constant.name().equalsIgnoreCase(raw)) {
            return constant;
          }
        }
      }
      throw new IllegalArgumentException(
          "No enum constant " + enumType.getSimpleName() + "." + raw);
    }
  }

  private static IllegalStateException nullColumn(ResultSet rs, int col) {
    String name;
    try {
      name = rs.getMetaData().getColumnLabel(col);
    } catch (SQLException ignored) {
      name = "#" + col;
    }
    return new IllegalStateException("column '" + name + "' was NULL for a non-null Java type");
  }

  // ---- scalar row mappers (column 1) ---------------------------------------------------------

  public static final SqlRowMapper<String> STRING_MAPPER = rs -> getString(rs, 1);
  public static final SqlRowMapper<Integer> INT_MAPPER = rs -> getInt(rs, 1);
  public static final SqlRowMapper<Long> LONG_MAPPER = rs -> getLong(rs, 1);
  public static final SqlRowMapper<Short> SHORT_MAPPER = rs -> getShort(rs, 1);
  public static final SqlRowMapper<Double> DOUBLE_MAPPER = rs -> getDouble(rs, 1);
  public static final SqlRowMapper<Float> FLOAT_MAPPER = rs -> getFloat(rs, 1);
  public static final SqlRowMapper<Boolean> BOOLEAN_MAPPER = rs -> getBoolean(rs, 1);
  public static final SqlRowMapper<BigDecimal> DECIMAL_MAPPER = rs -> getBigDecimal(rs, 1);
  public static final SqlRowMapper<Instant> INSTANT_MAPPER = rs -> getInstant(rs, 1);
  public static final SqlRowMapper<OffsetDateTime> OFFSET_DATE_TIME_MAPPER =
      rs -> getOffsetDateTime(rs, 1);
  public static final SqlRowMapper<LocalDate> LOCAL_DATE_MAPPER = rs -> getLocalDate(rs, 1);
  public static final SqlRowMapper<LocalDateTime> LOCAL_DATE_TIME_MAPPER =
      rs -> getLocalDateTime(rs, 1);
  public static final SqlRowMapper<UUID> UUID_MAPPER = rs -> getUuid(rs, 1);
  public static final SqlRowMapper<byte[]> BYTES_MAPPER = rs -> getBytes(rs, 1);
}
