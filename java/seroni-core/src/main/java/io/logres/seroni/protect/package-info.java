/**
 * Data protection (data-protection contract): field-level encryption with a key per client, a value
 * type that cannot be printed, logged or serialised ({@link
 * io.logres.seroni.protect.ProtectedValue}), a keyed hash for equality search, and erasure
 * by destroying a client's key.
 *
 * <p>A protected field is declared in code and given to {@link
 * io.logres.seroni.protect.ProtectModule}; the client's key is a per-client secret, read
 * (and on the first protected write, created) through the secrets module, so the framework holds no
 * key service of its own. The stored form is fixed and shared with the Go framework ({@code
 * conformance/protect}): a value sealed by one opens in the other.
 */
@NullMarked
package io.logres.seroni.protect;

import org.jspecify.annotations.NullMarked;
