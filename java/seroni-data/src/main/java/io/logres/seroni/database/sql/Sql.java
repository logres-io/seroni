package io.logres.seroni.database.sql;

import java.lang.annotation.Documented;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Declares an inline SQL statement on a {@link SqlQueries} interface method. Named parameters use
 * {@code :paramName} syntax (matching Java parameter names; PostgreSQL casts such as {@code
 * ::bigint} are ignored).
 */
@Documented
@Target(ElementType.METHOD)
@Retention(RetentionPolicy.CLASS)
public @interface Sql {

  /**
   * The SQL statement.
   *
   * @return the SQL text
   */
  String value();
}
