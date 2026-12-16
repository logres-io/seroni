package io.logres.seroni.usecase;

/**
 * Marker interface for a use-case command that deliberately records no command fields in the audit
 * row's {@code operationData} (the standard audit row with {@code entityType}, {@code entityId},
 * {@code operation}, {@code principalId}, {@code performedAt}, {@code correlationId}, and {@code
 * clientCode} is still written automatically).
 *
 * <p>{@code seroni-errorprone}'s {@code AuditDataCheck} requires every concrete command type of a
 * {@link UseCase} or {@link LoadedUseCase} to implement either {@link AuditData} or {@code
 * NoAuditData} (never both).
 */
public interface NoAuditData {}
