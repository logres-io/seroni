package io.logres.seroni.flowcatalyst;

/**
 * An event type a module declares without knowing the application's code, which is a setting read
 * after registration: its code is {@code {application}{suffix}}. The definition catalog adds it to
 * the definitions the sync sends, unless the application declared the code itself (the long-run
 * module's {@code {application}:long-run:run:ended}, long-running operations contract section 10a).
 *
 * @param module the contributing module
 * @param suffix the code after the application's code, starting with {@code :}
 * @param name the display name
 * @param description what it means
 */
record ApplicationEventType(String module, String suffix, String name, String description) {

  /** The definition, for an application. */
  Definition.EventType definition(String application) {
    return new Definition.EventType(application + suffix, name, description);
  }
}
