package com.example.samplegroup;

import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;

/** Domain events emitted by {@link SampleItemUseCases}. */
public final class SampleItemEvents {

  /** {@code sample-app:sample-domain:sample-item:opened}. */
  public static final EventType OPENED =
      new EventType("sample-app", "sample-domain", "sample-item", "opened");

  /** {@code sample-app:sample-domain:sample-item:closed}. */
  public static final EventType CLOSED =
      new EventType("sample-app", "sample-domain", "sample-item", "closed");

  private SampleItemEvents() {}

  /**
   * A sample item was opened.
   *
   * @param metadata event metadata
   * @param sampleItemId the sample item id
   * @param title the title
   */
  public record SampleItemOpened(EventMetadata metadata, String sampleItemId, String title)
      implements DomainEvent {}

  /**
   * A sample item was closed.
   *
   * @param metadata event metadata
   * @param sampleItemId the sample item id
   */
  public record SampleItemClosed(EventMetadata metadata, String sampleItemId)
      implements DomainEvent {}
}
