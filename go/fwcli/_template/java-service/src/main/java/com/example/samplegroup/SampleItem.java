package com.example.samplegroup;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.usecase.Aggregate;
import java.time.Instant;

/**
 * The sample item aggregate. Methods that change it return a new value.
 *
 * @param id the sample item id
 * @param client the client that owns it
 * @param version {@code 0} until stored
 * @param title the display title
 * @param status where it is in its lifecycle
 * @param createdAt when it was opened
 * @param updatedAt when it last changed
 */
public record SampleItem(
    SampleItemId id,
    ClientId client,
    long version,
    String title,
    SampleItemStatus status,
    Instant createdAt,
    Instant updatedAt)
    implements Aggregate {

  /**
   * Opens a new sample item at version {@code 0}.
   *
   * @param id the generated id
   * @param client the owning client
   * @param title the title
   * @param now the opening instant
   * @return the new aggregate
   */
  public static SampleItem open(SampleItemId id, ClientId client, String title, Instant now) {
    return new SampleItem(id, client, 0, title, SampleItemStatus.OPEN, now, now);
  }

  /**
   * Whether the sample item is still open.
   *
   * @return true while open
   */
  public boolean isOpen() {
    return status == SampleItemStatus.OPEN;
  }

  /**
   * Returns this sample item closed at {@code now}.
   *
   * @param now the closing instant
   * @return the updated aggregate
   */
  public SampleItem close(Instant now) {
    return new SampleItem(id, client, version, title, SampleItemStatus.CLOSED, createdAt, now);
  }
}
