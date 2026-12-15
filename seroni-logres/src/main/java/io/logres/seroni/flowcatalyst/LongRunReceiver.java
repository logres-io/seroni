package io.logres.seroni.flowcatalyst;

import io.logres.seroni.config.Config;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.longrun.Delivery;
import io.logres.seroni.longrun.Disposition;
import io.logres.seroni.longrun.LongRuns;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;

/**
 * The receiving half of long-running operations (long-running operations contract, section 6.1; the
 * Go build's {@code flowcatalyst.ServeLongRuns}). It tells the long-run module where the platform
 * delivers the runs' dispatch jobs, {@code
 * {flowcatalyst.subscription-target-base-url}{flowcatalyst.receivers.path}/dispatch/long-runs}, with
 * the application's code on the platform as the first segment of every job's code, and registers the
 * one handler of the named dispatch endpoint {@code long-runs} for the pattern {@code
 * {application}:long-run:*}. The handler gives each delivery to {@link LongRuns#deliver} with the
 * delivery's context (the application's service principal, acting for the run's client) and answers
 * what it decides: ack, or defer when another delivery holds the run. An exception is a 503 and the
 * platform delivers the job again.
 *
 * <p>It also adds the event type {@code {application}:long-run:run:ended} to the definitions the
 * sync sends, unless the application declared it itself: the long-run module writes that event when
 * a run ends, and an application subscribes to it like any other event type of its own.
 */
public final class LongRunReceiver {

  /** The module's id. */
  public static final String ID = "longrun-receiver";

  /** The display name of the event type of a run that ended. */
  static final String ENDED_NAME = "Long run ended";

  /** The description of the event type of a run that ended. */
  static final String ENDED_DESCRIPTION =
      "A long-running operation reached a terminal state: SUCCEEDED, FAILED or CANCELLED. The data names the run, its kind, its"
          + " state, the error code of a failed run, who started it and the instants; never its parameters, checkpoint, result or"
          + " error message.";

  private static final Logger LOG = LoggerFactory.getLogger(LongRunReceiver.class);

  private LongRunReceiver() {}

  /** Declares the {@code {app}:long-run:run:ended} platform event type for linear assembly. */
  public static void declare(App app) {
    app.module(ID)
        .contribute(
            ApplicationEventType.class,
            new ApplicationEventType(ID, ":long-run:run:ended", ENDED_NAME, ENDED_DESCRIPTION));
  }

  /** Connects {@code runs} to the platform's dispatch receiver during linear boot. */
  public static void mount(Boot boot, PlatformClient client, Receivers receivers, LongRuns runs) {
    Config config = boot.config();
    if (!client.isEnabled()) {
      if (runs.deliversLocally()) {
        LOG.info(
            "flowcatalyst: the module is disabled; the dispatch jobs of long-running operations are delivered in this process"
                + " (LongRuns.builder(...).localDelivery())");
      } else {
        LOG.warn(
            "flowcatalyst: the module is disabled, so nothing delivers the dispatch jobs of long-running operations; a run cannot"
                + " be started");
      }
      return;
    }
    if (runs.deliversLocally()) {
      throw new StartupException(
          List.of(
              Problem.of(
                  FlowCatalyst.ID,
                  "LongRunReceiver",
                  "the long-run module was built with localDelivery(), which delivers the runs' dispatch jobs in this process; it cannot"
                      + " be used together with the platform's receiver: remove the option, or set flowcatalyst.enabled to false")));
    }
    List<Problem> problems = new ArrayList<>();
    if (config.find(FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL).isEmpty()) {
      problems.add(
          Problem.of(
              FlowCatalyst.ID,
              FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key(),
              "required to run long-running operations: the platform delivers their dispatch jobs to this service's own receiver"));
    }
    if (!config.get(FlowCatalyst.RECEIVERS_ENABLED)) {
      problems.add(
          Problem.of(
              FlowCatalyst.ID,
              FlowCatalyst.RECEIVERS_ENABLED.key(),
              "must be true to run long-running operations: their dispatch jobs are delivered to the receivers"));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }
    String application = client.application().value();
    try {
      runs.deliverTo(application, receivers.dispatchTarget(LongRuns.ENDPOINT_NAME));
    } catch (IllegalStateException | IllegalArgumentException e) {
      throw new StartupException(
          List.of(
              Problem.of(
                  FlowCatalyst.ID,
                  FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key(),
                  String.valueOf(e.getMessage()))));
    }
    receivers.onDispatch(
        LongRuns.ENDPOINT_NAME,
        LongRuns.jobCodePattern(application),
        (cx, delivery) -> {
          Optional<JsonNode> data = delivery.data();
          Delivery d =
              data.isPresent()
                  ? Delivery.fromJson(data.get())
                  : Delivery.fromJson(new String(delivery.rawBody(), StandardCharsets.UTF_8));
          Disposition out = runs.deliver(cx, d);
          return out instanceof Disposition.Retry retry ? DispatchResult.defer(retry.in()) : DispatchResult.ack();
        });
  }
}
