package io.logres.tarva.examples.ticketstrial;

import io.logres.tarva.usecase.AggregateId;

/**
 * The id of a ticket, {@code tkt_} plus a TSID.
 *
 * @param value the id text
 */
public record TicketId(String value) implements AggregateId {}
