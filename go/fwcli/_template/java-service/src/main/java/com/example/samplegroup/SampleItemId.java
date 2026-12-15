package com.example.samplegroup;

import io.logres.seroni.usecase.AggregateId;

/**
 * The id of a sample item, {@code sampleitem_} plus a TSID.
 *
 * @param value the id text
 */
public record SampleItemId(String value) implements AggregateId {}
