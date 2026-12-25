package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.Context;
import io.logres.seroni.longrun.Starting;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.Check;
import io.logres.seroni.usecase.ConflictPolicy;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseError;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * The module's use cases (contract sections 5, 9 and 13): each loads the client's row once, then
 * decides. Every one is a use case so that it writes an audit row and an event; the conflict policy
 * retries three times, 20 ms apart.
 */
final class LifecycleCases {

  /** The code a purge's start answers while a transition's run is under way. */
  static final String BUSY = "CLIENT_TRANSITION_UNDER_WAY";

  /** Executes a use case on the loaded row. */
  @FunctionalInterface
  private interface Body {
    Decision<ClientEvent> execute(Context cx, Command cmd, Optional<Client> row) throws Exception;
  }

  private final ClientRegistry r;

  final UseCase<Command, ClientEvent> apply;
  final UseCase<Command, ClientEvent> finish;
  final UseCase<Command, ClientEvent> startPurge;
  final UseCase<Command, ClientEvent> recordExport;
  final UseCase<Command, ClientEvent> recordFailure;
  final UseCase<Command, ClientEvent> restart;
  final UseCase<Command, ClientEvent> confirmDate;
  final UseCase<Command, ClientEvent> forcePurge;
  final UseCase<Command, ClientEvent> startExport;

  LifecycleCases(ClientRegistry registry) {
    this.r = registry;
    Check<Object> internal = Authorize.PUBLIC;
    Check<Object> operator = (cx, cmd) -> operatorOnly(cx);
    apply = define("apply-client-state", internal, this::executeApply);
    finish = define("finish-client-transition", internal, this::executeFinish);
    startPurge = define("start-client-purge", internal, this::executeStartPurge);
    recordExport = define("record-client-export", internal, this::executeRecordExport);
    recordFailure = define("record-client-transition-failure", internal, this::executeRecordFailure);
    restart = define("restart-client-transition", operator, this::executeRestart);
    confirmDate = define("confirm-client-purge-date", operator, this::executeConfirmDate);
    forcePurge = define("force-client-purge", operator, this::executeForcePurge);
    startExport = define("start-client-export", (cx, cmd) -> authorizeExport(cx), this::executeStartExport);
  }

  static final ConflictPolicy CONFLICT_POLICY = ConflictPolicy.retry(3, Duration.ofMillis(20));

  private UseCase<Command, ClientEvent> define(String name, Check<Object> authorize, Body body) {
    return UseCase.named(name, Command.class, ClientEvent.class)
        .validate(
            (cx, cmd) ->
                cmd.client().equals(cx.client())
                    ? Optional.empty()
                    : Optional.of(UseCaseError.validation("CLIENT_MISMATCH", "A client's row is changed for its own client only.")))
        .authorize(authorize)
        .execute(
            (cx, cmd) -> body.execute(cx, cmd, ClientRows.REPOSITORY.find(r.database(), cx.client(), () -> cmd.client().value())));
  }

  private Optional<UseCaseError> operatorOnly(Context cx) {
    if (!cx.isPlatformOperator()) {
      return Optional.of(UseCaseError.authorization("OPERATORS_ONLY", "This is for platform operators only."));
    }
    return Authorize.requirePermission(cx, r.managePermission());
  }

  private Optional<UseCaseError> authorizeExport(Context cx) {
    if (cx.isPlatformOperator()) {
      return Authorize.requirePermission(cx, r.managePermission());
    }
    String permission = r.exportPermission();
    if (permission == null) {
      return Optional.of(UseCaseError.authorization("OPERATORS_ONLY", "Only an operator starts an export."));
    }
    return Authorize.requirePermission(cx, permission);
  }

  // ---- helpers ---------------------------------------------------------------------------------

  /** The event of a change of the row. */
  private ClientEvent event(Context cx, String what, Draft c, @Nullable ClientState from) {
    Client row = c.build();
    return new ClientEvent(
        r.events().metadata(cx, r.eventType(what), row.id()),
        c.code.value(),
        c.platformId.isEmpty() ? null : c.platformId,
        c.state,
        from,
        c.offboardingId,
        c.offboardDate,
        c.purgeAt,
        c.runTransition,
        c.runId,
        c.latestExportRunId,
        null,
        null,
        r.now());
  }

