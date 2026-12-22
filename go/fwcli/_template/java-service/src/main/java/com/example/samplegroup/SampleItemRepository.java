package com.example.samplegroup;

import com.example.samplegroup.SampleItemSql.CountByStatusRow;
import com.example.samplegroup.SampleItemSql.FindByIdRow;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.database.Database;
import io.logres.seroni.usecase.Repository;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.stream.Collectors;
import org.jspecify.annotations.Nullable;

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
   * Reads one page of {@code client}'s sample items, newest first (id descending).
   *
   * @param db the database
   * @param client the owning client
   * @param status only items in this status, or null for any
   * @param after the id of the last item of the previous page, or null for the first page
   * @param size how many to read; one more than the page shows whether there is a next one
   * @return the sample items
   * @throws SQLException on a database error
   */
  public List<SampleItem> page(
      Database db,
      ClientId client,
      @Nullable SampleItemStatus status,
      @Nullable String after,
      int size)
      throws SQLException {
    try (Connection c = db.dataSource().getConnection()) {
      return SampleItemSql.listPage(c, client, status, after, size).stream()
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

  /**
   * Counts {@code client}'s sample items by status.
   *
   * @param db the database
   * @param client the owning client
   * @return the count of each status the client has items in
   * @throws SQLException on a database error
   */
  public Map<SampleItemStatus, Long> countByStatus(Database db, ClientId client)
      throws SQLException {
    try (Connection c = db.dataSource().getConnection()) {
      return SampleItemSql.countByStatus(c, client).stream()
          .collect(Collectors.toMap(CountByStatusRow::status, CountByStatusRow::total));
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
