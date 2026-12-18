import assert from "node:assert/strict";
import { test } from "node:test";
import { readConformanceJson } from "@seroni/testing";
import { isPushTopic } from "../src/push.ts";

// The workflow module keeps its own copy of the push topic rules (it does not depend on
// @seroni/push-server at run time); this pins the copy to the vector push-server runs.

interface TopicsVec {
  topics: { topic?: string; topicOfLength?: number; accepted: boolean; code?: string }[];
}

test("conformance/push/topics.json: every topic case through the workflow module's topic check", () => {
  const vec = readConformanceJson<TopicsVec>("push/topics.json");
  assert.ok(vec.topics.length > 0);
  for (const t of vec.topics) {
    // topicOfLengthMeans: 'fulfil:' followed by letters x up to that many characters
    const topic = t.topic ?? `fulfil:${"x".repeat((t.topicOfLength ?? 0) - "fulfil:".length)}`;
    assert.equal(isPushTopic(topic), t.accepted, `${JSON.stringify(t.topic ?? `topicOfLength ${t.topicOfLength}`)}`);
  }
});
