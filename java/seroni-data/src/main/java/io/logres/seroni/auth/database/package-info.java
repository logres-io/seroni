/**
 * The {@code database} session store, the default (sessions-and-login contract section 6.3):
 * {@link io.logres.seroni.auth.database.AuthDatabaseModule} contributes the {@code
 * fw_session} migration, provides the {@code SessionStore} and purges expired rows.
 */
@NullMarked
package io.logres.seroni.auth.database;

import org.jspecify.annotations.NullMarked;
