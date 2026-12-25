package io.logres.seroni.clientlifecycle;

import static org.assertj.core.api.Assertions.assertThat;

import tools.jackson.databind.node.IntNode;
import io.logres.seroni.clientlifecycle.TransitionRuns.ExportCheckpoint;
import io.logres.seroni.clientlifecycle.TransitionRuns.TransitionCheckpoint;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * A run that a new version takes over in the middle goes on by name: other hooks before the one
 * under way, or fewer, leave none out and repeat none.
 */
class PlaceTest {

  private static final List<String> KEYS = List.of("on-purge a", "on-purge b", "on-purge c");

  private static HookCount count(String name) {
    return HookCount.of(name, "on-purge", 1);
  }

  @Test
  void aTransitionTakesUpByName() {
    TransitionCheckpoint first = TransitionCheckpoint.START.takeUp(KEYS);
    assertThat(first.at()).isEqualTo("on-purge a");
    TransitionCheckpoint cp = first.next(count("a")).takeUp(KEYS).withInner(IntNode.valueOf(7)).counting(5, "x");
    assertThat(cp.at()).isEqualTo("on-purge b");

    assertThat(cp.takeUp(KEYS)).isEqualTo(cp);
    TransitionCheckpoint fewer = cp.takeUp(List.of("on-purge b", "on-purge c"));
    assertThat(fewer.at()).isEqualTo("on-purge b");
    assertThat(fewer.inner()).isEqualTo(IntNode.valueOf(7));
    TransitionCheckpoint more = cp.takeUp(List.of("on-purge new", "on-purge a", "on-purge b", "on-purge c"));
    assertThat(more.at()).isEqualTo("on-purge new");
    assertThat(more.inner()).isNull();
    assertThat(more.counted()).isZero();
    assertThat(more.after()).isNull();
    TransitionCheckpoint end = cp.next(count("b"));
    assertThat(end.unit()).isEqualTo(2);
    assertThat(end.inner()).isNull();
    assertThat(end.takeUp(List.of("on-purge b", "on-purge a")).at()).isNull();

    TransitionCheckpoint old = new TransitionCheckpoint(1, List.of(), null, IntNode.valueOf(3), 0, null, List.of(count("a")), null);
    assertThat(old.takeUp(KEYS).at()).isEqualTo("on-purge b");
    assertThat(old.takeUp(KEYS).inner()).isEqualTo(IntNode.valueOf(3));
    assertThat(old.takeUp(List.of("on-purge new", "on-purge a")).at()).isEqualTo("on-purge new");
  }

  @Test
  void anExportTakesUpByName() {
    ExportCheckpoint cp = new ExportCheckpoint(1, List.of("a"), "b", IntNode.valueOf(7), List.of());
    assertThat(cp.takeUp(List.of("a", "b"))).isEqualTo(cp);
    ExportCheckpoint more = cp.takeUp(List.of("new", "a", "b"));
    assertThat(more.at()).isEqualTo("new");
    assertThat(more.inner()).isNull();
    ExportCheckpoint old = new ExportCheckpoint(1, List.of(), null, IntNode.valueOf(3), List.of());
    assertThat(old.takeUp(List.of("a", "b")).at()).isEqualTo("b");
    assertThat(old.takeUp(List.of("a", "b")).inner()).isEqualTo(IntNode.valueOf(3));
    assertThat(new ExportCheckpoint(3, List.of(), null, null, List.of()).takeUp(List.of("a")).at()).isNull();
  }
}
