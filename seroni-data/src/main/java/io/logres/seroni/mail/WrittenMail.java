package io.logres.seroni.mail;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Test support (Go {@code mailtest}): a {@code MAIL} row of the outbox with its batch item decoded,
 * read with {@link #read}. It is not a recording driver (the contract has none): run the test with
 * {@code mail.driver=platform} and {@code OutboxModule}, send through the use case or {@link
 * Mails#send} as the application does, then read the rows the runner committed. With {@code
 * mail.driver=log} nothing is written, so there is nothing to read.
 *
 * @param id the row's id, the message id
 * @param client the row's {@code client_id} column, or null
 * @param payload the payload as written: the platform's batch item, byte for byte
 * @param item the payload decoded
 */
public record WrittenMail(String id, @Nullable String client, String payload, JsonNode item) {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  /**
   * The message type's code.
   *
   * @return {@code item.type}
   */
  public String type() {
    return item.path("type").asString("");
  }

  /**
   * The To addresses, without their names.
   *
   * @return the addresses
   */
  public List<String> to() {
    List<String> out = new ArrayList<>();
    for (JsonNode a : item.path("to")) {
      out.add(a.path("address").asString(""));
    }
    return out;
  }

  /**
   * The subject.
   *
   * @return {@code item.subject}
   */
  public String subject() {
    return item.path("subject").asString("");
  }

  /**
   * The reference.
   *
   * @return {@code item.reference}, or null
   */
  public @Nullable String reference() {
    JsonNode r = item.get("reference");
    return r == null ? null : r.asString();
  }

  /**
   * Every {@code MAIL} row of {@code outbox_messages}, in the order written.
   *
   * @param dataSource the default database
   * @return the rows
   * @throws SQLException on a database error
   */
  public static List<WrittenMail> read(DataSource dataSource) throws SQLException {
    List<WrittenMail> out = new ArrayList<>();
    try (Connection c = dataSource.getConnection();
        Statement s = c.createStatement();
        ResultSet rows = s.executeQuery("SELECT id, client_id, payload FROM outbox_messages WHERE type = 'MAIL' ORDER BY created_at, id")) {
      while (rows.next()) {
        String payload = rows.getString(3);
        out.add(new WrittenMail(rows.getString(1), rows.getString(2), payload, JSON.readTree(payload)));
      }
    }
    return out;
  }
}
