//! MCP conformance suite:
//! - 100% of vectors in `conformance/mcp/resource-uris.json` (RFC 8707 canonicalization)
//! - End-to-end `seroni-mcp` + `seroni-auth` RFC 8707 resource enforcement & transition flag.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http::header::{AUTHORIZATION, CONTENT_TYPE};
use http::{HeaderValue, Method, StatusCode};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use seroni_auth::{AuthConfig, AuthService, MemorySessionStore, PlatformJwks};
use seroni_conformance::json;
use seroni_core::FixedClock;
use seroni_http::openapi::{ApiSchema, OperationSpec};
use seroni_http::{
    DispatcherConfig, OperationBuilder, Request, RouteOptions, Router, TestClient, json_response,
};
use seroni_mcp::{McpConfig, McpServer, McpTool, ProtectedResource, canonical_resource};
use seroni_ratelimit::{MemoryRateLimiter, RateLimitPolicy};
use tempfile::NamedTempFile;

#[test]
fn resource_uri_conformance_vectors() {
    let fixture = json("mcp/resource-uris.json");
    let cases = fixture["cases"].as_array().unwrap();
    assert!(
        cases.len() >= 50,
        "expected at least 50 resource URI vectors, got {}",
        cases.len()
    );

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let uri = case["uri"].as_str().unwrap();
        let expect = &case["expect"];
        let refused = expect
            .get("refused")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let result = canonical_resource(uri);
        if refused {
            assert!(
                result.is_err(),
                "{name}: expected {uri:?} to be refused, but got {:?}",
                result
            );
        } else {
            let want = expect["canonical"].as_str().unwrap();
            match result {
                Ok(got) => assert_eq!(got, want, "{name}: canonical mismatch for {uri:?}"),
                Err(err) => panic!("{name}: expected {uri:?} -> {want:?}, but refused: {err}"),
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct OrderView {
    id: String,
    status: String,
}

fn get_order_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/api/orders/{orderId}", "getOrder")
        .summary("Read an order")
        .path_param::<String>("orderId")
        .response::<OrderView>(200)
        .require_permission("orders:sales:order:read")
        .build()
}

struct OpenSslRsaSigner {
    pem_path: NamedTempFile,
    n_b64: String,
    e_b64: String,
    now: Timestamp,
}

impl OpenSslRsaSigner {
    fn new(now: Timestamp) -> Self {
        let key_file = NamedTempFile::new().unwrap();
        let gen_out = Command::new("openssl")
            .args([
                "genpkey",
                "-algorithm",
                "RSA",
                "-pkeyopt",
                "rsa_keygen_bits:2048",
                "-out",
                key_file.path().to_str().unwrap(),
            ])
            .output()
            .expect("openssl genpkey");
        assert!(gen_out.status.success(), "openssl genpkey failed");

        let pub_der = Command::new("openssl")
            .args([
                "rsa",
                "-in",
                key_file.path().to_str().unwrap(),
                "-pubout",
                "-RSAPublicKey_out",
                "-outform",
                "DER",
            ])
            .output()
            .expect("openssl rsa pubout");
        assert!(pub_der.status.success(), "openssl rsa pubout failed");

        let (n, e) = parse_pkcs1_rsa_pub_der(&pub_der.stdout);
        Self {
            pem_path: key_file,
            n_b64: b64url(n),
            e_b64: b64url(e),
            now,
        }
    }

    fn jwks(&self) -> Value {
        json!({
            "keys": [{
                "kty": "RSA",
                "use": "sig",
                "alg": "RS256",
                "kid": "k-conf",
                "n": self.n_b64,
                "e": self.e_b64,
            }]
        })
    }

    fn sign(&self, issuer: &str, aud: Value, scope: &str) -> String {
        let header = json!({ "alg": "RS256", "kid": "k-conf", "typ": "JWT" });
        let claims = json!({
            "iss": issuer,
            "aud": aud,
            "sub": "prn_CONF_AGENT",
            "type": "SERVICE",
            "token_use": "api",
            "tier": "CLIENT",
            "clients": ["clt_1:acme"],
            "scope": scope,
            "iat": self.now.as_second(),
            "exp": self.now.as_second() + 3600,
        });
        let h = b64url(&serde_json::to_vec(&header).unwrap());
        let c = b64url(&serde_json::to_vec(&claims).unwrap());
        let signing_input = format!("{h}.{c}");

        let msg_file = NamedTempFile::new().unwrap();
        fs::write(msg_file.path(), signing_input.as_bytes()).unwrap();
        let sig_out = Command::new("openssl")
            .args([
                "dgst",
                "-sha256",
                "-sign",
                self.pem_path.path().to_str().unwrap(),
                msg_file.path().to_str().unwrap(),
            ])
            .output()
            .expect("openssl dgst -sign");
        assert!(sig_out.status.success(), "openssl sign failed");
        format!("{signing_input}.{}", b64url(&sig_out.stdout))
    }
}

fn b64url(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        }
    }
    out
}

