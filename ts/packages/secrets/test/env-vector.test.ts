import { existsSync } from "node:fs";
import { it } from "node:test";
import { conformancePath, readConformanceJson } from "@seroni/testing";
import { envVectorSuite, type EnvVector } from "./env-vector.ts";

const FILE = "secrets/env.json";
if (existsSync(conformancePath(FILE))) envVectorSuite(readConformanceJson<EnvVector>(FILE));
else it.skip(`conformance/${FILE} is not in this repository yet`, () => {});
