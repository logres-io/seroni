package io.logres.seroni.flowcatalyst;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminApi;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.flowcatalyst.PlatformAdminData.InvitationInfo;
import io.logres.seroni.flowcatalyst.PlatformAdminData.UserInfo;
import io.logres.seroni.flowcatalyst.PlatformUsersApi.AdminInvitation;
import io.logres.seroni.flowcatalyst.PlatformUsersApi.AdminUser;
import io.logres.seroni.flowcatalyst.PlatformUsersApi.InvitationStatus;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;

/** Implementation of the platform-projected {@code users} admin section. */
final class PlatformUsersAdmin {

  static final String ID = "admin-platform-users";

  private final ApplicationCode application;
  private final PlatformUsersApi.Operations operations;
  private final AdminSection users;

  PlatformUsersAdmin(ApplicationCode application) {
    this.application = application;
    this.operations =
        new PlatformUsersApi.Operations(
            view(application), invite(application), resend(application), revoke(application));
    this.users =
        AdminSection.of("users", "Users", "/admin/users", view(application))
            .icon("i-lucide-users")
            .description("The people who hold this application's roles, and their invitations.")
            .serving(
                operations.listUsers,
                operations.getUser,
                operations.invite,
                operations.listInvitations,
                operations.resend,
                operations.revoke);
  }

  static String view(ApplicationCode application) {
    return application.value() + ":admin:users:view";
  }

  static String invite(ApplicationCode application) {
    return application.value() + ":admin:users:invite";
  }

  static String resend(ApplicationCode application) {
    return application.value() + ":admin:users:resend";
  }

  static String revoke(ApplicationCode application) {
    return application.value() + ":admin:users:revoke";
  }

  void declare(Declarer d) {
    Admin.section(d, users);
  }

