//! Platform quota-check contract (`POST /api/usage/check`) and HTTP client implementation.

use std::fmt;
use std::time::Duration;

use jiff::Timestamp;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use seroni_core::{BoxFuture, Secret, parse_instant};

use crate::error::PlatformCheckError;

/// Platform quota-check endpoint path.
pub const USAGE_CHECK_PATH: &str = "/api/usage/check";

/// Quota window in UTC (`docs/contracts/metering.md` section 5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum QuotaWindow {
    /// UTC calendar hour.
    Hour,
    /// UTC calendar day.
    Day,
    /// UTC calendar month.
    Month,
}

impl QuotaWindow {
    /// Wire/API name (`"HOUR"`, `"DAY"`, `"MONTH"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hour => "HOUR",
            Self::Day => "DAY",
            Self::Month => "MONTH",
        }
    }

    fn parse_wire(raw: &str) -> Option<Self> {
        match raw {
            "HOUR" => Some(Self::Hour),
            "DAY" => Some(Self::Day),
            "MONTH" => Some(Self::Month),
            _ => None,
        }
    }
}

impl fmt::Display for QuotaWindow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Request body sent to `POST /api/usage/check`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckQuestion {
    /// Declared meter code.
    pub meter: String,
    /// Positive quantity about to be consumed.
    pub quantity: i64,
    /// Client code from `Context`.
    pub client_code: String,
}

/// Tightest quota window remaining after an allowed check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemainingLimit {
    /// Quantity remaining in `window` after this check's quantity.
    pub remaining: i64,
    /// Tightest UTC quota window.
    pub window: QuotaWindow,
    /// Instant at which `window` ends (UTC).
    pub window_ends_at: Timestamp,
}

/// Platform answer to a [`CheckQuestion`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckReply {
    /// Allowed; `limit` is `Some` when a quota is set for the client and meter, or `None` when
    /// unlimited.
    Allowed {
        /// Tightest remaining window, when a quota is set.
        limit: Option<RemainingLimit>,
    },
    /// Exceeded; describes the exceeded window that ends last.
    Exceeded {
        /// Configured quota limit.
        quota: i64,
        /// Usage already recorded in the window.
        used: i64,
        /// Exceeded UTC window.
        window: QuotaWindow,
        /// Instant at which the exceeded window ends (UTC).
        window_ends_at: Timestamp,
    },
}

impl CheckReply {
    /// Allowed with no configured quota.
    #[must_use]
    pub const fn unlimited() -> Self {
        Self::Allowed { limit: None }
    }

    /// Allowed with a configured quota reporting remaining allowance in the tightest window.
    #[must_use]
    pub const fn allowed(remaining: i64, window: QuotaWindow, window_ends_at: Timestamp) -> Self {
        Self::Allowed {
            limit: Some(RemainingLimit {
                remaining,
                window,
                window_ends_at,
            }),
        }
    }

    /// Exceeded a configured quota.
    #[must_use]
    pub const fn exceeded(
        quota: i64,
        used: i64,
        window: QuotaWindow,
        window_ends_at: Timestamp,
    ) -> Self {
        Self::Exceeded {
            quota,
            used,
            window,
            window_ends_at,
        }
    }
}

/// Platform integration used by [`crate::Meters`] for start-up application verification and
/// advisory quota checks (`POST /api/usage/check`).
///
/// Use [`HttpMeteringPlatform`] against a live platform endpoint, or
/// [`crate::testing::TestMeteringPlatform`] in tests.
pub trait MeteringPlatform: Send + Sync {
    /// Application code registered on the platform (first segment of every declared meter).
    fn application(&self) -> &str;

    /// Whether the platform integration is enabled (`false` fails start-up under
    /// [`crate::MeteringDriver::Platform`]).
    fn enabled(&self) -> bool;

    /// Asks the platform (`POST /api/usage/check`) within `timeout`.
    fn check<'a>(
        &'a self,
        question: &'a CheckQuestion,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<CheckReply, PlatformCheckError>>;
}

/// HTTP implementation of [`MeteringPlatform`] calling `POST {base_url}/api/usage/check`.
pub struct HttpMeteringPlatform {
    application: String,
    base_url: String,
    bearer_token: Option<Secret>,
    enabled: bool,
    client: reqwest::Client,
}

impl fmt::Debug for HttpMeteringPlatform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpMeteringPlatform")
            .field("application", &self.application)
            .field("base_url", &self.base_url)
            .field("has_bearer_token", &self.bearer_token.is_some())
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}

impl HttpMeteringPlatform {
    /// Creates an enabled HTTP metering platform client targeting `base_url`.
    ///
    /// # Errors
    ///
    /// Returns [`PlatformCheckError::Unavailable`] if the underlying HTTP client cannot be built.
    pub fn new(
        application: impl Into<String>,
        base_url: impl Into<String>,
        bearer_token: Option<Secret>,
    ) -> Result<Self, PlatformCheckError> {
        let client = reqwest::Client::builder()
            .redirect(Policy::none())
            .build()
            .map_err(|e| PlatformCheckError::Unavailable(e.to_string()))?;
        Ok(Self {
            application: application.into(),
            base_url: base_url.into().trim_end_matches('/').to_owned(),
            bearer_token,
            enabled: true,
            client,
        })
    }

