package io.logres.seroni.examples.ordersdemo;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.database.sql.Sql;
import io.logres.seroni.database.sql.SqlQueries;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.Optional;

/**
 * Typed SQL queries for orders and their lines.
 *
 * <p>Validated at compile time by {@code seroni-sql} ({@link OrderSqlImpl}) and schema-verified
 * against PostgreSQL 18 via {@code SqlSchemaCheck.verify(..., OrderSqlImpl.QUERIES)}.
 */
@SqlQueries
public interface OrderSql {

  /**
   * Returns the generated implementation.
   *
   * @return the singleton implementation
   */
  static OrderSql create() {
    return OrderSqlImpl.INSTANCE;
  }

  /**
   * Root order header row returned by {@link #findHeader}.
   *
   * @param version optimistic locking version
   * @param customer customer name
   * @param status current lifecycle status
   */
  record FindHeaderRow(long version, String customer, OrderStatus status) {}

  /** The order's root row, for its client only. */
  @Sql(
      """
      SELECT version, customer, status
        FROM orders
       WHERE id = :id AND client_id = :clientId
      """)
  Optional<FindHeaderRow> findHeader(Connection connection, OrderId id, ClientId clientId)
      throws SQLException;

  /** The order's lines in the order they were added. */
  @Sql(
      """
      SELECT line_id, sku, quantity, unit_price_cents
        FROM order_lines
       WHERE order_id = :orderId
       ORDER BY position
      """)
  List<OrderLine> linesOf(Connection connection, OrderId orderId) throws SQLException;

  /** Inserts a new order header at version 1. */
  @Sql(
      """
      INSERT INTO orders (id, client_id, version, customer, status)
      VALUES (:id, :clientId, 1, :customer, :status)
      """)
  int insertOrder(Tx tx, OrderId id, ClientId clientId, String customer, OrderStatus status)
      throws SQLException;

  /** Optimistic-locking header update: affected row count indicates whether the version matched. */
  @Sql(
      """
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

  /** Deletes an order header matching id, client, and optimistic-locking version. */
  @Sql(
      """
      DELETE FROM orders
       WHERE id = :id AND client_id = :clientId AND version = :version
      """)
  int deleteOrder(Tx tx, OrderId id, ClientId clientId, long version) throws SQLException;

  /** Deletes all lines belonging to an order before rewriting them. */
  @Sql("DELETE FROM order_lines WHERE order_id = :orderId")
  int deleteLines(Tx tx, OrderId orderId) throws SQLException;

  /** Inserts one order line at its ordered position. */
  @Sql(
      """
      INSERT INTO order_lines (order_id, position, line_id, sku, quantity, unit_price_cents)
      VALUES (:orderId, :position, :lineId, :sku, :quantity, :unitPriceCents)
      """)
  int insertLine(
      Tx tx,
      OrderId orderId,
      int position,
      String lineId,
      String sku,
      int quantity,
      long unitPriceCents)
      throws SQLException;

  /** One summary row per order of a client, including line count, total cents, and first SKU. */
  @Sql(
      """
      SELECT o.id, o.customer, o.status, o.version,
             count(l.position) AS line_count,
             coalesce(sum(l.quantity * l.unit_price_cents), 0)::bigint AS total_cents,
             min(l.sku) AS first_sku
        FROM orders o LEFT JOIN order_lines l ON l.order_id = o.id
       WHERE o.client_id = :clientId
       GROUP BY o.id
       ORDER BY o.id
      """)
  List<OrderQueries.Summary> summaries(Connection connection, ClientId clientId)
      throws SQLException;
}
