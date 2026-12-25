package io.logres.seroni.clientlifecycle;

import static io.logres.seroni.clientlifecycle.Rig.ACME;
import static io.logres.seroni.clientlifecycle.Rig.BETA;
import static io.logres.seroni.clientlifecycle.Rig.DAY;
import static io.logres.seroni.clientlifecycle.Rig.EXPORT_PERM;
import static io.logres.seroni.clientlifecycle.Rig.MANAGE;
import static io.logres.seroni.clientlifecycle.Rig.NOTE;
import static io.logres.seroni.clientlifecycle.Rig.T0;
import static io.logres.seroni.clientlifecycle.Rig.list;
import static io.logres.seroni.clientlifecycle.Rig.operator;
import static io.logres.seroni.clientlifecycle.Rig.user;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.auth.ClientGate;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PerClient;
import io.logres.seroni.core.Ids;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.longrun.ResultObject;
import io.logres.seroni.longrun.State;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.protect.ProtectedValue;
import io.logres.seroni.usecase.UseCaseResult;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The client lifecycle end to end, with the stand-in for the platform: Go's lifecycle_test.go. */
class LifecycleTest {

  @TempDir Path dir;

  private Rig rig() throws Exception {
    return Rig.start(Rig.Options.defaults(), dir);
  }

  private static String refusalOf(ClientRegistry r, Context cx, boolean openToHeld) throws Exception {
    try {
      r.check(cx, openToHeld);
      return "";
    } catch (ClientRefusal e) {
      return e.code();
    }
  }

  private static String failure(UseCaseResult<ClientEvent> result) {
    return result instanceof UseCaseResult.Failed<ClientEvent> f ? f.error().code() : "";
  }

  @Test
  void aServedClientIsOnboardedBeforeTheGateOpens() throws Exception {
    try (Rig r = rig()) {
      assertThat(refusalOf(r.registry, user(ACME), false)).as("a client the platform never named").isEqualTo(ClientRefusal.NOT_SERVED);
      r.platform().serve(ACME);
      r.platform().announce();
      Client row = r.wantState(ACME, ClientState.ONBOARDING);
      assertThat(row.runId()).as("the onboarding's run").isNotNull();
      try {
        r.registry.check(user(ACME), false);
        throw new AssertionError("an onboarding client was served");
      } catch (ClientRefusal e) {
        assertThat(e.code()).isEqualTo(ClientRefusal.NOT_READY);
        assertThat(e.status()).isEqualTo(503);
        assertThat(e.retryAfter()).isEqualTo(Duration.ofSeconds(5));
        assertThat(e.toResponse().headers()).anyMatch(h -> h.name().equals("Retry-After") && h.value().equals("5"));
      }
      assertThat(r.registry.admit(user(ACME))).isEqualTo(new Admission.Hold(Duration.ofSeconds(30)));
      r.run();
      row = r.wantState(ACME, ClientState.ACTIVE);
      assertThat(row.onboardedAt()).isNotNull();
      assertThat(row.runId()).isNull();
      assertThat(r.onboarded.get()).isEqualTo(1);
      assertThat(r.count("SELECT count(*) FROM tickets WHERE client_id = 'acme'")).isEqualTo(1);
      assertThat(refusalOf(r.registry, user(ACME), false)).isEmpty();
      assertThat(r.events(ACME)).containsExactly("onboarding-started", "onboarded");
      // the announcement delivered again changes nothing: its revision is not newer
      r.platform().announce();
      assertThat(r.events(ACME)).hasSize(2);
      // the use case's event was written once, though the save and the run's start both carry it
      assertThat(r.count("SELECT count(*) FROM outbox_messages WHERE type = 'EVENT' AND payload::json->>'type' = 'orders:lifecycle:client:onboarding-started'"))
          .isEqualTo(1);
    }
  }

  @Test
  void theRegistryIsTheGateOfRequests() throws Exception {
    try (Rig r = rig()) {
      // what the application gives framework-auth's resolver: resolver.gateClients(registry::check)
      ClientGate gate = r.registry::check;
      r.platform().serve(ACME);
      r.run();
      gate.check(user(ACME), false);
      r.platform().suspend(ACME);
      r.run();
      assertThatThrownBy(() -> gate.check(user(ACME), false))
          .isInstanceOfSatisfying(ClientRefusal.class, e -> assertThat(e.code()).isEqualTo(ClientRefusal.SUSPENDED));
      gate.check(user(ACME), true);
    }
  }

