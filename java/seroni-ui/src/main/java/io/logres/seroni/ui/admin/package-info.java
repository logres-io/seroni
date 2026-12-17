/**
 * The admin area of a server-rendered service (contract admin-ui): the shell and the pages of the
 * framework's admin sections, rendered with the kit and Datastar over the sections' typed
 * operations, which each page calls in process ({@link io.logres.seroni.http.OperationCalls})
 * with the request's {@code Context}. Start at {@link io.logres.seroni.ui.admin.AdminPages}.
 * {@code framework-admin} is an optional dependency of {@code seroni-ui}: an application that uses
 * these pages declares it, which it has anyway.
 */
@NullMarked
package io.logres.seroni.ui.admin;

import org.jspecify.annotations.NullMarked;
