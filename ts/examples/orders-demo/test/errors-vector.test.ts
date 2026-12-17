import { existsSync } from "node:fs";
import { it } from "node:test";
import { conformancePath, readConformanceJson } from "@seroni/testing";
import { errorsVectorSuite, type ErrorsVector } from "./errors-vector.ts";

const FILE = "http/errors.json";
if (existsSync(conformancePath(FILE))) errorsVectorSuite(readConformanceJson<ErrorsVector>(FILE));
else it.skip(`conformance/${FILE} is not in this repository yet`, () => {});
