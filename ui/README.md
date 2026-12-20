# FlowCatalyst UI workspace

The shared UI of the FlowCatalyst Java and Go frameworks: **Nuxt UI v4 on plain Vue 3 and Vite** (no
Nuxt, no Nitro), strict TypeScript. Design: [`../docs/go/ui.md`](../docs/go/ui.md). Results with the
evidence: U0 [`../docs/ui/u0.md`](../docs/ui/u0.md), U1 (components)
[`../docs/ui/u1.md`](../docs/ui/u1.md), U2 (partials, composables, `@seroni/api-runtime`)
[`../docs/ui/u2.md`](../docs/ui/u2.md), U3 (the orders application on a real backend, and the gaps it found)
[`../docs/ui/u3.md`](../docs/ui/u3.md). Which Nuxt UI component to use directly and why each `Fw*` part
exists: [`../docs/ui/nuxt-native.md`](../docs/ui/nuxt-native.md) (Nuxt UI first; a `Fw*` part only for
FlowCatalyst behaviour).

```
ui/
  pnpm-workspace.yaml   catalog (exact versions), minimumReleaseAge 7 days, no install scripts
  tsconfig.base.json    the strict settings every project extends (the file itself: packages/api-runtime/tsconfig.base.json)
  eslint.config.ts      typescript-eslint strictTypeChecked + eslint-plugin-vue, one config for all
  scripts/              check-licences.ts (and the THIRD-PARTY-NOTICES it writes), api-drift.ts
  THIRD-PARTY-NOTICES   the licences of the shipped bundle, generated from the gallery build
  packages/ui/          @seroni/nuxt-ui: theme (Nuxt UI tokens and variants), Vite plugin, Vue plugin, Fw* parts, partials,
                        FwAppShell, composables, the seven standard admin pages (standardAdminPages; the last, platform-config,
                        needs the four *AdminPlatformConfig operations in admin.api and the view/manage/reveal/all-clients
                        permissions) (source only)
  packages/api-runtime/ @seroni/api-runtime: the configured hey-api client, the error envelope, the
                        browser session and its guard, Zod's CSP setting, the shared openapi-ts config,
                        and the generated client of the framework's own endpoints (auth.json)
  packages/push/        @seroni/push: the push reader (docs/contracts/push.md sections 6 and 7): PushCore (no DOM; src/core.ts is
                        the one source, the platform's field-js and field-react-native carry synced copies) and PushStream; vectors
                        in conformance/push (source only)
  apps/gallery/         @seroni/gallery: the platform behaviour checklist (src/behaviours.ts), on FwAppShell,
                        a generated orders client against an in-page fake server; strict-CSP server, Playwright
  apps/orders/          @seroni/orders-web (U3): the orders application on the Java java/examples/orders-demo, built into its
                        web/dist, Playwright against the real backend (../docs/ui/u3.md)
  apps/tickets/         @seroni/tickets-web (M4f): the second application, support tickets on the Java java/examples/tickets-trial,
                        built into its web/dist, Playwright against the real backend (../docs/m4f-trial-service.md)
  samples/push-live-list/  a minimal Vue page that keeps a list current with useLiveList against go/examples/push-demo
  samples/openapi/      a hand-written OpenAPI 3.1 document and the hey-api client generated from it (U0 check)
```

## Commands

Node 24 and pnpm 10.27 (`packageManager`); nothing is installed globally. From `ui/`:

