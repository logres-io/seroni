/**
 * Push to clients (push contract, section 18): a service declares topics and their rules, writes its
 * pushes as {@code PUSH} rows of its outbox in the transaction of the change, mints tickets with its
 * own key and syncs the rules and the key set to the Logres push gateway, which hosts the streams. A
 * service holds no stream, log, relay or route, and the module contributes no migration.
 */
@NullMarked
package io.logres.seroni.push;

import org.jspecify.annotations.NullMarked;
