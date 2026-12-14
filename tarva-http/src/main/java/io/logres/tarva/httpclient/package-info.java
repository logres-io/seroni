/**
 * A blocking HTTP client for virtual threads over Vert.x (http-client contract): {@link
 * io.logres.tarva.httpclient.HttpClients} owns the engine, {@link
 * io.logres.tarva.httpclient.ServiceClient} is one consumed service with its base URL,
 * timeouts, auth and retry policy. Standalone: it does not depend on {@code tarva-core}.
 */
@NullMarked
package io.logres.tarva.httpclient;

import org.jspecify.annotations.NullMarked;