fn parse_pkcs1_rsa_pub_der(der: &[u8]) -> (&[u8], &[u8]) {
    fn read_len(b: &[u8], i: &mut usize) -> usize {
        let first = b[*i];
        *i += 1;
        if first & 0x80 == 0 {
            first as usize
        } else {
            let n = (first & 0x7f) as usize;
            let mut v = 0usize;
            for _ in 0..n {
                v = (v << 8) | (b[*i] as usize);
                *i += 1;
            }
            v
        }
    }
    let mut i = 0;
    assert_eq!(der[i], 0x30);
    i += 1;
    let _ = read_len(der, &mut i);
    assert_eq!(der[i], 0x02);
    i += 1;
    let n_len = read_len(der, &mut i);
    let mut n = &der[i..i + n_len];
    if n.first() == Some(&0) {
        n = &n[1..];
    }
    i += n_len;
    assert_eq!(der[i], 0x02);
    i += 1;
    let e_len = read_len(der, &mut i);
    let mut e = &der[i..i + e_len];
    if e.first() == Some(&0) {
        e = &e[1..];
    }
    (n, e)
}

async fn setup_mcp_with_auth(
    signer: &OpenSslRsaSigner,
    issuer: &str,
    accept_issuer_audience: bool,
) -> (McpServer, TestClient) {
    let clock = Arc::new(FixedClock::at(signer.now));
    let jwks =
        Arc::new(PlatformJwks::new(issuer, Duration::from_secs(2), clock.clone(), false).unwrap());
    jwks.load_static_jwks(&signer.jwks()).await;
    let store = Arc::new(MemorySessionStore::new(clock.clone()));
    let auth = Arc::new(AuthService::new(
        AuthConfig::new("orders", "https://orders.example.test"),
        jwks,
        store,
        clock,
    ));

    let mut router = Router::new();
    auth.mount(&mut router);
    auth.install_resolvers(&mut router);

    router.operation(
        get_order_spec(),
        Arc::new(|req: Request| {
            Box::pin(async move {
                let id = req.path_param("orderId").unwrap().to_owned();
                json_response(
                    StatusCode::OK,
                    &OrderView {
                        id,
                        status: "OPEN".to_owned(),
                    },
                )
            })
        }),
        RouteOptions::new(),
    );

    let pol = RateLimitPolicy::of(100, Duration::from_secs(60)).unwrap();
    let lim = Arc::new(MemoryRateLimiter::new("mcp-conf", pol, 100).unwrap());

    let mcp = McpServer::builder(
        McpConfig::new("orders")
            .with_enabled(true)
            .with_public_url("HTTPS://Orders.Example.Test:443/mcp")
            .with_authorization_server(issuer)
            .with_accept_issuer_audience(accept_issuer_audience),
    )
    .tool(McpTool::for_operation(
        get_order_spec(),
        "get_order",
        "Read one order by its id.",
    ))
    .rate_limiter(lim)
    .build()
    .unwrap();
    mcp.mount(&mut router).unwrap();

    let client = TestClient::new(router.build(DispatcherConfig::default()).unwrap());
    (mcp, client)
}

