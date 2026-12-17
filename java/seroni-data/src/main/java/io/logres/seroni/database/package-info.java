/**
 * Named PostgreSQL database instances and forward-only migrations (database contract, sections
 * 1 and 2).
 *
 * <p>The data source an instance hands out is wrapped so that every statement run through it is
 * timed and, inside a trace, a span (tracing contract, sections 6.4, 10 and 15): {@code
 * TracedDataSource}, {@code TracedConnection}, {@code TracedStatement}, {@code
 * TracedPreparedStatement} and {@code TracedCallableStatement} are plain classes that pass every
 * JDBC method on to the pool's own object, and {@code StatementTracer} decides what a span carries:
 * the statement's text with its placeholders, never a value bound to one.
 */
@NullMarked
package io.logres.seroni.database;

import org.jspecify.annotations.NullMarked;
