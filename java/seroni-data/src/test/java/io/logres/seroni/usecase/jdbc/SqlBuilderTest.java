package io.logres.seroni.usecase.jdbc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatNullPointerException;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.Types;
import java.util.List;
import java.util.Map;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.postgresql.ds.PGSimpleDataSource;

class SqlBuilderTest {

  enum Status {
    OPEN,
    SHIPPED,
    CANCELLED
  }

  record OrderRow(String id, String customer, Status status, long totalCents) {}

  static final RowMapper<OrderRow> ORDER_ROW =
      row ->
          new OrderRow(
              row.string("id"),
              row.string("customer"),
              Status.valueOf(row.string("status")),
              row.longValue("total_cents"));

  static final Map<String, String> ALLOWED_SORTS =
      Map.of(
          "customer", "customer ASC, id ASC",
          "total_desc", "total_cents DESC, id ASC",
          "id", "id ASC");

  static PostgresFixture pg;
  static DataSource ds;

  @BeforeAll
  static void start() {
    pg = PostgresFixture.start();
    PGSimpleDataSource source = new PGSimpleDataSource();
    source.setUrl(pg.jdbcUrl());
    source.setUser(pg.username());
    source.setPassword(pg.password());
    ds = source;
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  @BeforeEach
  void reset() {
    pg.reset();
    pg.execute(
        """
        CREATE TABLE orders (
          id text PRIMARY KEY,
          client_id text NOT NULL,
          customer text NOT NULL,
          status text NOT NULL,
          total_cents bigint NOT NULL,
          note text
        )
        """);
  }

  private void seedOrders() throws Exception {
    List<OrderRow> rows =
        List.of(
            new OrderRow("o1", "Acme Corp", Status.OPEN, 1000),
            new OrderRow("o2", "100% Real_Deals\\Co", Status.OPEN, 2500),
            new OrderRow("o3", "Beta Logistics", Status.SHIPPED, 5000),
            new OrderRow("o4", "Gamma Freight", Status.CANCELLED, 750));
    SqlBuilder.named(
            "seedOrders",
            "INSERT INTO orders (id, client_id, customer, status, total_cents, note) VALUES ")
        .appendTuples(
            rows,
            r ->
                List.of(
                    r.id(),
                    new ClientId("acme"),
                    r.customer(),
                    r.status(),
                    r.totalCents(),
                    r.id().equals("o3") ? "priority" : Jdbc.nullOf(Types.VARCHAR)))
        .update(ds);

    SqlBuilder.of(
            "INSERT INTO orders (id, client_id, customer, status, total_cents) VALUES ")
        .appendTuples(
            List.of(new OrderRow("o9", "Other Tenant Co", Status.OPEN, 9999)),
            r -> List.of(r.id(), new ClientId("other"), r.customer(), r.status(), r.totalCents()))
        .update(ds);
  }

  @Test
  void dynamicListFiltersSortAndPaginationWorkAgainstPostgres() throws Exception {
    seedOrders();

    SqlFilter filter =
        SqlFilter.create()
            .eq("client_id", new ClientId("acme"))
            .optionalEq("status", Status.OPEN)
            .optionalGte("total_cents", 1000L)
            .optionalLte("total_cents", null);

    List<OrderRow> rows =
        SqlBuilder.named(
                "listOrders", "SELECT id, customer, status, total_cents FROM orders")
            .where(filter)
            .orderBy("total_desc", ALLOWED_SORTS, "id ASC")
            .limit(1)
            .offset(0)
            .query(ds, ORDER_ROW);

    assertThat(rows).extracting(OrderRow::id).containsExactly("o2");
  }

  @Test
  void escapeLikeProtectsWildcardsAndBackslashes() throws Exception {
    seedOrders();

    SqlFilter filter =
        SqlFilter.create()
            .eq("client_id", new ClientId("acme"))
            .ilike("customer", "%" + SqlFilter.escapeLike("100% real_deals\\co") + "%");

    List<OrderRow> rows =
        SqlBuilder.named("searchOrders", "SELECT id, customer, status, total_cents FROM orders")
            .where(filter)
            .query(ds, ORDER_ROW);

    assertThat(rows).extracting(OrderRow::id).containsExactly("o2");
  }

  @Test
  void requiredInIsFailClosedWhenEmptyWhileOptionalInSkips() throws Exception {
    seedOrders();

    SqlFilter requiredEmpty =
        SqlFilter.create().eq("client_id", new ClientId("acme")).in("status", List.of());
    List<OrderRow> none =
        SqlBuilder.named("emptyRequiredIn", "SELECT id, customer, status, total_cents FROM orders")
            .where(requiredEmpty)
            .query(ds, ORDER_ROW);
    assertThat(none).isEmpty();

    SqlFilter optionalEmpty =
        SqlFilter.create()
            .eq("client_id", new ClientId("acme"))
            .optionalIn("status", List.of())
            .optionalIn("id", null);
    List<OrderRow> allForClient =
        SqlBuilder.named("emptyOptionalIn", "SELECT id, customer, status, total_cents FROM orders")
            .where(optionalEmpty)
            .orderBy(null, ALLOWED_SORTS, "id ASC")
            .query(ds, ORDER_ROW);
    assertThat(allForClient).extracting(OrderRow::id).containsExactly("o1", "o2", "o3", "o4");

    SqlFilter matchingIn =
        SqlFilter.create()
            .eq("client_id", new ClientId("acme"))
            .in("status", List.of(Status.OPEN, Status.SHIPPED));
    List<OrderRow> openAndShipped =
        SqlBuilder.named("matchingIn", "SELECT id, customer, status, total_cents FROM orders")
            .where(matchingIn)
            .orderBy("id", ALLOWED_SORTS, "id ASC")
            .query(ds, ORDER_ROW);
    assertThat(openAndShipped).extracting(OrderRow::id).containsExactly("o1", "o2", "o3");
  }

  @Test
  void andClauseAndCustomPredicatesComposeOntoExistingWhere() throws Exception {
    seedOrders();

    SqlFilter extra =
        SqlFilter.create()
            .isNotNull("note")
            .clause("total_cents BETWEEN ? AND ?", 1000L, 6000L)
            .ne("status", Status.CANCELLED);

    List<OrderRow> rows =
        SqlBuilder.named(
                "priorityOrders",
                "SELECT id, customer, status, total_cents FROM orders WHERE client_id = ?")
            .append("", new ClientId("acme"))
            .and(extra)
            .query(ds, ORDER_ROW);

    assertThat(rows).extracting(OrderRow::id).containsExactly("o3");
  }

  @Test
  void appendInAndTxOverloadsParticipateInTransactions() throws Exception {
    try (Connection conn = ds.getConnection()) {
      conn.setAutoCommit(false);
      Tx tx = Tx.of(conn);
      int inserted =
          SqlBuilder.named(
                  "batchInsert",
                  "INSERT INTO orders (id, client_id, customer, status, total_cents) VALUES ")
              .appendTuples(
                  List.of("tx1", "tx2"),
                  id -> List.of(id, new ClientId("acme"), "Tx Customer", Status.OPEN, 500L))
              .update(tx);
      assertThat(inserted).isEqualTo(2);

      List<String> ids =
          SqlBuilder.named("findBatch", "SELECT id FROM orders WHERE id IN ")
              .appendIn(List.of("tx1", "tx2"))
              .append(" ORDER BY id ASC")
              .query(tx, row -> row.string("id"));
      assertThat(ids).containsExactly("tx1", "tx2");

      conn.rollback();
    }

    assertThat(
            SqlBuilder.of("SELECT count(*) AS n FROM orders")
                .queryOne(ds, row -> row.longValue("n"))
                .orElseThrow())
        .isZero();
  }

  @Test
  void namedOrderByAndGuardrailsRejectInvalidInputs() {
    assertThat(SqlBuilder.named("list_orders_2", "SELECT 1").sql())
        .isEqualTo("-- name: list_orders_2\nSELECT 1");

    assertThatIllegalArgumentException()
        .isThrownBy(() -> SqlBuilder.named("list orders", "SELECT 1"));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> SqlBuilder.named("list-orders", "SELECT 1"));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> SqlBuilder.named("", "SELECT 1"));

