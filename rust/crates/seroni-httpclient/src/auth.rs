//! Outbound HTTP authentication strategies including single-flight OAuth2 Client Credentials.

use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use http::header::{AUTHORIZATION, HeaderName, HeaderValue};
use serde::Deserialize;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::error::{ClientError, ClientErrorKind};

/// Authentication strategy applied to outbound HTTP requests.
#[derive(Clone)]
pub enum AuthStrategy {
    /// No authentication header.
    None,
    /// Static `Authorization: Bearer <token>`.
    Bearer(Arc<Zeroizing<String>>),
    /// Static `Authorization: Basic <base64(user:pass)>`.
    Basic {
        /// Username.
        username: String,
        /// Password.
        password: Arc<Zeroizing<String>>,
    },
    /// Static custom header (for example `X-Api-Key`).
    Header {
        /// Header name.
        name: HeaderName,
        /// Header secret value.
        value: Arc<Zeroizing<String>>,
    },
    /// OAuth2 `client_credentials` token manager with single-flight refresh.
    ClientCredentials(Arc<ClientCredentialsManager>),
}

impl AuthStrategy {
    /// Static bearer token.
    pub fn bearer(token: impl Into<String>) -> Self {
        Self::Bearer(Arc::new(Zeroizing::new(token.into())))
    }

    /// Static HTTP basic credentials.
    pub fn basic(username: impl Into<String>, password: impl Into<String>) -> Self {
        Self::Basic {
            username: username.into(),
            password: Arc::new(Zeroizing::new(password.into())),
        }
    }

    /// Static custom authentication header.
    pub fn header(name: HeaderName, value: impl Into<String>) -> Self {
        Self::Header {
            name,
            value: Arc::new(Zeroizing::new(value.into())),
        }
    }

    /// OAuth2 `client_credentials` token flow.
    pub fn client_credentials(
        service: impl Into<String>,
        token_url: impl Into<String>,
        client_id: impl Into<String>,
        client_secret: impl Into<String>,
        scope: Option<String>,
        http: reqwest::Client,
    ) -> Self {
        Self::ClientCredentials(Arc::new(ClientCredentialsManager::new(
            service.into(),
            token_url.into(),
            client_id.into(),
            client_secret.into(),
            scope,
            http,
        )))
    }

    /// Computes `(HeaderName, HeaderValue)` to attach to an outbound request.
    pub(crate) async fn header_for_request(
        &self,
        service: &str,
        force_refresh: bool,
    ) -> Result<Option<(HeaderName, HeaderValue)>, ClientError> {
        match self {
            Self::None => Ok(None),
            Self::Bearer(tok) => {
                let hv =
                    HeaderValue::from_str(&format!("Bearer {}", tok.as_str())).map_err(|_| {
                        ClientError::new(ClientErrorKind::Auth, service, "invalid bearer token")
                    })?;
                Ok(Some((AUTHORIZATION, hv)))
            }
            Self::Basic { username, password } => {
                let raw = Zeroizing::new(format!("{username}:{}", password.as_str()));
                let enc = BASE64_STANDARD.encode(raw.as_bytes());
                let hv = HeaderValue::from_str(&format!("Basic {enc}")).map_err(|_| {
                    ClientError::new(ClientErrorKind::Auth, service, "invalid basic credentials")
                })?;
                Ok(Some((AUTHORIZATION, hv)))
            }
            Self::Header { name, value } => {
                let hv = HeaderValue::from_str(value.as_str()).map_err(|_| {
                    ClientError::new(ClientErrorKind::Auth, service, "invalid auth header value")
                })?;
                Ok(Some((name.clone(), hv)))
            }
            Self::ClientCredentials(mgr) => {
                let token = mgr.token(force_refresh).await?;
                let hv =
                    HeaderValue::from_str(&format!("Bearer {}", token.as_str())).map_err(|_| {
                        ClientError::new(ClientErrorKind::Auth, service, "invalid oauth2 token")
                    })?;
                Ok(Some((AUTHORIZATION, hv)))
            }
        }
    }

    pub(crate) fn supports_refresh(&self) -> bool {
        matches!(self, Self::ClientCredentials(_))
    }
}

struct CachedToken {
    token: Arc<Zeroizing<String>>,
    refresh_at: Instant,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    expires_in: Option<u64>,
}

/// Single-flight OAuth2 `client_credentials` token manager.
pub struct ClientCredentialsManager {
    service: String,
    token_url: String,
    client_id: String,
    client_secret: Zeroizing<String>,
    scope: Option<String>,
    http: reqwest::Client,
    state: Mutex<Option<CachedToken>>,
}

impl ClientCredentialsManager {
    fn new(
        service: String,
        token_url: String,
        client_id: String,
        client_secret: String,
        scope: Option<String>,
        http: reqwest::Client,
    ) -> Self {
        Self {
            service,
            token_url,
            client_id,
            client_secret: Zeroizing::new(client_secret),
            scope,
            http,
            state: Mutex::new(None),
        }
    }

    /// Returns a valid access token, coalescing concurrent refreshes behind the mutex.
    pub async fn token(&self, force_refresh: bool) -> Result<Arc<Zeroizing<String>>, ClientError> {
        let mut guard = self.state.lock().await;
        let now = Instant::now();
        if !force_refresh
            && let Some(cached) = guard.as_ref()
            && now < cached.refresh_at
        {
            return Ok(Arc::clone(&cached.token));
        }

        let mut form = vec![
            ("grant_type", "client_credentials"),
            ("client_id", self.client_id.as_str()),
            ("client_secret", self.client_secret.as_str()),
        ];
        if let Some(scope) = &self.scope {
            form.push(("scope", scope.as_str()));
        }

        let resp = self
            .http
            .post(&self.token_url)
            .form(&form)
            .send()
            .await
            .map_err(|_| {
                ClientError::new(
                    ClientErrorKind::Auth,
                    &self.service,
                    "failed to contact OAuth2 token endpoint",
                )
            })?;
        if !resp.status().is_success() {
            return Err(ClientError::new(
                ClientErrorKind::Auth,
                &self.service,
                "OAuth2 token endpoint rejected credentials",
            )
            .with_status(resp.status().as_u16()));
        }
        let body: TokenResponse = resp.json().await.map_err(|_| {
            ClientError::new(
                ClientErrorKind::Auth,
                &self.service,
                "invalid OAuth2 token response",
            )
        })?;
        let ttl = body.expires_in.unwrap_or(300);
        let refresh_after = ttl.saturating_sub(30).max(1);
        let token = Arc::new(Zeroizing::new(body.access_token));
        *guard = Some(CachedToken {
            token: Arc::clone(&token),
            refresh_at: Instant::now() + Duration::from_secs(refresh_after),
        });
        Ok(token)
    }
}
