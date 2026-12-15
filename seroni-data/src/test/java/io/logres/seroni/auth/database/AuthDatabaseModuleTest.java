package io.logres.seroni.auth.database;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.auth.Auth;
import io.logres.seroni.auth.MutableClock;
import io.logres.seroni.auth.PermissionMapper;
import io.logres.seroni.auth.SessionStore;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** DatabaseSessionStore wired into Auth stores sessions in fw_session. */
class AuthDatabaseModuleTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  @Test
  void theDatabaseStoreIsTheDefaultAndSessionsLiveInFwSession() throws Exception {
    pg.reset();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """.formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    MutableClock clock = new MutableClock(Instant.parse("2026-10-13T08:00:00Z"));
    App fw =
        App.create(
            "app",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(
                    Map.of(
                        "APP_ENV", "test",
                        "AUTH_ISSUER", "https://platform.example",
                        "AUTH_CLIENT_ID", "app-client",
                        "AUTH_PUBLIC_BASE_URL", "https://app.example"))
                .instantSource(clock)
                .build());
    Databases.declare(fw);
    DatabaseSessionStore.declare(fw);
    Auth.declare(fw);

    record Services(Routes routes, DatabaseSessionStore store, Auth.Service auth) {}

    try (Running<Services> running =
        fw.start(
            b -> {
              Routes routes = new Routes(b.config().environment());
              Database db = Databases.build(b).defaultInstance();
              DatabaseSessionStore store = DatabaseSessionStore.build(b, db);
              Auth.Service auth =
                  Auth.builder(b)
                      .sessions(store)
                      .permissions(
                          PermissionMapper.byRole(
                              Map.of("orders:clerk", Set.of("orders:thing:view"))))
                      .build()
                      .mount(routes);
              return new Services(routes, store, auth);
            })) {
      Services s = running.services();
      assertThat(s.store()).isInstanceOf(DatabaseSessionStore.class);
      s.routes()
          .get(
              "/api/me",
              r -> Response.ok(Map.of("p", r.context().permissions())),
              RouteOptions.requiresContext());
      String handle =
          s.store()
              .create(
                  SessionStore.SESSION,
                  """
                  {"v":1,"principal":{"id":"prn_1","kind":"USER","name":"Test User","email":"prn_1@example.test"},\
                  "tier":"ANCHOR","clients":["*"],"applications":["*"],"roles":["orders:clerk"],\
                  "authTime":"2026-10-13T08:00:00Z","createdAt":"2026-10-13T08:00:00Z",\
                  "lastSeenAt":"2026-10-13T08:00:00Z","absoluteExpiresAt":"2026-10-13T16:00:00Z"}""",
                  clock.instant().plus(Duration.ofMinutes(30)));
      String cookie = "__Host-fw_session=" + handle;
      assertThat(pg.query("SELECT count(*) FROM fw_session WHERE kind = 'session'")).isEqualTo("1");
      assertThat(pg.query("SELECT data->'principal'->>'id' FROM fw_session")).isEqualTo("prn_1");
      TestClient client = TestClient.of(s.routes(), s.auth().resolver());
      assertThat(client.get("/api/me").header("Cookie", cookie).send().body())
          .isEqualTo("{\"p\":[\"orders:thing:view\"]}");
      assertThat(
              client
                  .post("/auth/logout")
                  .header("Cookie", cookie)
                  .header("Sec-Fetch-Site", "same-origin")
                  .send()
                  .status())
          .isEqualTo(200);
      assertThat(pg.query("SELECT count(*) FROM fw_session")).isEqualTo("0");
      assertThat(client.get("/api/me").header("Cookie", cookie).send().status()).isEqualTo(401);
    }
  }
}
