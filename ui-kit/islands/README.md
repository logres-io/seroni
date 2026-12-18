# Islands

Scripts that the server-rendered UI loads beyond Datastar, for the components that need them
(`docs/contracts/server-rendered-ui.md` section 2 rule 5 and section 4). The built files live in
`java/seroni-ui/src/main/resources/fw-ui/`, the single source for the Java module and (copied by
`go/internal/conformance/sync-shared.sh`) the Go module `go/ui`. Each file travels with its licence
notice there; the Go tests pin each file's sha256.

| File in `fw-ui/` | What it is | Source here | sha256 |
|---|---|---|---|
| `fc-code-editor.js` | CodeMirror 6 (JSON, YAML) as the `<fc-code-editor>` element | `codemirror/` (esbuild bundle) | `409b5b50e1544b21cbc07b7d5a9bd36c8ac9fe2e5cbd29cf904b683278b49367` |
| `LICENSE-codemirror.md` | licences of every package bundled into `fc-code-editor.js` | written by the same build | `f0a81fc1e83230c619368ff2edf4e99c61452481c1e3729afa33e64588e75dea` |
| `fc-diagram.js` | the `<fc-diagram>` element, which loads `mermaid.min.js` on the first diagram | the file itself (hand-written, no build) | `a2e44d19efabcc50964f8fbaeb7da7d43e3c553864e3bb94ba185c75ca23945c` |
| `fc-push.js` | the `<fc-push>` element (`components/push-listener.md`): a page that updates the moment a push arrives | `push/` (esbuild bundle of its `src/` and `ui/packages/push/src/core.ts`; first-party code only, so no licence notice) | `dc9369c2148d596f333cc003f87579fb21119d19a5ca980411ee8e6b273c7d2f` |
| `mermaid.min.js` | Mermaid 12.3.0, `dist/mermaid.min.js` of the npm package, unmodified | none (vendored) | `336df803d87a38b70a01e736e666c8f7601d2ce42f5e47c8fafe5d721074b9a3` |

`fc-webauthn.js` (the FlowCatalyst platform's passkey glue) is not here: it is platform code and the
platform serves it as an extra file of its own `assets` instance.

## Rebuilding `fc-code-editor.js`

Only when upgrading a pinned version (edit the exact versions in `codemirror/package.json`). Needs
Node and npm; the build is reproducible for the pinned versions (rebuilt 2026-12-03 from the
lockfile, same sha256 as the table).

```sh
cd ui-kit/islands/codemirror
npm ci
npm run build          # writes fw-ui/fc-code-editor.js and fw-ui/LICENSE-codemirror.md
```

Then update the sha256 in this table, in `go/ui/assets` (`CodeEditorSHA256`) and in the Java
assets test, and run `make -C go go-sync-shared` so the Go copies follow.

## Rebuilding `fc-push.js`

After a change to `push/src/` or to the push reader core (`ui/packages/push/src/core.ts`, which the
bundle holds unchanged: a test of the SPA package and this bundle read the same file). Needs Node
and npm; the build is reproducible for the pinned versions in `push/package.json`. The build fails
if anything from `node_modules` would enter the bundle: the file is first-party code only, which
is why it has no licence notice.

```sh
cd ui-kit/islands/push
npm ci
npm run typecheck
npm test               # vitest: the element against an in-test gateway
npm run build          # writes fw-ui/fc-push.js
```

Then update the sha256 in this table and in `go/ui/assets` (`PushSHA256`), and in the Java and
Rust asset pins once those modules serve the file, and run `make -C go go-sync-shared` so the Go
copy follows.

A browser check of the built file was run by hand on 2026-12-18; it is not part of a build. It
loaded the element with Datastar under the kit's page policy in headless Chrome, against a small
gateway that speaks the push wire. With the gateway's origin in `connect-src` and the page's origin
allowed at the gateway: one fetch of the fragment on `subscribed`, one per push, one for a burst of
twenty; the ticket request same-origin with the session cookie, no cookie sent to the gateway; the
stream ended when the element was removed. Without the origin in `connect-src`, and again with the
page's origin not allowed at the gateway: one console warning, no subscription, the fragment still
fetched (the fallback), and the element recovered by itself once the origin was allowed.

## Replacing Mermaid

```sh
npm pack mermaid@<version>      # in an empty directory
tar -xzf mermaid-<version>.tgz package/dist/mermaid.min.js package/LICENSE
```

Copy `package/dist/mermaid.min.js` to `fw-ui/mermaid.min.js` and the licence text into
`fw-ui/LICENSE-mermaid.md`, record the new sha256 here and in `go/ui/assets` (`MermaidSHA256`),
then run `make -C go go-sync-shared`.

## Datastar

`datastar.js` is Datastar 1.0.5 from
`https://cdn.jsdelivr.net/gh/starfederation/datastar@1.0.5/bundles/datastar.js`, unmodified, sha256
`7380e0344b7f937d80ad70ededa1c28578173157ee4748be1850991491d911fd` (contract section 4 rule 2).
