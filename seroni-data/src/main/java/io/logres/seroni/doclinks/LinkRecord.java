package io.logres.seroni.doclinks;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * A committed row of {@code fw_document_links}, as {@link DocumentLinksTesting#records} reads it.
 * There is no secret: none is stored.
 *
 * @param id the link's id
 * @param client the client
 * @param store the object store
 * @param key the key
 * @param downloadName the download name, or null
 * @param reference the reference
 * @param createdAt when it was made, from the injected clock
 * @param expiresAt when it stops
 * @param maxUses the use limit, or null for none
 * @param uses the redirects answered
 * @param firstUsedAt the first use, or null
 * @param lastUsedAt the last use, or null
 * @param revokedAt when it was revoked, or null
 * @param revokedCorrelationId the use case that revoked it, or null
 * @param principalId who made it, or null
 * @param correlationId the use case that made it
 */
public record LinkRecord(
    String id,
    String client,
    String store,
    String key,
    @Nullable String downloadName,
    String reference,
    Instant createdAt,
    Instant expiresAt,
    @Nullable Integer maxUses,
    int uses,
    @Nullable Instant firstUsedAt,
    @Nullable Instant lastUsedAt,
    @Nullable Instant revokedAt,
    @Nullable String revokedCorrelationId,
    @Nullable String principalId,
    String correlationId) {}
