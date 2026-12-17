import { all, err, formatRfc3339, ok, serviceError, type Logger, type ServiceError } from "@seroni/core";
import type { Db } from "@seroni/db";
import { group, validationError } from "@seroni/http";
import {
  Arr,
  Bool,
  DateTime,
  Dflt,
  Enum,
  Int,
  Int32,
  Opt,
  Rec,
  Str,
  Text,
  bind,
  operation,
  reply,
  type BoundOperation,
  type OperationData,
} from "@seroni/openapi";
import type { Static } from "@seroni/schema";
import { committed, type Loaded, type UseCaseRunner } from "@seroni/usecase";
import {
  MANAGE_PERMISSION,
  READ_PERMISSION,
  SAMPLE_ITEM_STATUSES,
  SampleItemId,
  SampleItemTitle,
  type SampleItem,
} from "./domain.ts";
import { sampleItemRepository } from "./repository.ts";
import { sampleItemNotFound, type SampleItemUseCases } from "./usecases.ts";

// The JSON operations. Each is a value, declared once: it checks the request, serves the route and
// writes its part of web/openapi.json.

const Status = Enum(SAMPLE_ITEM_STATUSES);

const SampleItemView = Rec("SampleItemView", {
  id: Str(),
  title: Str(),
  status: Status,
  flagged: Bool(),
  version: Int(),
  createdAt: DateTime(),
  updatedAt: DateTime(),
});

const SampleItemPageView = Rec("SampleItemPageView", {
  items: Arr(SampleItemView),
  /** The `after` of the next page; absent on the last one. */
  nextCursor: Opt(Str()),
});

const OpenSampleItemBody = Rec("OpenSampleItemBody", {
  title: Text({ notBlank: true, maxLength: 200 }),
});

/** `/api/sample-items`: every operation needs the read permission unless it names another. */
const sampleItemsGroup = group({
  prefix: "/api/sample-items",
  module: "sample-items",
  tags: ["sample-items"],
  auth: { context: true, permission: READ_PERMISSION },
});

/** `/api/sample-items/{sampleItemId}`: the parameter and the 404 are declared once. */
const oneSampleItemGroup = sampleItemsGroup.group({
  prefix: "/{sampleItemId}",
  params: { sampleItemId: Str() },
  errors: [{ status: 404, code: "SAMPLE_ITEM_NOT_FOUND", message: "there is no such sample item" }],
});

const manage = { context: true, permission: MANAGE_PERMISSION } as const;

const listOperation = operation({
  id: "listSampleItems",
  method: "GET",
  at: sampleItemsGroup.at(),
  summary: "List the client's sample items",
  query: { status: Opt(Status), limit: Dflt(Int32(), 50), after: Opt(Str()) },
  response: SampleItemPageView,
});

const getOperation = operation({
  id: "getSampleItem",
  method: "GET",
  at: oneSampleItemGroup.at(),
  summary: "Read a sample item",
  response: SampleItemView,
});

const openOperation = operation({
  id: "openSampleItem",
  method: "POST",
  at: sampleItemsGroup.at(),
  summary: "Open a sample item",
  body: OpenSampleItemBody,
  response: SampleItemView,
  status: 201,
  auth: manage,
});

const closeOperation = operation({
  id: "closeSampleItem",
  method: "POST",
  at: oneSampleItemGroup.at("/close"),
  summary: "Close a sample item",
  response: SampleItemView,
  auth: manage,
  errors: [
    {
      status: 409,
      code: "STALE_AGGREGATE",
      message: "the sample item was changed by someone else; reload it and try again",
    },
  ],
});

export const sampleItemOperations: readonly OperationData[] = [
  listOperation,
  getOperation,
  openOperation,
  closeOperation,
];

export interface SampleItemApiDeps {
  readonly db: Db;
  readonly runner: UseCaseRunner;
  readonly useCases: SampleItemUseCases;
  readonly logger: Logger;
}

function view(of: Loaded<SampleItem>): Static<typeof SampleItemView> {
  const { id, title, status, flagged, createdAt, updatedAt } = of.value;
  return {
    id,
    title,
    status,
    flagged,
    version: of.version,
    createdAt: formatRfc3339(createdAt),
    updatedAt: formatRfc3339(updatedAt),
  };
}

const MAX_PAGE = 200;

export function bindSampleItemOperations(deps: SampleItemApiDeps): readonly BoundOperation[] {
  const { db, runner, useCases, logger } = deps;
  const options = { module: "sample-items", logger };

  /** The caller learns nothing of a database failure; the log does. */
  const failed = (error: { readonly kind: string; readonly message: string }): ServiceError => {
    logger.error("sample-items: a query failed", { kind: error.kind, error: error.message });
    return serviceError(500, "INTERNAL", "internal error");
  };

  return [
    bind(
      listOperation,
      async ({ ctx, query }) => {
        const limit = Math.min(Math.max(query.limit, 1), MAX_PAGE);
        const { status, after } = query;
        const rows = await sampleItemRepository.list(db, ctx.client, {
          ...(status !== undefined ? { status } : {}),
          ...(after !== undefined ? { after } : {}),
          limit: limit + 1, // one more than the page, to know whether there is another
        });
        if (!rows.ok) return err(failed(rows.error));
        const page = rows.value.slice(0, limit);
        const last = page.at(-1);
        return ok({
          items: page.map(view),
          ...(rows.value.length > limit && last !== undefined ? { nextCursor: last.value.id } : {}),
        });
      },
      options,
    ),

    bind(
      getOperation,
      async ({ ctx, params }) => {
        const id = SampleItemId.parse(params.sampleItemId);
        if (!id.ok) return err(sampleItemNotFound());
        const found = await sampleItemRepository.find(db, ctx.client, id.value);
        if (!found.ok) return err(failed(found.error));
        return found.value === undefined ? err(sampleItemNotFound()) : ok(view(found.value));
      },
      options,
    ),

    bind(
      openOperation,
      async ({ ctx, body }) => {
        const cmd = all({ title: SampleItemTitle.parse(body.title) });
        if (!cmd.ok) return err(validationError(cmd.error));
        const run = await runner.run(useCases.open, ctx, cmd.value);
        if (!run.ok) return run;
        const id = SampleItemId.parse(committed(run.value).meta.subjectId);
        if (!id.ok) return err(sampleItemNotFound());
        const stored = await sampleItemRepository.find(db, ctx.client, id.value);
        if (!stored.ok) return err(failed(stored.error));
        if (stored.value === undefined) return err(sampleItemNotFound());
        return ok(reply(view(stored.value), { Location: `/api/sample-items/${id.value}` }));
      },
      options,
    ),

    bind(
      closeOperation,
      async ({ ctx, params }) => {
        const id = SampleItemId.parse(params.sampleItemId);
        if (!id.ok) return err(sampleItemNotFound());
        // runDecision, not run: closing a sample item that is closed already is no change, not a failure
        const run = await runner.runDecision(useCases.close, ctx, { id: id.value });
        if (!run.ok) return run;
        const stored = await sampleItemRepository.find(db, ctx.client, id.value);
        if (!stored.ok) return err(failed(stored.error));
        return stored.value === undefined ? err(sampleItemNotFound()) : ok(view(stored.value));
      },
      options,
    ),
  ];
}
