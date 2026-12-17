/**
 * A blocking HTTP client for virtual threads over Vert.x (http-client contract): {@link
 * io.logres.seroni.httpclient.HttpClients} owns the engine, {@link
 * io.logres.seroni.httpclient.ServiceClient} is one consumed service with its base URL,
 * timeouts, auth and retry policy. Standalone: it does not depend on {@code seroni-core}.
 */
@NullMarked
package io.logres.seroni.httpclient;

import org.jspecify.annotations.NullMarked;
