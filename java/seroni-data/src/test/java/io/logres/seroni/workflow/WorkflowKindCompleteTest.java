package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/** {@link WorkflowKind#complete}: the typed form of {@link Transition#complete} (workflows contract section 4, item 8). */
class WorkflowKindCompleteTest {

  record In(String id) {}

  record Data(int n) {}

  record Out(boolean ok) {}

  private static final WorkflowKind<In, Data, Out> KIND =
      WorkflowKind.builder("typed-complete", In.class, Data.class, Out.class).initialState("done").build();

  @Test
  void theKindsCompleteReturnsTheSameTransitionAsTheStaticFactory() {
    Transition.Complete<Data> typed = KIND.complete(new Out(true), new Data(2));
    Transition.Complete<Data> untyped = Transition.complete(new Out(true), new Data(2));
    assertThat(typed).isEqualTo(untyped);
    assertThat(typed.output()).isEqualTo(new Out(true));
    assertThat(typed.data()).isEqualTo(new Data(2));
  }
}
