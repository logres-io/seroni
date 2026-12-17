package io.logres.seroni.examples.ordersdemo;

import io.logres.seroni.usecase.AggregateId;

/**
 * The id of an order, {@code ord_} plus a TSID.
 *
 * @param value the id text
 */
public record OrderId(String value) implements AggregateId {}
