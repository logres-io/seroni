//! Self-contained FlowCatalyst platform REST client (using `reqwest` rustls-tls + OAuth2 client_credentials).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use reqwest::Method;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{ApplicationCode, Clock, PrincipalId, Secret};
use thiserror::Error;
use tokio::sync::Mutex as AsyncMutex;

/// Classification of a platform HTTP failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlatformErrorKind {
    /// Resource not found (404).
    NotFound,
    /// Platform refused the caller's request with an explicit code/message (400/403/409/422).
    Rejected,
    /// Application service account lacks permission (403 without domain rejection code).
    Forbidden,
    /// Transport error, 5xx, timeout, or unparseable response.
    Other,
}

/// Error returned by [`PlatformClient`].
#[derive(Debug, Error)]
#[error("{message}")]
pub struct PlatformError {
    /// Failure classification.
    pub kind: PlatformErrorKind,
    /// HTTP status code (0 on transport failure).
    pub status: u16,
    /// Machine error code returned by the platform, if any.
    pub code: String,
    /// Caller-safe message returned by the platform, if any.
    pub server_message: String,
    /// Diagnostic message (never contains tokens or secrets).
    pub message: String,
}

impl PlatformError {
    fn transport(msg: impl Into<String>) -> Self {
        let message = msg.into();
        Self {
            kind: PlatformErrorKind::Other,
            status: 0,
            code: String::new(),
            server_message: String::new(),
            message,
        }
    }

    fn disabled() -> Self {
        Self {
            kind: PlatformErrorKind::Other,
            status: 0,
            code: "DISABLED".to_owned(),
            server_message: String::new(),
            message: "the Logres platform client is disabled".to_owned(),
        }
    }
}

/// Configuration for [`PlatformClient`].
#[derive(Clone)]
pub struct PlatformConfig {
    /// Whether the platform integration is enabled (`logres.enabled`).
    pub enabled: bool,
    /// Platform base URL (for example `https://platform.example.com`).
    pub base_url: String,
    /// Owning application code (`logres.application`).
    pub application: ApplicationCode,
    /// OAuth2 client id for service-account token exchange.
    pub client_id: String,
    /// OAuth2 client secret.
    pub client_secret: Option<Secret>,
    /// Optional static bearer token (skips token endpoint exchange; useful for tests).
    pub static_token: Option<Secret>,
    /// Optional static service principal id (skips token introspection; useful for tests).
    pub static_service_principal: Option<PrincipalId>,
    /// Per-request HTTP timeout.
    pub timeout: Duration,
}

impl PlatformConfig {
    /// Creates a disabled client configuration for `application`.
    #[must_use]
    pub fn disabled(application: ApplicationCode) -> Self {
        Self {
            enabled: false,
            base_url: String::new(),
            application,
            client_id: String::new(),
            client_secret: None,
            static_token: None,
            static_service_principal: None,
            timeout: Duration::from_secs(10),
        }
    }
}

struct CachedToken {
    access_token: String,
    expires_at: Timestamp,
    service_principal: Option<PrincipalId>,
}

/// Self-contained HTTP client for FlowCatalyst platform APIs.
pub struct PlatformClient {
    cfg: PlatformConfig,
    http: reqwest::Client,
    clock: Arc<dyn Clock>,
    token: AsyncMutex<Option<CachedToken>>,
    client_aliases: Mutex<HashMap<String, String>>,
}

