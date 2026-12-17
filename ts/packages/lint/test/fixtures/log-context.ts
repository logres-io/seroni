import type { Context, Logger } from "@seroni/core";
import { json, route } from "@seroni/http";

declare const logger: Logger;

export function bad(ctx: Context): () => void {
  logger.info("started"); // want: log-context
  return () => logger.error("failed", { n: 1 }); // want: log-context
}
export const badRoute = route({
  method: "GET",
  path: "/a",
  auth: { context: true },
  handler: (_r, c) => {
    logger.info("read", { path: "/a" }); // want: log-context
    return json(200, {});
  },
});

export function good(ctx: Context): void {
  logger.info("started", {}, ctx);
}
export const goodRoute = route({
  method: "GET",
  path: "/b",
  // a public route may have no Context
  handler: (_r, { ctx }) => {
    logger.info("read", { path: "/b", signedIn: ctx !== undefined });
    return json(200, {});
  },
});
export const started = (): void => logger.info("started");
