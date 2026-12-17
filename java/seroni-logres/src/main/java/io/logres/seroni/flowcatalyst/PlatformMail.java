package io.logres.seroni.flowcatalyst;

import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.Problem;
import io.logres.seroni.mail.MailType;
import io.logres.seroni.mail.Mails;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import tools.jackson.databind.JsonNode;

/**
 * The platform half of mail's declaration (mail contract section 2): the declared message types go
 * to the platform's sync as the category {@link DefinitionSync.Category#MAIL_TYPES}, after the event
 * types ({@code POST /api/applications/{application}/mail-types/sync}, never removing unlisted
 * types). The repeat window sent is the declared default: the platform keeps an operator's value over
 * it. With the module enabled, start-up refuses a type whose code does not start with {@code
 * flowcatalyst.application}.
 *
 * <pre>{@code
 * Mails.declare(fw, List.of(INVOICE_ISSUED), PlatformMail.sync());
 * }</pre>
 *
 * <p>Until the platform has the route, a sync of an application that declares mail types fails this
 * category and syncs the others. {@code framework-mail} is an optional dependency of this module.
 */
public final class PlatformMail {

  private PlatformMail() {}

  /** Contributes declared mail types for platform definition sync during linear declaration. */
  public static void declare(Declarer declarer, List<MailType> types) {
    for (MailType t : types) {
      declarer.contribute(
          MailTypeDefinition.class,
          new MailTypeDefinition(t.code(), t.name(), t.description(), t.repeatWindow().toSeconds()));
    }
  }

  /**
   * The sync for {@link Mails#declare(io.logres.seroni.core.App, List, Mails.Sync)}.
   *
   * @return the sync
   */
  public static Mails.Sync sync() {
    return PlatformMail::declare;
  }

  /** A message type as the sync sends it. */
  record MailTypeDefinition(String code, String name, String description, long repeatWindowSeconds) {}

  /** The declared types whose code does not name the application. */
  static List<Problem> problems(List<MailTypeDefinition> defs, String application) {
    List<Problem> out = new ArrayList<>();
    for (MailTypeDefinition d : defs) {
      int colon = d.code().indexOf(':');
      String first = colon < 0 ? d.code() : d.code().substring(0, colon);
      if (!first.equals(application)) {
        out.add(Problem.of(FlowCatalyst.ID, d.code(), "mail type code must start with the application '" + application + "'"));
      }
    }
    return out;
  }

  /** Syncs the declared types as {@link DefinitionSync.Category#MAIL_TYPES}. */
  static CategoryResult syncCategory(PlatformClient client, List<MailTypeDefinition> defs, DefinitionSync.Mode mode) {
    if (defs.isEmpty()) {
      return new CategoryResult(DefinitionSync.Category.MAIL_TYPES, CategoryResult.Outcome.SKIPPED, 0, 0, 0, 0, List.of(), null);
    }
    List<String> codes = defs.stream().map(MailTypeDefinition::code).toList();
    if (mode == DefinitionSync.Mode.DRY_RUN) {
      return new CategoryResult(DefinitionSync.Category.MAIL_TYPES, CategoryResult.Outcome.WOULD_SYNC, codes.size(), 0, 0, 0, codes, null);
    }
    List<Map<String, Object>> items = new ArrayList<>(defs.size());
    for (MailTypeDefinition d : defs) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("code", d.code());
      m.put("name", d.name());
      if (!d.description().isEmpty()) {
        m.put("description", d.description());
      }
      m.put("repeatWindowSeconds", d.repeatWindowSeconds());
      items.add(m);
    }
    try {
      JsonNode out = client.http().call("POST", client.appPath() + "/mail-types/sync", Map.of(), Map.of("mailTypes", items));
      List<String> synced = new ArrayList<>();
      JsonNode sc = out.get("syncedCodes");
      if (sc != null && sc.isArray()) {
        for (JsonNode n : sc) {
          if (n.isString()) {
            synced.add(n.asString());
          }
        }
      }
      return new CategoryResult(
          DefinitionSync.Category.MAIL_TYPES,
          CategoryResult.Outcome.SYNCED,
          codes.size(),
          out.path("created").asInt(0),
          out.path("updated").asInt(0),
          out.path("deleted").asInt(0),
          synced.isEmpty() ? codes : synced,
          null);
    } catch (RuntimeException e) {
      String msg = e.getMessage();
      return new CategoryResult(
          DefinitionSync.Category.MAIL_TYPES,
          CategoryResult.Outcome.FAILED,
          codes.size(),
          0,
          0,
          0,
          List.of(),
          msg == null ? e.getClass().getSimpleName() : msg);
    }
  }
}
