package io.logres.seroni.push;

import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * Says who may subscribe to the topics of a pattern without a ticket (push contract, 6.3). It is
 * data, not a callback: the service declares it and the sync sends it to the Logres push gateway,
 * which applies it. {@code {principal}} must equal the subscriber's principal id, {@code {client}}
 * the subscriber's client, any other {@code {name}} matches one segment, and every required
 * permission must be held. A rule with neither {@code {principal}} nor
 * a required permission is refused ({@link #of}): a topic open to anyone is declared on purpose,
 * with {@link #open}.
 */
public final class Rule {

  private final TopicPattern pattern;
  private final List<String> requires;
  private final boolean open;

  private Rule(TopicPattern pattern, List<String> requires, boolean open) {
    this.pattern = pattern;
    this.requires = requires;
    this.open = open;
  }

  /**
   * A rule on a pattern.
   *
   * @param pattern the topic pattern, for example {@code fulfil:order:{id}}
   * @param requires the permissions the subscriber must hold, all of them
   * @return the rule
   * @throws IllegalArgumentException when the pattern is not one, or the rule has neither a
   *     {@code {principal}} placeholder nor a required permission (an open rule, which is declared
   *     with {@link #open})
   */
  public static Rule of(String pattern, String... requires) {
    TopicPattern parsed = TopicPattern.parse(pattern);
    List<String> needs = List.of(requires);
    for (String permission : needs) {
      if (permission.isBlank() || permission.chars().anyMatch(Character::isWhitespace)) {
        throw new IllegalArgumentException("push rule " + pattern + ": not a permission: '" + permission + "'");
      }
    }
    if (needs.isEmpty() && !parsed.has("{principal}")) {
      throw new IllegalArgumentException(
          "push rule "
              + pattern
              + ": a push rule needs a {principal} placeholder or a required permission; declare a deliberately open topic with Pushes.Builder#publicTopic");
    }
    return new Rule(parsed, needs, false);
  }

  /**
   * A deliberately open rule: anyone may subscribe to its topics, with or without credentials. Its
   * placeholders still apply ({@code {principal}} needs that principal).
   *
   * @param pattern the topic pattern
   * @return the rule
   * @throws IllegalArgumentException when the pattern is not one
   */
  public static Rule open(String pattern) {
    return new Rule(TopicPattern.parse(pattern), List.of(), true);
  }

  /**
   * The rule's topic pattern.
   *
   * @return the pattern as written
   */
  public String pattern() {
    return pattern.text();
  }

  /**
   * The permissions the rule needs.
   *
   * @return the permissions, none for a rule on {@code {principal}} alone
   */
  public List<String> required() {
    return requires;
  }

  /**
   * Whether the rule is deliberately open.
   *
   * @return true for {@link #open}
   */
  public boolean isOpen() {
    return open;
  }

  /**
   * Whether the rule lets the caller subscribe to a concrete topic (push contract 6.3), evaluated
   * as the gateway evaluates it for a subscriber with credentials: the topic has the pattern's
   * segments, {@code {principal}} is the caller's principal, {@code {client}} the caller's client,
   * any other placeholder matches one segment, and every required permission is held. A caller
   * with no context is a request without credentials: only a deliberately open rule that names
   * neither {@code {principal}} nor {@code {client}} allows it.
   *
   * <p>A service uses this in the endpoint that mints a ticket, which applies no rule itself
   * ({@link Pushes#ticket}).
   *
   * @param context the caller, or null for a request without credentials
   * @param topic the topic, a concrete one
   * @return true when the rule allows it
   */
  public boolean allows(@Nullable Context context, String topic) {
    if (context == null && !open) {
      return false;
    }
    String[] actual = topic.split(":", -1);
    List<String> expected = pattern.segments();
    if (actual.length != expected.size()) {
      return false;
    }
    for (int i = 0; i < actual.length; i++) {
      String segment = expected.get(i);
      if (segment.equals("{principal}")) {
        PrincipalId principal = context == null ? null : context.principal();
        if (principal == null || !principal.value().equals(actual[i])) {
          return false;
        }
      } else if (segment.equals("{client}")) {
        if (context == null || !context.client().value().equals(actual[i])) {
          return false;
        }
      } else if (!TopicPattern.isPlaceholder(segment) && !segment.equals(actual[i])) {
        return false;
      }
    }
    if (context == null) {
      return true;
    }
    for (String permission : requires) {
      if (!context.hasPermission(permission)) {
        return false;
      }
    }
    return true;
  }

  String application() {
    return pattern.application();
  }
}
