package io.logres.seroni.flowcatalyst;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.flowcatalyst.PlatformConfigApi.ConfigItem;
import io.logres.seroni.flowcatalyst.PlatformConfigApi.ConfigList;
import io.logres.seroni.flowcatalyst.PlatformConfigApi.RevealedValue;
import io.logres.seroni.flowcatalyst.PlatformConfigApi.ValueType;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import io.logres.seroni.secrets.SecretRef;
import io.logres.seroni.secrets.SecretResolver;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Implementation of the platform-projected {@code platform-config} admin section. */
final class PlatformConfigAdmin {

  static final String ID = "admin-platform-config";

  private static final Logger LOG = LoggerFactory.getLogger(PlatformConfigAdmin.class);
  private static final Pattern SECTION = Pattern.compile("[a-z][a-z0-9-]{0,63}");
  private static final String NO_CLIENT = "_platform";

  private final ApplicationCode application;
  private final PlatformConfigApi.Operations operations;
  private final AdminSection section;

  PlatformConfigAdmin(ApplicationCode application) {
    this.application = application;
    this.operations =
        new PlatformConfigApi.Operations(view(application), manage(application), reveal(application));
    this.section =
        AdminSection.of("platform-config", "Platform config", "/admin/platform-config", view(application))
            .icon("i-lucide-key-round")
            .description("The configuration and secrets this application keeps on the platform.")
            .serving(operations.list, operations.set, operations.delete, operations.reveal);
  }

  static String view(ApplicationCode application) {
    return application.value() + ":admin:platform-config:view";
  }

  static String manage(ApplicationCode application) {
    return application.value() + ":admin:platform-config:manage";
  }

  static String reveal(ApplicationCode application) {
    return application.value() + ":admin:platform-config:reveal";
  }

  static String allClients(ApplicationCode application) {
    return application.value() + ":admin:platform-config:all-clients";
  }

  void declare(Declarer d) {
    Admin.section(d, section);
  }

  void mount(Routes allRoutes, PlatformClient client, @Nullable SecretResolver secretResolver) {
    if (client.isEnabled() && !client.application().equals(application)) {
      throw new IllegalStateException(
          "PlatformConfigAdmin is for application '"
              + application.value()
              + "' but flowcatalyst.application is '"
              + client.application().value()
              + "'");
    }
    Routes routes = allRoutes.forModule(ID);
    Optional<SecretResolver> secrets = Optional.ofNullable(secretResolver);

    routes.bind(
        operations.list,
        r -> {
          Context ctx = r.context();
          String only = AdminPlatform.blankToNull(r.query(PlatformConfigApi.SECTION_FILTER));
          if (only != null) {
            section(only);
          }
          String clientId = AdminPlatform.blankToNull(r.query(PlatformConfigApi.CLIENT));
          if (clientId != null) {
            mayActFor(ctx, client, clientId);
          }
          boolean everyClient = ctx.hasPermission(allClients(application));
          List<PlatformConfigData.Property> found =
              AdminPlatform.call(client, client::configProperties, null, null);
          String filterId = clientId == null ? null : client.canonicalClient(clientId);
          List<ConfigItem> items = new ArrayList<>();
          for (PlatformConfigData.Property p : found) {
            boolean show =
                filterId != null
                    ? filterId.equals(p.clientId())
                    : everyClient || p.clientId() == null || ownClient(ctx, client, p.clientId());
            if ((only == null || only.equals(p.section())) && show) {
              items.add(item(p.section(), p.property(), p.clientId(), p));
            }
          }
          return Outcome.ok(new ConfigList(List.copyOf(items)));
        });

    routes.bind(
        operations.set,
        r -> {
          Context ctx = r.context();
          String section = section(r.path(PlatformConfigApi.SECTION));
          String property = property(r.path(PlatformConfigApi.PROPERTY));
          String clientId = AdminPlatform.blankToNull(r.query(PlatformConfigApi.CLIENT));
          if (clientId != null) {
            mayActFor(ctx, client, clientId);
          }
          PlatformConfigApi.SetBody body = r.body();
          PlatformConfigData.SetRequest request =
              new PlatformConfigData.SetRequest(
                  body.value(), body.valueType().name(), AdminPlatform.blankToNull(body.description()));
          @Nullable String onBehalfOf = behalf(ctx);
          PlatformConfigData.Property stored =
              AdminPlatform.write(
                  client,
                  () -> client.setConfigProperty(section, property, clientId, request, onBehalfOf),
                  null,
                  null);
          evict(secrets, clientId, property);
          LOG.info(
              "platform config set by {}: {}/{} client {} as {}",
              who(ctx.principal()),
              section,
              property,
              clientId,
              body.valueType());
          return Outcome.ok(
              item(
                  section,
                  property,
                  stored.clientId() != null ? stored.clientId() : clientId,
                  withType(stored, body.valueType(), body.description())));
        });

    routes.bind(
        operations.delete,
        r -> {
          Context ctx = r.context();
          String section = section(r.path(PlatformConfigApi.SECTION));
          String property = property(r.path(PlatformConfigApi.PROPERTY));
          String clientId = AdminPlatform.blankToNull(r.query(PlatformConfigApi.CLIENT));
          if (clientId != null) {
            mayActFor(ctx, client, clientId);
          }
          @Nullable String onBehalfOf = behalf(ctx);
          AdminPlatform.write(
              client,
              () -> {
                client.deleteConfigProperty(section, property, clientId, onBehalfOf);
                return Boolean.TRUE;
              },
              null,
              null);
          evict(secrets, clientId, property);
          LOG.info(
              "platform config deleted by {}: {}/{} client {}",
              who(ctx.principal()),
              section,
              property,
              clientId);
          return Outcome.noContent();
        });

    routes.bind(
        operations.reveal,
        r -> {
          Context ctx = r.context();
          String section = section(r.path(PlatformConfigApi.SECTION));
          String property = property(r.path(PlatformConfigApi.PROPERTY));
          String clientId = AdminPlatform.blankToNull(r.query(PlatformConfigApi.CLIENT));
          if (clientId != null) {
            mayActFor(ctx, client, clientId);
          }
          @Nullable String onBehalfOf = behalf(ctx);
          PlatformConfigData.Revealed revealed =
              AdminPlatform.call(
                  client,
                  () -> client.revealConfigSecret(section, property, clientId, onBehalfOf),
                  "CONFIG_NOT_FOUND",
                  "there is no such property");
          LOG.info(
              "platform config revealed by {}: {}/{} client {}",
              who(ctx.principal()),
              section,
              property,
              clientId);
          return Outcome.ok(
                  new RevealedValue(
                      section,
                      property,
                      revealed.clientId() != null ? revealed.clientId() : clientId,
                      revealed.value(),
                      revealed.updatedAt()))
              .header("Cache-Control", "no-store");
        });
  }

