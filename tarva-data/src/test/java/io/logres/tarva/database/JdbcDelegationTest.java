package io.logres.tarva.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import com.zaxxer.hikari.HikariDataSource;
import io.logres.tarva.core.MonotonicClock;
import io.logres.tarva.metrics.Metrics;
import io.logres.tarva.trace.Attr;
import io.logres.tarva.trace.Event;
import io.logres.tarva.trace.Kind;
import io.logres.tarva.trace.Origin;
import io.logres.tarva.trace.Span;
import io.logres.tarva.trace.SpanData;
import io.logres.tarva.trace.TraceRig;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.PrintWriter;
import java.io.Reader;
import java.io.StringReader;
import java.io.StringWriter;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.Proxy;
import java.math.BigDecimal;
import java.net.URI;
import java.net.URL;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.Date;
import java.sql.JDBCType;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.SQLType;
import java.sql.SQLWarning;
import java.sql.Statement;
import java.sql.Time;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Calendar;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.logging.Logger;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;

/**
 * The JDBC wrappers pass every call on, complete and exact (tracing contract, section 15). No
 * database: the wrapped object is a recording stand-in, so each method of each interface can be
 * called once and what reached the stand-in compared with what was given.
 *
 * <p>The wrappers themselves use no reflection and no proxy; this test does, to walk the
 * interfaces. A method added to JDBC by a later JDK fails {@link
 * #everyMethodOfEachInterfaceIsWrittenOut} until it is written out.
 */
class JdbcDelegationTest {

  /** What a bound value looks like in this test, as text and as a number. */
  static final String BOUND_TEXT = "bound-secret-value";

  static final int BOUND_NUMBER = 424_242;

  static final String SQL = "SELECT name FROM thing WHERE id = ? AND code = ?";

  static StatementTracer tracer() {
    // a pool that is never started: its gauges read nothing
    return new StatementTracer(
        "main",
        "jdbc:postgresql://db.internal:5432/app",
        true,
        Metrics.memory(1000, MonotonicClock.system()),
        MonotonicClock.system(),
        new HikariDataSource());
  }

  // ---- a stand-in that records ----------------------------------------------------------------

  record Call(Method method, List<Object> args) {}

  static final class Recorder implements InvocationHandler {
    final List<Call> calls = new ArrayList<>();
    Object result;
    Throwable toThrow;

