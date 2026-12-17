package io.logres.seroni.examples.ordersdemo;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.database.Database;
import io.logres.seroni.examples.ordersdemo.OrderSql.FindHeaderRow;
import io.logres.seroni.usecase.Repository;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.Optional;

/**
 * Persists the order aggregate and its lines via {@link OrderSql}. The root row carries the
 * optimistic-locking version; the lines are rewritten with it in the same transaction.
 */
public class OrderRepository implements Repository<OrderId, Order> {

  private static final OrderSql SQL = OrderSql.create();

  @Override
  public Optional<Order> find(Database db, ClientId client, OrderId id) throws SQLException {
    try (Connection c = db.dataSource().getConnection()) {
      Optional<FindHeaderRow> header = SQL.findHeader(c, id, client);
      if (header.isEmpty()) {
        return Optional.empty();
      }
      List<OrderLine> lines = SQL.linesOf(c, id);
      FindHeaderRow h = header.get();
      return Optional.of(new Order(id, client, h.version(), h.customer(), h.status(), lines));
    }
  }

  @Override
  public void insert(Tx tx, Order order) throws SQLException {
    SQL.insertOrder(tx, order.id(), order.client(), order.customer(), order.status());
    writeLines(tx, order);
  }

  @Override
  public int update(Tx tx, Order order) throws SQLException {
    int rows =
        SQL.updateOrder(
            tx,
            order.version() + 1,
            order.customer(),
            order.status(),
            order.id(),
            order.client(),
            order.version());
    if (rows == 1) {
      SQL.deleteLines(tx, order.id());
      writeLines(tx, order);
    }
    return rows;
  }

  @Override
  public int delete(Tx tx, Order order) throws SQLException {
    // The lines go with the order: ON DELETE CASCADE.
    return SQL.deleteOrder(tx, order.id(), order.client(), order.version());
  }

  private static void writeLines(Tx tx, Order order) throws SQLException {
    int position = 0;
    for (OrderLine line : order.lines()) {
      SQL.insertLine(
          tx,
          order.id(),
          position++,
          line.lineId(),
          line.sku(),
          line.quantity(),
          line.unitPriceCents());
    }
  }
}
