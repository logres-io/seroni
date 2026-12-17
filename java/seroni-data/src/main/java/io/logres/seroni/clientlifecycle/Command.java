package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import java.time.Instant;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The input of every use case of the module; each reads what it needs.
 *
 * @param client the client whose row changes (always the Context's)
 * @param answer apply: the platform's answer
 * @param found apply: whether the platform knows the client
 * @param adopt apply: write a served client ACTIVE at once
 * @param statik apply, finish: a client named in code
 * @param run finish, record-failure: the run
 * @param transition finish: its transition
 * @param failureCode record-failure: the code
 * @param keyDestroyedAt finish of a purge: when the key was destroyed
 * @param hooks finish of a purge: what each unit did
 * @param operator an operator's act: who
 * @param offboarding start-purge, record-export: the offboarding concerned
 * @param exportRun record-export: the export's run
 */
record Command(
    ClientId client,
    @Nullable PlatformState answer,
    boolean found,
    boolean adopt,
    boolean statik,
    @Nullable String run,
    @Nullable String transition,
    @Nullable String failureCode,
    @Nullable Instant keyDestroyedAt,
    List<HookCount> hooks,
    @Nullable String operator,
    @Nullable String offboarding,
    @Nullable String exportRun) {

  Command {
    hooks = List.copyOf(hooks);
  }

  static Command apply(ClientId client, PlatformState answer, boolean found, boolean adopt, boolean statik) {
    return new Command(client, answer, found, adopt, statik, null, null, null, null, List.of(), null, null, null);
  }

  static Command finish(ClientId client, @Nullable String run, String transition, @Nullable Instant keyDestroyedAt, List<HookCount> hooks, boolean statik) {
    return new Command(client, null, false, false, statik, run, transition, null, keyDestroyedAt, hooks, null, null, null);
  }

  static Command startPurge(ClientId client, String offboarding, @Nullable String operator) {
    return new Command(client, null, false, false, false, null, null, null, null, List.of(), operator, offboarding, null);
  }

  static Command recordExport(ClientId client, String offboarding, String exportRun) {
    return new Command(client, null, false, false, false, null, null, null, null, List.of(), null, offboarding, exportRun);
  }

  static Command recordFailure(ClientId client, String run, String code) {
    return new Command(client, null, false, false, false, run, null, code, null, List.of(), null, null, null);
  }

  static Command operator(ClientId client, @Nullable String operator) {
    return new Command(client, null, false, false, false, null, null, null, null, List.of(), operator, null, null);
  }
}