impl PlatformClient {
    /// Constructs a [`PlatformClient`].
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] if the underlying TLS HTTP client cannot be built.
    pub fn new(cfg: PlatformConfig, clock: Arc<dyn Clock>) -> Result<Self, PlatformError> {
        let http = reqwest::Client::builder()
            .timeout(cfg.timeout)
            .redirect(Policy::none())
            .build()
            .map_err(|e| PlatformError::transport(e.to_string()))?;
        Ok(Self {
            cfg,
            http,
            clock,
            token: AsyncMutex::new(None),
            client_aliases: Mutex::new(HashMap::new()),
        })
    }

    /// Reports whether the platform connection is enabled.
    #[must_use]
    pub const fn enabled(&self) -> bool {
        self.cfg.enabled
    }

    /// Returns the configured application code.
    #[must_use]
    pub const fn application(&self) -> &ApplicationCode {
        &self.cfg.application
    }

    /// Returns the base URL without trailing slash.
    #[must_use]
    pub fn base_url(&self) -> &str {
        self.cfg.base_url.trim_end_matches('/')
    }

    /// The base URL of the platform's push gateway, `{base url}/api`: the address a push reader
    /// subscribes and listens at (`POST {base}/push/subscriptions`, `GET {base}/push/stream`).
    /// A server-rendered page listens there from the browser, so the application hands it to the UI
    /// module as an option (`seroni_ui::views::ViewsConfig::with_push_gateway`), which does not
    /// depend on this crate.
    ///
    /// It is the address this service calls the platform at. A deployment whose service reaches
    /// the platform over an internal address gives the UI module the public one from its own
    /// configuration instead: a browser has to reach it.
    ///
    /// # Errors
    ///
    /// A disabled client has no platform to name, and a client without a base URL none either; the
    /// UI module is then built without a gateway.
    pub fn push_base_url(&self) -> Result<String, PlatformError> {
        if !self.cfg.enabled {
            return Err(PlatformError::disabled());
        }
        let base = self.base_url();
        if base.is_empty() {
            return Err(PlatformError::transport(
                "logres.base-url is not set: there is no push gateway to name",
            ));
        }
        Ok(format!("{base}/api"))
    }

    /// Returns a canonical client identifier if previously observed, else `client`.
    #[must_use]
    pub fn canonical_client(&self, client: &str) -> String {
        self.client_aliases
            .lock()
            .ok()
            .and_then(|m| m.get(client).cloned())
            .unwrap_or_else(|| client.to_owned())
    }

    /// Records a client identifier -> platform id alias for secret cache coalescing.
    pub fn remember_client_alias(&self, alias: impl Into<String>, canonical: impl Into<String>) {
        if let Ok(mut m) = self.client_aliases.lock() {
            m.insert(alias.into(), canonical.into());
        }
    }

    /// Resolves the application's own service principal id (cached with the OAuth2 token).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] when the token cannot be obtained or contains no `sub`.
    pub async fn service_principal(&self) -> Result<PrincipalId, PlatformError> {
        if let Some(pid) = &self.cfg.static_service_principal {
            return Ok(pid.clone());
        }
        let _ = self.access_token().await?;
        let guard = self.token.lock().await;
        if let Some(cached) = guard.as_ref()
            && let Some(pid) = &cached.service_principal
        {
            return Ok(pid.clone());
        }
        Err(PlatformError::transport(
            "service principal could not be resolved from platform token",
        ))
    }

    /// Checks that the platform gives this service a token, asking for one unless a current one is
    /// held.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] when it does not, and when the client is disabled.
    pub async fn verify_credentials(&self) -> Result<(), PlatformError> {
        self.access_token().await.map(drop)
    }

    async fn access_token(&self) -> Result<String, PlatformError> {
        if !self.cfg.enabled {
            return Err(PlatformError::disabled());
        }
        if let Some(tok) = &self.cfg.static_token {
            return Ok(tok.reveal().to_owned());
        }
        let mut guard = self.token.lock().await;
        let now = self.clock.now();
        if let Some(cached) = guard.as_ref()
            && now + SignedDuration::from_secs(30) < cached.expires_at
        {
            return Ok(cached.access_token.clone());
        }
        let secret = self
            .cfg
            .client_secret
            .as_ref()
            .map(Secret::reveal)
            .unwrap_or("");
        let url = format!("{}/oauth/token", self.base_url());
        let resp = self
            .http
            .post(&url)
            .form(&[
                ("grant_type", "client_credentials"),
                ("client_id", self.cfg.client_id.as_str()),
                ("client_secret", secret),
            ])
            .send()
            .await
            .map_err(|e| PlatformError::transport(format!("token request failed: {e}")))?;
        if !resp.status().is_success() {
            return Err(PlatformError::transport(format!(
                "token endpoint returned HTTP {}",
                resp.status().as_u16()
            )));
        }
        let val: Value = resp
            .json()
            .await
            .map_err(|e| PlatformError::transport(format!("invalid token JSON: {e}")))?;
        let access_token = val
            .get("access_token")
            .and_then(Value::as_str)
            .ok_or_else(|| PlatformError::transport("token response missing access_token"))?
            .to_owned();
        let expires_in = val
            .get("expires_in")
            .and_then(Value::as_i64)
            .unwrap_or(300)
            .max(1);
        let service_principal =
            extract_jwt_sub(&access_token).and_then(|s| PrincipalId::try_from(s.as_str()).ok());
        *guard = Some(CachedToken {
            access_token: access_token.clone(),
            expires_at: now + SignedDuration::from_secs(expires_in),
            service_principal,
        });
        Ok(access_token)
    }

    /// Executes an authenticated JSON request against the platform API.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] with classified [`PlatformErrorKind`].
    pub async fn exchange(
        &self,
        method: Method,
        path: &str,
        query: &[(String, String)],
        body: Option<&Value>,
        classify_rejected: bool,
    ) -> Result<Value, PlatformError> {
        let is_write = method != Method::GET && method != Method::HEAD;
        let token = self.access_token().await?;
        let url = format!("{}{path}", self.base_url());
        let mut req = self.http.request(method, &url).bearer_auth(token);
        if !query.is_empty() {
            req = req.query(query);
        }
        if let Some(b) = body {
            req = req.json(b);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| PlatformError::transport(format!("platform request failed: {e}")))?;
        let status = resp.status().as_u16();
        let raw_bytes = resp
            .bytes()
            .await
            .map_err(|e| PlatformError::transport(format!("failed reading platform body: {e}")))?;
        if (200..300).contains(&status) {
            if raw_bytes.is_empty() {
                return Ok(Value::Null);
            }
            return serde_json::from_slice(&raw_bytes)
                .map_err(|e| PlatformError::transport(format!("invalid platform JSON: {e}")));
        }

        let parsed: Option<Value> = serde_json::from_slice(&raw_bytes).ok();
        let code = parsed
            .as_ref()
            .and_then(|v| v.get("code").or_else(|| v.get("error")))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let server_message = parsed
            .as_ref()
            .and_then(|v| v.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let kind = match status {
            404 => PlatformErrorKind::NotFound,
            403 => {
                let is_domain_reject = classify_rejected
                    && is_write
                    && ((!code.is_empty() && !code.eq_ignore_ascii_case("FORBIDDEN"))
                        || (code == "FORBIDDEN"
                            && !server_message.is_empty()
                            && server_message != "internal"));
                if is_domain_reject {
                    PlatformErrorKind::Rejected
                } else {
                    PlatformErrorKind::Forbidden
                }
            }
            400 | 409 | 422 => {
                if classify_rejected {
                    PlatformErrorKind::Rejected
                } else {
                    PlatformErrorKind::Other
                }
            }
            500..=599 if classify_rejected && is_write && code == "INVITE_DELIVERY_FAILED" => {
                PlatformErrorKind::Rejected
            }
            _ => PlatformErrorKind::Other,
        };
        let message = if server_message.is_empty() {
            format!("platform returned HTTP {status} ({code})")
        } else {
            format!("HTTP {status} {code}: {server_message}")
        };
        Err(PlatformError {
            kind,
            status,
            code,
            server_message,
            message,
        })
    }

    fn app_path(&self) -> String {
        format!("/api/applications/{}", self.cfg.application.as_str())
    }

    /// Reveals a per-client platform configuration secret.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on refusal or transport error.
    pub async fn reveal_config_secret(
        &self,
        section: &str,
        property: &str,
        client: &str,
    ) -> Result<Secret, PlatformError> {
        let path = format!(
            "/api/config/{}/{section}/{property}/secret",
            self.cfg.application.as_str()
        );
        let q = vec![("client".to_owned(), client.to_owned())];
        let val = self.exchange(Method::GET, &path, &q, None, true).await?;
        let secret_str = val
            .get("value")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if let Some(cid) = val.get("clientId").and_then(Value::as_str)
            && !cid.is_empty()
        {
            self.remember_client_alias(client, cid);
        }
        Ok(Secret::new(secret_str))
    }

    /// Reports scheduled job completion (`POST /api/scheduled-jobs/instances/{id}/complete`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on non-2xx or network error.
    pub async fn complete_job_instance(
        &self,
        instance_id: &str,
        status: &str,
        result_json: Option<&str>,
    ) -> Result<(), PlatformError> {
        let path = format!("/api/scheduled-jobs/instances/{instance_id}/complete");
        let mut body = serde_json::Map::new();
        body.insert("status".to_owned(), Value::String(status.to_owned()));
        if let Some(res) = result_json {
            let parsed = serde_json::from_str::<Value>(res)
                .unwrap_or_else(|_| Value::String(res.to_owned()));
            body.insert("result".to_owned(), parsed);
        }
        let _ = self
            .exchange(Method::POST, &path, &[], Some(&Value::Object(body)), false)
            .await?;
        Ok(())
    }

    /// Appends a log entry to a scheduled job instance.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on non-2xx or network error.
    pub async fn log_job_instance(
        &self,
        instance_id: &str,
        level: &str,
        message: &str,
    ) -> Result<(), PlatformError> {
        let path = format!("/api/scheduled-jobs/instances/{instance_id}/logs");
        let body = serde_json::json!({ "level": level, "message": message });
        let _ = self
            .exchange(Method::POST, &path, &[], Some(&body), false)
            .await?;
        Ok(())
    }

    /// Lists event types from the platform (`GET /api/event-types`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn event_types(
        &self,
        status: Option<&str>,
        subdomain: Option<&str>,
        aggregate: Option<&str>,
    ) -> Result<Vec<EventTypeInfo>, PlatformError> {
        let mut q = Vec::new();
        if let Some(s) = status {
            q.push(("status".to_owned(), s.to_owned()));
        }
        if let Some(s) = subdomain {
            q.push(("subdomain".to_owned(), s.to_owned()));
        }
        if let Some(s) = aggregate {
            q.push(("aggregate".to_owned(), s.to_owned()));
        }
        let val = self
            .exchange(Method::GET, "/api/event-types", &q, None, false)
            .await?;
        let arr = val
            .get("items")
            .or_else(|| val.get("eventTypes"))
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(arr.iter().filter_map(parse_event_type).collect())
    }

    /// Fetches one event type by id (`GET /api/event-types/{id}`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn event_type(&self, id: &str) -> Result<EventTypeInfo, PlatformError> {
        let path = format!("/api/event-types/{id}");
        let val = self.exchange(Method::GET, &path, &[], None, false).await?;
        parse_event_type(&val).ok_or_else(|| PlatformError::transport("invalid event type JSON"))
    }

    /// Lists roles from the platform (`GET /api/roles`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn roles(&self) -> Result<Vec<RoleInfo>, PlatformError> {
        let val = self
            .exchange(Method::GET, "/api/roles", &[], None, false)
            .await?;
        let arr = val
            .get("roles")
            .or_else(|| val.get("items"))
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(arr.iter().filter_map(parse_role).collect())
    }

    /// Fetches one role by name (`GET /api/roles/{name}`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn role(&self, name: &str) -> Result<RoleInfo, PlatformError> {
        let path = format!("/api/roles/{name}");
        let val = self.exchange(Method::GET, &path, &[], None, false).await?;
        parse_role(&val).ok_or_else(|| PlatformError::transport("invalid role JSON"))
    }

    /// Lists application users (`GET /api/applications/{app}/users`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn users(&self, query: &[(String, String)]) -> Result<UserPageInfo, PlatformError> {
        let path = format!("{}/users", self.app_path());
        let val = self.exchange(Method::GET, &path, query, None, true).await?;
        let arr = val
            .get("users")
            .or_else(|| val.get("items"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let total = val.get("total").and_then(Value::as_i64).unwrap_or(0);
        let page = val.get("page").and_then(Value::as_i64).unwrap_or(0);
        let page_size = val.get("pageSize").and_then(Value::as_i64).unwrap_or(50);
        Ok(UserPageInfo {
            users: arr.iter().filter_map(parse_user).collect(),
            total,
            page,
            page_size,
        })
    }

    /// Reads one application user (`GET /api/applications/{app}/users/{id}`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn user(&self, id: &str) -> Result<UserInfo, PlatformError> {
        let path = format!("{}/users/{id}", self.app_path());
        let val = self.exchange(Method::GET, &path, &[], None, true).await?;
        parse_user(&val).ok_or_else(|| PlatformError::transport("invalid user JSON"))
    }

    /// Invites a user (`POST /api/applications/{app}/users`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn invite_user(&self, body: &Value) -> Result<Value, PlatformError> {
        let path = format!("{}/users", self.app_path());
        self.exchange(Method::POST, &path, &[], Some(body), true)
            .await
    }

    /// Lists invitations (`GET /api/applications/{app}/invitations`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn invitations(
        &self,
        query: &[(String, String)],
    ) -> Result<InvitationPageInfo, PlatformError> {
        let path = format!("{}/invitations", self.app_path());
        let val = self.exchange(Method::GET, &path, query, None, true).await?;
        let arr = val
            .get("invitations")
            .or_else(|| val.get("items"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let total = val.get("total").and_then(Value::as_i64).unwrap_or(0);
        let page = val.get("page").and_then(Value::as_i64).unwrap_or(0);
        let page_size = val.get("pageSize").and_then(Value::as_i64).unwrap_or(50);
        Ok(InvitationPageInfo {
            invitations: arr.iter().filter_map(parse_invitation).collect(),
            total,
            page,
            page_size,
        })
    }

    /// Resends an invitation (`POST /api/applications/{app}/invitations/{id}/resend`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn resend_invitation(
        &self,
        user_id: &str,
        body: &Value,
    ) -> Result<Value, PlatformError> {
        let path = format!("{}/invitations/{user_id}/resend", self.app_path());
        self.exchange(Method::POST, &path, &[], Some(body), true)
            .await
    }

    /// Revokes an invitation (`DELETE /api/applications/{app}/invitations/{id}`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn revoke_invitation(&self, user_id: &str) -> Result<(), PlatformError> {
        let path = format!("{}/invitations/{user_id}", self.app_path());
        let _ = self
            .exchange(Method::DELETE, &path, &[], None, true)
            .await?;
        Ok(())
    }

    /// Lists events (`GET /api/events`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn events(
        &self,
        query: &[(String, String)],
    ) -> Result<Vec<EventInfo>, PlatformError> {
        let val = self
            .exchange(Method::GET, "/api/events", query, None, true)
            .await?;
        let arr = val
            .get("items")
            .or_else(|| val.get("events"))
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(arr.iter().filter_map(parse_event).collect())
    }

    /// Fetches one event by id (`GET /api/events/{id}`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn event(&self, id: &str) -> Result<EventInfo, PlatformError> {
        let path = format!("/api/events/{id}");
        let val = self.exchange(Method::GET, &path, &[], None, true).await?;
        parse_event(&val).ok_or_else(|| PlatformError::transport("invalid event JSON"))
    }

    /// Lists dispatch jobs (`GET /api/dispatch-jobs`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn dispatch_jobs(
        &self,
        query: &[(String, String)],
    ) -> Result<Vec<DispatchJobInfo>, PlatformError> {
        let val = self
            .exchange(Method::GET, "/api/dispatch-jobs", query, None, true)
            .await?;
        let arr = val
            .get("items")
            .or_else(|| val.get("dispatchJobs"))
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(arr.iter().filter_map(parse_job).collect())
    }

    /// Lists dispatch jobs for one event (`GET /api/dispatch-jobs/event/{event_id}`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn dispatch_jobs_for_event(
        &self,
        event_id: &str,
    ) -> Result<Vec<DispatchJobInfo>, PlatformError> {
        let path = format!("/api/dispatch-jobs/event/{event_id}");
        let val = self.exchange(Method::GET, &path, &[], None, true).await?;
        let arr = val
            .get("items")
            .or_else(|| val.get("dispatchJobs"))
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(arr.iter().filter_map(parse_job).collect())
    }

    /// Fetches one dispatch job (`GET /api/dispatch-jobs/{id}`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn dispatch_job(&self, id: &str) -> Result<DispatchJobInfo, PlatformError> {
        let path = format!("/api/dispatch-jobs/{id}");
        let val = self.exchange(Method::GET, &path, &[], None, true).await?;
        parse_job(&val).ok_or_else(|| PlatformError::transport("invalid dispatch job JSON"))
    }

    /// Fetches delivery attempts for one dispatch job (`GET /api/dispatch-jobs/{id}/attempts`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformError`] on failure.
    pub async fn dispatch_job_attempts(&self, id: &str) -> Result<Vec<AttemptInfo>, PlatformError> {
        let path = format!("/api/dispatch-jobs/{id}/attempts");
        let val = self.exchange(Method::GET, &path, &[], None, true).await?;
        let arr = val
            .get("items")
            .or_else(|| val.get("attempts"))
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(arr.iter().filter_map(parse_attempt).collect())
    }
}

