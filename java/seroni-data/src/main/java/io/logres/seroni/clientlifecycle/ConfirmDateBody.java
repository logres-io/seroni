package io.logres.seroni.clientlifecycle;

import org.jspecify.annotations.Nullable;

/**
 * Confirms an offboarding date that is too near: the operator types the client's code.
 *
 * @param confirm the client's code
 */
public record ConfirmDateBody(@Nullable String confirm) {}
