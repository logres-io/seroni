import { serverSuite } from "./server-suite.ts";
import { nodeServer } from "../src/index.ts";

serverSuite("nodeServer", nodeServer);
