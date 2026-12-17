/**
 * Compile-time annotation processor for {@link io.logres.seroni.database.sql.SqlQueries}
 * interfaces: validates named {@code :param} bindings and generates zero-reflection {@code
 * <InterfaceName>Impl} classes plus {@code QUERIES} lists for PostgreSQL {@code PREPARE} schema
 * verification.
 */
@NullMarked
package io.logres.seroni.sql.processor;

import org.jspecify.annotations.NullMarked;