fn extract_jwt_sub(jwt: &str) -> Option<String> {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let payload = jwt.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    if val.get("type").and_then(Value::as_str) != Some("SERVICE") {
        return None;
    }
    val.get("sub")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

/// Platform event type record.
#[derive(Debug, Clone)]
pub struct EventTypeInfo {
    /// Event type id.
    pub id: String,
    /// Full event type code.
    pub code: String,
    /// Display name.
    pub name: String,
    /// Optional description.
    pub description: String,
    /// Owning application code.
    pub application: String,
    /// Subdomain segment.
    pub subdomain: String,
    /// Aggregate segment.
    pub aggregate: String,
    /// Event segment.
    pub event: String,
    /// Status (`CURRENT` / `ARCHIVED`).
    pub status: String,
    /// Specification versions.
    pub spec_versions: Vec<SpecVersionInfo>,
}

/// Event type spec version record.
#[derive(Debug, Clone)]
pub struct SpecVersionInfo {
    /// Version string.
    pub version: String,
    /// Version status.
    pub status: String,
    /// Optional JSON schema text.
    pub schema: Option<String>,
}

/// Platform role record.
#[derive(Debug, Clone)]
pub struct RoleInfo {
    /// Role id.
    pub id: String,
    /// Full role name (`{app}:{role}`).
    pub name: String,
    /// Application code.
    pub application: String,
    /// Display name.
    pub display_name: String,
    /// Description.
    pub description: String,
    /// Source (`SDK`, `CODE`, `DATABASE`, ...).
    pub source: String,
    /// Whether client-managed.
    pub client_managed: bool,
    /// Granted permissions.
    pub permissions: Vec<String>,
}

/// Platform user record.
#[derive(Debug, Clone)]
pub struct UserInfo {
    /// Principal id.
    pub id: String,
    /// Email address.
    pub email: String,
    /// Display name.
    pub name: String,
    /// Active flag.
    pub active: bool,
    /// Client id.
    pub client_id: String,
    /// Identity provider type.
    pub idp_type: String,
    /// Assigned roles.
    pub roles: Vec<String>,
    /// Optional invitation status.
    pub invitation: String,
    /// Optional last login timestamp.
    pub last_login_at: String,
    /// Created timestamp.
    pub created_at: String,
}

/// Page of platform users.
#[derive(Debug, Clone)]
pub struct UserPageInfo {
    /// Users on this page.
    pub users: Vec<UserInfo>,
    /// Total matching count.
    pub total: i64,
    /// Current 0-based page.
    pub page: i64,
    /// Page size.
    pub page_size: i64,
}

/// Platform invitation record.
#[derive(Debug, Clone)]
pub struct InvitationInfo {
    /// User id.
    pub user_id: String,
    /// Email.
    pub email: String,
    /// Name.
    pub name: String,
    /// Client id.
    pub client_id: String,
    /// Assigned roles.
    pub roles: Vec<String>,
    /// Status (`PENDING` / `EXPIRED`).
    pub status: String,
    /// Created timestamp.
    pub created_at: String,
    /// Optional expiry timestamp.
    pub expires_at: String,
}

/// Page of platform invitations.
#[derive(Debug, Clone)]
pub struct InvitationPageInfo {
    /// Invitations on this page.
    pub invitations: Vec<InvitationInfo>,
    /// Total count.
    pub total: i64,
    /// Current page.
    pub page: i64,
    /// Page size.
    pub page_size: i64,
}

/// Platform event record.
#[derive(Debug, Clone)]
pub struct EventInfo {
    /// Event id.
    pub id: String,
    /// Event type.
    pub event_type: String,
    /// Source.
    pub source: String,
    /// Subject.
    pub subject: String,
    /// Timestamp.
    pub time: String,
    /// Message group.
    pub message_group: String,
    /// Correlation id.
    pub correlation_id: String,
    /// Client id.
    pub client_id: String,
    /// Causation id.
    pub causation_id: String,
    /// Raw JSON payload string.
    pub data: Option<String>,
    /// Context entries.
    pub context_data: Vec<(String, String)>,
}

/// Platform dispatch job record.
#[derive(Debug, Clone)]
pub struct DispatchJobInfo {
    /// Job id.
    pub id: String,
    /// Event id.
    pub event_id: String,
    /// Subscription id.
    pub subscription_id: String,
    /// Client id.
    pub client_id: String,
    /// Event/task code.
    pub code: String,
    /// Status.
    pub status: String,
    /// Kind (`EVENT` / `TASK`).
    pub kind: String,
    /// Target URL.
    pub target_url: String,
    /// Mode.
    pub mode: String,
    /// Message group.
    pub message_group: String,
    /// Descriptor.
    pub descriptor: String,
    /// Created timestamp.
    pub created_at: String,
    /// Last attempt timestamp.
    pub last_attempt_at: String,
    /// Completed timestamp.
    pub completed_at: String,
    /// Attempt count.
    pub attempt_count: i32,
    /// Protocol.
    pub protocol: String,
    /// Timeout seconds.
    pub timeout_seconds: Option<i32>,
    /// Max retries.
    pub max_retries: Option<i32>,
    /// Retry strategy.
    pub retry_strategy: String,
    /// Last error.
    pub last_error: String,
}

/// Platform delivery attempt record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptInfo {
    /// 1-based attempt number.
    pub attempt_number: i32,
    /// Attempt timestamp.
    pub attempted_at: String,
    /// Completion timestamp.
    pub completed_at: String,
    /// Duration in milliseconds.
    pub duration_millis: Option<i64>,
    /// HTTP status code returned by subscriber.
    pub response_code: Option<i32>,
    /// Subscriber response body text.
    pub response_body: String,
    /// Whether attempt succeeded.
    pub success: bool,
    /// Error message on failure.
    pub error_message: String,
    /// Error type on failure.
    pub error_type: String,
}

