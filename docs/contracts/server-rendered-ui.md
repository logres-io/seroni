# Contract: server-rendered UI (Java `framework-ui`, Go `go/ui`, TypeScript `@seroni/views`, `@seroni/kit`, `@seroni/ui`)

Written 2026-11-02 from the Java module as built (M-UI, 2026-10-16) and the platform's templ port, with the
owner's rulings of 2026-11-02 (section 14). **Owner ruling 2026-11-17: this is the frameworks' default UI**, the
Go implementation first; the shared Nuxt UI package (`docs/go/ui.md`) is the second option. (It reverses the
ruling of 2026-10-14, repeated here on 2026-11-02, that the Nuxt UI package was primary and this module the
optional one.) It is still a module an application chooses, and it needs no JavaScript build. Java renders with JTE (`framework-ui`), Go with templ (module `go/ui`). Both render the same
markup from the same specs, and are held to it by the same fixtures. *Amended 2026-12-04:* the design tokens are a
stable contract, with an application theme and an optional per-client override (section 18). *Amended
2026-12-18:* a page can update the moment a push arrives, by listening at the platform's push gateway from the
browser (section 21).

## 1. Shape

| Part | Java | Go |
|---|---|---|
| Components | `kit.Kit` (JTE templates in `src/main/jte/kit`), `kit.Props` | package `kit` (templ) |
| Escaping and expression values | `kit.Markup` | package `kit` (`ID`, `Signal`, `Path`, `URL`, `Attrs`, ...) |
| Static files | `UiAssets`, `UiModule` | package `assets` |
| Pages and answers | `Views`, `Patches` | package `views` |
| Page policy | `ViewCsp` | `views.CSP` |
| Datastar wire | `framework-http` `http.datastar` (http contract section 10) | package `ds` (same section) |
| Flash after a redirect | `Views.page(..., flashes)` + section 9 | package `views` (section 9) |
| Compression | not built | package `compress` and `assets.WithCompression`, opt-in (section 12) |

The Go module's packages that are plain `net/http` (`kit`, `ds`, `assets`, `views`, `compress`, `htmlnorm`,
`md`) do not import the framework's lifecycle or router, so an application that is not built on the framework
(the FlowCatalyst platform, ruling R1) can use them. One package (`go/ui/fwui`) wires them into `fw` and `httpfw`.

**TypeScript** (*added 2026-12-18*; owner: TypeScript is a full peer and takes this whole contract, built in steps).
Built (2026-12-18): `@seroni/i18n` (section 10's words, `conformance/i18n`), `@seroni/theme` (section 18's tokens,
values, theme files and client themes, the three `conformance/ui-theme` files), `@seroni/views`, which holds what Go
keeps in `kit`'s escaping helpers, `ds`, `assets`, `views` and `compress`, `@seroni/kit` (the components, section 2,
with Markdown, section 11, and the long-run, workflow and push-listener components), `@seroni/ui` (the wiring into an
application, Go's `fwui`, with the live bridge and section 21) and `@seroni/admin-ui` (the
[admin pages](admin-ui.md)):

