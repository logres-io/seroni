package io.logres.seroni.ui;

import io.logres.seroni.context.Context;

/**
 * Where a client's theme comes from (contract server-rendered-ui.md section 18 rule 9): typically a
 * client setting read for the context's client. The framework stores nothing.
 *
 * <pre>{@code
 * ClientThemeSource source = cx -> settings.get(cx.client(), THEME);
 * }</pre>
 */
@FunctionalInterface
public interface ClientThemeSource {

  /**
   * The theme of the context's client.
   *
   * @param context the request's resolved context
   * @return the theme; {@link ClientTheme#NONE} for no override
   * @throws Exception a failure: the page renders with the application's theme, and the client
   *     stylesheet's route answers 503
   */
  ClientTheme theme(Context context) throws Exception;
}
