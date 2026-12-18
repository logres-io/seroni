import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  PrincipalId,
  createContext,
  err,
  ok,
  permission,
  serviceError,
  type Context,
  type ErrorKind,
} from "@seroni/core";
import { TestClient, compileApp, type ContextResolver, type HttpMethod } from "@seroni/http";
import { Bool, Int32, Int64, Opt, Rec, Str, Text, bind, operation, serveOperations, type BoundOperation } from "@seroni/openapi";
import { useCaseError } from "@seroni/usecase";

/*
 * The runner of conformance/http/errors.json: what a client receives when a request is refused or fails.
 * The vector's fixture is built here from typed operations; every request runs in process. It lives in the
 * demo because the fixture needs both typed operations and use-case errors.
 */

interface Envelope {
  readonly error: string;
  readonly message?: string;
  readonly messageGo?: string;
  readonly details?: Readonly<Record<string, string>>;
  readonly detailCodes?: Readonly<Record<string, string>>;
  readonly detailKeys?: readonly string[];
  readonly singleDetailCode?: string;
}

interface Expect {
  readonly status: number;
  readonly handled: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Envelope;
  readonly json?: unknown;
  readonly empty?: true;
  readonly bodyMustNotContain?: readonly string[];
}

interface Case {
  readonly name: string;
  readonly contract: string;
  readonly route: string;
  readonly request: { readonly method: string; readonly path: string; readonly headers: readonly (readonly [string, string])[]; readonly body: string };
  readonly expect: Expect;
}

export interface ErrorsVector {
  readonly description: string;
  readonly howToRun: string;
  readonly fixture: { readonly routes: readonly { readonly id: string; readonly method: string; readonly pattern: string; readonly requires: string }[] };
  readonly cases: readonly Case[];
  readonly undecided: readonly { readonly name: string; readonly question: string; readonly route: string }[];
}

const EXPECT_MEMBERS = ["status", "handled", "headers", "body", "json", "empty", "bodyMustNotContain"];
const ENVELOPE_MEMBERS = ["error", "message", "messageGo", "details", "detailCodes", "detailKeys", "singleDetailCode"];
const DETAIL_FORMS = ["details", "detailCodes", "detailKeys", "singleDetailCode"] as const;

// ---- the fixture ------------------------------------------------------------------------------------

const write = permission("fixture:thing:write");
const Done = Rec("Done", { ok: Bool() });
const Thing = Rec("Thing", { name: Text({ notBlank: true, maxLength: 10 }), count: Int32({ minimum: 1, maximum: 99 }) });

function fixture(): { readonly bound: readonly BoundOperation[]; readonly ran: Set<string>; readonly requires: ReadonlyMap<string, string> } {
  const ran = new Set<string>();
  const done = (id: string) => () => {
    ran.add(id);
    return ok({ ok: true });
  };
  const get = { method: "GET", response: Done } as const;
  const post = { method: "POST", body: Thing, response: Done } as const;
  const bound: BoundOperation[] = [
    bind(operation({ ...get, id: "open", path: "/fixture/open" }), done("open")),
    bind(operation({ ...get, id: "secure", path: "/fixture/secure", auth: { context: true } }), done("secure")),
    bind(operation({ ...post, id: "guarded", path: "/fixture/guarded", auth: { context: true, permission: write } }), done("guarded")),
    bind(operation({ ...get, id: "operators", path: "/fixture/operators", auth: { context: true, operatorsOnly: true } }), done("operators")),
    bind(operation({ ...post, id: "create", path: "/fixture/things" }), done("create")),
    bind(operation({ ...post, id: "limited", path: "/fixture/limited", maxBodyBytes: 64 }), done("limited")),
    bind(operation({ ...get, id: "read", path: "/fixture/things/{id}", params: { id: Int64() } }), done("read")),
    bind(operation({ method: "DELETE", id: "remove", path: "/fixture/things/{id}", params: { id: Int64() } }), () => {
      ran.add("remove");
      return ok(undefined);
    }),
    bind(
      operation({
        ...get,
        id: "fail",
        path: "/fixture/fail/{kind}",
        params: { kind: Str() },
        query: { code: Opt(Str()), message: Opt(Str()), detailKey: Opt(Str()), detailValue: Opt(Str()) },
      }),
      ({ params, query }) => {
        ran.add("fail");
        const details = query.detailKey !== undefined ? { [query.detailKey]: query.detailValue ?? "" } : {};
        return err(useCaseError(params.kind as ErrorKind, query.code ?? "", query.message ?? "", details));
      },
    ),
    bind(operation({ ...get, id: "boom", path: "/fixture/boom" }), () => {
      ran.add("boom");
      throw new Error("db down: password=hunter2");
    }),
    bind(operation({ ...get, id: "panic", path: "/fixture/panic" }), () => {
      ran.add("panic");
      throw "kaboom: password=hunter2";
    }),
  ];
  const requires = new Map(
    bound.map(({ operation: op }) => [
      op.id,
      op.operatorsOnly ? "operators" : op.permission !== undefined ? "permission" : op.secured ? "context" : "nothing",
    ]),
  );
  return { bound, ran, requires };
}

