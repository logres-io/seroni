package com.example.samplegroup;

import com.example.samplegroup.SampleItemSql.FindByIdRow;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.database.Database;
import io.logres.seroni.usecase.Repository;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.Optional;

/**
 * Persistence for {@link SampleItem}, backed by the checked queries in {@code SampleItemSql.sql}.
 */
public final class SampleItemRepository implements Repository<SampleItemId, SampleItem> {

  @Override
  public Optional<SampleItem> find(Database db, ClientId client, SampleItemId id)
      throws SQLException {
    try (Connection c = db.dataSource().getConnection()) {
      Optional<FindByIdRow> found = SampleItemSql.findById(c, id, client);
      if (found.isEmpty()) {
        return Optional.empty();
      }
      FindByIdRow row = found.get();
      return Optional.of(
          new SampleItem(
              id, client, row.version(), row.title(), row.status(), row.createdAt(), row.updatedAt()));
    }
  }

  /**
   * Lists every sample item belonging to {@code client}, newest first (id descending).
   *
   * @param db the database
   * @param client the owning client
   * @return the client's sample items
   * @throws SQLException on a database error
   */
  public List<SampleItem> list(Database db, ClientId client) throws SQLException {
    try (Connection c = db.dataSource().getConnection()) {
      return SampleItemSql.listByClient(c, client).stream()
          .map(
              r ->
                  new SampleItem(
                      r.id(),
                      client,
                      r.version(),
                      r.title(),
                      r.status(),
                      r.createdAt(),
                      r.updatedAt()))
          .toList();
    }
  }

  @Override
  public void insert(Tx tx, SampleItem item) throws SQLException {
    SampleItemSql.insertRow(
        tx.connection(),
        item.id(),
        item.client(),
        item.title(),
        item.status(),
        item.createdAt(),
        item.updatedAt());
  }

  @Override
  public int update(Tx tx, SampleItem item) throws SQLException {
    return SampleItemSql.updateRow(
        tx.connection(),
        item.version() + 1,
        item.title(),
        item.status(),
        item.updatedAt(),
        item.id(),
        item.client(),
        item.version());
  }

  @Override
  public int delete(Tx tx, SampleItem item) throws SQLException {
    return SampleItemSql.deleteRow(tx.connection(), item.id(), item.client(), item.version());
  }
}