  /** The plan that writes the row (inserted at version 0) with the event, and the runs it starts. */
  private static Plan<ClientEvent> planFor(Draft c, ClientEvent ev, List<Starting.Started> runs) {
    Plan<ClientEvent> plan = Plan.save(c.build(), ClientRows.REPOSITORY, ev);
    for (Starting.Started s : runs) {
      // the step carries the use case's own event: the write path writes one event once
      plan = s.addTo(plan, ev);
    }
    return plan;
  }

  /** The hook point a transition's run calls first. */
  private static Hooks.Point pointOf(String transition) {
    return switch (transition) {
      case Transitions.ONBOARD -> Hooks.Point.ONBOARD;
      case Transitions.SUSPEND -> Hooks.Point.SUSPEND;
      case Transitions.RESUME -> Hooks.Point.RESUME;
      default -> Hooks.Point.PURGE;
    };
  }

  /**
   * Starts a transition's run, or, while another run is under way, marks it pending. A suspension or
   * return without hooks starts nothing.
   */
  private void startTransition(Context cx, Draft c, String transition, @Nullable String offboardingId, List<Starting.Started> runs) {
    if (!transition.equals(Transitions.PURGE) && !r.hasHooks(pointOf(transition))) {
      // A suspension or return that waited is overtaken all the same.
      if (Transitions.SUSPEND.equals(c.pendingTransition) || Transitions.RESUME.equals(c.pendingTransition)) {
        c.pendingTransition = null;
      }
      return;
    }
    if (c.runId != null) {
      c.pendingTransition = transition;
      return;
    }
    Starting.Started started = started(r.runs().start(cx, TransitionRuns.TRANSITION_KIND, new TransitionRuns.TransitionParams(transition, offboardingId)));
    c.runId = started.id();
    c.runTransition = transition;
    c.pendingTransition = null;
    runs.add(started);
  }

  /**
   * Starts an export run; with no export hooks there is nothing to export and the offboarding export
   * is done at once.
   */
  private void startExportRun(Context cx, Draft c, @Nullable String offboardingId, Instant now, List<Starting.Started> runs) {
    if (!r.hasHooks(Hooks.Point.EXPORT)) {
      if (offboardingId != null) {
        c.exportedAt = now;
        c.exportRunId = null;
      }
      return;
    }
    Starting.Started started = started(r.runs().start(cx, TransitionRuns.EXPORT_KIND, new TransitionRuns.ExportParams(offboardingId)));
    c.latestExportRunId = started.id();
    runs.add(started);
  }

  private static Starting.Started started(Starting s) {
    return switch (s) {
      case Starting.Started st -> st;
      case Starting.Refused refused ->
          throw new IllegalStateException("clientlifecycle: a run of the module could not be started: " + refused.error().code());
    };
  }

  /** When the purge of an offboarding starts (contract section 9.3), and whether the date is too near. */
  private record PurgeAt(Instant at, boolean near) {}

  private PurgeAt purgeAtOf(Instant announced, Instant date) {
    Instant lead = date.minus(r.settings().purgeLead());
    Instant floor = announced.plus(r.settings().minWait());
    return lead.isBefore(floor) ? new PurgeAt(floor, true) : new PurgeAt(lead, false);
  }

  /**
   * Whether an operator has to confirm the date of an offboarding first. The date itself decides as
   * well: the row has room for one failure, and that of another run may have taken the place of
   * {@code DATE_TOO_NEAR}, or cleared it.
   */
  boolean waitsForConfirmation(Client c) {
    if (c.dateConfirmedBy() != null) {
      return false;
    }
    Instant announced = c.offboardingAnnouncedAt();
    Instant date = c.offboardDate();
    return Transitions.FAILURE_DATE_TOO_NEAR.equals(c.failureCode())
        || (announced != null && date != null && purgeAtOf(announced, date).near());
  }

  private static Instant later(Instant a, Instant b) {
    return b.isAfter(a) ? b : a;
  }

  // ---- apply-client-state ------------------------------------------------------------------------

