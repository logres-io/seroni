/**
 * The admin area of a server-rendered service (contract admin-ui): the shell and the pages of the
 * framework's admin sections, rendered with the kit and Datastar over the sections' typed
 * operations, which each page calls in process ({@link io.logres.tarva.http.OperationCalls})
 * with the request's {@code Context}. Start at {@link io.logres.tarva.ui.admin.AdminPages}.
 * {@code framework-admin} is an optional dependency of {@code tarva-ui}: an application that uses
 * these pages declares it, which it has anyway.
 */
@NullMarked
package io.logres.tarva.ui.admin;

import org.jspecify.annotations.NullMarked;