  void mount(Routes allRoutes, PlatformClient client) {
    if (client.isEnabled() && !client.application().equals(application)) {
      throw new IllegalStateException(
          "PlatformUsersAdmin is for application '"
              + application.value()
              + "' but flowcatalyst.application is '"
              + client.application().value()
              + "'");
    }
    Routes routes = allRoutes.forModule(ID);
    String own = application.value();

    routes.bind(
        operations.listUsers,
        r -> {
          int limit = AdminPlatform.limit(r.query(PlatformUsersApi.LIMIT));
          int page = AdminPlatform.cursor(r.query(PlatformUsersApi.AFTER));
          List<String> wanted = csv(r.query(PlatformUsersApi.ROLES));
          List<String> roles = ownRoles(own, wanted);
          if (!wanted.isEmpty() && roles.isEmpty()) {
            return Outcome.ok(new AdminApi.Page<AdminUser>(List.of(), null));
          }
          PlatformAdminData.UserPage found =
              AdminPlatform.call(
                  client,
                  () ->
                      client.users(
                          new PlatformAdminData.UserQuery(
                              AdminPlatform.blankToNull(r.query(PlatformUsersApi.Q)),
                              r.query(PlatformUsersApi.ACTIVE),
                              AdminPlatform.blankToNull(r.query(PlatformUsersApi.CLIENT)),
                              roles,
                              page,
                              limit,
                              null,
                              null)),
                  null,
                  null);
          List<AdminUser> items = new ArrayList<>();
          for (UserInfo u : found.users()) {
            items.add(user(own, u));
          }
          boolean more = (long) (page + 1) * limit < found.total();
          return Outcome.ok(
              new AdminApi.Page<>(List.copyOf(items), more ? String.valueOf(page + 1) : null));
        });

    routes.bind(
        operations.getUser,
        r -> {
          String id = AdminPlatform.id(r.path(PlatformUsersApi.ID), "USER_NOT_FOUND", "there is no such user");
          UserInfo u = AdminPlatform.call(client, () -> client.user(id), "USER_NOT_FOUND", "there is no such user");
          return Outcome.ok(user(own, u));
        });

    routes.bind(
        operations.invite,
        r -> {
          PlatformUsersApi.InviteBody body = r.body();
          for (String role : body.roles()) {
            if (!ownsRole(own, role)) {
              throw new HttpException(
                  403,
                  "ROLE_APP_FORBIDDEN",
                  "a role belongs to another application: roles must be this application's");
            }
          }
          boolean link = Boolean.TRUE.equals(body.returnInviteLink());
          boolean send = body.sendInvitation() == null || body.sendInvitation();
          PlatformAdminData.InviteResult made =
              AdminPlatform.write(
                  client,
                  () ->
                      client.invite(
                          new PlatformAdminData.InviteRequest(
                              body.email().trim(),
                              body.name().trim(),
                              body.clientId().trim(),
                              List.copyOf(body.roles()),
                              send,
                              link)),
                  null,
                  null);
          return Outcome.ok(
                  new PlatformUsersApi.InviteResult(
                      made.id(), made.invitationSent(), link ? made.inviteLink() : null))
              .header("Cache-Control", "no-store");
        });

    routes.bind(
        operations.listInvitations,
        r -> {
          int limit = AdminPlatform.limit(r.query(PlatformUsersApi.LIMIT));
          int page = AdminPlatform.cursor(r.query(PlatformUsersApi.AFTER));
          InvitationStatus status = r.query(PlatformUsersApi.STATUS);
          PlatformAdminData.InvitationPage found =
              AdminPlatform.call(
                  client,
                  () -> client.invitations(status == null ? null : status.name(), page, limit),
                  null,
                  null);
          List<AdminInvitation> items = new ArrayList<>();
          for (InvitationInfo i : found.invitations()) {
            items.add(invitation(own, i));
          }
          boolean more = (long) (page + 1) * limit < found.total();
          return Outcome.ok(
              new AdminApi.Page<>(List.copyOf(items), more ? String.valueOf(page + 1) : null));
        });

    routes.bind(
        operations.resend,
        r -> {
          String id =
              AdminPlatform.id(
                  r.path(PlatformUsersApi.ID), "INVITATION_NOT_FOUND", "there is no such invitation");
          boolean link = Boolean.TRUE.equals(r.body().returnInviteLink());
          PlatformAdminData.ResendResult sent =
              AdminPlatform.write(
                  client,
                  () -> client.resendInvitation(id, !link, link),
                  "INVITATION_NOT_FOUND",
                  "there is no such invitation");
          return Outcome.ok(
                  new PlatformUsersApi.ResendResult(
                      sent.expiresAt(), link ? sent.inviteLink() : null))
              .header("Cache-Control", "no-store");
        });

    routes.bind(
        operations.revoke,
        r -> {
          String id =
              AdminPlatform.id(
                  r.path(PlatformUsersApi.ID), "INVITATION_NOT_FOUND", "there is no such invitation");
          AdminPlatform.write(
              client,
              () -> {
                client.revokeInvitation(id);
                return Boolean.TRUE;
              },
              "INVITATION_NOT_FOUND",
              "there is no such invitation");
          return Outcome.noContent();
        });
  }

  private static List<String> ownRoles(String own, List<String> wanted) {
    List<String> out = new ArrayList<>();
    for (String role : wanted) {
      if (ownsRole(own, role)) {
        out.add(role);
      }
    }
    return List.copyOf(out);
  }

  private static boolean ownsRole(String own, String role) {
    return !role.contains(":") || role.startsWith(own + ":");
  }

  private static List<String> csv(@Nullable String text) {
    List<String> out = new ArrayList<>();
    if (text != null) {
      for (String part : text.split(",")) {
        if (!part.isBlank()) {
          out.add(part.trim());
        }
      }
    }
    return List.copyOf(out);
  }

  private static List<String> ownOnly(String own, List<String> roles) {
    List<String> out = new ArrayList<>();
    for (String role : roles) {
      if (role.startsWith(own + ":")) {
        out.add(role);
      }
    }
    return List.copyOf(out);
  }

  private static AdminUser user(String own, UserInfo u) {
    return new AdminUser(
        u.id(),
        u.email(),
        u.name(),
        u.active(),
        u.clientId(),
        u.idpType(),
        ownOnly(own, u.roles()),
        u.invitation(),
        u.lastLoginAt(),
        u.createdAt());
  }

  private static AdminInvitation invitation(String own, InvitationInfo i) {
    return new AdminInvitation(
        i.userId(),
        i.email(),
        i.name(),
        i.clientId(),
        ownOnly(own, i.roles()),
        "EXPIRED".equals(i.status()) ? InvitationStatus.EXPIRED : InvitationStatus.PENDING,
        i.createdAt(),
        i.expiresAt());
  }
}
