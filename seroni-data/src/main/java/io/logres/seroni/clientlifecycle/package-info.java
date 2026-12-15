/**
 * The client lifecycle (client lifecycle contract, {@code docs/contracts/tenant-lifecycle.md}): a
 * registry of the clients this application serves, each with a state, kept current from the
 * platform ({@link io.logres.seroni.clientlifecycle.ClientRegistry}); a gate that refuses
 * or holds a request or a delivery for a client that is not served; hooks that run when a client
 * arrives, is suspended, returns and leaves, in bounded steps of a long run; and offboarding: an
 * export, a wait, a purge that is complete by the platform's date, and a proof of it.
 *
 * <p>The module is {@link io.logres.seroni.clientlifecycle.ClientLifecycleModule}; its
 * receiving half, which connects it to the platform, is {@code ClientLifecycleReceiverModule} in
 * {@code seroni-logres}. A test stands in for the platform with {@link
 * io.logres.seroni.clientlifecycle.ClientLifecycleTestPlatform}.
 *
 * <p>The tables {@code fw_clients} and {@code fw_client_purges} and their migration are shared byte
 * for byte with the Go framework ({@code go/clientlifecycle}), so the two keep the same registry.
 */
@NullMarked
package io.logres.seroni.clientlifecycle;

import org.jspecify.annotations.NullMarked;
