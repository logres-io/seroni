//! Shared UI-theme conformance tests (`conformance/ui-theme/` and `ui-kit/theme/`,
//! contract `docs/contracts/server-rendered-ui.md` section 18).

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use http::{HeaderValue, Method};
use serde::Deserialize;
use serde_json::Value;
use seroni_client_settings::{ClientSetting, ClientSettings};
use seroni_conformance::json;
use seroni_core::{ClientId, Context};
use seroni_http::{DispatcherConfig, HttpError, Request, RouteOptions, Router, TestClient};
use seroni_ui::assets::Assets;
use seroni_ui::html::Html;
use seroni_ui::kit::appshell::Brand;
use seroni_ui::theme::{
    ClientTheme, TOKENS_JSON, ThemeValues, check_file, check_token_value, check_value, lookup,
    tokens,
};
use seroni_ui::views::{Views, ViewsConfig};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Extracts custom property names (`--[a-z0-9-]+`) declared in the block of `tokens.css`
/// starting with `header` and ending at `\n}`.
fn declared_in_block(css: &str, header: &str) -> Result<Vec<String>, String> {
    let start = css
        .find(header)
        .ok_or_else(|| format!("tokens.css has no {header:?} block"))?;
    let rest = &css[start..];
    let (block, _) = rest
        .split_once("\n}")
        .ok_or_else(|| format!("the {header:?} block in tokens.css is not closed"))?;
    let mut out = Vec::new();
    for line in block.lines() {
        let trimmed = line.trim_start();
        if let Some(after) = trimmed.strip_prefix("--")
            && let Some((name_rest, _)) = after.split_once(':')
        {
            let name_rest = name_rest.trim_end();
            if !name_rest.is_empty()
                && name_rest
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            {
                out.push(format!("--{name_rest}"));
            }
        }
    }
    Ok(out)
}

#[test]
fn embedded_tokens_json_matches_shared_file_and_tokens_css() {
    let shared_path = repo_root().join("ui-kit/theme/tokens.json");
    let crate_copy_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../crates/seroni-ui/theme/tokens.json");

    let shared_bytes = fs::read(&shared_path).unwrap();
    let crate_copy_bytes = fs::read(&crate_copy_path).unwrap();

    assert_eq!(
        crate_copy_bytes, shared_bytes,
        "rust/crates/seroni-ui/theme/tokens.json must be byte-for-byte equal to ui-kit/theme/tokens.json"
    );
    assert_eq!(
        TOKENS_JSON,
        shared_bytes.as_slice(),
        "embedded TOKENS_JSON must be byte-for-byte equal to ui-kit/theme/tokens.json"
    );
    assert_eq!(tokens().len(), 164, "expected all 164 design tokens");

    let css = fs::read_to_string(repo_root().join("ui-kit/theme/tokens.css")).unwrap();
    let themed = declared_in_block(&css, "\n@theme {").unwrap();
    let root = declared_in_block(&css, "\n:root {").unwrap();
    let dark = declared_in_block(&css, "\n.dark {").unwrap();

    let themed_set: BTreeSet<&str> = themed.iter().map(String::as_str).collect();
    let root_set: BTreeSet<&str> = root.iter().map(String::as_str).collect();
    let dark_set: BTreeSet<&str> = dark.iter().map(String::as_str).collect();

    for name in themed.iter().chain(&root).chain(&dark) {
        assert!(
            lookup(name).is_some(),
            "tokens.css declares {name}, which tokens.json does not list"
        );
    }

    for tok in tokens() {
        let in_root =
            themed_set.contains(tok.name.as_str()) || root_set.contains(tok.name.as_str());
        assert!(in_root, "tokens.css does not declare {}", tok.name);
        assert_eq!(
            tok.kind.is_mode(),
            dark_set.contains(tok.name.as_str()),
            "{}: mode tokens must be declared in .dark and non-mode tokens must not (is_mode={})",
            tok.name,
            tok.kind.is_mode()
        );
    }
}

#[test]
fn example_theme_passes_check_file() {
    let example = fs::read(repo_root().join("ui-kit/theme/example-theme.css")).unwrap();
    check_file(&example).expect("ui-kit/theme/example-theme.css must pass check_file");
}

#[derive(Deserialize)]
struct ValueCase {
    token: String,
    value: String,
    ok: bool,
}

#[derive(Deserialize)]
struct ValueDoc {
    cases: Vec<ValueCase>,
}

