package io.logres.seroni.flags;

import io.logres.seroni.context.Context;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Explicit input to flag evaluation (flags contract section 3), derived from {@link Context} plus
 * optional roles and domain/device attributes.
 */
public record EvalContext(
    String client,
    @Nullable String principal,
    @Nullable String principalKind,
    @Nullable String tier,
    List<String> roles,
    Map<String, String> attrs) {

  public EvalContext {
    roles = List.copyOf(roles);
    attrs = Map.copyOf(attrs);
  }

  /** Builds an EvalContext from an explicit framework Context. */
  public static EvalContext from(Context context) {
    return new EvalContext(
        context.client().value(),
        context.principal() == null ? null : context.principal().value(),
        context.principalKind() == null ? null : context.principalKind().name(),
        context.tier(),
        List.of(),
        Map.of());
  }

  /** Minimal EvalContext naming only a client. */
  public static EvalContext forClient(String client) {
    return new EvalContext(client, null, null, null, List.of(), Map.of());
  }

  /** Returns a copy carrying roles for {@code role} targeting clauses. */
  public EvalContext withRoles(List<String> newRoles) {
    return new EvalContext(client, principal, principalKind, tier, newRoles, attrs);
  }

  /** Returns a copy with {@code attr.<key> = value} attached. */
  public EvalContext withAttr(String key, String value) {
    Map<String, String> next = new LinkedHashMap<>(attrs);
    next.put(key, value);
    return new EvalContext(client, principal, principalKind, tier, roles, next);
  }

  /** Returns a copy merging all entries of {@code extra}. */
  public EvalContext withAttrs(Map<String, String> extra) {
    if (extra.isEmpty()) {
      return this;
    }
    Map<String, String> next = new LinkedHashMap<>(attrs);
    next.putAll(extra);
    return new EvalContext(client, principal, principalKind, tier, roles, next);
  }
}
