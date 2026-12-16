package com.example.samplegroup;

import static io.logres.seroni.validate.Rules.maxLength;
import static io.logres.seroni.validate.Rules.notBlank;

import com.example.samplegroup.SampleItemEvents.SampleItemClosed;
import com.example.samplegroup.SampleItemEvents.SampleItemOpened;
import io.logres.seroni.core.Ids;
import io.logres.seroni.database.Database;
import io.logres.seroni.usecase.AuditData;
import io.logres.seroni.usecase.Check;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.validate.Validator;
import java.time.Instant;
import java.time.InstantSource;
import java.util.Map;
import java.util.Optional;

/**
 * Use cases for {@link SampleItem}: every business write goes through these definitions so
 * validation, authorization, optimistic locking, domain events, audit rows and outbox rows commit
 * together or not at all.
 */
public final class SampleItemUseCases {

  /**
   * Command to open a new sample item.
   *
   * @param title the display title
   */
  public record OpenSampleItem(String title) implements AuditData {
    /** Shared validation rules for opening a sample item. */
    public static final Validator<OpenSampleItem> V =
        Validator.of(OpenSampleItem.class)
            .field("title", OpenSampleItem::title, notBlank(), maxLength(200));

    @Override
    public Map<String, Object> auditData() {
      return Map.of("title", title);
    }
  }

  /**
   * Command to close an open sample item.
   *
   * @param id the sample item id
   */
  public record CloseSampleItem(String id) implements AuditData {
    @Override
    public Map<String, Object> auditData() {
      return Map.of("id", id);
    }
  }

  private static final Check<Object> REQUIRE_MANAGE =
      (context, command) -> {
        if (context.principal() == null) {
          return Optional.of(
              UseCaseError.authorization("PRINCIPAL_REQUIRED", "Sign in to manage sample items."));
        }
        if (!context.hasPermission(SampleItemsApi.MANAGE)) {
          return Optional.of(
              UseCaseError.authorization(
                  "FORBIDDEN", "This requires the permission " + SampleItemsApi.MANAGE + "."));
        }
        return Optional.empty();
      };

  private final SampleItemRepository repository;
  private final Database database;
  private final Events events;
  private final Ids ids;
  private final InstantSource clock;
  private final UseCase<OpenSampleItem, SampleItemOpened> openSampleItem;
  private final UseCase<CloseSampleItem, SampleItemClosed> closeSampleItem;

  /**
   * Defines the sample item use cases.
   *
   * @param repository the sample item repository
   * @param database the database to read from
   * @param events makes event metadata
   * @param ids generates prefixed TSIDs
   * @param clock the injected wall clock
   */
  public SampleItemUseCases(
      SampleItemRepository repository,
      Database database,
      Events events,
      Ids ids,
      InstantSource clock) {
    this.repository = repository;
    this.database = database;
    this.events = events;
    this.ids = ids;
    this.clock = clock;
    this.openSampleItem = defineOpen();
    this.closeSampleItem = defineClose();
  }

  /**
   * Opens a new sample item.
   *
   * @return the use case
   */
  public UseCase<OpenSampleItem, SampleItemOpened> openSampleItem() {
    return openSampleItem;
  }

  /**
   * Closes an open sample item (no-op if already closed).
   *
   * @return the use case
   */
  public UseCase<CloseSampleItem, SampleItemClosed> closeSampleItem() {
    return closeSampleItem;
  }

  private UseCase<OpenSampleItem, SampleItemOpened> defineOpen() {
    return UseCase.named("open-sample-item", OpenSampleItem.class, SampleItemOpened.class)
        .validate(OpenSampleItem.V)
        .authorize(REQUIRE_MANAGE)
        .execute(
            (context, command) -> {
              SampleItemId id = new SampleItemId(ids.generate("sampleitem"));
              Instant now = clock.instant();
              SampleItem item =
                  SampleItem.open(id, context.client(), command.title().strip(), now);
              return Plan.save(
                  item,
                  repository,
                  new SampleItemOpened(
                      events.metadata(context, SampleItemEvents.OPENED, item.id()),
                      item.id().value(),
                      item.title()));
            });
  }

  private UseCase<CloseSampleItem, SampleItemClosed> defineClose() {
    return UseCase.named("close-sample-item", CloseSampleItem.class, SampleItemClosed.class)
        .validate(
            (context, command) ->
                command.id().isBlank()
                    ? Optional.of(
                        UseCaseError.validation("ID_REQUIRED", "A sample item id is required."))
                    : Optional.empty())
        .authorize(REQUIRE_MANAGE)
        .load(
            (context, command) ->
                repository.find(database, context.client(), new SampleItemId(command.id())),
            UseCaseError.notFound("SAMPLE_ITEM_NOT_FOUND", "There is no such sample item."))
        .execute(
            (context, command, item) -> {
              if (!item.isOpen()) {
                return Decision.noChange("already closed");
              }
              SampleItem closed = item.close(clock.instant());
              return Plan.save(
                  closed,
                  repository,
                  new SampleItemClosed(
                      events.metadata(context, SampleItemEvents.CLOSED, item.id()),
                      item.id().value()));
            });
  }
}
