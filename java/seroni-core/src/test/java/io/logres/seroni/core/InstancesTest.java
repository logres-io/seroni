package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Named instances built from names given in code with one {@link Instances.BootInstanceFactory}
 * (env-files contract, section 7): the first name is the default, and each instance's keys are
 * ordinary declared settings.
 */
class InstancesTest {

  private final List<String> log = Collections.synchronizedList(new ArrayList<>());

  /** A capability for the tests. */
  interface Greeter {
    String greet();
  }

  /**
   * The one factory: instances named {@code fail*} fail, {@code close*} record their closing, one
   * named {@code wrap} wraps the instance built before it, every other greets with its name.
   */
  private final Instances.BootInstanceFactory<Greeter> factory =
      (name, built) -> {
        if (name.startsWith("fail")) {
          throw new IOException("cannot reach the thing");
        }
        if (name.startsWith("close")) {
          return new ClosingGreeter(name);
        }
        if (name.equals("wrap")) {
          Greeter wrapped = built.get("base");
          return () -> "wrapped(" + wrapped.greet() + ")";
        }
        return () -> name;
      };

  private final class ClosingGreeter implements Greeter, AutoCloseable {
    private final String name;

    ClosingGreeter(String name) {
      this.name = name;
    }

    @Override
    public String greet() {
      return name;
    }

    @Override
    public void close() {
      log.add("close " + name);
    }
  }

  private Instances<Greeter> build(String... names) {
    return Instances.build(Greeter.class, "greetings", Instances.names("greeter", names), factory);
  }

  @Test
  void buildsEveryNamedInstanceAndTheFirstIsTheDefault() {
    Instances<Greeter> g = build("b", "a");
    assertThat(g.names()).containsExactly("b", "a");
    assertThat(g.get("a").greet()).isEqualTo("a");
    assertThat(g.defaultInstance().greet()).isEqualTo("b");
    assertThat(g.defaultName()).contains("b");
  }

  @Test
  void noNamesGivesOneInstanceNamedMain() {
    Instances<Greeter> g = build();
    assertThat(g.names()).containsExactly("main");
    assertThat(g.defaultName()).contains("main");
  }

  @Test
  void aBadOrRepeatedNameIsAProgrammingError() {
    assertThatIllegalArgumentException()
        .isThrownBy(() -> Instances.names("greeter", "Main"))
        .withMessageContaining("must match [a-z][a-z0-9_-]*");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> Instances.names("greeter", "a", "a"))
        .withMessageContaining("named twice");
  }

  @Test
  void aCapabilityWithNoInstancesIsValidAndGetThrows() {
    Instances<Greeter> g = Instances.build(Greeter.class, "greetings", List.of(), factory);
    assertThat(g.names()).isEmpty();
    assertThatIllegalArgumentException()
        .isThrownBy(() -> g.get("x"))
        .withMessageContaining("known instances: (none)");
    assertThatIllegalStateException().isThrownBy(g::defaultInstance);
    assertThat(g.defaultName()).isEmpty();
  }

  @Test
  void getOfAnUnknownNameNamesTheKnownInstances() {
    Instances<Greeter> g = build("a", "b");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> g.get("c"))
        .withMessageContaining("'c'")
        .withMessageContaining("a, b");
  }

  @Test
  void factoryFailureIsReportedWithItsCause() {
    StartupException e = failure("failing");
    assertThat(e.getMessage()).contains("greetings.instances.failing").contains("cannot reach the thing");
    assertThat(e.getSuppressed()).hasSize(1);
  }

  @Test
  void problemsAcrossInstancesAreReportedTogether() {
    assertThat(failure("fail-b", "ok", "fail-c").problems()).hasSize(2);
  }

  @Test
  void instancesBuiltBeforeAFailureAreClosed() {
    failure("close-x", "close-y", "fail-z");
    assertThat(log).containsExactly("close close-y", "close close-x");
  }

  @Test
  void aFactoryCanSeeInstancesBuiltBeforeIt() {
    assertThat(build("base", "wrap").get("wrap").greet()).isEqualTo("wrapped(base)");
  }

  @Test
  void instancesAreClosedWithTheApplication() {
    Instances<Greeter> g = build("close-x", "close-y");
    g.close();
    assertThat(log).containsExactly("close close-y", "close close-x");
  }

  private StartupException failure(String... names) {
    Throwable t =
        org.assertj.core.api.Assertions.catchThrowable(
            () -> Instances.build(Greeter.class, "greetings", List.of(names), factory));
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }
}
