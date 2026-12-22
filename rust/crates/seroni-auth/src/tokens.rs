//! Stateless platform bearer access token verifier (`PlatformTokens`, sessions contract 5.6).

use std::sync::Arc;
use std::time::Duration;

use jiff::Timestamp;
use serde_json::Value;
use seroni_core::Clock;

use crate::jwt::{
    CheckedJwt, ClaimsMapper, PlatformError, PlatformJwks, check_access_token_audiences, claim_str,
    claim_strings, default_claims_mapper, seconds_to_datetime, verify_jwt,
};
use crate::principal::Principal;

/// Verified FlowCatalyst platform access token (`token_use = "api"`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessToken {
    /// Authenticated principal (including scopes).
    pub principal: Principal,
    /// OAuth authorized party (`azp`), empty when absent.
    pub authorized_party: String,
    /// Expiration timestamp.
    pub expires_at: Timestamp,
    /// Protected resource URI (`aud`, RFC 8707) when verified via
    /// [`PlatformTokens::verify_resource`] and matched; `None` for platform-audience tokens.
    pub resource: Option<String>,
}

impl AccessToken {
    /// Reports whether the principal may act for `client`.
    #[must_use]
    pub fn may_act_for(&self, client: &str) -> bool {
        self.principal.may_act_for(client)
    }

    /// Reports whether the principal may use `application_code`.
    #[must_use]
    pub fn may_use(&self, application_code: &str) -> bool {
        self.principal.may_use(application_code)
    }
}

/// Closed set of outcomes returned by [`PlatformTokens::verify`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenResult {
    /// Signature and claims are valid.
    Valid(Box<AccessToken>),
    /// Token refused with a contract reason (`malformed`, `alg`, `crit`, `kid`, `unknown_kid`,
    /// `signature`, `iss`, `aud`, `expired`, `not_yet_valid`, `iat`, `token_use`, `sub`).
    Invalid(&'static str),
    /// Platform JWKS could not be fetched (answer HTTP 503, not 401).
    Unavailable(String),
}

/// Verifies OIDC / FlowCatalyst bearer access tokens (`RS256` or `ML-DSA-65`, default
/// `token_use=api`).
pub struct PlatformTokens {
    platform: Arc<PlatformJwks>,
    clock: Arc<dyn Clock>,
    claims_mapper: ClaimsMapper,
    audience: Option<String>,
    required_token_use: Option<String>,
}

impl PlatformTokens {
    /// Creates a verifier for `issuer` (base URL).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] if `issuer` is malformed or uses plain `http://` when
    /// `allow_plain_http` is `false`.
    pub fn new(
        issuer: impl Into<String>,
        timeout: Duration,
        clock: Arc<dyn Clock>,
        allow_plain_http: bool,
    ) -> Result<Self, PlatformError> {
        let platform = Arc::new(PlatformJwks::new(
            issuer,
            timeout,
            Arc::clone(&clock),
            allow_plain_http,
        )?);
        Ok(Self::from_jwks(platform, clock))
    }

    /// Creates a verifier sharing an existing [`PlatformJwks`] cache.
    #[must_use]
    pub fn from_jwks(platform: Arc<PlatformJwks>, clock: Arc<dyn Clock>) -> Self {
        Self {
            platform,
            clock,
            claims_mapper: default_claims_mapper(),
            audience: None,
            required_token_use: Some("api".to_owned()),
        }
    }

    /// Sets a custom [`ClaimsMapper`] for standalone OIDC providers.
    #[must_use]
    pub fn with_claims_mapper(mut self, mapper: ClaimsMapper) -> Self {
        self.claims_mapper = mapper;
        self
    }

    /// Sets the expected `aud` claim on ordinary access tokens (defaults to the issuer URL).
    #[must_use]
    pub fn with_audience(mut self, audience: impl Into<String>) -> Self {
        self.audience = Some(audience.into());
        self
    }

    /// Sets the required `token_use` claim on access tokens (defaults to `Some("api")`).
    /// Pass `None` to accept standard OIDC access tokens that omit `token_use`.
    #[must_use]
    pub fn with_required_token_use(mut self, value: Option<String>) -> Self {
        self.required_token_use = value;
        self
    }

    /// Returns the underlying shared JWKS cache.
    #[must_use]
    pub fn jwks(&self) -> &Arc<PlatformJwks> {
        &self.platform
    }

    /// Verifies a compact bearer access token (without the `"Bearer "` prefix) issued for the
    /// platform (`aud` equals or contains the issuer).
    pub async fn verify(&self, token: &str) -> TokenResult {
        self.verify_internal(token, None, false).await
    }

    /// Verifies a compact bearer access token issued for a specific protected `resource` URI
    /// (RFC 8707, `docs/contracts/mcp.md` §4.4).
    ///
    /// A token whose audience is only the platform issuer is rejected with `Invalid("aud")` unless
    /// `accept_issuer_audience` is `true` (one-release transition), in which case
    /// [`AccessToken::resource`] is `None`.
    pub async fn verify_resource(
        &self,
        token: &str,
        resource: &str,
        accept_issuer_audience: bool,
    ) -> TokenResult {
        if resource.is_empty() {
            return TokenResult::Invalid("aud");
        }
        self.verify_internal(token, Some(resource), accept_issuer_audience)
            .await
    }

    async fn verify_internal(
        &self,
        token: &str,
        resource: Option<&str>,
        accept_issuer_audience: bool,
    ) -> TokenResult {
        let checked = match verify_jwt(token, &self.platform).await {
            Ok(c) => c,
            Err(e) => return TokenResult::Unavailable(e.to_string()),
        };
        let claims = match checked {
            CheckedJwt::Valid { claims, .. } => claims,
            CheckedJwt::Invalid(reason) => return TokenResult::Invalid(reason),
        };
        let issuer = self.platform.issuer();
        let default_aud = self.audience.as_deref().unwrap_or(issuer);
        let accepted: Vec<&str> = match resource {
            Some(res) if accept_issuer_audience => vec![res, default_aud],
            Some(res) => vec![res],
            None => vec![default_aud],
        };
        if let Some(reason) = check_access_token_audiences(
            &claims,
            issuer,
            &accepted,
            self.required_token_use.as_deref(),
            self.clock.now(),
        ) {
            return TokenResult::Invalid(reason);
        }
        let matched_resource = resource.and_then(|res| {
            claim_strings(claims.get("aud"))
                .iter()
                .any(|a| a == res)
                .then(|| res.to_owned())
        });
        let Some(principal) = (self.claims_mapper)(&claims, true) else {
            return TokenResult::Invalid("sub");
        };
        let exp = claims.get("exp").and_then(Value::as_f64).unwrap_or(0.0);
        TokenResult::Valid(Box::new(AccessToken {
            principal,
            authorized_party: claim_str(&claims, "azp").to_owned(),
            expires_at: seconds_to_datetime(exp),
            resource: matched_resource,
        }))
    }
}
