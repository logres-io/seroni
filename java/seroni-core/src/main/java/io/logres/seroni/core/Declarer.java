package io.logres.seroni.core;

import io.logres.seroni.config.Setting;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * Declares the settings, component claims, contributions (such as migrations) and declaration-phase
 * CLI commands of one capability or domain module. Obtained from {@link App#module(String)}.
 */
public final class Declarer {

  private final App app;
  private final String moduleId;

  Declarer(App app, String moduleId) {
    this.app = app;
    this.moduleId = moduleId;
  }

  /** The application being declared. */
  public App app() {
    return app;
  }

  /** This module's id. */
  public String moduleId() {
    return moduleId;
  }

  /** Declares a configuration setting belonging to this module. */
  public <T> Setting<T> declare(Setting<T> setting) {
    app.declareSetting(moduleId, Objects.requireNonNull(setting, "setting"));
    return setting;
  }

  /**
   * Claims a top-level configuration component (such as {@code http} or {@code auth}): any key
   * under it that no module declared fails start-up as unknown.
   */
  public void claimComponent(String component) {
    app.claimComponent(moduleId, Objects.requireNonNull(component, "component"));
  }

  /**
   * Claims a legacy component (config-and-code contract, section 8a, item 9): the first segment of
   * the legacy keys that some of this module's settings are also read under (for example {@code
   * flowcatalyst} for the legacy keys {@code flowcatalyst.base-url}). Under it the legacy keys are
   * the declared set: any other key in a file fails start-up as unknown. A legacy component is
   * claimed at most once and may not be a claimed component.
   */
  public void claimLegacyComponent(String component) {
    app.claimLegacyComponent(moduleId, Objects.requireNonNull(component, "component"));
  }

  /** Contributes a declaration-phase item (such as a {@code MigrationSet} or OpenAPI operation). */
  public <T> void contribute(Class<T> type, T item) {
    app.contribute(
        Objects.requireNonNull(type, "type"), Objects.requireNonNull(item, "item"));
  }

  /** Claims a declaration-phase CLI command (runs before configuration or DB connections). */
  public void declarationCommand(DeclarationCommand command) {
    app.registerDeclarationCommand(moduleId, Objects.requireNonNull(command, "command"));
  }

  /**
   * Declares a build-phase CLI command (such as {@code sync}) so {@code list} displays it without
   * loading configuration or starting infrastructure. Bind its handler via {@link Boot#command}.
   */
  public void command(String name, String description) {
    app.registerDeclaredCommand(
        moduleId, Objects.requireNonNull(name, "name"), Objects.requireNonNull(description, "description"));
  }

  /** Records a start-up problem attributed to this module. */
  public void problem(@Nullable String key, String message) {
    app.recordProblem(Problem.of(moduleId, key, Objects.requireNonNull(message, "message")));
  }
}
