package io.logres.seroni.database.sql;

import java.lang.annotation.Documented;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Loads a pure {@code .sql} resource (with zero comment DSL) for a {@link SqlQueries} interface
 * method. Named parameters use {@code :paramName} syntax matching the method's Java parameters.
 */
@Documented
@Target(ElementType.METHOD)
@Retention(RetentionPolicy.CLASS)
public @interface SqlFile {

  /**
   * Resource path relative to classpath / {@code src/main/resources} (for example {@code
   * sql/find_order.sql}).
   *
   * @return the resource path
   */
  String value();
}