  private void mayActFor(Context ctx, PlatformClient client, String clientId) {
    if (ctx.hasPermission(allClients(application))) {
      return;
    }
    if (ownClient(ctx, client, clientId)) {
      return;
    }
    throw new HttpException(403, "CLIENT_FORBIDDEN", "you may not manage the configuration of that client");
  }

  private static boolean ownClient(Context ctx, PlatformClient client, String reference) {
    String own = ctx.client().value();
    if (NO_CLIENT.equals(own)) {
      return false;
    }
    return own.equals(reference) || client.canonicalClient(own).equals(client.canonicalClient(reference));
  }

  private static void evict(Optional<SecretResolver> secrets, @Nullable String clientId, String property) {
    if (clientId == null || secrets.isEmpty()) {
      return;
    }
    try {
      secrets.get().evictEverywhere(new ClientId(clientId), property);
    } catch (IllegalArgumentException notAClientId) {
      // a reference no secret store could have been asked for
    }
  }

  private static String section(String text) {
    if (!SECTION.matcher(text).matches()) {
      throw new HttpException(
          400,
          "INVALID_NAME",
          "a section name is a lower-case letter followed by up to 63 lower-case letters, digits or hyphens");
    }
    return text;
  }

  private static String property(String text) {
    if (!SecretRef.isValidName(text)) {
      throw new HttpException(
          400,
          "INVALID_NAME",
          "a property name is lower-case letters and digits in groups separated by single hyphens, at most "
              + SecretRef.NAME_MAX
              + " characters");
    }
    return text;
  }

  private static String who(@Nullable Object principal) {
    return principal == null ? "(no principal)" : principal.toString();
  }

  private static @Nullable String behalf(Context ctx) {
    PrincipalId principal = ctx.principal();
    return principal == null ? null : principal.value();
  }

  private static PlatformConfigData.Property withType(
      PlatformConfigData.Property stored, ValueType type, @Nullable String description) {
    return new PlatformConfigData.Property(
        stored.section(),
        stored.property(),
        stored.clientId(),
        type.name(),
        stored.value(),
        stored.description() != null ? stored.description() : AdminPlatform.blankToNull(description),
        stored.updatedAt());
  }

  private static ConfigItem item(
      String section, String property, @Nullable String clientId, PlatformConfigData.Property p) {
    boolean plain = PlatformConfigData.PLAIN.equals(p.valueType());
    return new ConfigItem(
        section,
        property,
        clientId,
        plain ? ValueType.PLAIN : ValueType.SECRET,
        plain ? p.value() : PlatformConfigApi.MASK,
        p.description(),
        p.updatedAt());
  }
}
