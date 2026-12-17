package io.logres.seroni.usecase;

import java.util.Map;

/**
 * Implemented by a command that wants its data in the audit row. Commands that deliberately omit
 * all command fields implement {@link NoAuditData} instead. Every field on an {@code AuditData}
 * command must either be referenced in {@link #auditData()} or annotated with {@link AuditOmit};
 * sensitive fields ({@code Secret}, {@code ProtectedValue}, {@code DocumentLink}) must always be
 * annotated with {@link AuditOmit} and never referenced in {@link #auditData()}.
 */
public interface AuditData {

  /**
   * The data to record.
   *
   * @return values that serialise to JSON
   */
  Map<String, Object> auditData();
}
