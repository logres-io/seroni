package io.logres.seroni.protect;

/**
 * The result of {@link Protector#provision}.
 *
 * @param keyId the id of the client's current key
 * @param created true when this call made the key, false when the client had one
 */
public record Provisioned(String keyId, boolean created) {}
