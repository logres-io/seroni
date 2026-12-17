package io.logres.seroni.database.sql;

import java.lang.annotation.Documented;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Marks a top-level interface whose abstract methods declare typed SQL queries via {@link Sql} or
 * {@link SqlFile}.
 *
 * <p>The {@code seroni-sql} annotation processor validates every {@code :param} placeholder against
 * the method's Java parameters at compile time and generates a zero-reflection {@code
 * <InterfaceName>Impl} class in the same package, together with a {@code QUERIES} list of {@link
 * SqlStatement}s for {@link SqlSchemaCheck#verify}.
 */
@Documented
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.CLASS)
public @interface SqlQueries {}
