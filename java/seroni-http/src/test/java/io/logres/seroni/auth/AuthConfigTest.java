package io.logres.seroni.auth;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The auth component holds connections and secrets only (config-and-code contract, section 3.9). */
class AuthConfigTest {

  @TempDir Path dir;

  @Test
  void aKeyUnderAuthThatNoModuleDeclaresFailsStartUp() throws IOException {
    Files.writeString(dir.resolve(".env"), "AUTH_ISUER=https://typo.example.com\nAUTH_IDLE_TIMEOUT=1h\n");
    Throwable t = catchThrowable(() -> AuthApp.start(dir, b -> {}, Map.of()).close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(((StartupException) t).problems()).hasSize(2);
    assertThat(t.getMessage())
        .contains("AUTH_ISUER: unknown setting")
        .contains("AUTH_IDLE_TIMEOUT: unknown setting")
        .contains("AUTH_ISSUER")
        .contains("module 'auth'");
  }

  @Test
  void theDeclaredKeysAreAccepted() throws IOException {
    Files.writeString(dir.resolve(".env"), "AUTH_CLIENT_ID=from-file\n");
    try (AuthApp app = AuthApp.start(dir, b -> {}, Map.of())) {
      assertThat(app).isNotNull();
    }
  }
}
