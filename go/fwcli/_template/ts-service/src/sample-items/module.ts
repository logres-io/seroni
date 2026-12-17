import { readFileSync } from "node:fs";
import type { Module } from "@seroni/core";

/**
 * The tables of this aggregate, applied at start-up in the order of their versions. A migration that
 * was released is never edited: add V0002__<what_it_does>.sql and its line here.
 */
const MIGRATIONS = [{ version: 1, description: "create sample items", file: "V0001__create_sample_items.sql" }];

export const SampleItemsModule: Module<void> = {
  id: "sample-items",
  declare(d) {
    d.migrations(
      MIGRATIONS.map(({ version, description, file }) => ({
        version,
        description,
        sql: readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8"),
      })),
    );
  },
};