| Part | TypeScript (`@seroni/views`) |
|---|---|
| Rendering and escaping | `h(tag, attrs, ...children)`, `fragment`, `withContext`, `render`, `escapeHtml`, `safeUrl`; `raw` is the one unescaped path |
| Expression values | `id`, `signal`, `signalAttr`, `path`, `isLocalPath`, `validRecordId` |
| Static files | `Assets.load({prefix, files, compression})`, `url`, `serve`, `routes` |
| Pages and answers | `Views.create(assets, {look, ...})`, `page`, `stream`, `live`, `seeOther`, `flashCookie`, `Patches` |
| The seam of section 5 rule 7 | `Look` (a look is required: the kit's is `kitLook` of `@seroni/kit`, with the kit) |
| Page policy | `pagePolicy({scriptHashes, imageSources, connectSources, loopbackConnectSources})` |
| Datastar wire | `patchElementsEvent`, `patchSignalsEvent`, the self-removing helpers, `readSignals`, `isDatastar` |
| Compression | `compression()` (an `@seroni/http` middleware) and `Assets.load({compression: true})` |

Components are plain functions with typed props that return markup built with `h()` (owner ruling 2026-12-18: no
JSX or TSX, which Node cannot load, and no tagged templates). Markup renders lazily against a `RenderContext` (the
request's locale and words, and typed values a look puts there such as the sprite's URL), as a templ component
reads Go's context. A refusal (section 3 rule 6) is a thrown `RenderRefused`; `page` and `stream` render the whole
answer before anything is sent. The static files are byte copies, under `src/assets`, of the shared files in
`java/seroni-ui/src/main/resources/fw-ui` (the list `go/internal/conformance/shared-files.txt` copies for Go), and a
test fails when a copy differs. The wire bytes, the policy's accepted and refused sources, the negotiation table and
the asset answers are tested against Go's expected values, on Node and on Bun. Every fixture directory of
`ui-kit/fixtures` is rendered by `@seroni/kit`'s conformance test, which fails on a directory without a renderer, so
TypeScript has no `NOT_YET` list.

## 2. Components

1. The reference is `ui-kit/components/<name>.md` (purpose, props, variants and states, markup, behaviour,
   accessibility) and `ui-kit/theme/tokens.css` (its token names are listed in `ui-kit/theme/tokens.json`,
   section 18).
2. **Every spec with a fixture directory has a renderer in both implementations.** A renderer passes when its
   output for every case in `ui-kit/fixtures/<name>/` equals the golden HTML after the normalisation of
   `ui-kit/fixtures/README.md`. Props are decoded strictly (an unknown property fails the case) and every slot a
   case fills must appear in the output.
3. Coverage is checked both ways: a fixture directory without a renderer fails, and so does a renderer without a
   fixture directory. A temporary `NOT_YET` list may name fixture directories without a renderer; it must be empty
   when a phase that adds components is closed.
4. A new component gets its spec and its fixtures **before** any renderer. The golden HTML is written by hand from
   the spec, never generated from a renderer.
5. Components that need a script beyond Datastar (an *island*: the code editor, the diagram, the push listener)
   name the asset in their spec. The page that uses them lists it (section 6, rule 5); the component itself emits
   no `<script>`. The push listener's script is loaded by every document of a module that has a push gateway
   (section 21 rule 6).

## 3. Escaping, and values that become code

1. Every text and attribute value is HTML-escaped (`& < > " '`).
2. A map of extra attributes escapes its values, skips a null or `false` value, writes `true` as a bare
   attribute, and **refuses** a name that is not `[A-Za-z_][A-Za-z0-9_.:-]*` or that starts with `on` (any case).
3. The values of `href`, `action`, `formaction`, `src` and `xlink:href` pass through the URL check: characters
   up to `0x20` and `0x7f` are ignored when finding the scheme (the part before the first `:` that comes before
   any `/`, `?` or `#`); no scheme, or `http`, `https`, `mailto`, `tel` (any case), keeps the URL; anything else
   (`javascript:`, `data:`, `vbscript:`, ...) becomes `about:invalid#blocked`.
   *Amended 2026-11-09:* the one `data:` URL the kit writes is the app shell's brand logo
   (`app-shell.md`, Brand): the kit builds `data:image/svg+xml;base64,...` itself from the `logoSvg` prop, for
   an `<img src>` only, so no caller-supplied URL bypasses the check (the brand's `logoUrl` still passes it).
4. Datastar attribute values are code. An id, a signal name or a path that enters an expression is validated and
   refused: id `[A-Za-z][A-Za-z0-9_-]*`, signal `[A-Za-z][A-Za-z0-9]*` (its attribute form is kebab-case, a `-`
   before each capital that follows a lower-case letter or digit, then lower-cased), path `/[A-Za-z0-9/_-]*` not starting with `//` (*amended 2026-11-02:* `//host` would fetch from another host; Java's
   `Markup.path` accepted it).
   User data goes into plain attributes (`data-id`) and is read with `el.dataset`, never written into an
   expression.
5. An unknown variant or size is refused, never replaced by a default.
6. Refused means: Java `IllegalArgumentException`, Go a panic with a message naming the rule, both while
   rendering, so the request fails with 500 and nothing half-written is sent. (Go: a templ component's panic is
   recovered by the framework's handler; `views` renders into a buffer before writing.)
7. The only unescaped paths are the explicit raw API (Java `Markup.raw`, Go `templ.Raw` wrapped by
   `kit.Raw`, TypeScript `raw` of `@seroni/views`, which the lint rule `raw-html` reports at every call outside
   that package unless a `seroni-lint-ignore raw-html` gives the reason) and fixture slots. Markdown (section 11) is sanitised before it is raw.

## 4. Static files

1. Served under a prefix, default `/fw-ui/`; the Go `assets` handler takes the prefix as an option, so an
   application mounted elsewhere (the platform: `/ui/assets/`) keeps its paths.
2. Files: `kit.css` (the Tailwind build of `ui-kit/theme`, committed), `datastar.js` (1.0.5, vendored, its sha256
   pinned in a test: `7380e0344b7f937d80ad70ededa1c28578173157ee4748be1850991491d911fd`), `lucide-sprite.svg`
   (the `ui-kit/icons` sprite), and the islands: `fc-code-editor.js` (CodeMirror 6), `fc-diagram.js`,
   `mermaid.min.js` (12.3.0) and, *added 2026-12-18*, `fc-push.js` (the `<fc-push>` element of section 21:
   first-party code only, built by `ui-kit/islands/push`). Each third-party file travels with its licence notice,
   and each island has a pinned sha256 (`ui-kit/islands/README.md`).
3. `url(name)` = `<prefix><name>?v=<first 12 hex of the sha256>`; an unknown name is refused.
   The sprite's URL for `<use href>` is `<prefix>lucide-sprite.svg` (no `?v`, the fragment follows).
4. `ETag` = `"` + the first 32 hex of the sha256 + `"`. `If-None-Match` matches on `*`, the tag, or `W/` + the
   tag (comma-separated list): `304` with the `ETag` and `Cache-Control`, no body.
5. `Cache-Control`: with `?v` present `public, max-age=31536000, immutable`; without
   `public, max-age=3600, must-revalidate`.
6. Content types: `.css` `text/css; charset=utf-8`, `.js` `text/javascript; charset=utf-8`, `.svg`
   `image/svg+xml`. An unknown file is `404`.
7. The sprite also answers at `/icons/lucide-sprite.svg` (the path the specs and fixtures use).
8. Each file is read once at start-up; a missing file fails start-up.
9. Every icon name a component or a page uses must exist in the sprite (a test).

## 5. Pages: one template, a full document or a patch

1. The page content is wrapped in `<div id="fw-page">`; the flash stack has the id `flash-stack`.
2. A request with `Datastar-Request: true` (case-insensitive value) gets a `text/event-stream` answer whose one
   `datastar-patch-elements` event carries the wrapped content in the default mode (morph by id). **A Datastar
   answer is always `200`** (Datastar applies no other status), and carries no CSP header (it is not a document).
3. Any other request gets the full document with the given status (`200`, or `422` for a re-rendered form):
   - `<html lang>` (the request's resolved locale, [i18n.md](i18n.md); `en` without a resolver) with the theme attributes (section 10) and, with a shell, the shell attributes;
   - a head with the title (page title + the configured suffix), the stylesheet `url("kit.css")` (then, when
     configured, the application's theme and the client's stylesheet, section 18 rule 8), Datastar
     `url("datastar.js")` as `<script type="module">`, and the page's island scripts (section 6 rule 5);
   - with a shell: the app shell (section 7) around the flash stack and the content; without one:
     `<main class="mx-auto max-w-xl p-[24px]">` around the flash stack and the content;
   - the session-expired listener (section 8) when a login is configured;
   - no inline `<script>`, no `<style>` element, no `on*` attribute.
4. Document headers: `Content-Security-Policy` (section 6), `Cross-Origin-Opener-Policy: same-origin`,
   `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `X-Content-Type-Options: nosniff`,
   `Cache-Control: private, no-cache`, unless the handler set `Cache-Control: no-store` before the page was
   answered: that is kept (section 20).
5. The same template yields the same fragment both ways (a test renders one page as a document and as a patch and
   compares the `#fw-page` element).
6. Flash messages given to a document render into its flash stack (section 9); a Datastar answer ignores them and
   patches a message instead (section 6, `flash`).
7. *Amended 2026-11-13 (owner ruling):* an application may render its documents with **its own copy of the
   kit** instead of the module's. What the copy supplies is six things, which the page layer asks of it: the
   **stylesheet** (an asset name, linked first), the **render context** (what its components read from the context,
   the module's kit puts the icon sprite's URL there), the **`<html>` attributes** for the request (the theme's
   and, with a shell, the shell's), the **wrapper of a document without a shell** (the bare `<main>` of rule 3 is
   the module kit's), the **flash stack** with the id `flash-stack`, and **one flash message**; plus, optionally, the
   application's own **shell component**, a function of the request whose children are the flash stack and the page
   (section 7 is then the copy's, not the module's). What stays the module's: the document skeleton (the doctype,
   `<html lang>`, the head's title, the Datastar script and the island scripts, the body and its session-expired
   listener), the page policy and the document headers (rule 4, section 6), the flash cookie (section 9), the
   `fw-page` wrapper and the patches (section 6); the flash types (kind and message) are shared by the module's kit
   and the copy. An application may also link **further stylesheets**, by asset name, after the look's own, in the
   order given and once each; each must be a CSS asset, and a stylesheet that is no asset is an error at build, as is
   a look whose stylesheet is no asset. Go: `views.WithLook(look.Look)` (the interface and `look.Flash` are in the
   leaf package `go/ui/look`; the module's kit is `kit.Look`, the default), `views.WithShellComponent`,
   `views.WithStylesheets`; giving `WithShell` and `WithShellComponent` together is an error. **With none of these
   options the output is unchanged, byte for byte** (Go `views/golden_test.go`). Go has it built as of this date;
   the Java module (`framework-ui`) does not, and has no such options.

## 6. The page policy and the answer helpers

1. CSP, exactly (hashes optional, each `sha256-`, `sha384-` or `sha512-` + base64, given without quotes, a
   malformed one refused at build):
   `default-src 'self'; script-src 'self' 'unsafe-eval'[ '<hash>']...; style-src 'self'; style-src-attr
   'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri
   'none'; form-action 'self'; object-src 'none'`
   (`'unsafe-eval'`: Datastar compiles expressions with `Function`; `style-src-attr`: a few kit `style`
   attributes. Nothing else is relaxed.)
   *Amended 2026-11-12 (owner ruling):* an application may name **extra image sources**, for images it loads from
   another host (a map's tiles from `https://tile.openstreetmap.org`, which `img-src 'self' data:` blocks). They
   follow `data:` in `img-src`, in the order given, a duplicate kept once:
   `img-src 'self' data:[ <source>]...`. Every implementation of this contract offers it (Go:
   `views.WithImageSources(sources...)`, through `fwui.WithViews`, and `views.CSPWithImageSources(hashes,
   sources)`; Java: `Views.Builder.imageSource(source)` and `ViewCsp.policy(hashes, sources)`); Go and Java have
   it built as of this date, and the Rust implementation has no server-rendered UI yet, so it takes this rule
   with the module. A source, after ASCII upper case is lowered, is an `https` origin, `https://host` or
   `https://host:port`, optionally with one leading wildcard label (`https://*.example.org`): host labels of
   letters, digits and hyphens, a port of 1 to 65535 without a leading zero, nothing after the authority (no
   path, query or fragment, not even a trailing `/`), no user-info; so never a bare `*`, a bare scheme
   (`https:`), `data:`, `blob:`, `http`, a keyword (`'self'`), whitespace, quotes, commas or semicolons. Any other
   source is refused at build, as a malformed hash is. **With no extra sources the policy is unchanged, byte for
   byte.** Every implementation
   tests the same list of accepted and refused sources, written out in its own tests (Go
   `views/views_test.go`, Java `ViewsTest`; a new implementation copies the list).
   *Amended 2026-12-18 (owner ruling, section 21 rule 5):* an application may also name **extra connect
   sources**, the origins a script of the page may send requests to. The one use is the platform's push gateway.
   They follow `'self'` in `connect-src`, in the order given, a duplicate kept once:
   `connect-src 'self'[ <source>]...`. A connect source follows the rule of an image source to the letter (the
   same accepted and refused lists, tested in the same way), and the option has the same shape (Go:
   `views.WithConnectSources(sources...)` and `views.CSPWithSources(hashes, imageSources, connectSources)`;
   `fwui.WithPushGateway` adds the gateway's origin itself). With no connect sources the policy is unchanged,
   byte for byte. Only `img-src` and `connect-src` can be widened; there is no such option for any other
   directive.
   *One more form, for local development (owner ruling 2026-12-18, section 21 rule 5):* when the application
   says so, a connect source may also be plain `http` on a loopback host: `http://localhost` or
   `http://127.0.0.1`, with an optional port of 1 to 65535 and nothing after
   (`^http://(localhost|127\.0\.0\.1)(:[1-9][0-9]{0,4})?$` after ASCII upper case is lowered). It is a second,
   explicit option beside the list (Go: `views.WithLoopbackConnectSources()` and
   `views.CSPWithLoopbackSources(hashes, imageSources, connectSources)`), modelled on the plain-HTTP cookie
   option: the application's wiring sets it from its environment, for `local` and `test` only, and the views
   module never reads the environment. Without the option such a source is refused, with a message that names
   the option. With it, every other plain-`http` source is still refused: another host, a wildcard, a path, and
   `http://[::1]`. A policy cannot name an IPv6 address: Chrome reports "contains an invalid source ... It will
   be ignored" and blocks the request, so a platform that listens on `[::1]` is named as `localhost`. An image
   source is never plain `http`. The accepted and refused lists are in Go's `views/views_test.go`
   (`TestLoopbackConnectSourcesAreTakenOnlyWithTheOption`); a new implementation copies them.
   *Amended 2026-12-24 (owner ruling):* a document that loads `fc-code-editor.js` or `fc-diagram.js` (named for the
   page or for every document) has `style-src 'self' 'unsafe-inline'`; every other document keeps `style-src
   'self'`, byte for byte. CodeMirror writes its layout, and Mermaid the colours of its drawing, as a `<style>`
   element that neither can do without: under the plain policy the editor had no form and a diagram was black
   shapes. There is no option: naming the script is the option. A page that shows an editor or a diagram only in a
   later patch names the script too, which it had to do already for the script to run.
2. The answer helpers (Java `Patches`, Go `views.Patches`), each one `datastar-patch-elements` event unless said:
   `outer(content)` (morph by root ids), `page(content)` (the wrapped page), `replace(selector, content)` (mode
   `replace`: remove and insert, for a modal dialog the answer closes), `inner`, `append`, `prepend`,
   `remove(selector)`, `focus(id)` and `closeDialog(id)` (a self-removing `<span hidden data-init="...">` appended
   to `body`, never a `<script>`), `flash(kind, summary, detail)` (appends a flash message to `#flash-stack`),
   `signals(map)` (`datastar-patch-signals`).
3. Added 2026-11-02 (from the platform's port), both implementations: `redirect(path)` and `replaceURL(path)`, by
   the same self-removing element (`window.location.assign(...)`, `history.replaceState(...)`); the path must be
   local (section 8 rule 3), otherwise the helper refuses it.
4. A handled Datastar request answers `200` with at least one patch. An expected failure (validation, a use-case
   refusal) patches the error where it belongs or flashes it (`error`). Mutating actions are sent with
   `{retryMaxCount: 0}` so a failure is not resubmitted.
5. A page names its island scripts by asset name (Go: `views.WithScripts("fc-code-editor.js")`, Java: the
   `page` overload taking scripts); each becomes `<script type="module" src="url(name)">` in the head. Only module
   assets can be named. *Added 2026-12-18:* an implementation may also name scripts that every document loads,
   after Datastar and before the page's own, each once (Go: `views.WithDocumentScripts(names...)`); section 21
   rule 6 uses it for `fc-push.js`.

## 7. The shell

The application supplies a function from the request to the shell props (`AppShell`: logo link, navigation groups
and items with the current item, the user (name, email, initials), version, profile and reset-password links,
the sign-out action, the theme). The module fills in the theme from the cookies. Nothing in the module names an
application path; every link in the shell comes from those props.

The navigation has two levels. A group without a label is pages at the top level. A group with a label is a
**section**: a button with an icon (`Icon`, `folder` by default) and the label, which opens and closes its
pages. One section is open at a time. On load the open section is the one that holds the current page; for a
page in no section it is the one the person last left open (cookie `fc_nav`), else the first. On the collapsed
sidebar a section is its icon, which opens a fly-out of its pages. The server renders all of this (which
section is open, the collapsed class, the navigation's scroll offset from `fc_nav_scroll`), so nothing moves
when the page's scripts start. The views fill `NavOpen` and `NavScroll` from the cookies. The full rules are
`ui-kit/components/app-shell.md`.

## 8. Sessions, CSRF and form posts

1. **Session expiry.** When a login is configured (`sessionExpiredLogin(path)`), the document carries a listener
   that, on a Datastar fetch answered `401`, navigates to `<path>?returnTo=<current path and query,
   percent-encoded>`. *Fixed 2026-11-02:* the parameter is `returnTo` (sessions contract 4.1); both kits sent
   `redirect`. An application with its own sign-in (the platform) may name the parameter (Go:
   `views.WithLogin(path, param)`).
2. **Form posts (ruling R2; amends sessions contract 7.2 rule 5).** A route the application declares as a form
   route (Java: a route option; Go: `httpfw.AcceptForms()`) also accepts `application/x-www-form-urlencoded` and
   `multipart/form-data` bodies on cookie-authenticated requests. The provenance rules 1 to 4 of 7.2 are unchanged
   and still apply. Bearer requests are unaffected. Routes not declared keep the JSON-only rule.
3. A local path (for `returnTo`, `redirect` and `replaceURL`, which carry user-visible paths with queries) starts
   with a single `/`, does not start with `//` or `/\`, and has no control characters or `\`.
4. Native form posts: a re-rendered form answers `422` with the page; success answers `303` to a local path with
   the flash cookie (section 9). Go: `Views.SeeOther(w, r, path, flashKey)`; a Datastar request cannot follow a
   `303`, so it gets the flash cookie and a `redirect` patch (`200`) instead. Java: the same helper (GU3).
5. Login pages are not part of the module.

## 9. Flash after a redirect

1. The cookie `fw_flash` holds a **key**, never message text: the application maps keys to messages
   (kind, summary, detail) in code. Setting a key that is not registered is refused (an error, no cookie); an
   unknown key read from a cookie renders nothing.
2. Set on the `303`: `Path=/`, `HttpOnly`, `SameSite=Lax`, `Max-Age=60`, `Secure` unless the request is plain
   HTTP in `local` or `test`. The value is the key, `[a-z0-9-]{1,64}`, otherwise refused.
3. Read and cleared (`Max-Age=0`, same attributes) by the next document answer; the message renders in the flash
   stack.

## 10. Theme

Cookies `fc_theme` (`light`, `dark`, `system`; anything else is `system`), `fc_scheme` (`dark` when the browser
reported dark), `fc_sidebar` (`collapsed`), `fc_nav` (the key of the open navigation section, or `-` for
none) and `fc_nav_scroll` (the navigation's scroll offset in pixels). The document's `<html>` attributes follow
Java `Theme.htmlAttrs` and `Theme.shellHtmlAttrs`; where both set a class they are joined (Go: `kit.HTMLAttrs`;
a look of an application's own does the same). The theme menu and the navigation set the cookies themselves. The colours, sizes and shapes the theme picks
between are the design tokens of section 18.

## 11. Markdown

`markdown` renders CommonMark + GFM (tables, strikethrough, task lists, autolinks) with heading ids, then
sanitises with a user-generated-content policy that also keeps heading ids, `language-*` classes on `code`,
`text-align` on table cells, task-list checkboxes, and links with `http`, `https` or `mailto` only. Raw HTML in the
source is removed by the sanitiser. Go: goldmark + bluemonday (the platform's `md`). Java: an equivalent; the
`markdown` fixtures decide.

### 11.1 Ids from the content (owner ruling 2026-12-18)

Markdown from a user must not be able to carry the id of one of the page's own elements (the flash stack, a Datastar
patch target, a dialog): a live update or a `getElementById` would land on the user's element instead (DOM
clobbering, UI spoofing). As GitHub does, everything the content names is prefixed with `user-content-`, in all four
languages. The rules (stated with examples in `ui-kit/components/markdown.md`, "Ids from the content"):

1. Every `id` in the output starts with `user-content-`: the generated heading ids (`# Setup` is
   `id="user-content-setup"`; a repeat is numbered on the unprefixed id, then prefixed: `user-content-setup-1`) and
   every `id` from raw HTML that the policy keeps. The prefix is added always, once per rendering, even to an id that
   already starts with it; rendering the output of a rendering is not a goal.
2. Every `name` the policy keeps gets the same prefix (`name` on `map`).
3. An `href` on `a` or `area` that is a fragment alone (`#x`) becomes `#user-content-x`, the fragment prefixed as
   written; a link with anything before the `#`, and `#` alone, are unchanged. `usemap` on `img` follows the same rule,
   and each id in a table cell's `headers` is prefixed.
4. The prefix is applied after sanitising, to the values of the attributes the sanitiser kept, by a pass over parsed
   markup (never a pattern over the HTML text); the value is escaped as before, and nothing the sanitiser removed or
   refused comes back.
5. The page's own anchors to the content (a table of contents built from the headings; none exists yet) use the
   prefixed ids. The page's own ids never start with `user-content-`.

The policy that decides which ids, names, `usemap` and `headers` are kept is Go's (bluemonday's UGC policy plus the
additions above: `id` on any kept element, `name` on `map`, `usemap` on `img`, `headers` on `td` and `th`); the
fixtures `markdown/user-content-headings`, `user-content-raw-html` and `user-content-table-headers` decide. Built in Go
(`go/ui/md`, `prefixUserContent` over the sanitiser's tokens); Java, Rust and TypeScript to follow.

## 12. Compression (ruling R3; Go, Java, Rust and TypeScript)

Off by default; switched on in code (Go: `compress.Handler(next, ...)`; Java: `routes.use(ResponseCompression.middleware())`;
Rust: `router.use_middleware(seroni_http::compress::middleware())`; TypeScript: the `compression()` middleware of
`@seroni/views`).
Go has brotli and gzip. Java has gzip only: the JDK has no Brotli encoder, and the only one for the JVM ships native
binaries, which the framework does not take on; `br` is read in `Accept-Encoding` and treated as a coding that is not
available, so a request that allows only `br` (or refuses gzip) gets the identity body, never a `406`. Rust has brotli
(the `brotli` crate, pure Rust) and gzip (`flate2`), as Go. TypeScript has brotli and gzip from `node:zlib`, on Node and
on Bun (`compression()` of `@seroni/views`, an `@seroni/http` middleware; *added 2026-12-18*). When on: brotli or gzip chosen from
`Accept-Encoding` with q-values (brotli preferred on a tie, `identity;q=0` honoured), `Vary: Accept-Encoding` on
every answer it could have compressed, only for `text/html`, `text/event-stream`, `text/css`, `text/javascript`
and `image/svg+xml`, never when the answer already has a `Content-Encoding`, the encoder flushed on every flush
(so each SSE event reaches the browser), and an asset's `ETag` suffixed per encoding (`-br`, `-gz`). Static-assets
contract ruling 6 is amended: the SPA handler still does not compress.

The static files are compressed by the assets handler itself, also opt-in (Go: `assets.WithCompression()`, added
2026-11-03): each `text/css`, `text/javascript` and `image/svg+xml` file is compressed once per coding (Brotli 9,
gzip 9), by the first request that negotiates it, and kept for the life of the instance; a compressed body that is not
smaller than the file is not used. The answer has the coding, the variant's `ETag` (the suffix above) and its
`Content-Length`; `If-None-Match` matches the variant's tag or the plain tag (the `304` carries the tag that matched)
and never the other coding's; `Vary: Accept-Encoding` is on every answer for those files. The middleware passes such
an answer through, so the handler may still be wrapped by it, with the same answers. (Java: `UiAssets.withCompression()`,
gzip 9 only. Java's middleware answers a handler's own `ETag` conditional request after the handler, not before as Go
does: a `200` whose variant tag the request names becomes the `304` of that tag.) Rust: `Assets::with_compression(true)`, Brotli 9 and gzip 9 as Go; its middleware, like Go's, compresses each answer
anew and keeps nothing. TypeScript: `Assets.load({compression: true})`, Brotli 9 and gzip 9 as Go; its middleware
uses Brotli 5 and gzip 6 per answer, like Go's, and matches a variant tag in `If-None-Match` before the handler, as Go does.

## 13. Tests both implementations carry

Fixture conformance (section 2), an escaping suite (section 3, each rule), an **XSS sweep** (every string prop of
every fixture case replaced, one at a time, by a payload set; the render must refuse it or produce no `script` or
`img` element and no `on*` attribute; `markdown` may keep a sanitised `<img>`, as its spec allows, but never a
`script` or an `on*` attribute), the pages suite (section 5: document vs patch, headers, no inline script,
same fragment, escaping both ways, theme cookies, flash), the helpers (section 6: one event each, bytes per http
contract 10), assets (section 4: caching, 304, 404, alias, pins, every icon exists), the CSP builder, the local-path
check, the flash cookie and, for Go, compression. *Added 2026-12-04* (section 18): the token list against
`tokens.css`; the three `conformance/ui-theme` files; a theme served after the kit and one that fails the check
failing the build; a client's override reaching only that client's documents and stylesheet, a refused override
dropped whole, and nothing added (no link, no route, no call of the source) when the option is not used.
*Added 2026-12-18* (section 21): the tests of rule 11 there.

## 14. Rulings (owner, 2026-11-02)

- **R1.** The FlowCatalyst platform stops keeping its own copy of the kit and imports the Go module, as the last
  phase.
- **R2.** UI routes accept form posts (section 8 rule 2); the same change in Java.
- **R3.** Compression is an opt-in part of the Go module (section 12).
- **R4.** In scope: the platform's extra components (code editor, diagram, markdown, password input, secret
  reference input, permission-denied dialog, tab list, search select), the same components in Java's kit, the
  thirteen spec-only components (accordion, alert-dialog, avatar, card, dirty-form, dropdown-menu, hover-card,
  json-block, kbd, progress, radio-group, separator, tooltip) in both, and a Go server-rendered orders demo.
- **Taken here:** the Go module is its own Go module (`go/ui`), so templ, goldmark, bluemonday and brotli stay out
  of the core module; its Datastar adapter is the framework's own, to http contract section 10, not
  `datastar-go`.

## 15. Amendments to other contracts (2026-11-02)

- http section 10: signals are read from the `datastar` query parameter for `GET`, `HEAD` **and `DELETE`**
  (Datastar 1.0.5 sends a body only for other methods: `!["GET","DELETE"].includes(method)` in its bundle);
  a body above 1 MiB is refused `413`.
- sessions-and-login 7.2 rule 5: form routes, section 8 rule 2.
- static-assets-and-spa 12 ruling 6: section 12.
- *Added 2026-11-03* ([i18n.md](i18n.md)): every user-visible kit string is a `kit.` catalog message (the English text is unchanged); `local-time` formats with the page's `lang`, and `local-number`, `local-money`, `local-quantity` join the kit with their fixtures; flashes and field errors may come from the catalogs.

## 16. Components added 2026-12-03

The owner asked for the controls the docs site listed as missing from the server-rendered kit. Twelve specs and
fifteen fixture directories (68 cases) were written first, proved in the gallery, then rendered in both
implementations (section 2 rule 4).

| Spec | Fixture directories | Go | Java |
|---|---|---|---|
| `date-input.md` | `date-input` | `kit.DateInput` | `Kit.dateInput` |
| `time-input.md` | `time-input` | `kit.TimeInput` | `Kit.timeInput` |
| `number-input.md` | `number-input` | `kit.NumberInput` | `Kit.numberInput` |
| `tag-input.md` | `tag-input` | `kit.TagInput`, `kit.TagValues` | `Kit.tagInput`, `Kit.tagValues` |
| `file-upload.md` | `file-upload` | `kit.FileUpload` | `Kit.fileUpload` |
| `stepper.md` | `stepper` | `kit.Stepper` | `Kit.stepper` |
| `tree.md` | `tree` | `kit.Tree`, `kit.TreeItems` | `Kit.tree`, `Kit.treeItems` |
| `context-menu.md` | `context-menu`, `context-region` | `kit.ContextMenu`, `kit.ContextRegion`, `kit.OpenContextMenu` | `Kit.contextMenu`, `Kit.contextRegion`, `Markup.openContextMenu`, `Markup.showContextMenu` |
| `command-palette.md` | `command-palette` | `kit.CommandPalette`, `kit.CommandPaletteList` | `Kit.commandPalette`, `Kit.commandPaletteList` |
| `timeline.md` | `timeline` | `kit.Timeline` | `Kit.timeline` |
| `calendar.md` | `calendar` | `kit.Calendar`, `kit.ValidMonth`, `kit.ShiftMonth` | `Kit.calendar`, `Kit.validMonth`, `Kit.shiftMonth` |
| `chart.md` | `bar-chart`, `line-chart`, `sparkline` | `kit.BarChart`, `kit.LineChart`, `kit.Sparkline` | `Kit.barChart`, `Kit.lineChart`, `Kit.sparkline` (geometry in `ChartGeometry`) |

Rules that these components add to the contract:

1. **The server reads every value of a tag input's name**, splits each on commas, trims white space from the
   parts (the Unicode `White_Space` property) and drops empty parts and repeats (`tag-input.md`). Each
   implementation has the rule as a function (`kit.TagValues`, `Kit.tagValues`) that gives the same list for the
   same values. The entry posts under the same name as the tags, so typed text is not lost and the control works
   without script. The page's `max` is a convenience; the server enforces it.
2. **A file upload travels in the form** (`multipart/form-data`, a form route, section 8 rule 2), bounded by the
   route's body limit. What the page checks (`accept`, `maxBytes`) the handler checks again, and the bytes are
   untrusted. A direct upload to an object store by signed URL is **not built** for server-rendered pages: the page
   policy (section 6 rule 1: `connect-src 'self'`, `form-action 'self'`) does not allow it.
3. **A context menu is never the only way to reach an action** (`context-menu.md`): it cannot be discovered and
   iOS Safari opens none. Its items are `row-actions.md`'s, under that spec's rules.
4. **A chart is SVG the server draws, with the geometry of `chart.md`** in integer arithmetic, so every
   implementation produces the same picture to the digit; its numbers are always also in a table in the page. No
   chart library and no island is loaded for it. A series' colour is a class (`fc-chart-s1` to `fc-chart-s8`, the
   tokens `--fc-chart-1` to `--fc-chart-8`), never a `style` attribute.
5. **The calendar reads no clock.** The page passes `today` (the viewer's day is the page's to decide), and
   `month` is the only value that is refused when malformed; a month taken from a request is checked first.
6. Refused, as section 3 rule 5 refuses a variant: an unknown stepper orientation, timeline tone or calendar week
   start; a month that is not `YYYY-MM`; a calendar in link mode without an address function; a tag input without
   a name; a chart with more than eight series, with a series whose values do not match the categories, with a
   value that is not finite or beyond ±10,000,000,000, with a negative value when stacked, without a title, or
   with a size out of range.

**Where the implementations differ** (no fixture depends on any of these):

- A value absent in Go is the zero value and in Java `null`: `kit.ShiftMonth` returns `""` and `Kit.shiftMonth`
  `null` for a month it cannot shift. The calendar's address function is a `func(date string) string` in Go and a
  `Function<String, String>` in Java.
- The command palette's `data-filter-text` is lower-cased by the language's own function (`strings.ToLower`,
  `toLowerCase(Locale.ROOT)`), which differ on a few characters (a capital dotted İ, a final sigma). The
  multi-select has the same difference.

**Decisions the build made; the owner has not ruled on them:**

- Date and time are the browser's own inputs with the kit's input classes; the kit adds no date picker. The
  calendar is a separate component for a month whose days carry state.
- The tree is nested `<details>` and the context menu a popover of links and buttons: neither takes the ARIA
  `tree` or `menu` role, as the dropdown menu and row actions do not, because the roles promise arrow-key
  behaviour the kit does not add.
- Charts are limited on purpose: bars (side by side or stacked), lines (with an optional area) and a sparkline;
  one value axis that includes zero; at most eight series; nothing the user manipulates. A chart beyond that
  belongs to the SPA.
- The command palette opens on Ctrl+K and ⌘K by default (`noShortcut` turns that off).
- Three icons joined the sprite: `minus`, `folder`, `calendar`.

**Not built:** direct-to-store uploads, upload progress and previews; a range of days and more than one month in
the calendar; arrow-key navigation, checkboxes and drag and drop in the tree; horizontal bars, pies, a second
axis, a logarithmic axis and a tooltip of the kit's own in charts; recently used items and nested pages in the
command palette; a failed state and free-order steps in the stepper.

## 17. The long-run component (added 2026-12-04)

`long-run.md` (fixture directory `long-run`, 15 cases): one long-running operation's state, bar, count,
failure, result link and cancel button, for the long-running operations contract (section 18 there, which
holds its decisions). Go `kit.LongRun`, Java `Kit.longRun`, TypeScript `LongRun` of `@seroni/kit`; the
server-rendered modules over a run's view are Go `fwui.LongRuns`, Java `LongRunViews` and TypeScript `LongRuns` of
`@seroni/ui`. *Amended 2026-12-18:* the component has a second way to stay live,
gateway mode (rule 5 below, section 21 rule 7; fixture directory `long-run-push`, 7 cases). Rules 1 and 2 are
stream mode.

Rules it adds:

1. **The component opens its own stream** while the run is active, from an attribute: `data-live-url` holds the
   path and `data-init` reads it (`@get(el.dataset.liveUrl, {retry: 'always', retryMaxCount: Infinity})`), so the path never enters the
   expression. The path and the cancel path are local paths (the check of `autocomplete.md`'s `path`); anything
   else is refused.
2. **A patch of the component is a morph by its id** (`long-run-{run id}`), which leaves the live attribute as it
   was, so the stream is never opened twice. The server ends the stream after rendering a final state and answers
   `204` to a stream asked for a run that has ended.
   *Corrected 2026-12-24:* `retryMaxCount: Infinity` is needed beside `retry: 'always'`. Datastar 1.0.5 counts
   every stream it opens again, also after one that ended as it should, never sets the count back, and stops at
   ten by default, so a page that was open long enough stopped showing progress without a word.
3. Refused, as section 3 rule 5 refuses a variant: an unknown state, a negative count, a live or cancel path that
   is not a local path.
4. **Superseded 2026-12-18** ([push](push.md) section 18): a service has no in-process push stream, so
   the live bridge has no watch. It renders on connect and then on its poll (by default every 15
   seconds). **What replaced the watch (2026-12-18, section 21):** the browser listens at the platform's push
   gateway and asks for one render when the run's push arrives (rule 5). The question the watch answered, a
   change made between a render's read and the start of listening, is answered there by one more render when
   the browser's stream reports `subscribed`. The rule as it stood, for the record: **the stream's first render waits for its push watch
   to be open** (amended 2026-12-04): the live bridge
   (Go `fwui.Live`, Java `PushLive.stream`) starts the watch, waits until the watch says it is open (push
   contract amendment 19, for at most two seconds) and only then renders, so a change made after that render's
   read always reaches the page. This holds for every caller of the bridge, not only this component.
5. **Gateway mode (added 2026-12-18).** When the UI module has a push gateway and the run's view names a topic,
   the component holds a push listener (`push-listener.md`) as its root's first child, with the id
   `{component id}-push`, in place of the live attributes of rule 1. The listener's event fetches
   `GET {prefix}/long-runs/{id}/refresh`, which reads the run under the read rule, answers the component as one
   patch (a morph by its id) and ends the response; it answers `200` for a final run too. The render of a final
   state holds no listener, so the morph removes the element and the browser stops listening. Gateway mode takes
   the four props `gateway`, `topic`, `ticketUrl` and `refresh` together; some without the others, or any with
   `live`, is refused. Without a gateway, or for a view without a topic, the component is in stream mode, as
   before this date.

## 18. Theming: the design tokens, the application's theme, a client's override (2026-12-04)

Owner decision 2026-12-04: **option 3 now, option 1 before 1.0.** Option 3 (this section): the templates stay as
they are, and the kit's CSS custom properties become a stable, documented contract, wide enough that a business
theme is one CSS file of token values. Option 1 (rule 13) is planned, not built. **Rules 1 to 12 are built**
(2026-12-04), Go then Java.

### The tokens

1. **The list is `ui-kit/theme/tokens.json`**: every token's name, kind and group, in the order of the
   documentation. It is normative: a name in it is a stable part of this contract, and nothing else is. Both
   implementations embed it (Go: copied to `go/ui/theme/tokens.json` by `make -C go go-sync-shared`; Java: a
   resource of `framework-ui` read from `ui-kit/theme`), and validate names against it. The defaults are in
   `ui-kit/theme/tokens.css`; a test in each implementation fails when `tokens.css` declares a token that is not
   listed or misses one that is.
2. **Groups.** `semantic`: what a business theme normally sets (surfaces and text, `--primary` and the severity
   colours with their foregrounds, borders, `--input`, `--ring`, `--subtle`). `components`: the colours of the
   hand-built `fc-*` classes (`--fc-*`: buttons, tags, inputs, menus, flash and banner messages, code chips and
   the code block, the empty state, the password meter). A status tag and a soft badge take a pair each, a tint
   and a text of its hue: `--fc-tag-success-bg` and `--fc-tag-success-fg`, and the same for `info`, `warn`,
   `danger` and `primary` (the secondary tag takes `--fc-secondary-bg` and `--fc-secondary-fg`); a theme that
   sets `--primary` sets the `primary` pair with it. `shell`: the sidebar and top bar (`--sidebar-*` of the
   Topcoat sidebar, `--fc-sidebar-background`, `--fc-topbar-background`, `--fc-sidebar-accent`,
   `--fc-sidebar-ink` (the colour of the sidebar's text, rules and hover washes, mixed with transparency by
   `color-mix`), `--fc-avatar-background`). `charts`: `--fc-chart-1` to `--fc-chart-8` (section 16 rule 4).
   `shadows`: `--shadow-xs`, `--shadow-sm` and the `--fc-shadow-*` of popovers, menus, dialogs, the command
   palette, the drawer, the narrow-screen sidebar, a pressed choice and a flash message. `shape`: `--radius-sm`,
   `--radius-md`, `--radius-lg`, `--radius-xl` (the Tailwind utilities' radii) and `--fc-radius-control`,
   `--fc-radius-card`, `--fc-radius-popover`, `--fc-radius-chip`, `--fc-radius-tag` (the hand-built classes'; the
   first two default to `var(--radius-md)` and `var(--radius-xl)`; the last is the tag's and the badge's, a pill
   by default). `type`: `--font-sans`, `--font-mono`, `--fc-font-size-root`
   (the size of `html`, which every `rem` follows; 14px), and `--text-xs`, `--text-sm`, `--text-base`,
   `--text-lg` with their `--line-height` companions. `spacing`: `--spacing`, the step of the Tailwind spacing
   utilities. `focus`: `--fc-focus-ring` (the hand-built buttons', inputs' and menu items' focus outline, default
   `var(--primary)`) and `--fc-focus-width` (2px, every hand-built focus outline); the utilities' focus ring and
   the other hand-built outlines take `--ring`, a semantic token.
3. **Kinds.** `color`, `background` (a colour or a linear gradient), `shadow`, `length`, `number` (a line
   height), `font` (a font-family list). The colour, background and shadow tokens are **mode tokens**: they have
   a light value (on `:root`) and a dark value (on `.dark`), and `tokens.css` declares every one of them in both
   blocks, even where the two values are the same. The other kinds do not change with the mode and are declared
   once (in `@theme` or on `:root`).
4. **The look did not change.** Every raw colour, shadow and radius of `fc-components.css` that the tokens
   replace kept its value in both modes: a token's light value is what the light rule had, its dark value what
   the `.dark` override had (or the light value where there was none), and the dark override block is gone.
   No template and no golden fixture changed. Checked by comparing the computed style of every element of every
   golden fixture (and of one element per `fc-*` class), light and dark, plain, hovered and focused, wide and
   narrow, before and after (the result is in `ui-kit/gallery/CHECKS.md`): equal everywhere except four
   dark-mode rules, where a dark override had outweighed a rule by specificity, against the light look, and now
   does not: the danger zone's section title is red in dark mode as in light; a disabled menu item, a disabled
   danger row action and the pressed theme choice no longer take the hover colours in dark mode. The fonts moved
   from Tailwind's `@theme inline` to `@theme`, so the utilities and the body read `var(--font-sans)` and an
   override reaches them.
4a. **The default look of 2026-12-05** (owner decision; rule 6 allows it, and this is its release note). The
   default values changed, the names did not: the brand's blue (`#0967d2`) is the primary colour in place of
   emerald and its navy the text, in both modes; the root is 14px with controls and table text at 13px
   (`--text-sm`); controls are 6px, cards 12px, tags and badges pills; the shell is flat navy; shadows are two
   soft layers. Every solid colour carries white text at 4.5:1 or better in the light mode, and `--field-border`
   and `--input` read 3:1 or better against the card and the page in both modes. Eleven tokens were added
   (the five `--fc-tag-*` pairs and `--fc-radius-tag`). Three things changed beside values: the tag classes
   (`fc-tag-*`) and the badge's status variants are soft (a tint and a darker text; the fills remain as the
   badge's `*-solid` variants), the badge is semibold with the tag's radius, and the list header (the table's
   `caps` option and the data table's head) is in sentence case in `--muted-foreground` (the option keeps its
   name). The hand-built classes' `font-size: 1rem` reads `--text-sm`, so their text stayed the size of the
   utilities'. An application's theme and a client's override keep working: they set tokens by name. One that
   set only `--primary` gets its own colour on buttons and the kit's blue on a primary tag until it sets the
   `primary` pair.
5. **Not tokens before option 1** (they keep their look and do not follow a theme): the utilities written into
   templates with a fixed colour (`text-red-600` and `text-amber-600` on the confirm dialog's and the error
   summary's icons, `bg-yellow-500/15 text-yellow-600` and `bg-red-500/15 text-red-600` in the permission-denied
   dialog, `text-white/50` on the shell's user chevron, the dialog mask `[&]:bg-[rgb(15_23_42/0.4)]`); the select
   chevron (an SVG data URL in `fc-components.css`, whose colour no custom property can reach); the markdown code
   font (its own stack); the fixed pixel sizes of the hand-built classes (font sizes such as the page title's
   24px, paddings, widths); and the focus ring width of the utilities (`ring-2`). Replacing any of them would
   change the markup, which option 3 does not do.
6. **What is stable before 1.0, and what is not.** Stable: the names in `tokens.json`, their kind, their group,
   whether they are mode tokens, and what each one colours or sizes. Not stable: the default values (the kit's
   look may still be refined; a release note says so), the markup, the class names (`fc-*` and the utilities),
   Tailwind's own variables (`--color-*`, `--tw-*`, `--default-*`), the navy palette (`--color-navy-*`,
   `--color-accent-*`), and anything else `kit.css` declares. A theme that sets only listed tokens keeps working;
   one that targets classes may break with any release.

### The application's theme

7. **A theme is one CSS file of token values**, with at most two rules: `:root { ... }` and `.dark { ... }`, each
   at most once, holding only custom-property declarations of listed tokens, each token at most once per rule.
   Comments are allowed; nothing else is (no other selector, no at-rule, no `!important`, no ordinary property).
   A non-mode token is set in `:root` only. **A mode token set in `:root` is also set in `.dark`**: the kit's
   `.dark` rule comes before the theme in the cascade and has the same specificity as `:root`, so a light value
   without a dark one would show in dark mode too; the check makes that mistake an error instead. A value is any
   CSS value the application chooses (`var()` and `color-mix()` included: the file is the application's code),
   but not empty, at most 1000 characters, without `<`, `\`, `@`, `{`, `}`, or a `;` outside parentheses and
   quotes, and with its parentheses and quotes balanced. An example passes the check in both implementations'
   tests: `ui-kit/theme/example-theme.css`, which the gallery can switch on.
8. **Served as an asset, linked after the kit.** The file is an asset of the UI module, hashed and cached like
   the kit's (section 4: `?v=`, the `ETag`, a year's `Cache-Control`). The document links, in order: the look's
   stylesheet (`kit.css`), the application's theme, the further stylesheets of section 5 rule 7, then the
   client's stylesheet (rule 10). Go: the file is added with `assets.WithFiles` and named with
   `views.WithTheme(name)`; in `fwui`, `fwui.WithTheme(fsys, name)` does both. Java: `UiAssets.load().withFile(name, bytes)`
   and `Views.Builder.theme(name)`. **A theme that fails the check, or a name that is not a CSS asset, fails the
   build** (Go `views.New`, Java `Views.Builder.build()`, TypeScript the `theme` option of `UiModule`'s `build`),
   naming the line and the rule. Without a theme the document is unchanged, byte for byte. Go:
   `theme.CheckFile(css)`; Java: `ThemeFile.check(css)`; TypeScript: `checkThemeFile(css)` of `@seroni/theme`.

### A client's override (optional)

9. **The values.** A client's override is a `ClientTheme`: `tokens`, with `root` and `dark` (each a map from a
   listed token's name, with its `--`, to a value), and `brand` (the kit's `Brand`, section 3 rule 3 and
   `app-shell.md`). As JSON: `{"tokens": {"root": {"--primary": "#1d4ed8"}, "dark": {"--primary": "#60a5fa"}},
   "brand": {"name": "...", "logoUrl": "...", "logoSvg": "", "logoHeight": 28}}`. The application gives the
   source: a function of the request's context (Go `fwui.WithClientTheme(func(ctx, fw.Context) (views.ClientTheme,
   error))`, or `views.WithClientTheme(func(*http.Request) (views.ClientTheme, error), report)` without the
   framework; Java `Views.Builder.clientTheme(ClientThemeSource)`, called with the request's `Context`; TypeScript
   the `clientTheme` option of `UiModule`'s `build`, `(ctx, req) => ClientTheme`). The
   framework stores nothing: a client setting (client-settings contract) of type `ClientTheme` is the expected
   place, with the validation of rule 11 as its rule (Go `views.ClientTheme.Problem`, Java `ClientTheme::problem`, TypeScript `clientThemeProblem`),
   so a bad value is refused when it is written.
10. **Rendered as a small stylesheet of its own**, never inline: the page policy (section 6 rule 1, `style-src
    'self'`, no `<style>` element) is unchanged and needs no nonce. The document of a request that has a context,
    whose client's theme has at least one token, links `<prefix>client/theme.css?v=<the first 12 hex of the
    sha256 of the stylesheet>` last (rule 8). That route resolves the client **from the request's own context**
    (the session or bearer token), never from the URL, so a page can only ever load its own client's values and
    no URL names another client. Its answer: `text/css; charset=utf-8`, the `ETag` of section 4, and
    `Cache-Control: private, max-age=31536000, immutable` when `v` is the current version, `private, no-cache`
    otherwise (the values changed since the page was rendered, or no `v`); `404` when the client has no tokens,
    `503` with `no-store` when the source fails. The stylesheet is `:root{...}` with the `root` values and
    `.dark{...}` with the `dark` ones, each declaration `name:value`, sorted by name, joined by `;`, each rule on a
    line of its own and omitted when empty (`conformance/ui-theme/client-themes.json` has the exact bytes). A
    version is therefore a revision of the values: a changed value is a new URL, an unchanged one is cached by the
    browser for a year. **When unused it costs nothing**: without the option no route is registered, no source is
    called and the document is unchanged, byte for byte; a client without tokens adds no link. When used it costs
    one call of the source per document and per first fetch of a version (the source may cache).
11. **Validated against the list and a strict grammar**, at write time (the setting's rule) and again at render
    time: a token name that is not listed, a value of the wrong kind, a mode token in `root` without a `dark`
    value or a non-mode token in `dark` (rule 7's rules), more than 200 characters, or anything outside the
    grammar refuses **the whole override**. The grammar, per kind: `color` is `#` and 3, 4, 6 or 8 hex digits,
    `transparent`, or `rgb`, `rgba`, `hsl`, `hsla`, `oklch`, `oklab`, `lab` or `lch` with three components and an
    optional alpha (after `/` or a fourth comma), each a number with an optional `%`, `deg`, `rad`, `grad` or
    `turn`, or `none`; `background` is a `color` or `linear-gradient(` an angle in `deg` or `to` one or two sides,
    then two to five stops, each a `color` with an optional percentage `)`; `shadow` is `none` or one to four
    shadows separated by commas, each an optional `inset`, two to four lengths (`0` or a number with `px`, `rem`
    or `em`, negative allowed) and a `color`; `length` is `0` or a non-negative number below 10000 with `px`,
    `rem` or `em`; `number` is a non-negative number below 100; `font` is one to eight families separated by
    commas, each `"` 1 to 64 letters, digits, spaces, `_` or `-` `"`, or one to four words of letters, digits and
    `-` (starting with a letter) separated by single spaces. Nothing else: no `var()`, `url()`, `calc()`,
    `expression`, quotes outside a family name, `;`, braces, `<`, `\`, comments or non-ASCII characters, so one
    client's value cannot add a rule, load anything, or reach outside its own declarations. The brand: `name` at
    most 100 characters; `logoUrl` empty, a local path, or an absolute `http`/`https` URL of at most 2048
    characters without white space or control characters (and the page policy's `img-src` must allow its host,
    section 6 rule 1); `logoSvg` at most 32 KiB and containing `<svg` (it is only ever an `<img>` data URL,
    section 3 rule 3); `logoHeight` 0 to 128. At render time an override that fails is **dropped whole** (the
    page shows the application's theme) and the failure is logged without the values; it never fails the page.
    The cases both implementations test are `conformance/ui-theme/values.json`, `client-themes.json` and
    `theme-files.json` (new files; Rust reads none of them).
12. **The brand.** When the document's shell is the kit's app shell (section 7, Go `views.WithShell`, Java
    `Views.Builder.shell`) and the shell props have no brand, a client's `brand` with a logo or a name fills it.
    With an application's own shell component (Go `views.WithShellComponent`) the brand is the application's to
    place. *Fixed with this section:* Java's `Views` rebuilt the shell props without their `brand`, so a brand an
    application set was dropped; it is now kept.

### Planned before 1.0 (option 1, not built)

13. Every utility class moves out of the templates into semantic `fc-*` classes defined in the kit's stylesheet,
    so the markup carries meaning only and every visual decision is a token or a rule of the stylesheet; the
    items of rule 5 then become tokens. The golden fixtures change once, for every component, in both
    implementations; the token list of this section stays.

### Where the implementations differ

- Go's source is a function of the request (`views`) or of the framework's context (`fwui`); Java's is a
  function of the `Context`, called only when the route resolved one (`Request.contextIfAny`, added for it).
- Go registers the client stylesheet's route in `fwui` when the option is given; Java's application calls
  `views.register(routes)` in its module, which registers the route only when a source is configured.
- Java's `UiAssets` gained application files for the theme (`withFile`); Go already had `assets.WithFiles`.

### Decisions the build made; the owner has not ruled on them

- The override's JSON shape (`tokens.root`, `tokens.dark`, `brand`) and the full token names with their `--`.
- The strict grammar of rule 11 and its limits (200 characters, 32 KiB of SVG, a logo at most 128px high).
- The client stylesheet is found by the request's context, not by a client id in the URL, and is `private`.
- A failing source drops the override and logs; it does not fail the page.
- The application's theme is checked for structure and names but its values are free (rule 7).
- Seven template utilities, the select chevron, the markdown code font and the hand-built pixel sizes stay
  outside the tokens until option 1 (rule 5), rather than redefining Tailwind's palette entries to point at
  tokens, which would have kept the markup but given `red-600` a second meaning.

## 19. A page's edit of the shell (added 2026-12-04)

For the admin pages ([admin-ui.md](admin-ui.md), section 11): a page may edit the shell's props for that page,
Go `views.WithShellEdit(func(kit.AppShellProps) kit.AppShellProps)` (a page option), Java a `Views.page` overload
taking a `UnaryOperator<Props.AppShell>`, TypeScript the page option `shellEdit` of `@seroni/views`. The edit applies to what the application's shell function answered for
the request, before the theme is filled in; without a shell, or (Go) with the application's own shell component,
it does nothing. Without it the output is unchanged, byte for byte.

## 20. An answer that must not be stored (added 2026-12-04)

An answer that carries a credential shown once (the admin pages' invitation link, [admin-ui.md](admin-ui.md),
section 6) is `Cache-Control: no-store`. Go: the handler sets the header before it answers; a document (section 3,
item 4) and a Datastar stream (the stream's `no-cache`) keep a `no-store` the handler set and otherwise set their
own value as before. Only `no-store` is kept: any other value the handler set is replaced as before. Java: the
handler sets it on the `Response` the page or the stream returned (`Response.header` replaces), so `Views` is
unchanged.

## 21. Live updates through the push gateway (owner ruling 2026-12-18)

A service does not host push streams ([push](push.md) section 18). Until this ruling a server-rendered page was
kept current by a stream the service held and re-rendered on an interval (the live bridge, rule 8). Now the page
can update the moment a push arrives, and the service still holds no stream: **the browser listens at the
platform's push gateway, and a push makes the page ask the service for a fragment again.** A push is only the
signal. What the page shows always comes from the service, through an ordinary request with the normal access
checks.

Built in Go on this date (`go/ui`, `go/ui/fwui`, `go/logres`), and in TypeScript the same day (`@seroni/kit`
`PushListener`, `@seroni/ui` `PushListeners` and the `pushGateway` build option, `@seroni/push-server` for the
ticket route). Built in Java (`seroni-ui`, `05326174`) and Rust (`seroni-ui`, `928b240e`) the same day; all four
render the `push-listener` and `long-run-push` fixtures.

1. **The element.** The kit component `push-listener` (`ui-kit/components/push-listener.md`, fixture directory
   `push-listener`; Go `kit.PushListener`, TypeScript `PushListener` of `@seroni/kit`) renders one custom element, `<fc-push>`, with the `hidden` attribute,
   no classes and no content. Its data attributes are the gateway's base URL (`{platform}/api`), the topics
   joined by one space, the local path of the ticket route, the name of the DOM event it dispatches (default
   `fc-push`) and, optionally, the local path of the fragment to fetch. Every value is checked before it is
   written and anything else is refused (section 3 rule 5): the id; the gateway (an `https` origin and path
   segments, no wildcard; with the prop `allowLoopback`, also plain `http` on `localhost` or `127.0.0.1`, rule
   5); each topic (a concrete push topic, never a pattern; 1 to 100, none twice); the two
   paths (the check of `autocomplete.md`'s `path`); the event name (lower-case words joined by hyphens, at least
   one hyphen, not starting with `datastar-`). The exact rules are the spec's table "Checks".
2. **The script.** The island `fc-push.js` defines the element (section 4 rule 2; source
   `ui-kit/islands/push`, which bundles the push reader core `ui/packages/push/src/core.ts` unchanged and
   nothing else). When the element is connected it:
   - asks the service for a ticket: a same-origin `POST` of `{"topics":[...]}` as JSON to the ticket path, with
     the session cookie. It keeps no ticket: it asks for a new one before every subscribe;
   - subscribes at `{gateway}/push/subscriptions` with the topics and the ticket, and listens at
     `{gateway}/push/stream`. These requests go to another origin and carry no cookie;
   - dispatches one DOM event on itself, which bubbles and carries no data, on a push on one of its topics, when
     the stream reports `subscribed` (so state read before the stream opened is read again; push contract 18
     rule 6) and on `reset`. Events are coalesced: the first cause starts a 150 ms timer, the event is
     dispatched when it ends, and causes in between add nothing;
   - renews as the reader requires: a new ticket and a new subscription on `auth-expired` or a stream token the
     gateway no longer accepts; a dropped stream is resumed with its token and its last id;
   - **falls back** when the gateway cannot be used: the ticket request fails, the gateway cannot be reached (a
     network error, a refused cross-origin request, a `connect-src` that does not name it), the gateway refuses
     the subscription (any `4xx`), the stream breaks or does not open within ten seconds, or only some of the
     topics were granted. In its fallback it dispatches the event at once and then every 15 seconds (an interval
     that falls while the document is hidden is skipped, and one event is dispatched when it is shown again). It
     keeps trying the gateway with the reader's backoff (3 seconds doubling to 60, with jitter) and leaves the
     fallback when the stream reports `subscribed` with every topic granted;
   - logs one `console.warn` for each distinct reason: `fc-push: {reason}; refreshing every 15 seconds instead`.
     Rule 10 says what a reason may hold;
   - stops when it leaves the document: it ends its stream and its timers and dispatches nothing more. A move
     inside the document keeps the stream.
3. **The re-render is Datastar's.** The element fetches no HTML. When the component is given a `refresh` path it
   writes `data-refresh-url` and `data-on:{event}="@get(el.dataset.refreshUrl)"` on the element (the path never
   enters the expression). The service answers that request with one render as a patch and closes the response
   (section 6 rule 4). The usual path is the page's own, whose handler answers a Datastar request with the page
   fragment (section 5 rule 2); a component with its own fragment has its own route (rule 7). Without `refresh`
   the element only dispatches its event, for an owner that listens for it.
4. **The ticket route.** One per service, fixed: `POST {prefix}/push/ticket` (the UI prefix, default `/ui`; Go
   `fwui.NewPushListeners`, `PushPrefix`). It requires a signed-in `Context` (`401` without one).

   | | |
   |---|---|
   | Body | `{"topics":["..."]}`: 1 to 100 topics, each a concrete push topic of this application (push contract section 1), never a pattern. An unknown member is refused. At most 64 KiB |
   | Answer | `200 {"ticket":"..."}` with `Cache-Control: no-store`. The ticket is the push module's (push contract 6.4): for the `Context`'s client and principal, valid for 2 minutes |
   | `400 VALIDATION` | malformed JSON; no topics or more than 100; a topic that is not a push topic, is a pattern, or is another application's |
   | `403 TOPIC_FORBIDDEN` | a topic the declared rules do not allow this `Context`. One such topic refuses the whole request; nothing is minted. The message names no topic |
   | `401`, `403 CROSS_ORIGIN_REQUEST`, `415` | no session; the sessions' guard (below) |
   | `413` | a body over 64 KiB |
   | `503` | the service has no ticket key (push contract 6.4a; a service that cannot start without the key never answers it) |

   *Generalised on the same day (push contract 6.4a):* this route is the push module's ticket route under the
   UI prefix. The check described below is the push module's **checked mint**, which every language has, and
   the API's ticket route for a SPA (`POST {api prefix}/push/ticket`) is the same handler. A UI module does not
   hold a copy of the check (Go: `fwui` registers `Pushes.ServeTicket`, which calls
   `Pushes.TicketUnderRules`; TypeScript: `PushListeners.create` registers `Pushes.routes`, which calls
   `Pushes.checkedTicket`).

   **The route applies the declared topic rules itself.** For each topic it evaluates the rules the application
   declared with the push module (push contract 6.3: `{principal}` is the caller's principal, `{client}` the
   caller's client, any other placeholder one segment, every required permission held, a public rule open to
   everyone) and mints only when every topic is allowed by at least one rule. *Evidence for this rule, which the
   design as first written did not have:* the mint function (`Pushes.Ticket`) applies no rule. It checks that
   the `Context` is not zero, that a ticket key is configured and that each topic is a well-formed pattern of
   this application; its documentation says "mint it in the application's own endpoint, after its own access
   check". A ticket grants its topics to whoever holds it, and the gateway applies no rule to a subscriber that
   presents only tickets. A fixed route that minted whatever it was asked would let any signed-in user follow any
   topic of the application. So the route is that access check, and it uses the rules the application already
   declared, which are the same ones the gateway applies to a subscriber with credentials. An implementation
   therefore evaluates rules in the service, and runs the `rules` cases of `conformance/push/topics.json`
   (amending push contract 18 rule 9).

   **CSRF.** There is no CSRF token in this framework. The route is protected as every cookie-authenticated
   unsafe request is (section 8; sessions contract 7.2): the request must be same-origin by `Sec-Fetch-Site` or
   `Origin`, and its body JSON. The element's `fetch` satisfies both and sends nothing else. The route is not a
   form route.

   **Rate limiting.** None: the kit has no helper for it. A ticket is small, short-lived and useless without a
   topic the caller is allowed.
5. **The page policy.** The gateway's origin is added to `connect-src`: `connect-src 'self' <gateway origin>`
   (section 6 rule 1, amended on this date). Nothing else in the policy changes; without a gateway the policy is
   unchanged, byte for byte.
   - **A gateway is `https`.** In every environment but two, a plain-`http` gateway is refused: by the UI
     module at start-up, by the component when it renders, and by the policy.
   - **Local development (owner ruling 2026-12-18).** In the `local` and `test` environments the platform may
     run on the developer's own machine. There a gateway may be plain `http` on a loopback host:
     `http://localhost` or `http://127.0.0.1`, any port, followed by the same path segments. The page then
     really listens to the local platform: the origin is a connect source
     (`connect-src 'self' http://localhost:8080`), and the component renders the address.
   - **It is an explicit choice of the application's wiring**, made from its environment, as the plain-HTTP
     cookie option is. The kit and the views module never read the environment. There are three places, and a
     language builds all three: the UI module's check of the address (rule 6); the policy's option (section 6
     rule 1; Go `views.WithLoopbackConnectSources`, TypeScript `pagePolicy({loopbackConnectSources})`); the component's prop `allowLoopback` (`push-listener.md`,
     Checks; also on the long-run component, and in Go on the workflow progress component). The UI module sets
     the last two itself when it accepts a loopback gateway. Without the option the policy refuses the source;
     without the prop the component refuses the address.
   - **A plain-`http` gateway on any other host is never used**, in any environment: it is refused by the
     component and the policy whatever is set.
   - **Not `[::1]`.** The ruling named `[::1]` too. It cannot work: a policy cannot name an IPv6 address (CSP
     has no such source). Checked in Chrome on this date: with `connect-src 'self' http://[::1]:39484` the
     browser reports "The source list for the Content Security Policy directive 'connect-src' contains an
     invalid source: 'http://[::1]:39484'. It will be ignored." and blocks the request, while
     `http://localhost:39484` and `http://127.0.0.1:39484` are honoured. So `[::1]` is refused everywhere, and a
     platform that listens there is written as `localhost`.
6. **The gateway address comes from the application.** A UI module does not depend on the platform integration
   module. The integration module answers the platform's push base URL (`{flowcatalyst.base-url}/api`; Go
   `logres.Platform.PushBaseURL()`, which answers the disabled error for a disabled module), and the application
   passes it to the UI module as an option when it builds it (Go `fwui.WithPushGateway(baseURL)`, TypeScript the
   `pushGateway` option of `UiModule`'s `build`). The UI module
   then: checks the URL (rules 1 and 5; anything else fails start-up, with the one exception below), adds its
   origin to the policy (rule 5), loads
   `fc-push.js` in **every** document (a form may patch a component that listens into a page that did not hold
   one), and gives the gateway and the ticket path to the components that use them. An empty address is "no
   gateway": nothing is added and rule 8 applies. The address must be the one a browser reaches: a deployment
   whose service calls the platform over an internal address passes the public one from its own configuration.
   What the UI module does with a plain-`http` address depends on the environment it is built in (Go reads
   `APP_ENV` once, in `Build`, as it does for the cookie option):

   | Address | `local`, `test` | Any other environment |
   |---|---|---|
   | `https://...` | the gateway | the gateway |
   | plain `http` on `localhost` or `127.0.0.1` | the gateway (rule 5): the policy option and the components' `allowLoopback` are set | fails start-up; the message says it is for local and test only |
   | plain `http` on another host, otherwise well-formed | no gateway: one warning at start-up, and the pages use rule 8 | fails start-up |
   | anything else, `http://[::1]` included | fails start-up | fails start-up |

   The third row is a warning and not an error because the configured platform address in a container network
   (`http://platform:8080`) is such a host, and an application passes the configured address without a
   condition. A browser could not reach that host anyway. The address is never used as a gateway.
7. **The components that use it.** The long-run component has two modes (section 17 rule 5, `long-run.md` "Two
   ways to stay live"): gateway mode while a run is active when the module has a gateway and the view names a
   topic, stream mode otherwise. Its fragment route is `GET {prefix}/long-runs/{id}/refresh`. Go: the option
   `fwui.LongRunPush(listeners)`. The workflow progress component (no spec and no fixtures; Go
   `kit.WorkflowProgress` and `fwui.Workflows`, Java `Kit.workflowProgress`) has the same two modes in Go, with
   `GET {prefix}/workflows/{id}/refresh` and `fwui.WorkflowPush(listeners)`; Java's follows with the rest. A page of the application's own uses the listener directly (Go
   `PushListeners.Listener(id, refresh, topics...)`, which renders nothing without a gateway).
8. **The polling bridges stay.** `fwui.Live`, `PushLive.stream` and `seroni_ui::live_stream` are unchanged: a
   stream the service holds, rendered on connect and on an interval. They are what a page uses when no gateway
   is configured, and a page may keep using them.
9. **The gateway's allowed origins are the operator's.** The gateway answers a browser only from an origin in
   the platform's allowed origins. An operator adds the service's origin there; nothing registers it
   automatically. When it is missing, a developer sees: the browser's own CORS error for the preflight of
   `POST {gateway}/push/subscriptions` (the gateway answers it `403`); one console warning from the element,
   `fc-push: the push gateway cannot be reached (network or CORS: is this page's origin one of the gateway's
   allowed origins, and the gateway's origin in the page's connect-src?); refreshing every 15 seconds instead`;
   and a page that still updates, every 15 seconds. The same warning appears when the page policy lacks the
   gateway's origin; the browser then also reports the `connect-src` violation.
10. **What is never logged, stored or rendered.** A ticket and a stream token are credentials. The element keeps
    them in memory only and never writes one to the console, a URL it prints, an attribute or storage. A warning
    is built from an HTTP status and a code of letters, digits and `_`; it never holds a URL, a header or a
    server's message. The service does not log the ticket it mints, and the ticket answer is `no-store`. The
    refusal of a topic does not repeat the topic. No fixture holds a ticket.
11. **Tests.** The element (vitest, against an in-test gateway that speaks the push wire): a push gives one
    event; a burst gives one; `subscribed` and `reset` give one each; a new ticket for every subscribe; the
    fallback, its interval and the recovery; stop on removal; nothing sensitive in a warning. The ticket route:
    a ticket for allowed topics with the right claims; `401` without a `Context`; `403` for a topic no rule
    allows, alone and among allowed ones; `400` for what is not a topic of the application; the sessions' guard.
    The policy: the connect-source lists of section 6 rule 1, and the loopback lists with and without the
    option. The components: the fixtures of `push-listener` and `long-run-push`, and the refusals of rule 1. The
    fixtures hold the accepted loopback cases (`push-listener/loopback`, `loopback-ip`, `loopback-https`,
    `long-run-push/running-loopback`); a fixture cannot express a refusal, so a loopback gateway without
    `allowLoopback`, and every other plain-`http` gateway with it, are refusals each language tests itself (Go
    `TestLoopbackPushGatewayOrigin`). The UI module: the table of rule 6, in each environment. The long-run
    module in both modes, with and without a gateway, and with a loopback gateway.
    A browser check of the built island against a small gateway, with a strict `connect-src` that blocks it and
    one that allows it, was run by hand on this date.
12. **Limits, and what is not built.**
    - One element holds one stream. A page with several live parts uses one element with all its topics and one
      fragment, not an element for each part. A shared stream for the elements of a page is not built.
    - The push's data is not given to the page: by design, the service is the truth.
    - A loopback gateway is `localhost` or `127.0.0.1` only (rule 5): not `[::1]`, and not another name that
      resolves to the machine.