  @Test
  void suspensionHoldsTheClientAndReturnServesItAgain() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.platform().suspend(ACME);
      r.run();
      r.wantState(ACME, ClientState.SUSPENDED);
      assertThat(r.suspended.get()).isEqualTo(1);
      assertThat(refusalOf(r.registry, user(ACME), false)).isEqualTo(ClientRefusal.SUSPENDED);
      assertThat(refusalOf(r.registry, user(ACME), true)).as("a route open to held clients").isEmpty();
      assertThat(refusalOf(r.registry, user(ACME).withTier(Context.TIER_ANCHOR), false)).as("a platform operator").isEmpty();
      assertThat(r.registry.admit(user(ACME))).isEqualTo(new Admission.Hold(Duration.ofMinutes(15)));
      assertThat(r.registry.active()).isEmpty();
      r.platform().serve(ACME);
      r.run();
      r.wantState(ACME, ClientState.ACTIVE);
      assertThat(r.resumed.get()).isEqualTo(1);
      assertThat(r.events(ACME)).containsExactly("onboarding-started", "onboarded", "suspended", "resumed");
    }
  }

  @Test
  void disablingTheApplicationHoldsTheClient() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.platform().disable(ACME);
      r.run();
      r.wantState(ACME, ClientState.SUSPENDED);
    }
  }

  @Test
  void offboardingExportsWaitsClaimsPurgesAndReports() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.platform().serve(BETA);
      r.run();
      // a file of the client's under the purge prefix, and one of another client
      ObjectStore files = r.stores.get("files");
      for (String k : List.of("clients/acme/a.txt", "clients/acme/b/c.txt", "clients/beta/a.txt")) {
        files.put(k, "x".getBytes(StandardCharsets.UTF_8));
      }
      // a document link of the client's and one of another client (fw_document_links joins the
      // framework's tables the purge deletes, document-links contract section 9)
      Ids ids = r.app.ids();
      for (String c : List.of("acme", "beta")) {
        r.execute(
            "INSERT INTO fw_document_links (id, client_id, token_hash, store, object_key, reference, created_at, expires_at, correlation_id)"
                + " VALUES (?, ?, ?, 'files', ?, 'r', ?, ?, 'c')",
            ids.generate("dl"),
            c,
            new byte[32],
            "clients/" + c + "/a.txt",
            java.sql.Timestamp.from(T0),
            java.sql.Timestamp.from(T0.plus(DAY)));
      }
      Instant date = T0.plus(DAY.multipliedBy(60));
      String id = r.platform().offboard(ACME, date);
      r.run();
      Client row = r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(row.offboardingId()).isEqualTo(id);
      assertThat(row.purgeAt()).isEqualTo(date.minus(Duration.ofHours(72)));
      assertThat(row.exportedAt()).as("the offboarding export").isNotNull();
      assertThat(row.exportRunId()).isNotNull();
      assertThat(refusalOf(r.registry, user(ACME), false)).isEqualTo(ClientRefusal.SUSPENDED);
      Optional<ExportView> view = r.registry.latestExport(user(ACME));
      assertThat(view).isPresent();
      assertThat(view.get().run().state()).isEqualTo(State.SUCCEEDED);
      assertThat(view.get().files()).hasSize(1);
      assertThat(view.get().files().get(0).name()).isEqualTo("tickets.csv");
      assertThat(view.get().files().get(0).sha256()).isNotEmpty();
      // nothing happens before the purge's instant
      r.advance(DAY.multipliedBy(50));
      r.run();
      r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(r.platform().claims()).isEmpty();
      r.at(row.purgeAt());
      r.run();
      r.wantState(ACME, ClientState.PURGED);
      assertThat(r.platform().claims()).containsExactly(id);
      assertThat(r.count("SELECT count(*) FROM tickets WHERE client_id = 'acme'")).isZero();
      assertThat(r.count("SELECT count(*) FROM tickets WHERE client_id = 'beta'")).isEqualTo(1);
      assertThat(r.count("SELECT count(*) FROM fw_document_links WHERE client_id = 'acme'")).as("the client's document links").isZero();
      assertThat(r.count("SELECT count(*) FROM fw_document_links WHERE client_id = 'beta'")).as("another client's").isEqualTo(1);
      assertThat(files.get("clients/acme/a.txt")).as("the purge prefix").isEmpty();
      assertThat(files.get("clients/beta/a.txt")).as("another client's file").isPresent();
      assertThat(list(r.stores.get("exports"), "clients/acme/")).as("the export").isEmpty();
      // the key is destroyed: nothing more can be sealed for the client
      assertThatThrownBy(() -> java.util.Objects.requireNonNull(r.protector).seal(user(ACME), NOTE, ProtectedValue.of("x"))).isNotNull();
      List<PurgeRecord> proofs = r.registry.proofs(ACME);
      assertThat(proofs).hasSize(1);
      PurgeRecord p = proofs.get(0);
      assertThat(p.offboardingId()).isEqualTo(id);
      assertThat(p.keyDestroyedAt()).isNotNull();
      assertThat(p.noCopyAfter()).isEqualTo(p.keyDestroyedAt().plus(ClientRegistry.KEY_ERASURE_WAIT));
      assertThat(p.reportedAt()).isNotNull();
      Map<String, Long> names = new HashMap<>();
      p.hooks().forEach(h -> names.put(h.name(), h.count()));
      assertThat(names).containsEntry("tickets", 1L).containsEntry("data-key", 1L).containsEntry("objects:files", 2L).containsEntry("fw_document_links", 1L);
      List<ClientLifecycleTestPlatform.Report> reports = r.platform().reports();
      assertThat(reports).hasSize(1);
      assertThat(reports.get(0).offboardingId()).isEqualTo(id);
      assertThat(reports.get(0).proof().noCopyAfter()).isEqualTo(p.noCopyAfter());
      assertThat(refusalOf(r.registry, user(ACME), true)).isEqualTo(ClientRefusal.CLOSED);
      assertThat(r.registry.admit(user(ACME))).isEqualTo(new Admission.Drop());
      assertThat(r.events(ACME)).containsExactly("onboarding-started", "onboarded", "offboarding-started", "exported", "purge-started", "purged");
      // the platform's announcement that the entitlement is gone leaves the client PURGED
      r.wantState(ACME, ClientState.PURGED);
      r.wantState(BETA, ClientState.ACTIVE);
    }
  }

  @Test
  void thePurgeDeletesTheClientsLongRunResults() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.platform().serve(BETA);
      r.run();
      ObjectStore files = r.stores.get("files");
      // results whose records a dropped partition took: found by the key's client segment; another
      // client's, and one of a client whose code starts with acme's, stay
      for (String k :
          List.of(
              ResultObject.key(ACME, "run_gone", "report.csv"),
              ResultObject.key(ACME, "run_gone", "b/report.csv"),
              ResultObject.key(BETA, "run_other", "report.csv"),
              ResultObject.key(new ClientId("acmeco"), "run_x", "report.csv"),
              "long-runs/run_old/report.csv")) {
        files.put(k, "x".getBytes(StandardCharsets.UTF_8));
      }
      String id = r.platform().offboard(ACME, T0.plus(DAY.multipliedBy(60)));
      r.run();
      Client row = r.wantState(ACME, ClientState.OFFBOARDING);
      // a result written under the key without a client segment is found through its record
      r.execute(
          "UPDATE fw_long_runs SET result_store = 'files', result_key = 'long-runs/run_old/report.csv' WHERE id = ? AND client_id = 'acme'",
          row.exportRunId());
      r.at(row.purgeAt());
      r.run();
      r.wantState(ACME, ClientState.PURGED);
      assertThat(list(files, "long-runs/")).containsExactly("long-runs/acmeco/run_x/report.csv", "long-runs/beta/run_other/report.csv");
      List<PurgeRecord> proofs = r.registry.proofs(ACME);
      assertThat(proofs).hasSize(1);
      assertThat(proofs.get(0).offboardingId()).isEqualTo(id);
      Map<String, Long> names = new HashMap<>();
      proofs.get(0).hooks().forEach(h -> names.put(h.name(), h.count()));
      assertThat(names).containsEntry("fw_long_runs:objects", 1L).containsEntry("long-runs:files", 2L).containsEntry("long-runs:exports", 0L);
    }
  }

  @Test
  void aCancelledOffboardingReturnsTheClientAndDeletesItsExport() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.platform().offboard(ACME, T0.plus(DAY.multipliedBy(60)));
      r.run();
      r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(r.platform().cancelOffboarding(ACME)).isTrue();
      r.run();
      Client row = r.wantState(ACME, ClientState.ACTIVE);
      assertThat(row.offboardingId()).isNull();
      assertThat(row.purgeAt()).isNull();
      assertThat(list(r.stores.get("exports"), "clients/acme/")).isEmpty();
      // the timer fires and finds nothing to do
      r.advance(DAY.multipliedBy(60));
      r.run();
      r.wantState(ACME, ClientState.ACTIVE);
      assertThat(r.platform().claims()).isEmpty();
    }
  }

  @Test
  void aDateNearerThanTheMinimumWaitWaitsForAnOperator() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.platform().offboard(ACME, T0.plus(DAY.multipliedBy(10)));
      r.run();
      Client row = r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(row.failureCode()).isEqualTo(ClientRegistry.FAILURE_DATE_TOO_NEAR);
      r.advance(DAY.multipliedBy(9));
      r.registry.reconcile();
      r.run();
      r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(failure(r.registry.confirmPurgeDate(user(ACME, MANAGE), ACME))).as("a client's user").isEqualTo("OPERATORS_ONLY");
      assertThat(r.registry.confirmPurgeDate(operator(), ACME)).isInstanceOf(UseCaseResult.Committed.class);
      r.run();
      r.wantState(ACME, ClientState.PURGED);
      List<PurgeRecord> proofs = r.registry.proofs(ACME);
      assertThat(proofs).hasSize(1);
      assertThat(proofs.get(0).forcedBy()).isEqualTo("usr_operator");
    }
  }

  @Test
  void theActsThatCannotBeUndoneAskForTheClientsCode() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.failExport.set(true);
      r.platform().offboard(ACME, T0.plus(DAY.multipliedBy(10)));
      r.run();
      for (String act : List.of("/acme/confirm-date", "/acme/purge-without-export")) {
        for (String body :
            List.of("{}", "{\"confirm\":\"\"}", "{\"confirm\":\"beta\"}", "{\"confirm\":\"ACME\"}")) {
          var refused = r.post(act, body);
          assertThat(refused.status()).as("%s with %s", act, body).isEqualTo(422);
          assertThat(refused.body()).contains("CONFIRMATION_MISMATCH");
        }
      }
      Client row = r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(row.dateConfirmedBy()).isNull();
      assertThat(row.purgeForcedBy()).isNull();
      String typed = "{\"confirm\":\"acme\"}";
      assertThat(r.post("/acme/confirm-date", typed).status()).isEqualTo(200);
      var again = r.post("/acme/confirm-date", typed);
      assertThat(again.status()).isEqualTo(409);
      assertThat(again.body()).contains("NOTHING_TO_CONFIRM");
      var forced = r.post("/acme/purge-without-export", typed);
      assertThat(forced.status()).as(forced.body()).isEqualTo(200);
      assertThat(forced.body())
          .contains("\"dateConfirmedBy\":\"usr_operator\"")
          .contains("\"purgeForcedBy\":\"usr_operator\"");
    }
  }

  @Test
  void aNearDateWaitsAlsoWhenAnotherRunClearedItsFailure() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.platform().offboard(ACME, T0.plus(DAY.multipliedBy(10)));
      r.run();
      r.wantState(ACME, ClientState.OFFBOARDING);
      // as the end of a suspension's run does that failed before
      sql(r, "UPDATE fw_clients SET failure_code = NULL, failure_at = NULL");
      r.advance(DAY.multipliedBy(31));
      r.run();
      assertThat(r.wantState(ACME, ClientState.OFFBOARDING).failureCode()).isEqualTo(ClientRegistry.FAILURE_DATE_TOO_NEAR);
      sql(r, "UPDATE fw_clients SET failure_code = 'HOOK_FAILED'");
      assertThat(r.registry.confirmPurgeDate(operator(), ACME)).isInstanceOf(UseCaseResult.Committed.class);
      r.run();
      r.wantState(ACME, ClientState.PURGED);
    }
  }

  @Test
  void aPurgeWaitsForItsExportUnlessAnOperatorSaysOtherwise() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.failExport.set(true);
      r.platform().offboard(ACME, T0.plus(DAY.multipliedBy(60)));
      r.run();
      Client row = r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(row.exportedAt()).as("a failed export").isNull();
      r.at(row.purgeAt());
      r.run();
      row = r.wantState(ACME, ClientState.OFFBOARDING);
      assertThat(row.failureCode()).isEqualTo(ClientRegistry.FAILURE_EXPORT_NOT_DONE);
      assertThat(r.platform().claims()).isEmpty();
      assertThat(r.registry.purgeWithoutExport(operator(), ACME)).isInstanceOf(UseCaseResult.Committed.class);
      r.registry.reconcile();
      r.run();
      r.wantState(ACME, ClientState.PURGED);
    }
  }

  @Test
  void aClientThePlatformDeletesWithoutOffboardingIsHeld() throws Exception {
    try (Rig r = rig();
        LogCapture logs = LogCapture.start()) {
      r.platform().serve(ACME);
      r.run();
      r.platform().delete(ACME);
      r.run();
      Client row = r.wantState(ACME, ClientState.SUSPENDED);
      assertThat(row.failureCode()).isEqualTo(ClientRegistry.FAILURE_GONE_WITHOUT_OFFBOARDING);
      assertThat(row.platformStatus()).isEqualTo(PlatformState.GONE);
      assertThat(logs.text()).contains(ClientRegistry.FAILURE_GONE_WITHOUT_OFFBOARDING);
      // the code given to another client is refused while the old one holds it
      r.platform().serve(ACME);
      r.run();
      r.wantState(ACME, ClientState.SUSPENDED);
      assertThat(logs.text()).contains(ClientRegistry.FAILURE_IDENTIFIER_REUSED);
    }
  }

  @Test
  void aClientThePlatformFindsAgainIsServedAgain() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      for (boolean announced : new boolean[] {true, false}) {
        r.platform().delete(ACME);
        r.run();
        r.wantState(ACME, ClientState.SUSPENDED);
        r.platform().restore(ACME);
        if (!announced) {
          r.platform().dropAnnouncements();
          r.registry.reconcile();
        }
        r.run();
        Client row = r.wantState(ACME, ClientState.ACTIVE);
        assertThat(row.failureCode()).isNull();
        assertThat(row.platformStatus()).isEqualTo(PlatformState.ACTIVE);
      }
    }
  }

  @Test
  void aSuspensionThatWaitsOutlivesTheFailureOfTheOnboarding() throws Exception {
    try (Rig r = Rig.start(Rig.Options.defaults().adopting().serving(ACME), dir)) {
      r.failOn.set(true);
      r.platform().suspend(ACME);
      r.run();
      r.failOn.set(false);
      r.registry.reconcile();
      r.run();
      Client row = r.wantState(ACME, ClientState.SUSPENDED);
      assertThat(row.failures()).isZero();
      assertThat(row.pendingTransition()).isNull();
      assertThat(r.suspended.get()).isEqualTo(1);
    }
  }

  private static void sql(Rig r, String text) throws Exception {
    try (var c = r.dataSource.getConnection(); var s = c.createStatement()) {
      s.executeUpdate(text);
    }
  }

  @Test
  void withoutHooksAClientArrivesAndAReturnThatWaitsIsOvertaken() throws Exception {
    try (Rig r = Rig.start(Rig.Options.defaults().withoutHooks().withoutProtection(), dir)) {
      r.platform().serve(ACME);
      r.platform().announce();
      r.wantState(ACME, ClientState.ACTIVE);
      sql(r, "UPDATE fw_clients SET state = 'ONBOARDING', onboarded_at = NULL, run_transition = 'onboard', failure_code = 'NO_ROOM', failures = 5");
      assertThat(r.registry.retryTransition(operator(), ACME)).isInstanceOf(UseCaseResult.Committed.class);
      Client row = r.wantState(ACME, ClientState.ACTIVE);
      assertThat(row.failureCode()).isNull();
      assertThat(row.failures()).isZero();
      assertThat(row.onboardedAt()).isNotNull();

      sql(r, "UPDATE fw_clients SET run_id = 'run_1', run_transition = 'onboard', pending_transition = 'resume'");
      r.platform().suspend(ACME);
      r.platform().announce();
      assertThat(r.wantState(ACME, ClientState.SUSPENDED).pendingTransition()).isNull();
    }
  }

  @Test
  void anExportUnderWayStopsWhenItsOffboardingIsCancelled() throws Exception {
    // a delivery for each step
    try (Rig r = Rig.start(Rig.Options.defaults().env("LONGRUN_DELIVERY_BUDGET", "0s"), dir)) {
      r.platform().serve(ACME);
      r.run();
      r.platform().offboard(ACME, T0.plus(DAY.multipliedBy(60)));
      r.platform().announce();
      assertThat(r.wantState(ACME, ClientState.OFFBOARDING).latestExportRunId()).isNotNull();
      r.platform().cancelOffboarding(ACME);
      r.run();
      r.wantState(ACME, ClientState.ACTIVE);
      assertThat(list(r.stores.get("exports"), "clients/acme/")).isEmpty();
      try (var c = r.dataSource.getConnection();
          var s = c.createStatement();
          var rows = s.executeQuery("SELECT error_code FROM fw_long_runs WHERE kind = 'client-export'")) {
        assertThat(rows.next()).isTrue();
        assertThat(rows.getString(1)).isEqualTo("OFFBOARDING_CANCELLED");
      }
    }
  }

  @Test
  void theReconcileFindsWhatAnAnnouncementWouldHaveSaid() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.platform().serve(BETA);
      r.platform().dropAnnouncements();
      Reconciled out = r.registry.reconcile();
      assertThat(out.listed()).isEqualTo(2);
      assertThat(out.differences()).isEqualTo(2);
      r.run();
      r.wantState(ACME, ClientState.ACTIVE);
      r.wantState(BETA, ClientState.ACTIVE);
      r.platform().suspend(BETA);
      r.platform().dropAnnouncements();
      assertThat(r.registry.reconcile().differences()).isEqualTo(1);
      r.wantState(BETA, ClientState.SUSPENDED);
      // a platform that cannot be reached changes nothing
      r.platform().unreachable(true);
      assertThatThrownBy(r.registry::reconcile).isInstanceOf(ClientLifecycleTestPlatform.UnreachableException.class);
      r.wantState(BETA, ClientState.SUSPENDED);
    }
  }

  @Test
  void anUnknownClientIsAskedAboutOnItsFirstRequest() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.platform().dropAnnouncements();
      assertThat(refusalOf(r.registry, user(ACME), false)).as("the recheck").isEqualTo(ClientRefusal.NOT_READY);
      r.wantState(ACME, ClientState.ONBOARDING);
      // a client the platform does not know is asked about once a minute, no more
      assertThat(refusalOf(r.registry, user(BETA), false)).isEqualTo(ClientRefusal.NOT_SERVED);
      r.platform().unreachable(true);
      assertThat(refusalOf(r.registry, user(BETA), false)).as("a second question within the minute").isEqualTo(ClientRefusal.NOT_SERVED);
    }
  }

  @Test
  void aFailedTransitionIsStartedAgainThenWaitsForAnOperator() throws Exception {
    try (Rig r = Rig.start(Rig.Options.defaults().env("CLIENT_LIFECYCLE_TRANSITION_ATTEMPTS", "2"), dir)) {
      r.failOn.set(true);
      r.platform().serve(ACME);
      r.run();
      r.wantState(ACME, ClientState.ONBOARDING);
      for (int i = 0; i < 2; i++) {
        r.registry.reconcile();
        r.run();
        Client row = r.wantState(ACME, ClientState.ONBOARDING);
        assertThat(row.failures()).as("pass %d", i).isEqualTo(i + 1);
        assertThat(row.failureCode()).isEqualTo("WELCOME_FAILED");
      }
      assertThat(r.state(ACME).runId()).as("started again past the attempts").isNull();
      r.failOn.set(false);
      assertThat(r.registry.retryTransition(operator(), ACME)).isInstanceOf(UseCaseResult.Committed.class);
      r.run();
      r.wantState(ACME, ClientState.ACTIVE);
    }
  }

  @Test
  void eachRunsForTheActiveClientsOnly() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.platform().serve(BETA);
      r.run();
      r.platform().suspend(BETA);
      r.run();
      List<String> seen = new ArrayList<>();
      Map<ClientId, PerClient.Outcome<Integer>> results =
          r.registry.each(
              Context.of(ClientId.PLATFORM),
              cx -> {
                seen.add(cx.client().value());
                return 1;
              });
      assertThat(results).hasSize(1);
      assertThat(seen).containsExactly("acme");
      assertThat(r.registry.onlyActive(List.of(BETA, ACME))).containsExactly(ACME);
    }
  }

  @Test
  void clientsNamedInCodeAreOnboardedAtStartUp() throws Exception {
    try (Rig r = Rig.start(Rig.Options.defaults().statics(ACME, BETA), dir)) {
      r.wantState(ACME, ClientState.ACTIVE);
      r.wantState(BETA, ClientState.ACTIVE);
      assertThat(r.onboarded.get()).isEqualTo(2);
      assertThat(refusalOf(r.registry, user(ACME), false)).isEmpty();
      assertThatThrownBy(
              () ->
                  r.registry.connectPlatform(
                      new PlatformSource() {
                        @Override
                        public List<PlatformState> list() {
                          return List.of();
                        }

                        @Override
                        public Optional<PlatformState> one(String platformId) {
                          return Optional.empty();
                        }

                        @Override
                        public ClaimAnswer claim(String offboardingId) {
                          return ClaimAnswer.UNKNOWN;
                        }

                        @Override
                        public Instant report(String offboardingId, Proof proof) {
                          return Instant.EPOCH;
                        }
                      },
                      "orders",
                      URI.create("https://x.test/fc/dispatch/client-lifecycle")))
          .isInstanceOf(IllegalStateException.class);
    }
  }

  @Test
  void adoptExistingWritesTheFirstListingActive() throws Exception {
    // ACME exists on the platform before the application starts: the module's first listing (its
    // fill loop, which the rig waits for) holds it, and adopts it
    try (Rig r = Rig.start(Rig.Options.defaults().adopting().serving(ACME), dir)) {
      r.platform().dropAnnouncements();
      assertThat(r.registry.reconcile().differences()).as("the first listing already wrote it").isZero();
      assertThat(refusalOf(r.registry, user(ACME), false)).as("an adopted client is served at once").isEmpty();
      r.run();
      Client row = r.wantState(ACME, ClientState.ACTIVE);
      assertThat(row.onboardedAt()).isNotNull();
      assertThat(r.onboarded.get()).isEqualTo(1);
      // once filled, a new client is onboarded as usual
      r.platform().serve(BETA);
      r.platform().announce();
      r.wantState(BETA, ClientState.ONBOARDING);
    }
  }

  @Test
  void aStartedExportIsTheCallersClientsOnly() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      assertThat(failure(r.registry.startExport(user(ACME)))).isEqualTo("PERMISSION_REQUIRED");
      UseCaseResult<ClientEvent> started = r.registry.startExport(user(ACME, EXPORT_PERM));
      assertThat(started).isInstanceOf(UseCaseResult.Committed.class);
      String id = ((UseCaseResult.Committed<ClientEvent>) started).event().exportRunId();
      r.run();
      Optional<ExportView> view = r.registry.latestExport(user(ACME));
      assertThat(view).isPresent();
      assertThat(view.get().run().id()).isEqualTo(id);
      assertThat(view.get().run().state()).isEqualTo(State.SUCCEEDED);
      assertThat(r.registry.latestExport(user(BETA))).as("another client").isEmpty();
    }
  }

  @Test
  void startUpRefusesAPrefixWithoutTheClientSegment() {
    assertThatThrownBy(() -> Rig.start(Rig.Options.defaults().withoutHooks().prefix(c -> "all/"), dir).close())
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("whole segment");
  }

  @Test
  void startUpRefusesProtectionThatTheLifecycleModuleWasNotHanded() {
    // the application has the data-protection module but forgot .protector(...): a purge would
    // report success and leave the client's data key, so start-up refuses
    assertThatThrownBy(
            () -> Rig.start(Rig.Options.defaults().withoutHooks().protectorForgotten(), dir).close())
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("client-lifecycle")
        .hasMessageContaining("protector");
  }

  @Test
  void startUpAcceptsStaticClientsWithoutAProtector() throws Exception {
    // clients named in code are never offboarded, so no purge runs and no key step is needed
    try (Rig r = Rig.start(Rig.Options.defaults().withoutHooks().statics(ACME).protectorForgotten(), dir)) {
      assertThat(r.registry).isNotNull();
    }
  }

  @Test
  void startUpAcceptsNoProtectionModuleAndNoProtector() throws Exception {
    try (Rig r = Rig.start(Rig.Options.defaults().withoutHooks().withoutProtection(), dir)) {
      assertThat(r.protector).isNull();
      assertThat(r.registry).isNotNull();
    }
  }

  @Test
  void reconcileDoesNotMarkAClientArrivingDuringListingGone() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.wantState(ACME, ClientState.ACTIVE);

      PlatformSource base = r.registry.source();
      assertThat(base).isNotNull();
      AtomicInteger oneCalls = new AtomicInteger();
      PlatformSource wrapped =
          new PlatformSource() {
            @Override
            public List<PlatformState> list() throws Exception {
              // Snapshot taken before BETA exists on the platform.
              List<PlatformState> snapshot = base.list();
              // While list() is in flight, BETA is enabled and announced into fw_clients.
              r.platform().serve(BETA);
              r.platform().announce();
              return snapshot;
            }

            @Override
            public Optional<PlatformState> one(String platformId) throws Exception {
              oneCalls.incrementAndGet();
              return base.one(platformId);
            }

            @Override
            public ClaimAnswer claim(String offboardingId) throws Exception {
              return base.claim(offboardingId);
            }

            @Override
            public Instant report(String offboardingId, Proof proof) throws Exception {
              return base.report(offboardingId, proof);
            }
          };
      r.registry.connectPlatform(wrapped, "orders", ClientLifecycleTestPlatform.target("orders"));
      try {
        r.registry.reconcile();
        // one() was called once for BETA's announcement, never as a missing-from-list confirmation.
        assertThat(oneCalls.get()).isEqualTo(1);
        Client row = r.wantState(BETA, ClientState.ONBOARDING);
        assertThat(row.platformStatus()).isEqualTo(PlatformState.ACTIVE);
        assertThat(row.failureCode()).isNull();
        r.run();
        row = r.wantState(BETA, ClientState.ACTIVE);
        assertThat(row.platformStatus()).isEqualTo(PlatformState.ACTIVE);
        assertThat(row.failureCode()).isNull();
      } finally {
        r.registry.connectPlatform(base, "orders", ClientLifecycleTestPlatform.target("orders"));
      }
    }
  }

  @Test
  void reconcileConfirmsWithOneBeforeMarkingAClientGone() throws Exception {
    try (Rig r = rig()) {
      r.platform().serve(ACME);
      r.run();
      r.wantState(ACME, ClientState.ACTIVE);

      PlatformSource base = r.registry.source();
      assertThat(base).isNotNull();
      AtomicBoolean failOne = new AtomicBoolean();
      PlatformSource wrapped =
          new PlatformSource() {
            @Override
            public List<PlatformState> list() {
              // Simulate a listing that omits ACME transiently.
              return List.of();
            }

            @Override
            public Optional<PlatformState> one(String platformId) throws Exception {
              if (failOne.get()) {
                throw new IOException("temporary platform error");
              }
              return base.one(platformId);
            }

            @Override
            public ClaimAnswer claim(String offboardingId) throws Exception {
              return base.claim(offboardingId);
            }

            @Override
            public Instant report(String offboardingId, Proof proof) throws Exception {
              return base.report(offboardingId, proof);
            }
          };
      r.registry.connectPlatform(wrapped, "orders", ClientLifecycleTestPlatform.target("orders"));
      try {
        // 1. Omitted from list(), but one() confirms ACME is still ACTIVE at the same revision.
        Reconciled out = r.registry.reconcile();
        assertThat(out.differences()).isZero();
        Client row = r.wantState(ACME, ClientState.ACTIVE);
        assertThat(row.platformStatus()).isEqualTo(PlatformState.ACTIVE);
        assertThat(row.failureCode()).isNull();

        // 2. Omitted from list(), and one() fails: partial reconcile, ACME stays ACTIVE (not GONE).
        failOne.set(true);
        assertThatThrownBy(() -> r.registry.reconcile()).isInstanceOf(IOException.class);
        row = r.wantState(ACME, ClientState.ACTIVE);
        assertThat(row.platformStatus()).isEqualTo(PlatformState.ACTIVE);
        assertThat(row.failureCode()).isNull();
        failOne.set(false);

        // 3. Omitted from list(), and one() returns a newer state (SUSPENDED): applied cleanly.
        r.platform().suspend(ACME);
        r.platform().dropAnnouncements();
        out = r.registry.reconcile();
        assertThat(out.differences()).isEqualTo(1);
        row = r.wantState(ACME, ClientState.SUSPENDED);
        assertThat(row.platformStatus()).isEqualTo(PlatformState.SUSPENDED);
        assertThat(row.failureCode()).isNull();

        // 4. Actually deleted on the platform: one() returns empty -> marked GONE.
        r.platform().serve(ACME);
        r.run();
        r.wantState(ACME, ClientState.ACTIVE);
        r.platform().delete(ACME);
        r.platform().dropAnnouncements();
        out = r.registry.reconcile();
        assertThat(out.differences()).isEqualTo(1);
        row = r.wantState(ACME, ClientState.SUSPENDED);
        assertThat(row.platformStatus()).isEqualTo(PlatformState.GONE);
        assertThat(row.failureCode()).isEqualTo(ClientRegistry.FAILURE_GONE_WITHOUT_OFFBOARDING);
      } finally {
        r.registry.connectPlatform(base, "orders", ClientLifecycleTestPlatform.target("orders"));
      }
    }
  }
}