  private Decision<ClientEvent> executeApply(Context cx, Command cmd, Optional<Client> row) {
    PlatformState answer = cmd.answer();
    if (answer == null) {
      throw new IllegalStateException("apply-client-state needs the platform's answer");
    }
    Instant now = r.now();
    Transitions.Decision d =
        Transitions.decide(row.map(Transitions.RowFacts::of).orElse(null), answer, cmd.found(), cmd.adopt());
    if (d.refused()) {
      return Decision.noChange(Transitions.FAILURE_IDENTIFIER_REUSED);
    }
    if (d.stale()) {
      return Decision.noChange("not newer");
    }
    ClientState to = d.to();
    String what = d.event();
    if (!d.change() || to == null || what == null) {
      return Decision.noChange("platform columns");
    }
    Draft c = new Draft(cmd.client(), now);
    ClientState from = null;
    if (row.isPresent()) {
      from = row.get().state();
      if (!d.fresh()) {
        c = Draft.of(row.get());
      } else {
        c.createdAt = row.get().createdAt();
        c.version = row.get().version();
      }
    }
    c.takePlatform(answer, cmd.found(), now);
    c.state = to;
    c.updatedAt = now;
    if (d.failure() != null) {
      c.failureCode = d.failure();
      c.failureAt = now;
    }
    List<Starting.Started> runs = new ArrayList<>();
    List<DispatchJob> jobs = new ArrayList<>();
    switch (to) {
      case SUSPENDED -> c.suspendedAt = now;
      case ACTIVE -> {
        if (from == ClientState.SUSPENDED) {
          c.resumedAt = now;
        }
      }
      case OFFBOARDING -> {
        PlatformOffboarding o = answer.offboarding();
        if (o == null) {
          throw new IllegalStateException("an offboarding decision without an offboarding");
        }
        String oldExport = c.latestExportRunId;
        c.offboardingId = o.id();
        c.offboardingAnnouncedAt = o.announcedAt();
        c.offboardDate = o.date();
        c.exportedAt = null;
        c.exportRunId = null;
        c.dateConfirmedBy = null;
        c.purgeForcedBy = null;
        PurgeAt at = purgeAtOf(o.announcedAt(), o.date());
        c.purgeAt = at.at();
        if (at.near()) {
          c.failureCode = Transitions.FAILURE_DATE_TOO_NEAR;
          c.failureAt = now;
        } else {
          c.clearSettledFailure();
        }
        startExportRun(cx, c, o.id(), now, runs);
        jobs.add(r.purgeTimer(c.build(), ""));
        if (d.cleanup() && oldExport != null) {
          r.cleanupJob().ifPresent(jobs::add);
        }
      }
      case ONBOARDING, PURGING, PURGED -> {}
    }
    if (what.equals("offboarding-cancelled")) {
      c.offboardingId = null;
      c.offboardingAnnouncedAt = null;
      c.offboardDate = null;
      c.purgeAt = null;
      c.exportedAt = null;
      c.exportRunId = null;
      c.dateConfirmedBy = null;
      c.purgeForcedBy = null;
      c.clearSettledFailure();
      r.cleanupJob().ifPresent(jobs::add);
    }
    String extra = null;
    String start = d.start();
    if (start != null) {
      if (!cmd.statik()) {
        // a client named in code is onboarded in process, not by a long run
        startTransition(cx, c, start, null, runs);
      }
      if (start.equals(Transitions.ONBOARD) && c.runId == null && c.pendingTransition == null && !cmd.statik()) {
        // no onboarding hooks: onboarded at once
        if (c.state == ClientState.ONBOARDING) {
          c.state = c.served() ? ClientState.ACTIVE : ClientState.SUSPENDED;
        }
        c.onboardedAt = now;
        extra = "onboarded";
      }
    }
    ClientEvent ev = event(cx, what, c, from);
    Plan<ClientEvent> plan = planFor(c, ev, runs);
    if (extra != null) {
      plan = plan.andEmit(event(cx, extra, c, from));
    }
    for (DispatchJob j : jobs) {
      plan = plan.andDispatch(j);
    }
    return plan;
  }

  // ---- finish-client-transition ------------------------------------------------------------------

