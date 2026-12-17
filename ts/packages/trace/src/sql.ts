// The pure statement naming and scrubbing live in @seroni/core so the database package can use them
// without depending on this one; they are re-exported here so this package's API is unchanged.
export { scrubSql, sqlQueryName, sqlSpanName } from "@seroni/core";
