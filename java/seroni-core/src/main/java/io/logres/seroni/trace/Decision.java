package io.logres.seroni.trace;

/**
 * What was decided for a local part, or for a group of its spans when the part outlived the age
 * limit.
 *
 * @param reason why it was kept, or {@link KeepReason#NO}
 * @param spans how many spans the decision covers
 * @param dropped how many more went over the part's limit
 */
public record Decision(KeepReason reason, int spans, int dropped) {}
