/**
 * Per-client secrets an application references (secrets contract): {@link
 * io.logres.seroni.secrets.SecretResolver} resolves a {@link
 * io.logres.seroni.secrets.SecretRef} for the client the caller acts for, through named
 * store instances with the {@code env}, {@code file} and {@code memory} drivers; a store that can
 * also be written to is a {@link io.logres.seroni.secrets.SecretWriter}. Values never appear in logs,
 * messages or results other than inside a {@link io.logres.seroni.config.Secret}.
 */
@NullMarked
package io.logres.seroni.secrets;

import org.jspecify.annotations.NullMarked;
