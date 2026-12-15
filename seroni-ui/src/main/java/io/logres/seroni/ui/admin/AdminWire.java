package io.logres.seroni.ui.admin;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The wire of the admin operations the pages call (admin contract sections 4 and 10 to 12,
 * platform-config contract section 4): structural copies of the server's schemas, decoded from the
 * operations' answers. An unknown field is ignored; an absent one is null, false or 0.
 */
final class AdminWire {

  private AdminWire() {}

  static <T> List<T> list(@Nullable List<T> items) {
    return items == null ? List.of() : items;
  }

  static String str(@Nullable String s) {
    return s == null ? "" : s;
  }

  record Page<T>(@Nullable List<T> items, @Nullable String nextCursor) {}

  record Check(@Nullable String name, @Nullable String status, boolean critical) {}

  record About(
      @Nullable String application,
      @Nullable String framework,
      @Nullable String environment,
      @Nullable String startedAt,
      boolean ready,
      @Nullable List<Check> checks) {}

  record ConfigSetting(
      @Nullable String key,
      @Nullable String module,
      @Nullable String state,
      @Nullable String source,
      @Nullable String value,
      boolean withheld,
      @Nullable String description) {}

  record Health(boolean ready, @Nullable List<Check> checks) {}

  record ConfigReport(
      @Nullable String environment,
      int set,
      int defaulted,
      int unset,
      @Nullable List<ConfigSetting> settings,
      @Nullable Health health) {}

  record EventType(
      @Nullable String id,
      @Nullable String code,
      @Nullable String name,
      @Nullable String description,
      @Nullable String subdomain,
      @Nullable String aggregate,
      @Nullable String event,
      @Nullable String status,
      int versionCount) {}

  record SpecVersion(@Nullable String version, @Nullable String status, @Nullable String schema) {}

  record EventTypeDetail(@Nullable EventType eventType, @Nullable List<SpecVersion> versions) {}

  record Role(
      @Nullable String id,
      @Nullable String name,
      @Nullable String displayName,
      @Nullable String description,
      @Nullable String source,
      boolean clientManaged,
      int permissionCount) {}

  record RoleDetail(@Nullable Role role, @Nullable List<String> permissions) {}

  record User(
      @Nullable String id,
      @Nullable String email,
      @Nullable String name,
      boolean active,
      @Nullable String clientId,
      @Nullable String idpType,
      @Nullable List<String> roles,
      @Nullable String invitation,
      @Nullable String lastLoginAt,
      @Nullable String createdAt) {}

  record Invitation(
      @Nullable String userId,
      @Nullable String email,
      @Nullable String name,
      @Nullable String clientId,
      @Nullable List<String> roles,
      @Nullable String status) {}

  /** The body of {@code inviteAdminUser}. */
  record InviteBody(
      String email, String name, String clientId, List<String> roles, boolean sendInvitation, boolean returnInviteLink) {}

  record InviteResult(@Nullable String id, boolean invitationSent, @Nullable String inviteLink) {
    @Override
    public String toString() {
      return "InviteResult[id=" + id + ", link=withheld]";
    }
  }

  /** The body of {@code resendAdminInvitation}. */
  record ResendBody(boolean returnInviteLink) {}

  record ResendResult(@Nullable String expiresAt, @Nullable String inviteLink) {
    @Override
    public String toString() {
      return "ResendResult[expiresAt=" + expiresAt + ", link=withheld]";
    }
  }

  record Event(
      @Nullable String id,
      @Nullable String type,
      @Nullable String source,
      @Nullable String subject,
      @Nullable String time,
      @Nullable String messageGroup,
      @Nullable String correlationId,
      @Nullable String clientId) {}

  record ContextEntry(@Nullable String key, @Nullable String value) {}

  record DispatchJob(
      @Nullable String id,
      @Nullable String eventId,
      @Nullable String clientId,
      @Nullable String code,
      @Nullable String status,
      @Nullable String kind,
      @Nullable String targetUrl,
      @Nullable String mode,
      @Nullable String messageGroup,
      @Nullable String createdAt,
      @Nullable String completedAt,
      int attemptCount) {}

  record EventDetail(
      @Nullable Event event,
      @Nullable String data,
      boolean dataTruncated,
      @Nullable List<ContextEntry> context,
      @Nullable String causationId,
      @Nullable List<DispatchJob> dispatchJobs) {}

  record Attempt(
      int attemptNumber,
      @Nullable String attemptedAt,
      @Nullable Long durationMillis,
      @Nullable Integer responseCode,
      @Nullable String responseBody,
      boolean responseBodyTruncated,
      boolean success,
      @Nullable String errorMessage,
      @Nullable String errorType) {}

  record DispatchJobDetail(
      @Nullable DispatchJob job,
      @Nullable String protocol,
      @Nullable Integer timeoutSeconds,
      @Nullable Integer maxRetries,
      @Nullable String retryStrategy,
      @Nullable String lastError,
      @Nullable List<Attempt> attempts) {}

  record ConfigItem(
      @Nullable String section,
      @Nullable String property,
      @Nullable String clientId,
      @Nullable String valueType,
      @Nullable String value,
      @Nullable String description,
      @Nullable String updatedAt) {}

  record ConfigList(@Nullable List<ConfigItem> items) {}

  /** The body of {@code setAdminPlatformConfig}. */
  record SetBody(String value, String valueType, @Nullable String description) {
    @Override
    public String toString() {
      return "SetBody[value=withheld, valueType=" + valueType + "]";
    }
  }

  record Revealed(@Nullable String section, @Nullable String property, @Nullable String clientId, @Nullable String value) {
    @Override
    public String toString() {
      return "Revealed[section=" + section + ", property=" + property + ", value=withheld]";
    }
  }

  /** The error envelope (http contract): code, message and the details by field. */
  record Envelope(@Nullable String error, @Nullable String message, java.util.@Nullable Map<String, String> details) {}
}
