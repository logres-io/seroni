package io.logres.seroni.flags.admin;

import static io.logres.seroni.validate.Rules.maxLength;
import static io.logres.seroni.validate.Rules.notBlank;

import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.validate.Validator;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;
import tools.jackson.core.JsonGenerator;
import tools.jackson.core.JsonParser;
import tools.jackson.core.JsonToken;
import tools.jackson.databind.DeserializationContext;
import tools.jackson.databind.SerializationContext;
import tools.jackson.databind.ValueDeserializer;
import tools.jackson.databind.ValueSerializer;
import tools.jackson.databind.annotation.JsonDeserialize;
import tools.jackson.databind.annotation.JsonSerialize;

/** Wire DTOs and typed OpenAPI operations for the feature-flags admin section. */
public final class FlagsAdminApi {

  private FlagsAdminApi() {}

  /**
   * Constrained flag value on the wire: strictly a JSON boolean or string (enum variant), matching
   * Go {@code flagsadmin.FlagValue} and emitted as OpenAPI {@code oneOf: [boolean, string]}.
   */
  @JsonSerialize(using = FlagValueSerializer.class)
  @JsonDeserialize(using = FlagValueDeserializer.class)
  public record FlagValue(@Nullable Object raw) {
    public static FlagValue ofBool(boolean v) {
      return new FlagValue(v);
    }

    public static FlagValue ofEnum(String v) {
      return new FlagValue(v);
    }
  }

  static final class FlagValueSerializer extends ValueSerializer<FlagValue> {
    @Override
    public void serialize(FlagValue value, JsonGenerator gen, SerializationContext ctxt) throws JacksonException {
      Object raw = value.raw();
      if (raw == null) {
        gen.writeNull();
      } else if (raw instanceof Boolean b) {
        gen.writeBoolean(b);
      } else if (raw instanceof String s) {
        gen.writeString(s);
      } else {
        gen.writeString(raw.toString());
      }
    }
  }

  static final class FlagValueDeserializer extends ValueDeserializer<FlagValue> {
    @Override
    public FlagValue deserialize(JsonParser p, DeserializationContext ctxt) throws JacksonException {
      JsonToken tok = p.currentToken();
      if (tok == JsonToken.VALUE_TRUE) {
        return new FlagValue(Boolean.TRUE);
      }
      if (tok == JsonToken.VALUE_FALSE) {
        return new FlagValue(Boolean.FALSE);
      }
      if (tok == JsonToken.VALUE_STRING) {
        return new FlagValue(p.getString());
      }
      if (tok == JsonToken.VALUE_NULL) {
        return new FlagValue(null);
      }
      throw new IllegalArgumentException("flag value must be a boolean or string");
    }
  }

  public record AdminFlagClause(String attribute, String op, List<String> values) {}

  public record AdminFlagRollout(int percent, @Nullable String bucketBy) {}

  public record AdminFlagRule(
      String id, List<AdminFlagClause> clauses, @Nullable AdminFlagRollout rollout, FlagValue value) {}

  public record AdminFlagClientOverride(
      String clientId,
      @Nullable String clientIdentifier,
      boolean locked,
      @Nullable FlagValue value,
      List<AdminFlagRule> subRules) {}

  public record AdminFlag(
      String key,
      String valueType,
      List<String> allowedValues,
      FlagValue codeDefault,
      @Nullable String description,
      String lifecycle,
      String governance,
      boolean exposeToClient,
      @Nullable String reviewAfter,
      boolean inCode,
      boolean killed,
      @Nullable FlagValue defaultOverride,
      List<AdminFlagRule> rules,
      List<AdminFlagClientOverride> clientOverrides,
      long version,
      Instant updatedAt) {}

  public record AdminFlagList(List<AdminFlag> items) {}

  public record AdminFlagUpdateBody(
      @Nullable Boolean killed,
      @Nullable FlagValue defaultOverride,
      @Nullable Boolean setDefault,
      @Nullable Boolean clearDefault,
      @Nullable List<AdminFlagRule> rules,
      @Nullable Boolean setRules) {}

  public record AdminFlagClientOverrideBody(
      @Nullable FlagValue value,
      @Nullable Boolean setValue,
      @Nullable Boolean clearValue,
      @Nullable List<AdminFlagRule> subRules,
      @Nullable Boolean setSubRules,
      @Nullable Boolean locked) {}

  public record AdminFlagSimulateBody(
      @Nullable String client,
      @Nullable String principal,
      @Nullable String principalKind,
      @Nullable String tier,
      @Nullable List<String> roles,
      @Nullable Map<String, String> attrs) {}

  public record AdminFlagSimulateResult(String key, FlagValue value, String reason, @Nullable String ruleId) {}

