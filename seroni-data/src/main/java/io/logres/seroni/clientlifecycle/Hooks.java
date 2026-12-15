package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.Tx;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/** The hooks as the module runs them: their checkpoints are JSON between steps. */
final class Hooks {

  static final Pattern NAME = Pattern.compile("[a-z][a-z0-9-]{0,62}");
  private static final Pattern CODE = Pattern.compile("[A-Z][A-Z0-9_]*");

  private Hooks() {}

  /** Where in the lifecycle a hook runs (contract section 6). */
  enum Point {
    ONBOARD("on-onboard"),
    SUSPEND("on-suspend"),
    RESUME("on-resume"),
    EXPORT("on-export"),
    BEFORE_ERASE("before-erase"),
    PURGE("on-purge");

    final String label;

    Point(String label) {
      this.label = label;
    }
  }

  enum Kind {
    CONTINUE,
    DONE,
    FAIL
  }

  /** A step with its checkpoint encoded. */
  record Input(Client client, Tx tx, @Nullable JsonNode checkpoint, String run, int number, @Nullable ExportFiles files) {}

  /** A step's outcome with its checkpoint encoded. */
  record Output(Kind kind, @Nullable JsonNode checkpoint, HookCount count, String code, String message) {}

  /** A value the module cannot use: the run fails at once with the code. */
  static final class Fatal extends Exception {
    private static final long serialVersionUID = 1L;
    final String code;

    Fatal(String code, String message, @Nullable Throwable cause) {
      super(message, cause);
      this.code = code;
    }
  }

  /** Runs one step of a hook. */
  @FunctionalInterface
  interface Runner {
    Output run(Context cx, Input in) throws Exception;
  }

  /** A registered hook. */
  record Entry(String name, Point point, Runner runner) {

    /** Calls the hook and fills in what only the registration knows. */
    Output call(Context cx, Input in) throws Exception {
      Output out = runner.run(cx, in);
      if (out.kind() == Kind.DONE) {
        HookCount c = out.count();
        if ((c.kept() != 0 || c.remaining() != 0 || c.basis() != null) && point != Point.PURGE) {
          throw new Fatal("OUTCOME_INVALID", "only a purge hook may say what it kept or what is left", null);
        }
        return new Output(out.kind(), null, c.named(name, point.label), "", "");
      }
      return out;
    }
  }

  static <C> HookStep<C> decode(Class<C> type, Input in) throws Fatal {
    JsonNode raw = in.checkpoint();
    C checkpoint = null;
    if (raw != null) {
      try {
        checkpoint = LifecycleJson.MAPPER.treeToValue(raw, type);
      } catch (JacksonException | IllegalArgumentException e) {
        throw new Fatal("CHECKPOINT_INVALID", "a hook's checkpoint could not be read", e);
      }
    }
    return new HookStep<>(in.client(), in.tx(), checkpoint, raw == null, in.run(), in.number());
  }

  static <C> Output encode(@Nullable HookOutcome<C> out) throws Exception {
    return switch (out) {
      case HookOutcome.Continue<C> c -> {
        JsonNode node;
        try {
          node = LifecycleJson.MAPPER.valueToTree(c.checkpoint());
        } catch (JacksonException | IllegalArgumentException e) {
          throw new Fatal("CHECKPOINT_INVALID", "a hook's checkpoint could not be written", e);
        }
        yield new Output(Kind.CONTINUE, node, HookCount.of("", "", 0), "", "");
      }
      case HookOutcome.Done<C> d -> {
        if (d.count() < 0 || d.kept() < 0 || d.remaining() < 0) {
          throw new Fatal("OUTCOME_INVALID", "a count cannot be negative", null);
        }
        if (d.kept() > 0 && (d.basis() == null || d.basis().isEmpty() || d.until() == null)) {
          throw new Fatal("OUTCOME_INVALID", "kept rows need a basis and a date", null);
        }
        yield new Output(Kind.DONE, null, new HookCount("", "", d.count(), d.kept(), d.basis(), d.until(), d.remaining()), "", "");
      }
      case HookOutcome.Fail<C> f -> {
        if (f.code().isEmpty()) {
          throw new IllegalStateException("the hook failed the transition without a code");
        }
        yield new Output(Kind.FAIL, null, HookCount.of("", "", 0), f.code(), f.message());
      }
      case null -> throw new IllegalStateException("the hook returned no outcome and threw nothing");
    };
  }

  static <C> Runner step(Class<C> type, Hook<C> hook) {
    return (cx, in) -> encode(hook.run(cx, decode(type, in)));
  }

  static <C> Runner export(Class<C> type, ExportHook<C> hook) {
    return (cx, in) -> {
      ExportFiles files = in.files();
      if (files == null) {
        throw new IllegalStateException("clientlifecycle: an export hook ran outside an export");
      }
      return encode(hook.run(cx, decode(type, in), files));
    };
  }

  /** The code of a run that fails for good: HOOK_FAILED when the code is not one. */
  static String errorCode(String code) {
    return CODE.matcher(code).matches() && code.length() <= 100 ? code : "HOOK_FAILED";
  }
}
