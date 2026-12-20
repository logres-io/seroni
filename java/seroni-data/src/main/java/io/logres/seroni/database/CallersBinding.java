package io.logres.seroni.database;

import java.sql.Connection;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * The connection a thread has been told to read on ({@link Database#onConnection}), kept in a
 * {@link ScopedValue} as the framework keeps the active span: it is bound for the body and gone
 * when the body ends, and a thread forked inside the body inherits it. One binding per {@link
 * Database}; bindings of different databases chain, so a joined run on one database inside a
 * joined run on another leaves the first's binding in place.
 *
 * @param source the data source of the database the binding is for
 * @param callers the caller's connection
 * @param outer the binding in place when this one was made, or null
 */
record CallersBinding(DataSource source, Connection callers, @Nullable CallersBinding outer) {

  static final ScopedValue<CallersBinding> BOUND = ScopedValue.newInstance();

  /** The caller's connection bound for this data source on this thread, or null when none. */
  static @Nullable Connection of(DataSource source) {
    if (!BOUND.isBound()) {
      return null;
    }
    for (CallersBinding b = BOUND.get(); b != null; b = b.outer()) {
      if (b.source() == source) {
        return b.callers();
      }
    }
    return null;
  }

  /** The binding now in place on this thread, or null. */
  static @Nullable CallersBinding current() {
    return BOUND.isBound() ? BOUND.get() : null;
  }
}
