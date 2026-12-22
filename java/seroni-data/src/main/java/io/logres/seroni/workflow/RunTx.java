package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;

/**
 * A run held by the open transaction: its row is locked and is what the database has.
 *
 * @param tx the transaction
 * @param context the run's context ({@link RunRow#contextFor})
 * @param run the run
 */
record RunTx(Tx tx, Context context, RunRow run) {

  Connection connection() {
    return tx.connection();
  }
}
