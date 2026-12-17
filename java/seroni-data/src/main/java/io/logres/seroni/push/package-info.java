/**
 * Push to clients (push contract): small server-sent events for browsers, apps and field devices,
 * written in a transaction with the change, moved by one relay into an ordered log every instance
 * follows, replayed after a reconnect, with topics, access rules and tickets.
 *
 * <p>The A1 log is a table partitioned by day, so with {@code push.driver=postgres} (the default)
 * the application registers it with the partition manager:
 * {@code PartitionsModule.builder().table(PushModule.logTable())}. The module does not start
 * otherwise. The redis driver needs no partition manager.
 */
@NullMarked
package io.logres.seroni.push;

import org.jspecify.annotations.NullMarked;
