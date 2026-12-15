package io.logres.seroni.http.vertx;

import io.vertx.core.Vertx;
import io.vertx.core.VertxOptions;
import io.vertx.core.transport.Transport;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Builds a Vert.x 5 instance on the Netty transport requested by {@code http.io-transport} ({@code
 * nio}, {@code epoll}, or {@code io_uring}), falling back to NIO with a warning when the native
 * library or kernel support is unavailable.
 */
final class IoTransport {

  private static final Logger LOG = LoggerFactory.getLogger(IoTransport.class);
  private static final AtomicBoolean WARNED_NATIVE_ACCESS = new AtomicBoolean();

  static {
    if (System.getProperty("org.graalvm.nativeimage.imagecode") != null
        && System.getProperty("io.netty.allocator.type") == null) {
      System.setProperty("io.netty.allocator.type", "pooled");
    }
  }

  private IoTransport() {}

  static Vertx vertx(VertxOptions options, String name) {
    warnWithoutNativeAccess();
    String normalized = name.trim().toLowerCase(Locale.ROOT);
    Transport transport =
        switch (normalized) {
          case "epoll" -> Transport.EPOLL;
          case "io_uring" -> Transport.IO_URING;
          default -> Transport.NIO;
        };
    if (transport == null || !transport.available()) {
      LOG.warn(
          "http.io-transport '{}' cannot be used here ({}); falling back to nio",
          normalized,
          reason(transport));
      transport = Transport.NIO;
    } else if (!"nio".equals(normalized)) {
      LOG.info("HTTP server using native Netty transport '{}'", normalized);
    }
    return Vertx.builder().with(options).withTransport(transport).build();
  }

  private static void warnWithoutNativeAccess() {
    if (System.getProperty("org.graalvm.nativeimage.imagecode") != null
        || io.netty.buffer.ByteBuf.class.getModule().isNativeAccessEnabled()
        || !WARNED_NATIVE_ACCESS.compareAndSet(false, true)) {
      return;
    }
    LOG.warn(
        "JVM started without --enable-native-access=ALL-UNNAMED; Netty frees direct buffers via"
            + " shared Arena.close() handshakes. Add --enable-native-access=ALL-UNNAMED.");
  }

  private static String reason(@Nullable Transport transport) {
    Throwable cause = transport == null ? null : transport.unavailabilityCause();
    return cause == null ? "native transport jar not on classpath" : String.valueOf(cause.getMessage());
  }
}