/** The test headers are the caller. */
const resolver: ContextResolver = {
  async resolve(request, correlation) {
    const principal = request.headers.get("X-Test-Principal");
    if (principal === null) return err(serviceError(401, "UNAUTHENTICATED", "no credentials"));
    const permissions = (request.headers.get("X-Test-Permissions") ?? "").split(",").map((p) => p.trim()).filter((p) => p !== "");
    const ctx = createContext({
      client: ClientId.of(request.headers.get("X-Test-Client") ?? "acme"),
      correlation,
      principal: { id: PrincipalId.of(principal), kind: "user", permissions: permissions.map((p) => permission(p)) },
    });
    const tier = request.headers.get("X-Test-Tier");
    return ok(tier === null ? ctx : ({ ...ctx, tier } as Context));
  },
};

// ---- the comparison ---------------------------------------------------------------------------------

const media = (s: string | null): string => (s ?? "").split(";")[0]!.trim().toLowerCase();
const listed = (s: string | null): string => (s ?? "").split(",").map((p) => p.trim()).join(",");
const unknownMembers = (o: object, known: readonly string[]): string[] => Object.keys(o).filter((k) => !known.includes(k));
/** The code of a detail `<CODE>: <text>`. */
const codeOf = (detail: string | undefined): string => /^([A-Z][A-Z0-9_]*): [^]+$/.exec(detail ?? "")?.[1] ?? `not a detail: ${detail}`;

function checkEnvelope(want: Envelope, text: string): void {
  const got = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual(unknownMembers(got, ["error", "message", "details"]), [], "members of the envelope");
  assert.equal(got["error"], want.error);
  assert.ok(typeof got["message"] === "string" && got["message"] !== "", "a message is always present");
  if (want.message !== undefined) assert.equal(got["message"], want.message);
  const details = got["details"] as Record<string, string> | undefined;
  if (DETAIL_FORMS.every((f) => want[f] === undefined)) {
    assert.equal(details, undefined, "details are left out when there are none");
    return;
  }
  assert.ok(details !== undefined && Object.keys(details).length > 0);
  const codes = Object.fromEntries(Object.entries(details).map(([k, v]) => [k, codeOf(v)]));
  if (want.details !== undefined) assert.deepEqual(details, want.details);
  if (want.detailCodes !== undefined) assert.deepEqual(codes, want.detailCodes);
  if (want.detailKeys !== undefined) {
    assert.deepEqual(Object.keys(details).sort(), [...want.detailKeys].sort());
    for (const c of Object.values(codes)) assert.doesNotMatch(c, /^not a detail/);
  }
  if (want.singleDetailCode !== undefined) assert.deepEqual(Object.values(codes), [want.singleDetailCode]);
}

/** Registers the vector's cases as tests. */
export function errorsVectorSuite(v: ErrorsVector): void {
  describe("conformance/http/errors.json", () => {
    const { bound, ran, requires } = fixture();
    const routes = serveOperations(bound.map((b) => b.operation), bound);
    assert.ok(routes.ok, JSON.stringify(routes));
    const app = compileApp({ routes: routes.value, resolver });
    assert.ok(app.ok);
    const client = new TestClient(app.value);

    it("is the fixture this runner built, and has cases", () => {
      assert.ok(v.description !== "" && v.howToRun !== "" && v.cases.length > 0);
      assert.deepEqual(
        v.fixture.routes.map((r) => [r.id, r.method, r.pattern, r.requires]),
        bound.map(({ operation: op }) => [op.id, op.method, op.path, requires.get(op.id)]),
      );
      assert.equal(new Set(v.cases.map((c) => c.name)).size, v.cases.length, "names are unique");
      for (const u of v.undecided) assert.ok(u.name !== "" && u.question !== "");
    });

    for (const c of v.cases) {
      it(c.name, async () => {
        assert.ok(c.route === "none" || requires.has(c.route), `the fixture has no route ${c.route}`);
        assert.deepEqual(unknownMembers(c.expect, EXPECT_MEMBERS), []);
        assert.deepEqual(unknownMembers(c.expect.body ?? {}, ENVELOPE_MEMBERS), []);
        assert.equal(["body", "json", "empty"].filter((k) => k in c.expect).length, 1, "one of body, json and empty");
        assert.equal(typeof c.expect.handled, "boolean");

        ran.clear();
        const res = await client.send({
          method: c.request.method as HttpMethod,
          path: c.request.path,
          headers: c.request.headers.map(([k, value]) => [k, value]),
          ...(c.request.body !== "" ? { body: new TextEncoder().encode(c.request.body) } : {}),
        });
        const text = await res.text();

        assert.equal(res.status, c.expect.status, text);
        assert.equal(ran.has(c.route), c.expect.handled, "the handler ran");
        assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
        for (const [name, want] of Object.entries(c.expect.headers ?? {})) {
          const same = name.toLowerCase() === "content-type" ? media : name.toLowerCase() === "allow" ? listed : (s: string | null) => s;
          assert.equal(same(res.headers.get(name)), same(want), name);
        }
        for (const secret of c.expect.bodyMustNotContain ?? []) assert.ok(!text.includes(secret), `the body holds ${secret}`);
        if (c.expect.empty === true) assert.equal(text, "");
        if ("json" in c.expect) assert.deepEqual(JSON.parse(text), c.expect.json);
        if (c.expect.body !== undefined) {
          assert.equal(media(res.headers.get("Content-Type")), "application/json");
          checkEnvelope(c.expect.body, text);
        }
      });
    }
  });
}