  /**
   * Ends a transition: the last step of its run calls it, joined to the step's transaction, so "the
   * hooks finished" and "the state changed" commit together.
   */
  private Decision<ClientEvent> executeFinish(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return Decision.noChange("no row");
    }
    Instant now = r.now();
    Draft c = Draft.of(row.get());
    if (!cmd.statik() && !java.util.Objects.equals(c.runId, cmd.run())) {
      return Decision.noChange("another run");
    }
    ClientState from = c.state;
    c.runId = null;
    c.updatedAt = now;
    if (c.failures > 0) {
      c.failureCode = null;
      c.failureAt = null;
      c.failures = 0;
    }
    List<Starting.Started> runs = new ArrayList<>();
    String what = null;
    String transition = cmd.transition();
    if (Transitions.ONBOARD.equals(transition) && c.state == ClientState.ONBOARDING) {
      c.state = c.served() ? ClientState.ACTIVE : ClientState.SUSPENDED;
      c.onboardedAt = now;
      what = "onboarded";
    } else if (Transitions.ONBOARD.equals(transition) && c.onboardedAt == null) {
      c.onboardedAt = now; // adopted, or moved on while the hooks ran
    } else if (Transitions.PURGE.equals(transition) && c.state == ClientState.PURGING) {
      c.state = ClientState.PURGED;
      c.purgedAt = now;
      c.keyDestroyedAt = cmd.keyDestroyedAt();
      PurgeRecord proof = r.transitions().proofOf(c.build(), cmd, now);
      ClientEvent ev = event(cx, "purged", c, from).withProof(proof.id());
      return planFor(c, ev, runs).andAppend(proof, TransitionRuns.PROOFS).andDispatch(r.reportJob(c.build(), proof.id()));
    }
    String pending = c.pendingTransition;
    if (pending != null) {
      c.pendingTransition = null;
      startTransition(cx, c, pending, null, runs);
      if (what == null && c.runId != null) {
        what = "transition-started";
      }
    }
    if (what == null) {
      return Decision.noChange("bookkeeping");
    }
    return planFor(c, event(cx, what, c, from), runs);
  }

  // ---- start-client-purge ------------------------------------------------------------------------

  private Decision<ClientEvent> executeStartPurge(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return Decision.noChange("no row");
    }
    Draft c = Draft.of(row.get());
    Instant now = r.now();
    if (c.state != ClientState.OFFBOARDING || !java.util.Objects.equals(c.offboardingId, cmd.offboarding())) {
      return Decision.noChange("not offboarding under this announcement");
    }
    if (c.runId != null) {
      return Decision.reject(UseCaseError.conflict(BUSY, "A transition of the client is under way."));
    }
    ClientState from = c.state;
    c.state = ClientState.PURGING;
    c.purgeStartedAt = now;
    c.updatedAt = now;
    c.failureCode = null;
    c.failureAt = null;
    c.failures = 0;
    List<Starting.Started> runs = new ArrayList<>();
    startTransition(cx, c, Transitions.PURGE, c.offboardingId, runs);
    return planFor(c, event(cx, "purge-started", c, from), runs);
  }

  // ---- record-client-export ----------------------------------------------------------------------

  private Decision<ClientEvent> executeRecordExport(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return Decision.noChange("no row");
    }
    Draft c = Draft.of(row.get());
    String exportRun = cmd.exportRun();
    if (c.state != ClientState.OFFBOARDING
        || c.offboardingId == null
        || !c.offboardingId.equals(cmd.offboarding())
        || c.exportedAt != null
        || exportRun == null) {
      return Decision.noChange("not the offboarding export");
    }
    Instant now = r.now();
    c.exportedAt = now;
    c.exportRunId = exportRun;
    c.updatedAt = now;
    if (Transitions.FAILURE_EXPORT_NOT_DONE.equals(c.failureCode)) {
      c.failureCode = null;
      c.failureAt = null;
    }
    return planFor(c, event(cx, "exported", c, c.state).withExportRun(exportRun), List.of());
  }

  // ---- record-client-transition-failure ----------------------------------------------------------

  /** Starts a failed transition once more. One that waited for it still waits: the last step of the new run starts it. */
  private void startAgain(Context cx, Draft c, String transition, List<Starting.Started> runs) {
    String waiting = c.pendingTransition;
    startTransition(cx, c, transition, transition.equals(Transitions.PURGE) ? c.offboardingId : null, runs);
    c.pendingTransition = waiting;
  }

  private Decision<ClientEvent> executeRecordFailure(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return Decision.noChange("no row");
    }
    Draft c = Draft.of(row.get());
    String code = cmd.failureCode();
    if (c.runId == null || !c.runId.equals(cmd.run()) || code == null) {
      return Decision.noChange("another run");
    }
    Instant now = r.now();
    c.runId = null;
    c.failureCode = code;
    c.failureAt = now;
    c.failures++;
    c.updatedAt = now;
    List<Starting.Started> runs = new ArrayList<>();
    String transition = c.runTransition;
    if (c.failures < r.settings().attempts() && transition != null) {
      startAgain(cx, c, transition, runs);
    }
    return planFor(c, event(cx, "transition-failed", c, c.state).withFailure(code, c.runTransition), runs);
  }

  // ---- the operators' acts -----------------------------------------------------------------------

  private static Decision<ClientEvent> noSuchClient() {
    return Decision.reject(UseCaseError.notFound("CLIENT_NOT_FOUND", "There is no such client."));
  }

  private Decision<ClientEvent> executeRestart(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return noSuchClient();
    }
    Draft c = Draft.of(row.get());
    String transition = c.runTransition;
    if (c.runId != null || transition == null || c.failureCode == null) {
      return Decision.reject(UseCaseError.businessRule("NOTHING_TO_RESTART", "No failed transition waits for an operator."));
    }
    c.failures = 0;
    c.updatedAt = r.now();
    List<Starting.Started> runs = new ArrayList<>();
    startAgain(cx, c, transition, runs);
    ClientState from = c.state;
    String what = "transition-started";
    if (c.runId == null) {
      // The program no longer has the hooks that failed: a client that arrives has arrived, and what
      // waited starts.
      c.failureCode = null;
      c.failureAt = null;
      String pending = c.pendingTransition;
      c.pendingTransition = null;
      if (c.state == ClientState.ONBOARDING) {
        c.state = c.served() ? ClientState.ACTIVE : ClientState.SUSPENDED;
        c.onboardedAt = c.updatedAt;
        what = "onboarded";
      } else if (pending != null) {
        startTransition(cx, c, pending, null, runs);
      }
    }
    return planFor(c, event(cx, what, c, from), runs);
  }

  private Decision<ClientEvent> executeConfirmDate(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return noSuchClient();
    }
    Draft c = Draft.of(row.get());
    Instant date = c.offboardDate;
    if (c.state != ClientState.OFFBOARDING || !waitsForConfirmation(row.get()) || date == null) {
      return Decision.reject(UseCaseError.businessRule("NOTHING_TO_CONFIRM", "No offboarding date waits for a confirmation."));
    }
    Instant now = r.now();
    c.dateConfirmedBy = cmd.operator();
    c.failureCode = null;
    c.failureAt = null;
    c.updatedAt = now;
    c.purgeAt = later(date.minus(r.settings().purgeLead()), now);
    DispatchJob timer = r.purgeTimer(c.build(), ":confirmed");
    return planFor(c, event(cx, "purge-date-confirmed", c, c.state), List.of()).andDispatch(timer);
  }

  private Decision<ClientEvent> executeForcePurge(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return noSuchClient();
    }
    Draft c = Draft.of(row.get());
    if (c.state != ClientState.OFFBOARDING || c.exportedAt != null) {
      return Decision.reject(UseCaseError.businessRule("NOTHING_TO_FORCE", "The client is not offboarding without an export."));
    }
    Instant now = r.now();
    c.purgeForcedBy = cmd.operator();
    c.updatedAt = now;
    if (Transitions.FAILURE_EXPORT_NOT_DONE.equals(c.failureCode)) {
      c.failureCode = null;
      c.failureAt = null;
    }
    return planFor(c, event(cx, "purge-forced", c, c.state), List.of());
  }

  private Decision<ClientEvent> executeStartExport(Context cx, Command cmd, Optional<Client> row) {
    if (row.isEmpty()) {
      return noSuchClient();
    }
    Draft c = Draft.of(row.get());
    switch (c.state) {
      case ACTIVE, SUSPENDED, OFFBOARDING -> {}
      case ONBOARDING, PURGING, PURGED -> {
        return Decision.reject(UseCaseError.businessRule("CLIENT_NOT_EXPORTABLE", "The client's data cannot be exported in its state."));
      }
    }
    if (!r.hasHooks(Hooks.Point.EXPORT)) {
      return Decision.reject(UseCaseError.businessRule("NOTHING_TO_EXPORT", "This application exports nothing."));
    }
    Instant now = r.now();
    String offboarding = c.state == ClientState.OFFBOARDING && c.exportedAt == null ? c.offboardingId : null;
    List<Starting.Started> runs = new ArrayList<>();
    startExportRun(cx, c, offboarding, now, runs);
    c.updatedAt = now;
    return planFor(c, event(cx, "export-started", c, c.state).withExportRun(c.latestExportRunId), runs);
  }
}
