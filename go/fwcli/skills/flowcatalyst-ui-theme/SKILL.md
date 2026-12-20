---
name: flowcatalyst-ui-theme
description: Use when an application built on the FlowCatalyst framework renders server-side pages with the UI kit (Go `go/ui` with `fwui`, Java `seroni-ui`, Rust `seroni-ui`, TypeScript `@seroni/ui` with `@seroni/theme`) and needs its own colours, fonts, corner radii or logo, or a different look for each client. Covers the design tokens, the application's theme file, a client's override kept in a client setting, the logo, and what is not a token yet.
---

# Your own look on the UI kit: the design tokens

The kit's look is a list of CSS custom properties, the **design tokens** (`ui-kit/theme/tokens.json`, the
contract `docs/contracts/server-rendered-ui.md` section 18). A **theme** is one CSS file that sets some of
them; the kit's stylesheet reads nothing else. A **client's override** is a small set of token values per
client, kept in a client setting, served as a stylesheet of its own. All four languages have every part below.
Pages: <https://docs.logres.io/framework/ui/server-rendered/>,
<https://docs.logres.io/framework/ui/ui-kit/>.

## Which one

| You want | Use |
|---|---|
| The application's colours, fonts, radii | the application's theme: one file, checked at start-up |
| A client's colour or logo, set by them or an operator | the client override: a client setting |
| Something no token covers (a spacing, a template's own colour) | not available yet: ask for a token |
| A different layout or markup | an application's own copy of the kit (Go `views.WithLook`, TypeScript a `Look` of its own given as `look`) |

## The application's theme

Write a file with a `:root` rule and a `.dark` rule, each once, holding only listed tokens
(`ui-kit/theme/example-theme.css` is a full example):

```css
:root { --primary: #4f46e5; --radius-md: 6px; }
.dark { --primary: #818cf8; }
```

Go, with the file embedded:

```go
um, err := ud.Build(b, fwui.WithTheme(files, "app-theme.css"))
```

Java:

```java
UiAssets assets = UiAssets.load().withFile("app-theme.css", bytes);
Views views = Views.builder(assets).theme("app-theme.css").build();
```

Rust (`seroni-ui`):

```rust
let assets = Arc::new(Assets::load().with_theme("app-theme.css", bytes)?);
let views = Views::new(assets, ViewsConfig::default().with_theme("app-theme.css"))?;
```

TypeScript (`@seroni/ui`), with the file's text read at start-up:

```ts
const built = ui.build(boot, { look, theme: { name: "app-theme.css", body: css } });
```

A theme that changes the primary colour sets its companions with it: `--primary-hover`,
`--primary-foreground`, `--ring`, `--fc-primary-tint`, and the primary tag's pair `--fc-tag-primary-bg` and
`--fc-tag-primary-fg` (a tint and a darker text of the same hue; the example file sets them all). The kit's
defaults keep white text on a solid colour at 4.5:1 or better and a field's border at 3:1: check your own
values the same way.

The document links it right after the kit's stylesheet. Start-up fails, naming the line and the rule, when the
file breaks the grammar (Go `theme.CheckFile`, Java `ThemeFile.check`, Rust `seroni_ui::theme::check_file`,
TypeScript `checkThemeFile` of `@seroni/theme`; inspect the token list with `theme::tokens`, `theme::lookup`,
`theme::check_value`, or `tokens`, `lookupToken`, `checkTokenValue` in TypeScript).

## A client's override

Keep it in a client setting whose rule is the override's own check, so a bad value is refused when it is
written, then give the views a source that reads it for the request's client.

Go:

```go
setting, err := clientsettings.MustSetting("ui.theme", views.ClientTheme{}).WithRule(views.ClientTheme.Problem)

um, err := ud.Build(b, fwui.WithClientTheme(func(ctx context.Context, cx fw.Context) (views.ClientTheme, error) {
	return clientsettings.Read(ctx, store, cx.Client(), setting)
}))
```

Java:

```java
static final ClientSetting<ClientTheme> THEME =
    ClientSetting.of("ui.theme", ClientTheme.class, ClientTheme.NONE).rule(ClientTheme::problem);

Views views = Views.builder(assets).clientTheme(cx -> settings.get(cx.client(), THEME)).build();
views.register(routes); // GET /fw-ui/client/theme.css, with the context resolved
```

Rust (`seroni-ui` + `seroni-client-settings`): validate with `ClientSetting::new("ui.theme", ClientTheme::default())?.with_rule(ClientTheme::problem)`,
pass the loader to `ViewsConfig::with_client_theme(...)`, and call `views.register_routes(&mut router)`.

TypeScript (`@seroni/client-settings` + `@seroni/theme`): the setting is `defineSetting("ui.theme", codec, {})`
with `withRule(clientThemeProblem)` (`ts/packages/client-settings/test/client-theme.test.ts`); give
`ui.build` a `clientTheme: (ctx, req) => ...` that reads it for `ctx.client`. The build adds the stylesheet's
route to `built.value.routes()`.

The value, as JSON:

```json
{"tokens": {"root": {"--primary": "#1d4ed8"}, "dark": {"--primary": "#60a5fa"}},
 "brand": {"name": "Client One", "logoUrl": "/brand/c1.png", "logoHeight": 28}}
```

A page of a route with a context links `/fw-ui/client/theme.css?v=<version>` last; the browser keeps each
version for a year and a changed value is a new URL. A client with no tokens gets no link.

## Rules

- Set only tokens in `tokens.json`. That list is the stable contract; class names and the utilities in the
  templates are not, and change when the templates move to semantic classes (planned before 1.0).
- Never style the kit with a `<style>` element, a `style` attribute or a rule for a kit class: the page policy
  forbids inline styles, and a class rule breaks when the markup changes. A theme with a selector other than
  `:root` and `.dark` fails start-up.
- A colour, background or shadow set on `:root` is also set on `.dark`. Otherwise the light value shows in
  dark mode; the check refuses it.
- An application's theme may use `var()` and `color-mix()`. A client's values may not: they pass a strict
  grammar per kind (a hex or functional colour, a gradient, a shadow, a length, a number, font names), so one
  client's value cannot add a rule or load anything. One bad value refuses the whole override.
- Never put a client id in the stylesheet's URL or serve a client's CSS yourself: the route finds the client
  from the request's own session or token, so a page only loads its own client's values.
- A refused override or a failing source never fails the page: it renders with the application's theme and
  the failure is logged without the values. The stylesheet route answers `503` while the source fails.
- The brand fills the kit's shell only when the shell's props have no brand of their own. A logo on another
  host needs that host in the page policy (Go `views.WithImageSources`, Java `imageSource`, Rust
  `seroni_ui::csp_with_image_sources`, TypeScript `pagePolicy.imageSources` in the views options).
- Not tokens yet (contract rule 5): a few colours written into templates (the warning icons of the form error
  and of alert dialogs, the dark dialog mask, the permission-denied icon circles, the user menu's chevron),
  the select's chevron, fixed pixel sizes, the utilities' focus ring width. Ask for a token; do not override
  the class.

## Done means

- Start-up passes with the theme (the check ran), and the pages look right in light and in dark.
- A test renders a page for a client with an override and finds its stylesheet link, and one without finds
  none (the framework's tests: `go/ui/views/theme_test.go`, Java `ViewsThemeTest`, Rust `seroni-ui`,
  TypeScript `ts/packages/ui/test/theme.test.ts`).
- The setting refuses a bad value at write time (`views.ClientTheme.Problem`, `ClientTheme::problem`,
  `clientThemeProblem`).
