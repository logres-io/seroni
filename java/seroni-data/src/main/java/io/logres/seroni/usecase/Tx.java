package io.logres.seroni.usecase;

import java.sql.Connection;

/**
 * The transaction of one attempt, handed to repositories. Application code never begins,
 * commits or rolls it back: the runner does.
 */
public final class Tx {

  private final Connection connection;

  Tx(Connection connection) {
    this.connection = connection;
  }

  /**
   * Wraps a connection that is already in a transaction, to run a use case inside it
   * ({@link UseCases#run(UseCase, io.logres.seroni.context.Context, Object, Tx)}). The
   * caller keeps the transaction: the runner never commits or rolls it back. The use case's
   * reads run on this connection and see what the caller wrote in the transaction, and its
   * after-commit functions run after the caller's {@code commit()}.
   *
   * <p>The connection has to be one that a framework {@link io.logres.seroni.database.Database}
   * handed out ({@code dataSource().getConnection()}), because the framework must see the
   * commit; {@code UseCases.run} refuses any other with an {@link IllegalArgumentException}.
   * {@code of} itself checks nothing.
   *
   * @param connection a connection of a framework database, with auto-commit off
   * @return the transaction handle
   */
  public static Tx of(Connection connection) {
    return new Tx(connection);
  }

  /**
   * The connection the attempt's transaction runs on. Do not close it or change its
   * transaction settings.
   *
   * @return the connection
   */
  public Connection connection() {
    return connection;
  }
}