#[test]
fn value_vectors() {
    let doc: ValueDoc = serde_json::from_value(json("ui-theme/values.json")).unwrap();
    assert_eq!(doc.cases.len(), 88, "expected 88 value vectors");
    for c in &doc.cases {
        let tok = lookup(&c.token)
            .unwrap_or_else(|| panic!("vector references unknown token {}", c.token));

        let by_name = check_token_value(&c.token, &c.value);
        assert_eq!(
            by_name.is_ok(),
            c.ok,
            "check_token_value({}, {:?}): accepted={}, want {} ({:?})",
            c.token,
            c.value,
            by_name.is_ok(),
            c.ok,
            by_name
        );
        if let Err(err) = &by_name {
            let msg = err.to_string();
            if !c.value.is_empty() {
                assert!(
                    !msg.contains(&c.value),
                    "{}: error message must never repeat the rejected value: {msg}",
                    c.token
                );
            }
        }

        let by_kind = check_value(tok.kind, &c.value);
        assert_eq!(
            by_kind.is_ok(),
            c.ok,
            "check_value({}, {:?}): accepted={}, want {} ({:?})",
            tok.kind,
            c.value,
            by_kind.is_ok(),
            c.ok,
            by_kind
        );
    }
}

#[derive(Deserialize)]
struct ThemeFileCase {
    name: String,
    css: String,
    ok: bool,
}

#[derive(Deserialize)]
struct ThemeFileDoc {
    cases: Vec<ThemeFileCase>,
}

#[test]
fn theme_file_vectors() {
    let doc: ThemeFileDoc = serde_json::from_value(json("ui-theme/theme-files.json")).unwrap();
    assert_eq!(doc.cases.len(), 23, "expected 23 theme file vectors");
    for c in &doc.cases {
        let res = check_file(c.css.as_bytes());
        assert_eq!(
            res.is_ok(),
            c.ok,
            "theme file case {:?}: accepted={}, want {} ({:?})",
            c.name,
            res.is_ok(),
            c.ok,
            res
        );
    }
}

#[derive(Deserialize)]
struct ClientThemeCase {
    name: String,
    theme: Value,
    ok: bool,
    #[serde(default)]
    css: String,
}

#[derive(Deserialize)]
struct ClientThemeDoc {
    cases: Vec<ClientThemeCase>,
}

#[test]
fn client_theme_vectors() {
    let doc: ClientThemeDoc = serde_json::from_value(json("ui-theme/client-themes.json")).unwrap();
    assert_eq!(doc.cases.len(), 23, "expected 23 client theme vectors");
    for c in &doc.cases {
        let ct: ClientTheme = serde_json::from_value(c.theme.clone())
            .unwrap_or_else(|e| panic!("case {:?}: failed to decode ClientTheme: {e}", c.name));
        let problems = ct.problems();
        assert_eq!(
            problems.is_empty(),
            c.ok,
            "case {:?}: accepted={}, want {} (problems={:?})",
            c.name,
            problems.is_empty(),
            c.ok,
            problems
        );
        assert_eq!(ct.problem().is_none(), c.ok);

        if c.ok {
            let css = ct
                .to_css()
                .unwrap_or_else(|e| panic!("case {:?}: to_css failed: {e}", c.name));
            assert_eq!(css, c.css, "case {:?}: CSS mismatch", c.name);

            // Round-trip through JSON serialization.
            let encoded = serde_json::to_vec(&ct).unwrap();
            let decoded: ClientTheme = serde_json::from_slice(&encoded).unwrap();
            assert_eq!(decoded, ct, "case {:?}: JSON round-trip mismatch", c.name);
        } else {
            assert!(
                ct.to_css().is_err(),
                "case {:?}: refused ClientTheme must not emit CSS",
                c.name
            );
        }
    }
}

#[test]
fn client_theme_works_as_client_setting_with_rule() {
    let setting = ClientSetting::new("ui.theme", ClientTheme::default())
        .unwrap()
        .with_rule(ClientTheme::problem);
    let client = ClientId::new("c1").unwrap();

    let mut bad_tokens = ThemeValues::default();
    bad_tokens
        .root
        .insert("--primary".to_owned(), "url(x)".to_owned());
    let bad = ClientTheme {
        tokens: bad_tokens,
        brand: Brand::default(),
    };
    assert!(
        ClientSettings::empty(client.clone())
            .with(&setting, &bad)
            .is_err(),
        "refused theme must not be stored"
    );

    let mut good_tokens = ThemeValues::default();
    good_tokens
        .root
        .insert("--primary".to_owned(), "#1d4ed8".to_owned());
    good_tokens
        .dark
        .insert("--primary".to_owned(), "#60a5fa".to_owned());
    let good = ClientTheme {
        tokens: good_tokens,
        brand: Brand {
            name: "Client One".to_owned(),
            logo_url: "/brand/c1.png".to_owned(),
            logo_svg: String::new(),
            logo_height: 28,
        },
    };
    let stored = ClientSettings::empty(client).with(&setting, &good).unwrap();
    let read = stored.get(&setting).unwrap();
    assert_eq!(read, good);
    assert_eq!(read.to_css().unwrap(), good.to_css().unwrap());
}

