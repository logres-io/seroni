package io.logres.seroni.doclinks;

import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.Plan;
import java.time.Instant;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JsonGenerator;
import tools.jackson.databind.SerializationContext;
import tools.jackson.databind.ValueSerializer;
import tools.jackson.databind.annotation.JsonSerialize;

/**
 * A document link made by {@link DocumentLinks#create}: its id, which may go anywhere, and its URL,
 * which carries the secret and goes into the message that carries it and nowhere else. Its {@link
 * #toString()} is {@code [document link dl_...]}, so a log line, a string concatenation or a
 * record's {@code toString} never prints the secret; Jackson refuses to write it.
 *
 * <p>It is not a record: it carries the module that made it and the row it writes, which are not
 * values to compare or to expose.
 */
@JsonSerialize(using = DocumentLink.Refusal.class)
public final class DocumentLink {

  /** What the link writes: the row of {@code fw_document_links}, without the secret. */
  record Row(
      String client,
      byte[] hash,
      String store,
      String key,
      @Nullable String download,
      String reference,
      Instant createdAt,
      Instant expiresAt,
      @Nullable Integer maxUses,
      @Nullable String principal,
      String correlation) {}

  private final DocumentLinks links;
  private final Context context;
  private final String id;
  private final String url;
  private final Row row;

  DocumentLink(DocumentLinks links, Context context, String id, String url, Row row) {
    this.links = links;
    this.context = context;
    this.id = id;
    this.url = url;
    this.row = row;
  }

  /**
   * The link's id, {@code dl_<TSID>}. It is not a secret: it names the row in logs, spans and the
   * audit trail, and revokes the link ({@link Revocation#byId}).
   *
   * @return the id
   */
  public String id() {
    return id;
  }

  /**
   * The link with its secret: put it into the message's bodies and nowhere else (not a log line, an
   * event, an audit row, a view or a response). It cannot be had again.
   *
   * @return the URL
   */
  public String url() {
    return url;
  }

  /**
   * The plan step that writes the link's row in the run's transaction (a {@link
   * ModuleStep#statement}) and, once the run commits, counts and logs it (a {@link
   * ModuleStep#afterCommit}). Add it to the plan of the use case that sends the message carrying
   * the link, once.
   *
   * @return the step
   */
  public ModuleStep step() {
    return ModuleStep.steps(
        ModuleStep.statement(context, tx -> links.insert(tx.connection(), this)), ModuleStep.afterCommit(() -> links.reportCreated(this)));
  }

  /**
   * Adds {@link #step()} to the plan, after the steps added so far.
   *
   * @param <E> the plan's event type
   * @param plan the plan of the use case that sends the message carrying the link
   * @return the extended plan
   */
  public <E extends DomainEvent> Plan<E> addTo(Plan<E> plan) {
    return plan.andStep(step());
  }

  DocumentLinks links() {
    return links;
  }

  Row row() {
    return row;
  }

  /**
   * {@code [document link dl_...]}: never the secret.
   *
   * @return the redaction
   */
  @Override
  public String toString() {
    return "[document link " + id + "]";
  }

  /** The serializer that refuses: a link is not sent out by accident. */
  static final class Refusal extends ValueSerializer<DocumentLink> {
    @Override
    public void serialize(DocumentLink value, JsonGenerator gen, SerializationContext ctxt) {
      ctxt.reportBadDefinition(
          DocumentLink.class, "a document link is not written as JSON: use url() in the message that carries it, and id() anywhere else");
    }
  }
}