#[tokio::test]
async fn end_to_end_fw_mcp_and_fw_auth_rfc8707_resource_enforcement() {
    let issuer = "https://platform.example.test";
    let canonical = "https://orders.example.test/mcp";
    let now: Timestamp = "2026-10-18T12:00:00Z".parse().unwrap();
    let signer = OpenSslRsaSigner::new(now);

    let (mcp, client) = setup_mcp_with_auth(&signer, issuer, false).await;
    assert_eq!(mcp.canonical_public_url(), Some(canonical));
    assert_eq!(
        mcp.resource_definition(),
        Some(ProtectedResource {
            uri: canonical.to_owned(),
            name: "orders tools".to_owned(),
        })
    );

    let scopes = "orders:admin:mcp:call orders:sales:order:read";
    let res_tok = signer.sign(issuer, json!(canonical), scopes);
    let issuer_tok = signer.sign(issuer, json!(issuer), scopes);
    let other_res_tok = signer.sign(issuer, json!("https://other.example.test/mcp"), scopes);

    // 1. Protected resource metadata publishes canonical resource URI.
    let md = client
        .get("/.well-known/oauth-protected-resource/mcp")
        .await;
    assert_eq!(md.status, 200);
    let md_json: Value = md.json().unwrap();
    assert_eq!(md_json["resource"], canonical);
    assert_eq!(md_json["authorization_servers"], json!([issuer]));

    // 2. Resource token lists and invokes get_order in process.
    let mut call_req = Request::new(Method::POST, "/mcp");
    call_req.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {res_tok}")).unwrap(),
    );
    call_req
        .headers
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    call_req.body = Bytes::from_static(
        br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_order","arguments":{"orderId":"ord_99"}}}"#,
    );
    let call_resp = client.send(call_req).await;
    assert_eq!(call_resp.status, 200, "{}", call_resp.text());
    let call_val: Value = call_resp.json().unwrap();
    assert_eq!(call_val["result"]["structuredContent"]["id"], "ord_99");
    assert_eq!(call_val["result"]["structuredContent"]["status"], "OPEN");

    // 3. Resource token is refused on normal application HTTP routes.
    let mut http_with_res = Request::new(Method::GET, "/api/orders/ord_99");
    http_with_res.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {res_tok}")).unwrap(),
    );
    assert_eq!(client.send(http_with_res).await.status, 401);

    // 4. Platform-issuer token is refused on /mcp in strict mode (401 + WWW-Authenticate).
    let mut mcp_with_issuer = Request::new(Method::POST, "/mcp");
    mcp_with_issuer.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {issuer_tok}")).unwrap(),
    );
    mcp_with_issuer.body = Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
    let refused = client.send(mcp_with_issuer).await;
    assert_eq!(refused.status, 401);
    assert_eq!(
        refused.header("www-authenticate"),
        Some(
            r#"Bearer resource_metadata="https://orders.example.test/.well-known/oauth-protected-resource/mcp""#
        )
    );

    // 5. Transition mode (accept_issuer_audience = true) accepts issuer token, still refuses other resource.
    let (_mcp_t, client_t) = setup_mcp_with_auth(&signer, issuer, true).await;
    let mut trans_issuer = Request::new(Method::POST, "/mcp");
    trans_issuer.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {issuer_tok}")).unwrap(),
    );
    trans_issuer.body = Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
    assert_eq!(client_t.send(trans_issuer).await.status, 200);

    let mut trans_other = Request::new(Method::POST, "/mcp");
    trans_other.headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {other_res_tok}")).unwrap(),
    );
    trans_other.body = Bytes::from_static(br#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
    assert_eq!(client_t.send(trans_other).await.status, 401);
}
