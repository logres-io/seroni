package io.logres.seroni.longrun;

import tools.jackson.databind.JsonNode;

/**
 * The payload of a run's dispatch job (contract section 6.1): which run, and either the number of
 * the job in charge ({@link #seq}) or the mark of the deadline timer. As JSON it is {@code
 * {"run":"run_...","seq":1}} for a work job and {@code {"run":"run_...","deadline":true}} for the
 * timer, as Go writes it.
 *
 * @param run the run's id
 * @param seq the job's number: it may run the next step while it equals the record's; {@code 0} for
 *     the timer
 * @param deadline whether this is the timer that fails a run still unfinished at its time limit
 */
public record Delivery(String run, int seq, boolean deadline) {

  /**
   * The payload of work job number {@code seq}.
   *
   * @param run the run's id
   * @param seq the job's number, from 1
   * @return the payload
   */
  public static Delivery work(String run, int seq) {
    return new Delivery(run, seq, false);
  }

  /**
   * The payload of a run's deadline timer.
   *
   * @param run the run's id
   * @return the payload
   */
  public static Delivery deadline(String run) {
    return new Delivery(run, 0, true);
  }

  /**
   * The payload as JSON, the zero values left out.
   *
   * @return the JSON text
   */
  public String toJson() {
    // the order of the Go build's payload: run, seq, deadline
    StringBuilder out = new StringBuilder("{\"run\":").append(LongRunJson.MAPPER.writeValueAsString(run));
    if (seq != 0) {
      out.append(",\"seq\":").append(seq);
    }
    if (deadline) {
      out.append(",\"deadline\":true");
    }
    return out.append('}').toString();
  }

  /**
   * Reads a payload; a missing field is its zero value, as in Go.
   *
   * @param json the job's data
   * @return the payload
   */
  public static Delivery fromJson(JsonNode json) {
    return new Delivery(json.path("run").asString(""), json.path("seq").asInt(0), json.path("deadline").asBoolean(false));
  }

  /**
   * Reads a payload from its text.
   *
   * @param json the job's payload text
   * @return the payload
   * @throws tools.jackson.core.JacksonException when it is not JSON
   */
  public static Delivery fromJson(String json) {
    return fromJson(LongRunJson.MAPPER.readTree(json));
  }
}