fn extract_stylesheets(html: &str) -> Vec<String> {
    let needle = "<link rel=\"stylesheet\" href=\"";
    let mut out = Vec::new();
    let mut rest = html;
    while let Some(pos) = rest.find(needle) {
        let after = &rest[pos + needle.len()..];
        let Some(end) = after.find('"') else {
            break;
        };
        out.push(after[..end].replace("&amp;", "&"));
        rest = &after[end + 1..];
    }
    out
}

#[tokio::test]
async fn router_serves_app_theme_and_context_scoped_client_theme() {
    let assets = Arc::new(
        Assets::load()
            .with_theme("app-theme.css", b":root { --radius-md: 6px; }\n".to_vec())
            .unwrap(),
    );
    let views = Arc::new(
        Views::new(
            Arc::clone(&assets),
            ViewsConfig::default()
                .with_theme("app-theme.css")
                .with_client_theme(|cx| {
                    if cx.client().as_str() == "c1" {
                        let mut tokens = ThemeValues::default();
                        tokens
                            .root
                            .insert("--primary".to_owned(), "#1d4ed8".to_owned());
                        tokens
                            .dark
                            .insert("--primary".to_owned(), "#60a5fa".to_owned());
                        Ok(ClientTheme {
                            tokens,
                            brand: Brand::default(),
                        })
                    } else {
                        Ok(ClientTheme::default())
                    }
                }),
        )
        .unwrap(),
    );

    let mut router = Router::new();
    router.context_resolver(Arc::new(|req: &mut Request| {
        let client_hdr = req
            .headers
            .get("x-client")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        Box::pin(async move {
            match client_hdr {
                Some(cid) => {
                    Ok(Context::new(ClientId::new(cid).map_err(|_| {
                        HttpError::unauthenticated("invalid client")
                    })?))
                }
                None => Err(HttpError::unauthenticated("authentication required")),
            }
        })
    }));
    views.register_routes(&mut router);

    let views_page = Arc::clone(&views);
    router.route(
        Method::GET,
        "/orders",
        Arc::new(move |req: Request| {
            let views = Arc::clone(&views_page);
            Box::pin(async move {
                let rctx = views.render_ctx(&req.headers, None, None);
                Ok(views
                    .page_for_request(&req, "Orders", &Html::raw("<p>orders</p>"), &rctx)
                    .unwrap())
            })
        }),
        RouteOptions {
            require_context: true,
            ..RouteOptions::default()
        },
    );

    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());

    // Authenticated c1 page links kit.css, app-theme.css, and /fw-ui/client/theme.css?v=...
    let mut page_req = Request::new(Method::GET, "/orders");
    page_req
        .headers
        .insert("x-client", HeaderValue::from_static("c1"));
    let page = client.send(page_req).await;
    assert_eq!(page.status, 200);
    let links = extract_stylesheets(&page.text());
    assert_eq!(links.len(), 3);
    assert!(links[0].starts_with("/fw-ui/kit.css?v="));
    assert!(links[1].starts_with("/fw-ui/app-theme.css?v="));
    assert!(links[2].starts_with("/fw-ui/client/theme.css?v="));
    assert!(!links[2].contains("c1"));

    // Fetching client stylesheet with c1 context returns c1's CSS.
    let mut css_req = Request::new(Method::GET, &links[2]);
    css_req
        .headers
        .insert("x-client", HeaderValue::from_static("c1"));
    let css = client.send(css_req).await;
    assert_eq!(css.status, 200);
    assert_eq!(
        css.text(),
        ":root{--primary:#1d4ed8}\n.dark{--primary:#60a5fa}\n"
    );
    assert_eq!(
        css.header("cache-control"),
        Some("private, max-age=31536000, immutable")
    );

    // Anonymous fetch of /fw-ui/client/theme.css is rejected 401 (context required).
    let anon = client.get(&links[2]).await;
    assert_eq!(anon.status, 401);

    // Without client_theme configured, /fw-ui/client/theme.css is not registered (404).
    let plain_views =
        Arc::new(Views::new(Arc::new(Assets::load()), ViewsConfig::default()).unwrap());
    let mut plain_router = Router::new();
    plain_views.register_routes(&mut plain_router);
    let plain_client = TestClient::new(plain_router.build(DispatcherConfig::default()).unwrap());
    assert_eq!(
        plain_client.get("/fw-ui/client/theme.css").await.status,
        404
    );
}