| Command | What it does |
|---|---|
| `pnpm install --frozen-lockfile` | install exactly the committed lockfile |
| `pnpm build` | writes Nuxt UI's generated theme types (`node_modules/.nuxt-ui`) and builds the gallery; run it before `typecheck` |
| `pnpm typecheck` | `tsc --build` (TypeScript 7) for the tooling and every `.ts`-only project, `vue-tsc --build` (TypeScript 6) for the projects with `.vue` files; see "Which TypeScript runs where" |
| `pnpm lint` | ESLint, type-aware |
| `pnpm test` | vitest (components, composables, the push reader and its Vue layer, api-runtime, the generated clients' checks) |
| `pnpm api:drift` | regenerates every generated client (api-runtime, gallery, sample) and fails on a modified or new file |
| `pnpm licences` | fails on a dependency licence that is not permissive and not reviewed, or when `THIRD-PARTY-NOTICES` does not match the gallery build (run after `pnpm build`) |
| `pnpm licences:write` | rewrites `THIRD-PARTY-NOTICES` from the gallery build (an application: `node scripts/check-licences.ts --write --dist <dist> --out <file>`) |
| `pnpm gallery:e2e` | builds the gallery, serves it with the strict CSP (port 4391) and runs Playwright + strict axe; fails when a row of the behaviour checklist is exercised by no passing test |
| `pnpm orders:e2e` | builds the orders application into `java/examples/orders-demo/web/dist` and runs Playwright against the real Java demo (Maven, Docker for PostgreSQL; ports 4392 and 4393); `MAVEN_ARGS=-o` builds offline |
| `pnpm tickets:e2e` | builds the tickets application into `java/examples/tickets-trial/web/dist` and runs Playwright against the real Java service (Maven, Docker for PostgreSQL; ports 4394 and 4395); `MAVEN_ARGS=-o` builds offline |
| `pnpm tickets:dev` | Vite dev server for the tickets application on 5176, proxying `/api` and `/auth` to `TICKETS_BACKEND` |
| `pnpm orders:dev` | Vite dev server for the orders application on 5175, proxying `/api` and `/auth` to `ORDERS_BACKEND` |
| `pnpm check` | all of the above, in that order |
| `pnpm gallery:dev` | Vite dev server for the gallery on 5174 (no CSP in development) |
| `pnpm gallery:fonts` | the font comparison: builds `dist-fonts/` (the comparison fonts, gallery only), screenshots each font, light and dark, into `apps/gallery/screenshots/fonts/` ([`../docs/ui/fonts.md`](../docs/ui/fonts.md)) |
| `pnpm gallery:screenshots` | every gallery page, light and dark, desktop and phone, into `apps/gallery/screenshots/` (git-ignored) for review |

Playwright uses the Chromium build in the user cache; `pnpm --filter @seroni/gallery exec
playwright install chromium` fetches it once if it is missing.

## Using `@seroni/nuxt-ui` in an application

The package exports TypeScript and Vue source; the application's Vite build compiles it. Outside this
repository, link it by path:

```json
"dependencies": {
  "@seroni/nuxt-ui": "link:../flowcatalyst-framework/ui/packages/ui",
  "@nuxt/ui": "4.11.3", "vue": "3.5.43", "vue-router": "4.6.4", "tailwindcss": "4.3.3",
  "@iconify-json/lucide": "1.2.140"
}
```

```ts
// vite.config.ts
import ui from "@nuxt/ui/vite";
import { flowcatalystUi, nuxtUiOptions } from "@seroni/nuxt-ui/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const options = nuxtUiOptions();   // theme, explicit imports, bundled icons, colour mode off
export default defineConfig({ plugins: [vue(), ui(options), flowcatalystUi(options)] });
```

```ts
// main.ts: @seroni/api-runtime FIRST (it sets Zod to jitless before any schema exists, for the
// strict CSP), then the router, Nuxt UI and @seroni/nuxt-ui; App.vue wraps everything in UApp.
import { createApiRuntime, installSessionGuard } from "@seroni/api-runtime";
import { client } from "./api/client.gen";

const api = createApiRuntime({ clients: [client] });       // same origin, cookie only, 401 -> sign-in
installSessionGuard(router, api.session, { notPermitted: () => "/not-permitted" });
createApp(App).use(router).use(ui).use(flowcatalystUi, { api }).mount("#app");
```

```css
/* the one CSS entry */
@import "tailwindcss";
@import "@nuxt/ui";
@import "@seroni/nuxt-ui/theme.css";
```

The application's `tsconfig` maps `#build/ui` and `#build/ui/*` to its own `node_modules/.nuxt-ui/ui`
(see `apps/gallery/tsconfig.app.json`). `flowcatalystUi()` deduplicates `vue`, `vue-router`, `@nuxt/ui`,
`@vueuse/core`, `reka-ui` and `zod`, so a linked package does not bring a second copy (checked with a
scratch consumer at U0: one Vue in the bundle, `vue-tsc` clean, the package's Tailwind classes and icons
present).

**Push.** `@seroni/nuxt-ui` exports `providePushHub`, `usePushTopics`, `useLiveList` and `useLiveRecord`
(also at `@seroni/nuxt-ui/push`, which imports no Nuxt UI); see
[`../docs/guide/push.md`](../docs/guide/push.md), "Reading pushes in a Vue app". The application's
`tsconfig.app.json` references `@seroni/push`'s declarations project (exception 2 below).

**Everything the package imports is a peer dependency** (2026-10-16). pnpm installs nothing for a
`link:` package, and the bundler resolves its imports from its real path, which is this repository's
`node_modules`, outside your lockfile (the first application found its fonts there: the package's CSS
imports `@fontsource-variable/ibm-plex-sans`, which its lockfile did not contain). So an application
declares `@nuxt/ui`, `tailwindcss`, `vue`, `vue-router`, `zod`, `@vueuse/core`, `reka-ui` and
`@fontsource-variable/ibm-plex-sans` itself (`strictPeerDependencies` makes a missing one an install
error), at the versions of this workspace's catalog (`pnpm-workspace.yaml`). The only dependencies are
`@seroni/api-runtime` and `@seroni/push`, which the application links too. `test/peer-dependencies.test.ts` fails
when the source imports a package that is not a peer.

The strict CSP header the server sends is `strictContentSecurityPolicy()` from `@seroni/nuxt-ui/csp`;
the only hash in it is `COLOR_MODE_SNIPPET_SHA256`, the pre-paint colour-mode snippet the Vite plugin
writes into `index.html`. A Java server need not copy it: the plugin also writes `csp-hashes.json`
(`{"scriptHashes": [...]}`, every inline script of the built html) beside `index.html`, and `Spa` uses
it for its default policy.

## Generating an application's client

An application's `web/` generates its client from its committed `openapi.json` with the shared settings
(the contract's hey-api plugins plus two settings found at U2, explained in
`packages/api-runtime/src/openapi-ts.ts` and [`../docs/ui/u2.md`](../docs/ui/u2.md)):

```ts
// web/openapi-ts.config.ts
import { fwOpenApiConfig } from "@seroni/api-runtime/openapi-ts";
export default fwOpenApiConfig({ input: "openapi.json", output: "src/api" });
```

```json
"scripts": {
  "api:generate": "openapi-ts",
  "api:drift": "openapi-ts && git diff --exit-code -- src/api && test -z \"$(git status --porcelain -- src/api)\""
}
```

The generated folder is committed; CI runs `api:drift` (a modified *or new* file fails it). Its
`client/` and `core/` subfolders need the tsconfig exception below: copy
`apps/gallery/tsconfig.generated.json` and reference it (and
`packages/api-runtime/tsconfig.generated.json`) from the application's `tsconfig.app.json`, which
excludes `src/api/*/client/**` and `src/api/*/core/**`. A validated form value (Zod's output) is not assignable to the generated request type under
`exactOptionalPropertyTypes`: Zod writes an optional property `?: T | undefined`, hey-api `?: T`. Do not
cast; pass it through `exactOutput(...)` from `@seroni/api-runtime`, which removes the
`undefined`-valued properties (deeply) and says so in the type:
`const body: IngestionBody = exactOutput(zIngestionBody.parse(form))`. (`z.exactOptional()` in the
generated schemas would give the exact type too, but then an explicit `undefined` in form state fails
validation, so the generator keeps `.optional()`.)

Import the envelope type as
`ErrorEnvelope`/`ServiceError` from `@seroni/api-runtime`, never the generated `Error` (it shadows
the global).

## Which TypeScript runs where

TypeScript 7 (owner ruling 2026-10-14). TypeScript 7.0 is the Go port: the `typescript` 7.0.2 package
is a `tsc` launcher for a native binary (from the optional dependency
`@typescript/typescript-<os>-<arch>`) and has **no programmatic API** (its main export is the version;
`typescript/unstable/*` are IPC client modules, with a new API announced for 7.1). Tools that call the
compiler in-process (`ts.createProgram`, the type checker) need TypeScript 6. So the workspace installs
both, the way the TypeScript 7.0 release notes describe (catalog in `pnpm-workspace.yaml`):

| Package name in the workspace | Is | Provides |
|---|---|---|
| `@typescript/native` | `npm:typescript@7.0.2` | the `tsc` binary of every script |
| `typescript` | `npm:@typescript/typescript6@6.0.2` (Microsoft's compatibility package) | the TypeScript 6 API and a `tsc6` binary, from its dependency `@typescript/old`, pinned to `typescript@6.0.3` by `overrides` |

| Tool | TypeScript | Checks |
|---|---|---|
| `tsc --build` (root `tsconfig.json`) | 7.0.2 | `eslint.config.ts`, `scripts/` |
| `tsc --build` in `packages/api-runtime` | 7.0.2 | everything: source, generated clients, tests, Node config |
| `tsc --build` in `samples/openapi` | 7.0.2 | everything |
| `tsc --build tsconfig.node.json` in `packages/ui` and `apps/gallery` | 7.0.2 | the Vite plugin, Vite/Playwright configs, scripts, e2e specs |
| `vue-tsc --build` (3.3.12) for `tsconfig.app.json`/`tsconfig.test.json` in `packages/ui`, `tsconfig.app.json` in `apps/gallery` | 6.0.3 | `.vue` files with `strictTemplates`, and the `.ts` files of those projects |
| ESLint with typescript-eslint 8.71.1 (`strictTypeChecked`, project service) | 6.0.3 | every `.ts` and `.vue` file |
| `@hey-api/openapi-ts` 0.99.0 | 6.0.3 | none: it prints the generated client with the TypeScript factory, so the generated bytes are unchanged |
| Vite, `@vitejs/plugin-vue`, vitest, Node (`node scripts/x.ts`) | none | they strip types; nothing in a build depends on the TypeScript version |

Why: vue-tsc patches the JavaScript `tsc` to add `.vue` files and has no TypeScript 7 mode (3.3.12
detects `@typescript/typescript6` and patches the `tsc.js` behind it); typescript-eslint 8.71 declares
`typescript >=4.8.4 <6.1.0` and needs the checker in-process; hey-api imports `typescript` for its
printer. Every peer named `typescript` therefore resolves to the compatibility package, and nothing
imports TypeScript 7.

`packages/api-runtime/tsconfig.generated.ts7.json` is `tsconfig.generated.json` with its own output and
build info, for that package's own TypeScript 7 build; the Vue packages build `tsconfig.generated.json`
with vue-tsc. A build info written by one compiler version is out of date for the other, so one shared
project would be rebuilt, with everything that references it, on every run.

Editors: the TypeScript 7.0 release notes say Vue projects keep TypeScript 6 in the editor for now
(VS Code: "Disable TypeScript 7 Language Server"). `node_modules/typescript` here is the compatibility
package, which has no `lib/tsserver.js`, so do not point `typescript.tsdk` at it.

An application's `web/` uses the same two catalog entries, the same override, `tsc` for its Node
configs and `vue-tsc --build` for its app project.

**When the 6 goes** (all three, then `typescript` becomes `7.x` and `@typescript/native`,
`@typescript/typescript6`, the override and `tsconfig.generated.ts7.json` go):

1. typescript-eslint: a release whose `typescript` peer range includes 7 with type-aware rules on
   the native compiler. Today 8.71.2 (latest) and the 8.71.3 canaries still declare `<6.1.0`; the work
   is the draft PR typescript-eslint#12803 (`projectService.EXPERIMENTAL_backend: 'native'`, built on
   the TypeScript **7.1** API; tracking issue #10940).
2. vue-tsc (Vue language tools): a release that type-checks `.vue` files on TypeScript 7. Today
   3.3.13 (latest) still requires the TypeScript 6 API; the TypeScript 7.0 release notes say Vue
   tooling stays on 6 until 7.x has a stable API.
3. TypeScript 7.1 (or later) with the programmatic API those two build on; `next` is 7.1.0-dev today.
   @hey-api/openapi-ts must then also work without the TypeScript 6 API (0.99.0 imports it).

## Extending the presets from another repository

An application that consumes the packages with `link:` extends the presets by package name, not by a
relative path to this checkout (a relative path breaks when either repository moves):

```jsonc
// web/tsconfig.app.json
{
  "extends": "@seroni/nuxt-ui/tsconfig.base.json",
  "compilerOptions": { "tsBuildInfoFile": "./node_modules/.tmp/tsconfig.app.tsbuildinfo", "types": ["vite/client"] },
  "include": ["src/**/*.ts", "src/**/*.vue"],
  "exclude": ["src/api/*/client/**", "src/api/*/core/**"],
  "references": [
    { "path": "./tsconfig.generated.json" },
    { "path": "./node_modules/@seroni/api-runtime/tsconfig.generated.json" }
  ]
}
// web/tsconfig.generated.json (the hey-api client folders, exception 1 below)
{
  "extends": "@seroni/nuxt-ui/tsconfig.generated-client.json",
  "compilerOptions": { "outDir": "./node_modules/.tmp/generated", "tsBuildInfoFile": "./node_modules/.tmp/tsconfig.generated.tsbuildinfo" },
  "include": ["src/api/*/client/**/*.ts", "src/api/*/core/**/*.ts"]
}
```

`tsBuildInfoFile`, `outDir` and `include` are always yours: a relative path in a preset would resolve
inside the package. A project reference is a path (TypeScript has no package-name form), so the
runtime's generated-client project is reached through your own `node_modules`, which is the same
location for every checkout layout. `packages/ui/test/tsconfig-presets.test.ts` builds such a consumer
(with symlinks, as `link:` makes them).

**Pitfall: that reference does not cover an import of the runtime.** TypeScript resolves an import of a
linked package to its real path (`<checkout>/ui/packages/api-runtime/src/...`), not to the
`node_modules/...` path, and a project reference covers only the files its own `include` matches at the
path it was given. A consumer that imports `@seroni/api-runtime` therefore compiles the runtime's
generated client under the application's settings, and `exactOptionalPropertyTypes` reports 12 errors in
the hey-api `client/` and `core/` folders. Reference the project by its real path as well (or instead,
when the application imports the runtime), for example from a small script that writes or checks the path
with `fs.realpathSync("node_modules/@seroni/api-runtime")`:

```jsonc
"references": [{ "path": "../../flowcatalyst-framework/ui/packages/api-runtime/tsconfig.generated.json" }]
```

The same test covers both cases: a consumer importing `createApiRuntime` fails through the
`node_modules` reference and builds cleanly through the real path. The canonical settings file is
`packages/api-runtime/tsconfig.base.json`; `ui/tsconfig.base.json` and `@seroni/nuxt-ui/tsconfig.base.json`
both extend it.

## Strict TypeScript: exceptions

The settings are `tsconfig.base.json` (the platform SPA's plus `exactOptionalPropertyTypes` and
`verbatimModuleSyntax`, `strictTemplates`). A project may add settings, never relax one, except:

1. **hey-api's bundled fetch client** (the `client/` and `core/` subfolders of a generated folder,
   hey-api 0.99.0) is its own project reference without `exactOptionalPropertyTypes`
   (`packages/api-runtime/tsconfig.generated.json`, `apps/gallery/tsconfig.generated.json`; the U0
   sample still excludes its whole folder, `samples/openapi/tsconfig.api.json`): it passes
   `T | undefined` to `x?: T` in 12 places. The generated `types.gen.ts`, `sdk.gen.ts`, `zod.gen.ts` and
   `client.gen.ts` compile with the flag on. Because the packages are consumed as source, every project
   that imports `@seroni/api-runtime` references its `tsconfig.generated.json`, so the runtime
   files are read through their declarations instead of being compiled under the consumer's settings.
2. **The push reader core** (`packages/push/src/core.ts`) compiles without `noImplicitOverride`
   (`packages/push/tsconfig.app.json`, and `tsconfig.test.json` for the tests): it is copied verbatim
   into the platform's field-js and field-react-native, which do not set the flag, and its `PushError`
   declares `readonly cause?: unknown` over `Error`'s. As with the generated client, the packages are
   consumed as source, so every project that imports `@seroni/nuxt-ui` (which exports the push
   composables) references `packages/push/tsconfig.app.json` (declarations only), and the core is read
   through its declarations instead of being compiled under the consumer's settings. From another
   repository: `{ "path": "./node_modules/@seroni/push/tsconfig.app.json" }`, or by the real path
   when the imports resolve there (the pitfall above). `packages/push/tsconfig.app.ts7.json` is the same
   project for that package's own TypeScript 7 build.
3. `vueCompilerOptions.dataAttributes: ["data-*", "aria-*"]`: `strictTemplates` reports any attribute
   that is not a declared prop of a component as unknown, including `aria-label` falling through to a
   Nuxt UI button. Only `data-*` and `aria-*` pass; any other unknown prop or event is still an error.

`allowArbitraryExtensions` (on) and the `*.vue` shim (`src/env.d.ts`) are not relaxations: they let
typescript-eslint, which has no Vue support, read Nuxt UI's `.d.vue.ts` declarations and see the
application's own `.vue` files as components; `vue-tsc` resolves `.vue` files itself.

With `exactOptionalPropertyTypes`, a value bound with `v-model` must not be able to hold `undefined`
when the Nuxt UI prop is `modelValue?: T` (form state holds `""`, not `undefined`); `UTable`'s
`v-model:sorting` cannot be typed at all (the prop excludes `undefined`, the event includes it) and is
split into `:sorting` and `@update:sorting`; `UCheckbox` emits `boolean | "indeterminate"`.

## Rules the lint enforces

No `any`, no casts, no non-null assertions, exhaustive switches, no floating promises; typed props,
emits and refs in every component; no `v-html`; no static `style` attribute in a template; no
PrimeVue, Pinia, axios or ofetch; no `@nuxt/ui` `Banner`/`Splitter` components or the `color-mode`
components (they break the strict CSP; the gallery's probes are the exception); `localStorage` and
`sessionStorage` (bare or as `window.` properties) only in `useLocalState`, tests and scripts.

Two lint settings for `.vue` files: `@typescript-eslint/no-useless-default-assignment` is off (it reads
`defineProps`' return type, where every prop is required, and calls each reactive-props-destructure
default useless) and `vue/require-default-prop` is off (an absent optional prop is meaningful under
`exactOptionalPropertyTypes`). Types shared by components live in `.ts` modules (`src/types.ts`): the
type-aware lint sees a `.vue` import only through the `*.vue` shim, so a type exported from a `.vue`
file is unreadable to it.
