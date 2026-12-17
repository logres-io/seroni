package io.logres.seroni.usecase;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.logres.seroni.context.ClientId;
import java.util.Optional;
import org.junit.jupiter.api.Test;

final class VersionCheckTest {

  private record TestId(String value) implements AggregateId {}

  private record TestOrder(TestId id, ClientId client, long version) implements Aggregate {}

  @Test
  void requireVersionMatchesAndRejectsStaleAggregate() {
    var order = new TestOrder(new TestId("ord-1"), new ClientId("acme"), 3L);

    assertTrue(order.requireVersion(3L).isEmpty());
    assertTrue(order.requireOptionalVersion(null).isEmpty());
    assertTrue(order.requireOptionalVersion(3L).isEmpty());

    Optional<UseCaseError> mismatch = order.requireVersion(2L);
    assertTrue(mismatch.isPresent());
    UseCaseError err = mismatch.orElseThrow();
    assertEquals(ErrorKind.CONFLICT, err.kind());
    assertEquals(UseCaseError.STALE_AGGREGATE, err.code());
    assertEquals(409, err.httpStatus());
    assertEquals("2", err.details().get("expected"));
    assertEquals("3", err.details().get("current"));
  }

  @Test
  void staticRequireVersionHandlesCreateOrUpdate() {
    var order = new TestOrder(new TestId("ord-1"), new ClientId("acme"), 3L);

    assertTrue(Aggregate.requireVersion(null, null).isEmpty());
    assertTrue(Aggregate.requireVersion(0L, null).isEmpty());
    assertTrue(Aggregate.requireVersion(3L, order).isEmpty());

    UseCaseError absentMismatch = Aggregate.requireVersion(1L, null).orElseThrow();
    assertEquals(ErrorKind.CONFLICT, absentMismatch.kind());
    assertEquals(UseCaseError.STALE_AGGREGATE, absentMismatch.code());
    assertEquals("1", absentMismatch.details().get("expected"));
    assertEquals("0", absentMismatch.details().get("current"));

    UseCaseError presentMismatch = Aggregate.requireVersion(1L, order).orElseThrow();
    assertEquals(ErrorKind.CONFLICT, presentMismatch.kind());
    assertEquals(UseCaseError.STALE_AGGREGATE, presentMismatch.code());
    assertEquals("1", presentMismatch.details().get("expected"));
    assertEquals("3", presentMismatch.details().get("current"));
  }
}
