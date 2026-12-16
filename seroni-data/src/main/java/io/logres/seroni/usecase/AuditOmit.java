package io.logres.seroni.usecase;

import java.lang.annotation.Documented;
import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Marks a record component or field on an {@link AuditData} command as intentionally omitted from
 * {@link AuditData#auditData()}.
 *
 * <p>{@code seroni-errorprone}'s {@code AuditDataCheck} requires every field on an {@link
 * AuditData} command to be either referenced in {@code auditData()} or annotated with {@code
 * @AuditOmit}, and requires sensitive fields ({@code Secret}, {@code ProtectedValue}, {@code
 * DocumentLink}) to carry {@code @AuditOmit} and never be referenced in {@code auditData()}.
 */
@Documented
@Retention(RetentionPolicy.CLASS)
@Target({ElementType.RECORD_COMPONENT, ElementType.FIELD})
public @interface AuditOmit {}
