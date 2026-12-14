package io.logres.tarva.usecase;

record ThingEvent(EventMetadata metadata, String thingId, String name, String code)
    implements DomainEvent {}