    @Override
    @SuppressWarnings("ReferenceEquality") // a stand-in equals itself and nothing else
    public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
      if (method.getDeclaringClass() == Object.class) {
        return switch (method.getName()) {
          case "equals" -> proxy == args[0];
          case "hashCode" -> System.identityHashCode(proxy);
          default -> "stand-in";
        };
      }
      calls.add(new Call(method, args == null ? List.of() : Arrays.asList(args)));
      if (toThrow != null) {
        throw toThrow;
      }
      // unwrap answers with an object of the type asked for
      result =
          method.getName().equals("unwrap")
              ? standIn((Class<?>) args[0], new Recorder())
              : sample(method.getReturnType());
      return result;
    }
  }

  static <T> T standIn(Class<T> type, InvocationHandler handler) {
    return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, handler));
  }

  /** A value of the type, distinct enough that a wrong argument or result is noticed. */
  static Object sample(Class<?> type) {
    if (type == void.class) {
      return null;
    }
    if (type == boolean.class) {
      return true;
    }
    if (type == int.class) {
      return BOUND_NUMBER;
    }
    if (type == long.class) {
      return (long) BOUND_NUMBER;
    }
    if (type == short.class) {
      return (short) 4242;
    }
    if (type == byte.class) {
      return (byte) 42;
    }
    if (type == float.class) {
      return 424242.5f;
    }
    if (type == double.class) {
      return 424242.5d;
    }
    if (type == String.class || type == Object.class) {
      return new String(BOUND_TEXT); // a fresh instance each time, so identity can be compared
    }
    if (type == BigDecimal.class) {
      return new BigDecimal("424242.42");
    }
    if (type == URL.class) {
      try {
        return URI.create("https://bound-secret-value.test/").toURL();
      } catch (java.net.MalformedURLException e) {
        throw new AssertionError(e);
      }
    }
    if (type == Date.class) {
      return new Date(424_242L);
    }
    if (type == Time.class) {
      return new Time(424_242L);
    }
    if (type == Timestamp.class) {
      return new Timestamp(424_242L);
    }
    if (type == Calendar.class) {
      return Calendar.getInstance();
    }
    if (type == InputStream.class) {
      return new ByteArrayInputStream(BOUND_TEXT.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }
    if (type == Reader.class) {
      return new StringReader(BOUND_TEXT);
    }
    if (type == Properties.class) {
      return new Properties();
    }
    if (type == Map.class) {
      return new HashMap<String, Class<?>>();
    }
    if (type == PrintWriter.class) {
      return new PrintWriter(new StringWriter());
    }
    if (type == Logger.class) {
      return Logger.getAnonymousLogger();
    }
    if (type == SQLWarning.class) {
      return new SQLWarning(BOUND_TEXT);
    }
    if (type == SQLType.class) {
      return JDBCType.VARCHAR;
    }
    if (type == Class.class) {
      return String.class;
    }
    if (type.isArray()) {
      Object array = java.lang.reflect.Array.newInstance(type.getComponentType(), 1);
      if (!type.getComponentType().isPrimitive()) {
        java.lang.reflect.Array.set(array, 0, sample(type.getComponentType()));
      } else if (type.getComponentType() == byte.class) {
        java.lang.reflect.Array.setByte(array, 0, (byte) 42);
      }
      return array;
    }
    if (type.isInterface()) {
      return standIn(type, new Recorder());
    }
    throw new AssertionError("no sample for " + type);
  }

  // ---- the wrappers over stand-ins ------------------------------------------------------------

  /** One wrapper over a recording stand-in. */
  record Wrapped(Class<?> iface, Object wrapper, Recorder recorder, TracedConnection connection) {}

  static Wrapped wrapped(Class<?> iface) {
    StatementTracer tracer = tracer();
    Recorder recorder = new Recorder();
    TracedConnection connection = new TracedConnection(standIn(Connection.class, new Recorder()), tracer);
    if (iface == DataSource.class) {
      return new Wrapped(iface, new TracedDataSource(standIn(DataSource.class, recorder), tracer), recorder, connection);
    }
    if (iface == Connection.class) {
      TracedConnection c = new TracedConnection(standIn(Connection.class, recorder), tracer);
      return new Wrapped(iface, c, recorder, c);
    }
    if (iface == Statement.class) {
      return new Wrapped(iface, new TracedStatement(standIn(Statement.class, recorder), connection, tracer), recorder, connection);
    }
    if (iface == PreparedStatement.class) {
      return new Wrapped(
          iface,
          new TracedPreparedStatement(standIn(PreparedStatement.class, recorder), connection, tracer, SQL),
          recorder,
          connection);
    }
    return new Wrapped(
        iface,
        new TracedCallableStatement(standIn(CallableStatement.class, recorder), connection, tracer, SQL),
        recorder,
        connection);
  }

  static final List<Class<?>> INTERFACES =
      List.of(DataSource.class, Connection.class, Statement.class, PreparedStatement.class, CallableStatement.class);

  static final Map<Class<?>, Class<?>> WRAPPERS =
      Map.of(
          DataSource.class, TracedDataSource.class,
          Connection.class, TracedConnection.class,
          Statement.class, TracedStatement.class,
          PreparedStatement.class, TracedPreparedStatement.class,
          CallableStatement.class, TracedCallableStatement.class);

  static List<Method> methodsOf(Class<?> iface) {
    List<Method> out = new ArrayList<>();
    for (Method m : iface.getMethods()) {
      if (!Modifier.isStatic(m.getModifiers())) {
        out.add(m);
      }
    }
    out.sort(java.util.Comparator.comparing(Method::toGenericString));
    return out;
  }

  static boolean isWrapperMethod(Method m) {
    return m.getName().equals("unwrap") || m.getName().equals("isWrapperFor");
  }

  static Object[] samples(Method m) {
    Class<?>[] types = m.getParameterTypes();
    Object[] args = new Object[types.length];
    for (int i = 0; i < types.length; i++) {
      args[i] = sample(types[i]);
    }
    return args;
  }

  // ---- the tests ------------------------------------------------------------------------------

  @Test
  void everyMethodOfEachInterfaceIsWrittenOut() throws Exception {
    for (Class<?> iface : INTERFACES) {
      Class<?> wrapper = WRAPPERS.get(iface);
      for (Method m : methodsOf(iface)) {
        Class<?> declaredBy = wrapper.getMethod(m.getName(), m.getParameterTypes()).getDeclaringClass();
        assertThat(declaredBy.isInterface())
            .as("%s leaves %s to the interface's default, which does not reach the wrapped object", wrapper.getSimpleName(), m)
            .isFalse();
      }
    }
  }

  @Test
  void everyMethodPassesItsArgumentsOnAndItsResultBack() throws Exception {
    int checked = 0;
    for (Class<?> iface : INTERFACES) {
      for (Method m : methodsOf(iface)) {
        if (isWrapperMethod(m)) {
          continue;
        }
        Wrapped w = wrapped(iface);
        Object[] args = samples(m);
        Object got = m.invoke(w.wrapper(), args);

        assertThat(w.recorder().calls).as("%s: one call reaches the wrapped object", m).hasSize(1);
        Call call = w.recorder().calls.get(0);
        assertThat(call.method().getName()).as("%s", m).isEqualTo(m.getName());
        assertThat(call.method().getParameterTypes()).as("%s", m).isEqualTo(m.getParameterTypes());
        assertThat(call.args()).as("%s: the arguments", m).hasSize(args.length);
        for (int i = 0; i < args.length; i++) {
          if (m.getParameterTypes()[i].isPrimitive()) {
            assertThat(call.args().get(i)).as("%s: argument %d", m, i).isEqualTo(args[i]);
          } else {
            assertThat(call.args().get(i)).as("%s: argument %d", m, i).isSameAs(args[i]);
          }
        }

        Object given = w.recorder().result;
        if (m.getReturnType() == void.class) {
          assertThat(got).isNull();
        } else if (m.getReturnType().isPrimitive()) {
          assertThat(got).as("%s: the result", m).isEqualTo(given);
        } else if (m.getName().equals("getConnection") && iface != DataSource.class) {
          assertThat(got).as("%s: the wrapped connection, not the pool's", m).isSameAs(w.connection());
        } else if (m.getName().equals("getConnection")) {
          assertThat(got).as("%s", m).isInstanceOf(TracedConnection.class);
          assertThat(((Connection) got).unwrap(Connection.class)).isSameAs(got);
        } else if (m.getName().equals("createStatement")) {
          assertThat(got).as("%s", m).isExactlyInstanceOf(TracedStatement.class);
          assertThat(((Statement) got).getConnection()).isSameAs(w.wrapper());
        } else if (m.getName().equals("prepareStatement")) {
          assertThat(got).as("%s", m).isExactlyInstanceOf(TracedPreparedStatement.class);
          assertThat(((Statement) got).getConnection()).isSameAs(w.wrapper());
        } else if (m.getName().equals("prepareCall")) {
          assertThat(got).as("%s", m).isExactlyInstanceOf(TracedCallableStatement.class);
          assertThat(((Statement) got).getConnection()).isSameAs(w.wrapper());
        } else {
          assertThat(got).as("%s: the result", m).isSameAs(given);
        }
        checked++;
      }
    }
    assertThat(checked).as("methods checked").isGreaterThan(300);
  }

  @Test
  void whatTheWrappedObjectThrowsIsThrownUnchanged() throws Exception {
    for (Class<?> iface : INTERFACES) {
      for (Method m : methodsOf(iface)) {
        if (isWrapperMethod(m)) {
          continue;
        }
        List<Throwable> failures = new ArrayList<>();
        failures.add(new IllegalStateException(BOUND_TEXT));
        if (Arrays.asList(m.getExceptionTypes()).contains(SQLException.class)) {
          failures.add(new SQLException("ERROR: invalid input: \"" + BOUND_TEXT + "\"", "22P02"));
        }
        for (Throwable failure : failures) {
          Wrapped w = wrapped(iface);
          w.recorder().toThrow = failure;
          Throwable thrown = catchThrowable(() -> m.invoke(w.wrapper(), samples(m)));
          assertThat(thrown).as("%s", m).isInstanceOf(InvocationTargetException.class);
          assertThat(thrown.getCause()).as("%s: the same exception", m).isSameAs(failure);
        }
      }
    }
  }

  @Test
  void aMissingStatementTextIsLeftToTheDriverToRefuse() throws Exception {
    TraceRig rig = TraceRig.keepingAll();
    Span root = rig.tracer().root(Kind.SERVER, "POST /things", Origin.none());
    Wrapped w = wrapped(Statement.class);
    Statement statement = (Statement) w.wrapper();
    root.run(
        () -> {
          statement.execute((String) null);
          statement.addBatch(null);
          statement.addBatch(null);
          statement.executeBatch();
        });
    root.end();
    // the wrapper neither fails nor decides: each call reached the wrapped statement as it was made
    assertThat(w.recorder().calls.stream().map(c -> c.method().getName()))
        .containsExactly("execute", "addBatch", "addBatch", "executeBatch");
    assertThat(w.recorder().calls.get(0).args()).containsExactly((Object) null);
    assertThat(rig.spans().stream().map(SpanData::name)).containsExactly("db OTHER", "db OTHER", "POST /things");
  }

  @Test
  void aStatementWithoutADatabaseOrAHostInItsUrlStillSaysWhatItCan() throws Exception {
    Map<String, List<String>> expected =
        Map.of(
            "jdbc:postgresql://db.internal:5432/app", List.of("db.system.name", "fw.db.instance", "db.query.text", "db.namespace", "server.address"),
            "jdbc:postgresql:app", List.of("db.system.name", "fw.db.instance", "db.query.text", "db.namespace"),
            "jdbc:postgresql://db.internal", List.of("db.system.name", "fw.db.instance", "db.query.text", "server.address"),
            "jdbc:postgresql:", List.of("db.system.name", "fw.db.instance", "db.query.text"));
    for (Map.Entry<String, List<String>> e : expected.entrySet()) {
      StatementTracer tracer =
          new StatementTracer(
              "main", e.getKey(), true, Metrics.memory(1000, MonotonicClock.system()), MonotonicClock.system(), new HikariDataSource());
      TraceRig rig = TraceRig.keepingAll();
      Span root = rig.tracer().root(Kind.SERVER, "POST /things", Origin.none());
      root.run(() -> tracer.end(QueryName.of(SQL), tracer.now(), tracer.begin(QueryName.of(SQL), SQL), null, false));
      root.end();
      assertThat(rig.named("db SELECT").attrs().stream().map(Attr::key)).as(e.getKey()).containsExactlyElementsOf(e.getValue());
    }
  }

  @Test
  void unwrapAnswersForTheWrapperThenAsksTheWrappedObject() throws Exception {
    for (Class<?> iface : INTERFACES) {
      Wrapped w = wrapped(iface);
      java.sql.Wrapper wrapper = (java.sql.Wrapper) w.wrapper();

      // an interface the wrapper implements: the wrapper itself, and the wrapped object is not asked
      assertThat(wrapper.isWrapperFor(iface)).isTrue();
      assertThat(wrapper.unwrap(iface)).isSameAs(wrapper);
      assertThat(w.recorder().calls).isEmpty();

      // anything else: whatever the wrapped object answers
      assertThat(wrapper.isWrapperFor(Runnable.class)).isTrue(); // the stand-in says yes to everything
      assertThat(w.recorder().calls).hasSize(1);
      assertThat(w.recorder().calls.get(0).method().getName()).isEqualTo("isWrapperFor");
      assertThat(w.recorder().calls.get(0).args()).containsExactly(Runnable.class);
      Object unwrapped = wrapper.unwrap(Runnable.class);
      assertThat(unwrapped).isSameAs(w.recorder().result);
      assertThat(w.recorder().calls.get(1).method().getName()).isEqualTo("unwrap");

      // and what it throws for an interface nobody implements
      SQLException refused = new SQLException("not a wrapper");
      w.recorder().toThrow = refused;
      assertThat(catchThrowable(() -> wrapper.unwrap(Comparable.class))).isSameAs(refused);
    }
  }

  @Test
  void noValueGivenToASetterReachesASpan() throws Exception {
    for (Class<?> iface : List.of(PreparedStatement.class, CallableStatement.class)) {
      TraceRig rig = TraceRig.keepingAll();
      Span root = rig.tracer().root(Kind.SERVER, "POST /things", Origin.none());
      int[] executed = {0};
      root.run(
          () -> {
            for (Method m : methodsOf(iface)) {
              // the methods that bind, register and read values; the ones that take a statement's
              // text belong to Statement and are checked against the database
              if (m.getDeclaringClass() == Statement.class || isWrapperMethod(m) || m.getParameterCount() == 0) {
                continue;
              }
              Wrapped w = wrapped(iface);
              m.invoke(w.wrapper(), samples(m));
              PreparedStatement statement = (PreparedStatement) w.wrapper();
              statement.addBatch();
              statement.executeBatch();
              statement.executeUpdate();
              executed[0]++;
            }
          });
      root.end();

      List<SpanData> spans = rig.spans();
      assertThat(spans).as("a batch and an update for each of %d setters, and the root", executed[0]).hasSize(executed[0] * 2 + 1);
      for (SpanData span : spans) {
        List<String> said = new ArrayList<>(List.of(span.name(), span.message()));
        for (Attr a : span.attrs()) {
          said.add(a.key());
          said.add(text(a));
        }
        for (Event e : span.events()) {
          said.add(e.name());
          for (Attr a : e.attrs()) {
            said.add(a.key());
            said.add(text(a));
          }
        }
        assertThat(said)
            .as("span %s", span.name())
            .noneMatch(s -> s.contains("bound-secret") || s.contains("424242") || s.contains("4242"));
      }
      SpanData update = spans.get(1);
      assertThat(TraceRig.str(update, Attr.QUERY_TEXT)).isEqualTo(SQL);
    }
  }

  static String text(Attr a) {
    return switch (a) {
      case Attr.Str s -> s.value();
      case Attr.Int n -> String.valueOf(n.value());
      case Attr.Bool b -> String.valueOf(b.value());
      case Attr.Dbl d -> String.valueOf(d.value());
    };
  }
}
