package io.logres.seroni.clientlifecycle;

import org.jspecify.annotations.Nullable;

/**
 * Confirms a purge without an export: the operator types the client's code.
 *
 * @param confirm the client's code
 */
public record PurgeWithoutExportBody(@Nullable String confirm) {}