  static final PathParam<String> KEY = PathParam.string("key");
  static final PathParam<String> CLIENT_ID = PathParam.string("clientId");

  static final Validator<AdminFlagUpdateBody> UPDATE_RULES = Validator.of(AdminFlagUpdateBody.class);
  static final Validator<AdminFlagClientOverrideBody> OVERRIDE_RULES = Validator.of(AdminFlagClientOverrideBody.class);
  static final Validator<AdminFlagSimulateBody> SIMULATE_RULES =
      Validator.of(AdminFlagSimulateBody.class)
          .field("client", AdminFlagSimulateBody::client, notBlank(), maxLength(100));

  static final class Operations {
    final Operation<NoBody, AdminFlagList> list;
    final Operation<NoBody, AdminFlag> get;
    final Operation<AdminFlagUpdateBody, AdminFlag> update;
    final Operation<AdminFlagClientOverrideBody, AdminFlag> setOverride;
    final Operation<NoBody, AdminFlag> deleteOverride;
    final Operation<AdminFlagSimulateBody, AdminFlagSimulateResult> simulate;
    final Operation<NoBody, NoBody> deleteOrphan;

    Operations(String view, String manageClient, String manage, boolean operatorsOnly) {
      var listB =
          Operation.get("/api/admin/flags", AdminFlagList.class)
              .id("listAdminFlags")
              .summary("List feature flags visible to the caller")
              .tag("admin")
              .permission(view);
      var getB =
          Operation.get("/api/admin/flags/{key}", AdminFlag.class)
              .id("getAdminFlag")
              .summary("Read one feature flag and its visible client overrides")
              .tag("admin")
              .path(KEY)
              .permission(view)
              .error(404, "FLAG_NOT_FOUND", "no feature flag has this key");
      var setOvB =
          Operation.put("/api/admin/flags/{key}/clients/{clientId}", OVERRIDE_RULES, AdminFlag.class)
              .id("setAdminFlagClientOverride")
              .summary("Set or update a client override on a feature flag")
              .tag("admin")
              .path(KEY, CLIENT_ID)
              .permission(operatorsOnly ? manage : manageClient)
              .error(404, "FLAG_NOT_FOUND", "no feature flag has this key")
              .error(403, "FLAG_OPERATORS_ONLY", "only platform operators may change this flag or lock")
              .error(403, "FLAG_LOCKED", "this client override is locked by an operator")
              .error(403, "CLIENT_FORBIDDEN", "caller may not edit another client's override");
      var delOvB =
          Operation.delete("/api/admin/flags/{key}/clients/{clientId}", AdminFlag.class)
              .id("deleteAdminFlagClientOverride")
              .summary("Remove a client override on a feature flag")
              .tag("admin")
              .path(KEY, CLIENT_ID)
              .permission(operatorsOnly ? manage : manageClient)
              .error(404, "FLAG_NOT_FOUND", "no feature flag has this key")
              .error(403, "FLAG_OPERATORS_ONLY", "only platform operators may change this flag")
              .error(403, "FLAG_LOCKED", "this client override is locked by an operator")
              .error(403, "CLIENT_FORBIDDEN", "caller may not edit another client's override");

      if (operatorsOnly) {
        listB = listB.operatorsOnly();
        getB = getB.operatorsOnly();
        setOvB = setOvB.operatorsOnly();
        delOvB = delOvB.operatorsOnly();
      }

      list = listB.build();
      get = getB.build();
      update =
          Operation.patch("/api/admin/flags/{key}", UPDATE_RULES, AdminFlag.class)
              .id("updateAdminFlag")
              .summary("Update master kill switch, global default, or targeting rules")
              .tag("admin")
              .path(KEY)
              .permission(manage)
              .operatorsOnly()
              .error(404, "FLAG_NOT_FOUND", "no feature flag has this key")
              .build();
      setOverride = setOvB.build();
      deleteOverride = delOvB.build();
      simulate =
          Operation.post("/api/admin/flags/{key}/simulate", SIMULATE_RULES, AdminFlagSimulateResult.class)
              .id("simulateAdminFlag")
              .summary("Simulate evaluating a feature flag for a sample context")
              .tag("admin")
              .path(KEY)
              .permission(manage)
              .operatorsOnly()
              .error(404, "FLAG_NOT_FOUND", "no feature flag has this key")
              .build();
      deleteOrphan =
          Operation.delete("/api/admin/flags/{key}", NoBody.class)
              .id("deleteAdminOrphanFlag")
              .summary("Delete an orphaned flag no longer declared in code")
              .tag("admin")
              .path(KEY)
              .permission(manage)
              .operatorsOnly()
              .error(404, "FLAG_NOT_FOUND", "no feature flag has this key")
              .build();
    }
  }
}
