package io.logres.seroni.usecase;

record ThingEvent(EventMetadata metadata, String thingId, String name, String code)
    implements DomainEvent {}
