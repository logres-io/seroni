import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { instantFromMillis } from "@seroni/core";
import { intervalNext, intervalStart, parsePartitionName, partitionName } from "@seroni/partitions";

// Date.parse reads an ISO instant's year as written; Date.UTC reads 0 to 99 as 1900 to 1999.
const at = (iso: string): number => Date.parse(iso);

describe("partition bounds in the years 0 to 99", () => {
  it("reads a partition name of year 0050 as that year", () => {
    const start = parsePartitionName("events", "day", "events_p00500615");
    assert.equal(start === null ? null : Number(start), at("0050-06-15T00:00:00Z"));
    assert.equal(parsePartitionName("events", "day", "events_p00010229"), null);
  });

  it("starts and steps intervals inside those years", () => {
    const t = instantFromMillis(at("0050-06-15T13:00:00Z"));
    assert.equal(Number(intervalStart("year", t)), at("0050-01-01T00:00:00Z"));
    assert.equal(Number(intervalStart("month", t)), at("0050-06-01T00:00:00Z"));
    assert.equal(Number(intervalStart("day", t)), at("0050-06-15T00:00:00Z"));
    assert.equal(Number(intervalNext("year", instantFromMillis(at("0098-01-01T00:00:00Z")))), at("0099-01-01T00:00:00Z"));
    assert.equal(Number(intervalNext("month", instantFromMillis(at("0050-12-01T00:00:00Z")))), at("0051-01-01T00:00:00Z"));
    assert.equal(partitionName("events", intervalStart("day", t)), "events_p00500615");
  });
});