fn str_field(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_owned()
}

fn str_list(v: &Value, k: &str) -> Vec<String> {
    v.get(k)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|e| e.as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_event_type(v: &Value) -> Option<EventTypeInfo> {
    let id = str_field(v, "id");
    if id.is_empty() {
        return None;
    }
    let spec_versions = v
        .get("specVersions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|sv| {
                    let schema = sv.get("schema").and_then(|s| match s {
                        Value::Null => None,
                        Value::String(st) if st.trim().is_empty() => None,
                        Value::String(st) => Some(st.clone()),
                        other @ (Value::Bool(_)
                        | Value::Number(_)
                        | Value::Array(_)
                        | Value::Object(_)) => serde_json::to_string(other).ok(),
                    });
                    SpecVersionInfo {
                        version: str_field(sv, "version"),
                        status: str_field(sv, "status"),
                        schema,
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let event = v
        .get("eventName")
        .or_else(|| v.get("event"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    Some(EventTypeInfo {
        id,
        code: str_field(v, "code"),
        name: str_field(v, "name"),
        description: str_field(v, "description"),
        application: str_field(v, "application"),
        subdomain: str_field(v, "subdomain"),
        aggregate: str_field(v, "aggregate"),
        event,
        status: str_field(v, "status"),
        spec_versions,
    })
}

fn parse_role(v: &Value) -> Option<RoleInfo> {
    let name = str_field(v, "name");
    if name.is_empty() {
        return None;
    }
    let application = v
        .get("applicationCode")
        .or_else(|| v.get("application"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    Some(RoleInfo {
        id: str_field(v, "id"),
        name,
        application,
        display_name: str_field(v, "displayName"),
        description: str_field(v, "description"),
        source: str_field(v, "source"),
        client_managed: v
            .get("clientManaged")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        permissions: str_list(v, "permissions"),
    })
}

fn parse_user(v: &Value) -> Option<UserInfo> {
    let id = str_field(v, "id");
    if id.is_empty() {
        return None;
    }
    Some(UserInfo {
        id,
        email: str_field(v, "email"),
        name: str_field(v, "name"),
        active: v.get("active").and_then(Value::as_bool).unwrap_or(false),
        client_id: str_field(v, "clientId"),
        idp_type: str_field(v, "idpType"),
        roles: str_list(v, "roles"),
        invitation: str_field(v, "invitation"),
        last_login_at: str_field(v, "lastLoginAt"),
        created_at: str_field(v, "createdAt"),
    })
}

fn parse_invitation(v: &Value) -> Option<InvitationInfo> {
    let user_id = str_field(v, "userId");
    if user_id.is_empty() {
        return None;
    }
    Some(InvitationInfo {
        user_id,
        email: str_field(v, "email"),
        name: str_field(v, "name"),
        client_id: str_field(v, "clientId"),
        roles: str_list(v, "roles"),
        status: str_field(v, "status"),
        created_at: str_field(v, "createdAt"),
        expires_at: str_field(v, "expiresAt"),
    })
}

fn parse_event(v: &Value) -> Option<EventInfo> {
    let id = str_field(v, "id");
    if id.is_empty() {
        return None;
    }
    let data = v.get("data").and_then(|d| match d {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other @ (Value::Bool(_) | Value::Number(_) | Value::Array(_) | Value::Object(_)) => {
            serde_json::to_string(other).ok()
        }
    });
    let context_data = v
        .get("contextData")
        .or_else(|| v.get("context"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let k = e.get("key")?.as_str()?;
                    let val = e.get("value")?.as_str()?;
                    Some((k.to_owned(), val.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default();
    Some(EventInfo {
        id,
        event_type: str_field(v, "type"),
        source: str_field(v, "source"),
        subject: str_field(v, "subject"),
        time: str_field(v, "time"),
        message_group: str_field(v, "messageGroup"),
        correlation_id: str_field(v, "correlationId"),
        client_id: str_field(v, "clientId"),
        causation_id: str_field(v, "causationId"),
        data,
        context_data,
    })
}

fn parse_job(v: &Value) -> Option<DispatchJobInfo> {
    let id = str_field(v, "id");
    if id.is_empty() {
        return None;
    }
    Some(DispatchJobInfo {
        id,
        event_id: str_field(v, "eventId"),
        subscription_id: str_field(v, "subscriptionId"),
        client_id: str_field(v, "clientId"),
        code: str_field(v, "code"),
        status: str_field(v, "status"),
        kind: str_field(v, "kind"),
        target_url: str_field(v, "targetUrl"),
        mode: str_field(v, "mode"),
        message_group: str_field(v, "messageGroup"),
        descriptor: str_field(v, "descriptor"),
        created_at: str_field(v, "createdAt"),
        last_attempt_at: str_field(v, "lastAttemptAt"),
        completed_at: str_field(v, "completedAt"),
        attempt_count: v
            .get("attemptCount")
            .and_then(Value::as_i64)
            .and_then(|n| i32::try_from(n).ok())
            .unwrap_or(0),
        protocol: str_field(v, "protocol"),
        timeout_seconds: v
            .get("timeoutSeconds")
            .and_then(Value::as_i64)
            .and_then(|n| i32::try_from(n).ok()),
        max_retries: v
            .get("maxRetries")
            .and_then(Value::as_i64)
            .and_then(|n| i32::try_from(n).ok()),
        retry_strategy: str_field(v, "retryStrategy"),
        last_error: str_field(v, "lastError"),
    })
}

fn parse_attempt(v: &Value) -> Option<AttemptInfo> {
    let attempt_number = v
        .get("attemptNumber")
        .and_then(Value::as_i64)
        .and_then(|n| i32::try_from(n).ok())?;
    Some(AttemptInfo {
        attempt_number,
        attempted_at: str_field(v, "attemptedAt"),
        completed_at: str_field(v, "completedAt"),
        duration_millis: v.get("durationMillis").and_then(Value::as_i64),
        response_code: v
            .get("responseCode")
            .and_then(Value::as_i64)
            .and_then(|n| i32::try_from(n).ok()),
        response_body: str_field(v, "responseBody"),
        success: v.get("success").and_then(Value::as_bool).unwrap_or(false),
        error_message: str_field(v, "errorMessage"),
        error_type: str_field(v, "errorType"),
    })
}

#[cfg(test)]
mod tests {
    use seroni_core::SystemClock;

    use super::*;

    fn client(enabled: bool, base_url: &str) -> PlatformClient {
        let mut cfg = PlatformConfig::disabled(ApplicationCode::new("orders").unwrap());
        cfg.enabled = enabled;
        cfg.base_url = base_url.to_owned();
        PlatformClient::new(cfg, Arc::new(SystemClock)).unwrap()
    }

    #[test]
    fn the_push_base_url_is_the_platforms_api_without_a_trailing_slash() {
        let c = client(true, "https://platform.example.com/");
        assert_eq!(
            c.push_base_url().unwrap(),
            "https://platform.example.com/api"
        );
    }

    #[test]
    fn a_disabled_client_or_one_without_a_base_url_has_no_push_base_url() {
        let disabled = client(false, "https://platform.example.com");
        assert_eq!(disabled.push_base_url().unwrap_err().code, "DISABLED");
        let unset = client(true, "");
        assert!(unset.push_base_url().is_err());
    }
}
