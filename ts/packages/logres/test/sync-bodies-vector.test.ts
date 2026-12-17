import { existsSync } from "node:fs";
import { it } from "node:test";
import { conformancePath, readConformanceJson } from "@seroni/testing";
import { syncBodiesSuite, type SyncBodiesVector } from "./sync-bodies-vector.ts";

const FILE = "flowcatalyst/sync-bodies.json";
if (existsSync(conformancePath(FILE))) syncBodiesSuite(readConformanceJson<SyncBodiesVector>(FILE));
else it.skip(`conformance/${FILE} is not in this repository yet`, () => {});
