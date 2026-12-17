package io.logres.seroni.flowcatalyst;

import java.util.List;

/**
 * A subscription a module of the framework declares to a named dispatch endpoint of the service's
 * own (the client lifecycle's announcements), contributed with {@code app.contribute} and resolved
 * when the definitions are built, because its target is under {@code flowcatalyst.receivers.path}.
 *
 * @param module the contributing module's id
 * @param code the subscription's code
 * @param name its name
 * @param description its description
 * @param endpoint the named dispatch endpoint
 * @param eventTypes the event types delivered
 */
record ApplicationSubscription(String module, String code, String name, String description, String endpoint, List<String> eventTypes) {

  ApplicationSubscription {
    eventTypes = List.copyOf(eventTypes);
  }

  Definition.Subscription definition(String receiversPath) {
    return Definition.Subscription.of(code, name, receiversPath + "/dispatch/" + endpoint, eventTypes.toArray(String[]::new))
        .withDescription(description);
  }
}
