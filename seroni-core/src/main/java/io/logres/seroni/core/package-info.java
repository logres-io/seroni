/**
 * Modules, the application lifecycle, named instances and drivers, and health checks (core
 * contract, sections 1 and 2).
 *
 * <p>Wiring is done in code: modules are listed on the builder, services are provided as
 * functions from a typed lookup, and everything is built and validated before
 * {@link io.logres.seroni.core.AppBuilder#start()} returns.
 */
@NullMarked
package io.logres.seroni.core;

import org.jspecify.annotations.NullMarked;
