package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.database.StatementTracer.Server;
import org.junit.jupiter.api.Test;

/**
 * What a statement's span says of where it ran ({@code db.namespace}, {@code server.address}) is
 * read from the instance's JDBC URL, and nothing else of the URL is.
 */
class ServerOfUrlTest {

  @Test
  void theDatabaseAndTheHostAreRead() {
    assertThat(Server.of("jdbc:postgresql://db.internal:5432/orders")).isEqualTo(new Server("orders", "db.internal"));
    assertThat(Server.of("jdbc:postgresql://db.internal/orders")).isEqualTo(new Server("orders", "db.internal"));
    assertThat(Server.of("jdbc:postgresql://10.0.0.7:6432/my%20db")).isEqualTo(new Server("my db", "10.0.0.7"));
    assertThat(Server.of("jdbc:postgresql://[::1]:5432/orders")).isEqualTo(new Server("orders", "::1"));
    assertThat(Server.of("jdbc:postgresql://[2001:db8::7]/orders")).isEqualTo(new Server("orders", "2001:db8::7"));
  }

  @Test
  void aParameterIsNeverRead() {
    Server server = Server.of("jdbc:postgresql://db.internal:5432/orders?user=app&password=hunter2&sslmode=require");
    assertThat(server).isEqualTo(new Server("orders", "db.internal"));
    assertThat(Server.of("jdbc:postgresql:orders?password=hunter2")).isEqualTo(new Server("orders", null));
  }

  @Test
  void whatTheUrlDoesNotNameIsLeftOut() {
    assertThat(Server.of("jdbc:postgresql:orders")).isEqualTo(new Server("orders", null));
    assertThat(Server.of("jdbc:postgresql://db.internal")).isEqualTo(new Server(null, "db.internal"));
    assertThat(Server.of("jdbc:postgresql://db.internal/")).isEqualTo(new Server(null, "db.internal"));
    assertThat(Server.of("jdbc:postgresql:///orders")).isEqualTo(new Server("orders", null));
    assertThat(Server.of("jdbc:postgresql:")).isEqualTo(new Server(null, null));
    assertThat(Server.of("jdbc:other://db.internal/orders")).isEqualTo(new Server(null, null));
    assertThat(Server.of("")).isEqualTo(new Server(null, null));
  }

  @Test
  void severalHostsNameNoOneServer() {
    assertThat(Server.of("jdbc:postgresql://a.internal:5432,b.internal:5432/orders")).isEqualTo(new Server("orders", null));
  }

  @Test
  void anAuthorityThatCouldHoldACredentialIsNotRead() {
    assertThat(Server.of("jdbc:postgresql://app:hunter2@db.internal/orders")).isEqualTo(new Server("orders", null));
  }
}
