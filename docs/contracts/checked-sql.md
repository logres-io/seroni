# Contract: checked SQL (typed queries & schema verification)

Status: M2b (updated for `@SqlQueries` + PostgreSQL 18 `SqlSchemaCheck`). "SQL you can read,
checked at build time" (framework-plumbing.md section 7).

## 1. Primary Java approach: `@SqlQueries` + `SqlSchemaCheck`

Queries are declared on a Java interface annotated with `@SqlQueries`
(`io.logres.seroni.database.sql.SqlQueries`) using real Java domain types (`OrderId`, `ClientId`,
enums, `@Nullable` record components) and pure SQL in `@Sql(""" ... """)` or `@SqlFile("...")` —
with **zero** `-- param:` or `-- column:` comment DSL and no committed `src/main/java-generated/`
files.

```java
@SqlQueries
public interface OrderSql {

  static OrderSql create() {
    return OrderSqlImpl.INSTANCE;
  }

  record FindHeaderRow(long version, String customer, OrderStatus status) {}

  @Sql("""
      SELECT version, customer, status
        FROM orders
       WHERE id = :id AND client_id = :clientId
      """)
  Optional<FindHeaderRow> findHeader(Connection connection, OrderId id, ClientId clientId)
      throws SQLException;

  @Sql("""
      SELECT line_id, sku, quantity, unit_price_cents
        FROM order_lines
       WHERE order_id = :orderId
       ORDER BY position
      """)
  List<OrderLine> linesOf(Connection connection, OrderId orderId) throws SQLException;

  @Sql("""
      UPDATE orders
         SET version = :newVersion, customer = :customer, status = :status
       WHERE id = :id AND client_id = :clientId AND version = :version
      """)
  int updateOrder(
      Tx tx,
      long newVersion,
      String customer,
      OrderStatus status,
      OrderId id,
      ClientId clientId,
      long version)
      throws SQLException;
}
```

### Compile-time checking (`seroni-sql` annotation processor)

Adding `io.logres:seroni-sql` to `maven-compiler-plugin`'s `<annotationProcessorPaths>` runs
`io.logres.seroni.sql.processor.SqlQueriesProcessor` during normal `javac` compilation:

- Every abstract method must carry `@Sql` or `@SqlFile` (never both, never blank).
- The first parameter must be `java.sql.Connection` or `io.logres.seroni.usecase.Tx` (from which
  the generated code calls `tx.connection()`).
- Every `:param` placeholder in SQL (ignoring PostgreSQL `::type` casts, string/dollar-quoted
  literals, quoted identifiers, and `--` / `/* */` comments) must match a Java parameter (exact
  name or `snake_case` → `lowerCamel`), and every Java parameter must be referenced in SQL.
- `Collection<?>` parameters expand cleanly for `IN (:ids)` (including empty lists, without SQL
  syntax errors).
- Supported bind and result types: primitives and boxed numbers/booleans, `String`, `BigDecimal`,
  `Instant`, `OffsetDateTime`, `LocalDate`, `LocalDateTime`, `UUID`, `byte[]`, `enum` (bound via
  `name()`, read via `valueOf` with case-insensitive fallback), single-component value `record`s
  such as `OrderId` / `ClientId` (and value classes with `of`/`parse`), and Java `record` DTOs
  (mapped by `snake_case`/exact column label once per `ResultSet`, with positional fallback).
- Return types:
  - Mutations (`INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE` without `RETURNING`): `void`,
    `int`, or `long`.
  - Queries (`SELECT`, `WITH ... SELECT`, or `... RETURNING`): `Optional<R>`, `List<R>`,
    `@Nullable R`, or required `R`.
- Methods may declare `throws SQLException` (propagated directly for `Repository` / `UseCases`) or
  omit it (wrapping `SQLException` in `UncheckedSqlException`).

### Generated `<InterfaceName>Impl` and statement naming

For `OrderSql`, the processor generates `OrderSqlImpl` in the same package (NullAway-clean,
zero runtime reflection) with:

- `public static final OrderSqlImpl INSTANCE`
- `public static final String <METHOD_UPPER_SNAKE>_SQL` starting with `-- name: <methodName>\n`
  so Seroni's `StatementTracer` names every span `db <methodName>` and every database metric's
  `query` label `<methodName>` ([tracing](tracing.md) sections 6.4 and 15).
- `public static final List<SqlStatement> QUERIES` containing every `(name, sql)` pair in the
  interface.

### PostgreSQL 18 schema verification (`SqlSchemaCheck`)

In tests (with embedded PostgreSQL 18 via `PostgresFixture`, requiring no Docker):

```java
SqlSchemaCheck.verify(connection, OrderSqlImpl.QUERIES);
// or SqlSchemaCheck.verify(dataSource, OrderSqlImpl.QUERIES);
```

`SqlSchemaCheck.verify` sends every statement through PostgreSQL server-side `Parse` / `Describe`
without executing it, collecting **all** failing queries (typos, renamed/missing columns, missing
tables, type errors, syntax errors) into a single `SqlSchemaCheck.SchemaCheckException` report.

### Maven setup

```xml
<plugin>
  <artifactId>maven-compiler-plugin</artifactId>
  <configuration>
    <annotationProcessorPaths combine.children="append">
      <path>
        <groupId>io.logres</groupId>
        <artifactId>seroni-sql</artifactId>
        <version>${project.version}</version>
      </path>
    </annotationProcessorPaths>
  </configuration>
</plugin>
```

---

## 2. Legacy `.sql`-file generator (`seroni-sql-maven-plugin`)

The earlier `.sql`-file generator (`src/main/sql/**/*.sql` with `-- name:`, `-- param:`,
`-- column:` comments, `seroni-sql-maven-plugin` goals `generate`, `check`, `add-source`, and
committed `src/main/java-generated/`) remains in `seroni-sql` and `seroni-sql-maven-plugin` for
backwards compatibility. New modules and examples should use `@SqlQueries` + `SqlSchemaCheck`
above.

---

## 3. Blood (experimental)

Statements stay text in the code (`seroni.data.Statement.new(..)`), and nothing is generated. A test calls `seroni.data.check_sql(mut db, folder)`
on a connection that has the migrated tables. It reads the statements from the `.blood` files, tests left out, and sends each through `PREPARE` in
a read-only transaction that is rolled back, so nothing runs. The report has all problems at once, with file and line: what PostgreSQL refuses,
and a statement whose directly following `.bind(..)` calls are more or fewer than its parameters.

A statement whose text is not known before the program runs is listed as `unread`, and is no failure. The types that the code reads columns as are
not compared.
