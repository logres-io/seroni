package io.logres.seroni.flowcatalyst;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.App;
import io.logres.seroni.http.Routes;
import io.logres.seroni.secrets.SecretResolver;
import org.jspecify.annotations.Nullable;

/**
 * Linear Declare &rarr; Build entry points for the four platform-projected admin sections (event
 * types &amp; roles, users, activity, and platform config).
 */
public final class PlatformAdmin {

  /** The module id for the event-types &amp; roles admin sections. */
  public static final String ID = PlatformEventTypesAndRolesAdmin.ID;

  /** The module id for the users admin section. */
  public static final String USERS_ID = PlatformUsersAdmin.ID;

  /** The module id for the activity admin section. */
  public static final String ACTIVITY_ID = PlatformActivityAdmin.ID;

  /** The module id for the platform-config admin section. */
  public static final String CONFIG_ID = PlatformConfigAdmin.ID;

  private PlatformAdmin() {}

  /** Declares the {@code event-types} and {@code roles} admin sections. */
  public static EventTypesAndRoles declareEventTypesAndRoles(
      App app, ApplicationCode application) {
    PlatformEventTypesAndRolesAdmin section = new PlatformEventTypesAndRolesAdmin(application);
    section.declare(app.module(PlatformEventTypesAndRolesAdmin.ID));
    return new EventTypesAndRoles(section);
  }

  /** Declares the {@code users} admin section. */
  public static Users declareUsers(App app, ApplicationCode application) {
    PlatformUsersAdmin section = new PlatformUsersAdmin(application);
    section.declare(app.module(PlatformUsersAdmin.ID));
    return new Users(section);
  }

  /** Declares the {@code activity} admin section. */
  public static Activity declareActivity(App app, ApplicationCode application) {
    PlatformActivityAdmin section = new PlatformActivityAdmin(application);
    section.declare(app.module(PlatformActivityAdmin.ID));
    return new Activity(section);
  }

  /** Declares the {@code platform-config} admin section. */
  public static ConfigSection declareConfig(App app, ApplicationCode application) {
    PlatformConfigAdmin section = new PlatformConfigAdmin(application);
    section.declare(app.module(PlatformConfigAdmin.ID));
    return new ConfigSection(section);
  }

  /** The permission that opens the event types section: {@code {app}:admin:event-types:view}. */
  public static String eventTypesView(ApplicationCode application) {
    return PlatformEventTypesAndRolesAdmin.eventTypesView(application);
  }

  /** The permission that opens the roles section: {@code {app}:admin:roles:view}. */
  public static String rolesView(ApplicationCode application) {
    return PlatformEventTypesAndRolesAdmin.rolesView(application);
  }

  public static final class EventTypesAndRoles {
    public static final String ID = PlatformEventTypesAndRolesAdmin.ID;

    private final PlatformEventTypesAndRolesAdmin section;

    private EventTypesAndRoles(PlatformEventTypesAndRolesAdmin section) {
      this.section = section;
    }

    public static String eventTypesView(ApplicationCode application) {
      return PlatformEventTypesAndRolesAdmin.eventTypesView(application);
    }

    public static String rolesView(ApplicationCode application) {
      return PlatformEventTypesAndRolesAdmin.rolesView(application);
    }

    public void mount(Routes routes, PlatformClient client) {
      section.mount(routes, client);
    }
  }

  public static final class Users {
    public static final String ID = PlatformUsersAdmin.ID;

    private final PlatformUsersAdmin section;

    private Users(PlatformUsersAdmin section) {
      this.section = section;
    }

    public static String view(ApplicationCode application) {
      return PlatformUsersAdmin.view(application);
    }

    public static String invite(ApplicationCode application) {
      return PlatformUsersAdmin.invite(application);
    }

    public static String resend(ApplicationCode application) {
      return PlatformUsersAdmin.resend(application);
    }

    public static String revoke(ApplicationCode application) {
      return PlatformUsersAdmin.revoke(application);
    }

    public void mount(Routes routes, PlatformClient client) {
      section.mount(routes, client);
    }
  }

  public static final class Activity {
    public static final String ID = PlatformActivityAdmin.ID;

    private final PlatformActivityAdmin section;

    private Activity(PlatformActivityAdmin section) {
      this.section = section;
    }

    public static String view(ApplicationCode application) {
      return PlatformActivityAdmin.view(application);
    }

    static String withoutSecrets(String url) {
      return PlatformActivityAdmin.withoutSecrets(url);
    }

    public void mount(Routes routes, PlatformClient client) {
      section.mount(routes, client);
    }
  }

  public static final class ConfigSection {
    public static final String ID = PlatformConfigAdmin.ID;

    private final PlatformConfigAdmin section;

    private ConfigSection(PlatformConfigAdmin section) {
      this.section = section;
    }

    public static String view(ApplicationCode application) {
      return PlatformConfigAdmin.view(application);
    }

    public static String manage(ApplicationCode application) {
      return PlatformConfigAdmin.manage(application);
    }

    public static String reveal(ApplicationCode application) {
      return PlatformConfigAdmin.reveal(application);
    }

    public static String allClients(ApplicationCode application) {
      return PlatformConfigAdmin.allClients(application);
    }

    public void mount(Routes routes, PlatformClient client) {
      section.mount(routes, client, null);
    }

    public void mount(Routes routes, PlatformClient client, @Nullable SecretResolver secrets) {
      section.mount(routes, client, secrets);
    }
  }
}