    /// Creates a disabled HTTP metering platform placeholder (causes [`crate::MeteringDriver::Platform`]
    /// to refuse start-up unless `metering.driver=log`).
    ///
    /// # Errors
    ///
    /// Returns [`PlatformCheckError::Unavailable`] if the underlying HTTP client cannot be built.
    pub fn disabled(application: impl Into<String>) -> Result<Self, PlatformCheckError> {
        let mut p = Self::new(application, "", None)?;
        p.enabled = false;
        Ok(p)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireCheckAnswer {
    outcome: String,
    remaining: Option<i64>,
    #[serde(default)]
    quota: i64,
    #[serde(default)]
    used: i64,
    #[serde(default)]
    window: String,
    #[serde(default)]
    window_ends_at: String,
}

#[derive(Deserialize)]
struct WireErrorBody {
    #[serde(default)]
    error: String,
    #[serde(default)]
    code: String,
}

/// Parses the JSON response body of `POST /api/usage/check`.
pub(crate) fn parse_check_reply(raw: &[u8]) -> Result<CheckReply, PlatformCheckError> {
    let answer: WireCheckAnswer = serde_json::from_slice(raw).map_err(|e| {
        PlatformCheckError::Unavailable(format!(
            "the platform's answer to the usage check cannot be read: {e}"
        ))
    })?;
    let ends_at = if answer.window_ends_at.is_empty() {
        None
    } else {
        Some(parse_instant(&answer.window_ends_at).map_err(|e| {
            PlatformCheckError::Unavailable(format!(
                "the platform's answer to the usage check has a malformed windowEndsAt: {e}"
            ))
        })?)
    };
    let window = if answer.window.is_empty() {
        None
    } else {
        Some(QuotaWindow::parse_wire(&answer.window).ok_or_else(|| {
            PlatformCheckError::Unavailable(format!(
                "the platform's answer to the usage check has an unknown window '{}'",
                truncate(&answer.window, 40)
            ))
        })?)
    };

    match answer.outcome.as_str() {
        "ALLOWED" => match answer.remaining {
            None => Ok(CheckReply::unlimited()),
            Some(remaining) => {
                let (Some(w), Some(ends)) = (window, ends_at) else {
                    return Err(PlatformCheckError::Unavailable(
                        "the platform's answer to the usage check names no window".to_owned(),
                    ));
                };
                Ok(CheckReply::allowed(remaining, w, ends))
            }
        },
        "EXCEEDED" => {
            let (Some(w), Some(ends)) = (window, ends_at) else {
                return Err(PlatformCheckError::Unavailable(
                    "the platform's answer to the usage check names no window".to_owned(),
                ));
            };
            Ok(CheckReply::exceeded(answer.quota, answer.used, w, ends))
        }
        other => Err(PlatformCheckError::Unavailable(format!(
            "the platform's answer to the usage check has the unknown outcome '{}'",
            truncate(other, 40)
        ))),
    }
}

fn truncate(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

impl MeteringPlatform for HttpMeteringPlatform {
    fn application(&self) -> &str {
        &self.application
    }

    fn enabled(&self) -> bool {
        self.enabled
    }

    fn check<'a>(
        &'a self,
        question: &'a CheckQuestion,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<CheckReply, PlatformCheckError>> {
        Box::pin(async move {
            if !self.enabled {
                return Err(PlatformCheckError::Unavailable(
                    "platform metering client is disabled".to_owned(),
                ));
            }
            let url = format!("{}{USAGE_CHECK_PATH}", self.base_url);
            let mut req = self.client.post(&url).timeout(timeout).json(question);
            if let Some(token) = &self.bearer_token {
                req = req.bearer_auth(token.reveal());
            }
            let resp = req
                .send()
                .await
                .map_err(|e| PlatformCheckError::Unavailable(e.to_string()))?;
            let status = resp.status().as_u16();
            let body = resp
                .bytes()
                .await
                .map_err(|e| PlatformCheckError::Unavailable(e.to_string()))?;

            if status == 200 {
                return parse_check_reply(&body);
            }
            if (400..500).contains(&status) {
                let code = serde_json::from_slice::<WireErrorBody>(&body)
                    .ok()
                    .and_then(|b| {
                        if !b.code.is_empty() {
                            Some(b.code)
                        } else if !b.error.is_empty() {
                            Some(b.error)
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| format!("HTTP_{status}"));
                return Err(PlatformCheckError::Refused { status, code });
            }
            Err(PlatformCheckError::Unavailable(format!(
                "platform usage check returned HTTP {status}"
            )))
        })
    }
}