    assertThatIllegalArgumentException()
        .isThrownBy(
            () ->
                SqlBuilder.of("SELECT id FROM orders")
                    .orderBy("id; DROP TABLE orders", ALLOWED_SORTS, "id ASC"));

    assertThatIllegalArgumentException()
        .isThrownBy(() -> SqlBuilder.of("SELECT 1").limit(-1));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> SqlBuilder.of("SELECT 1").offset(-1));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> SqlBuilder.of("SELECT 1 WHERE id IN ").appendIn(List.of()));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> SqlBuilder.of("INSERT INTO t VALUES ").appendTuples(List.of(), x -> List.of(x)));
    assertThatIllegalArgumentException()
        .isThrownBy(
            () ->
                SqlBuilder.of("INSERT INTO t VALUES ")
                    .appendTuples(List.of(1, 2), i -> i == 1 ? List.of("a") : List.of("a", "b")));

    assertThatNullPointerException()
        .isThrownBy(() -> SqlFilter.create().eq("status", null));
  }

  @Test
  void filterSqlRenderingCoversRemainingOperators() {
    SqlFilter empty = SqlFilter.create();
    assertThat(empty.isEmpty()).isTrue();
    assertThat(empty.where()).isEmpty();
    assertThat(empty.andClause()).isEmpty();
    assertThat(empty.params()).isEmpty();

    SqlFilter f =
        SqlFilter.create()
            .gt("a", 1)
            .lt("b", 2)
            .like("c", "foo%")
            .isNull("d")
            .cond("e = true")
            .optionalGt("f", null)
            .optionalLt("g", null)
            .optionalNe("h", null)
            .optionalLike("i", null)
            .optionalIlike("j", null);

    assertThat(f.where())
        .isEqualTo(" WHERE a > ? AND b < ? AND c LIKE ? AND d IS NULL AND e = true");
    assertThat(f.andClause())
        .isEqualTo(" AND a > ? AND b < ? AND c LIKE ? AND d IS NULL AND e = true");
    assertThat(f.params()).containsExactly(1, 2, "foo%");
  }
}
