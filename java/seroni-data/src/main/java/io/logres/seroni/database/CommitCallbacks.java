package io.logres.seroni.database;

/**
 * What a connection of a framework {@link Database} offers the runner: a queue of functions that
 * run after the transaction on that connection commits. For framework use; application code runs
 * work after a commit as a receiver of an event, not through this.
 *
 * <p>Every connection a {@link Database} hands out implements it. Reach it with {@code
 * connection.unwrap(CommitCallbacks.class)}; {@code connection.isWrapperFor(CommitCallbacks.class)}
 * is false for a connection that is not one of a framework {@link Database}, such as a raw driver
 * connection, whose commit the framework cannot see.
 *
 * <p>The rules, which are those of write-path contract section 4a, item 7:
 *
 * <ul>
 *   <li>{@code commit()} runs the queued functions, in the order they were queued, after the
 *       commit succeeded, and empties the queue. A commit that throws drops them.
 *   <li>{@code setAutoCommit(true)} in a transaction commits it, so the queued functions run after
 *       it succeeds.
 *   <li>{@code rollback()} and {@code close()} drop them. {@code rollback(Savepoint)} does not: the
 *       runner queues a joined run's functions only after it has released its savepoint, so nothing
 *       of a run that was rolled back to its savepoint is ever in the queue.
 *   <li>A function that throws a {@link RuntimeException} is logged at ERROR and the rest still
 *       run.
 * </ul>
 */
public interface CommitCallbacks {

  /**
   * Queues a function to run once, after this connection's transaction commits.
   *
   * @param fn the function
   */
  void afterCommit(Runnable fn);
}
