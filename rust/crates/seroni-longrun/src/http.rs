//! HTTP views, read/list/cancel/accepted helpers, signed/proxied result downloads, and router
//! registration (`docs/contracts/long-running-operations.md` §§11, 12).

use std::sync::Arc;

use axum::body::Body;
use http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE, LOCATION, REFERRER_POLICY};
use http::{HeaderValue, Method, Response, StatusCode};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::Context;
use seroni_db::PgTimestamptz;
use seroni_http::openapi::OperationSpec;
use seroni_http::{HttpError, OperationBuilder, Request, RouteOptions, Router, json_response};
use seroni_objectstore::{
    ListOptions as StoreListOptions, ObjectStoreError, ReadUrlOptions, check_download_name,
    content_type_or_default, list as store_list, read_url,
};
use seroni_openapi_derive::ApiSchema;

use crate::kind::file_name_re;
use crate::module::{LongRunError, LongRuns, MODULE_ID, RESULT_LINK_EXPIRY};
use crate::record::{COLUMNS, REQUEST_CANCEL, Record, Run, State, read_record, scan_record};

const RESULT_GONE: &str = "The result of this run is no longer kept.";

/// Caller-facing view of a run returned by `GET /long-runs/{id}`, `GET /long-runs`,
/// `POST /long-runs/{id}/cancel`, and `202 Accepted` start responses (contract §12.1).
///
/// Never carries `params` or `checkpoint`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    /// Run id (`run_<TSID>`).
    pub id: String,
    /// Kind name.
    pub kind: String,
    /// Lifecycle state.
    pub state: State,
    /// Creation timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub created_at: Timestamp,
    /// First delivery timestamp, if started.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub started_at: Option<Timestamp>,
    /// Last modification timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub updated_at: Timestamp,
    /// Terminal transition timestamp, if finished.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub finished_at: Option<Timestamp>,
    /// Whether cancellation was requested.
    pub cancel_requested: bool,
    /// Whether this reader may cancel the run now (`!terminal && !cancel_requested && may_cancel`).
    pub can_cancel: bool,
    /// Number of committed steps.
    pub steps: i32,
    /// Consecutive failures of the current step while awaiting retry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_failures: Option<i32>,
    /// Next scheduled retry timestamp while awaiting retry.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub next_attempt_at: Option<Timestamp>,
    /// Progress snapshot.
    pub progress: RunProgress,
    /// Small JSON result of a succeeded run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// Large object-store result metadata of a succeeded run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_object: Option<RunObject>,
    /// Failure details of a failed run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RunError>,
    /// Push topic for live updates, omitted when pushes are not configured or principal is invalid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
}

/// Progress snapshot inside [`RunView`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunProgress {
    /// Count completed so far.
    pub done: i64,
    /// Total expected count (`0` when unknown).
    pub total: i64,
    /// Optional application-defined JSON object detail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
}

/// Large result metadata inside [`RunView`] — never reveals store name or object key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunObject {
    /// Media content type, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    /// Download filename, if provided.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    /// Size in bytes.
    pub bytes: i64,
    /// Path to the download route (`{base}/long-runs/{id}/result`), omitted without object stores.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
}

/// Failure error inside [`RunView`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunError {
    /// Machine-readable failure code.
    pub code: String,
    /// Caller-safe failure message.
    pub message: String,
}

/// Cursor-paginated list of runs returned by `GET {base}/long-runs`, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunPage {
    /// Page items.
    pub items: Vec<RunView>,
    /// Cursor (`after`) to request the next page; omitted on the last page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Filters and pagination options for [`LongRuns::list`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListOptions {
    /// Filter by kind name.
    pub kind: Option<String>,
    /// Filter by run state.
    pub state: Option<State>,
    /// List every run of the client (requires `read_all` permission; `403` otherwise).
    pub all: bool,
    /// Page size (`1..=100`, default `20`).
    pub limit: Option<i32>,
    /// Return runs strictly older than this run id.
    pub after: Option<String>,
}

impl LongRuns {
    /// Reads a run for `cx`'s client without applying starter/`read_all` checks.
    ///
    /// Intended for internal application code (steps, scheduled jobs, use cases) — never expose
    /// directly to HTTP callers; use [`Self::view`] instead.
    ///
    /// # Errors
    ///
    /// Returns [`LongRunError::Database`] on database failure.
    pub async fn read(&self, cx: &Context, id: &str) -> Result<Option<Run>, LongRunError> {
        let rec = read_record(self.inner.db.pool(), id, cx.client())
            .await
            .map_err(|e| LongRunError::Database(e.to_string()))?;
        rec.map(Record::into_run)
            .transpose()
            .map_err(|e| LongRunError::Database(e.to_string()))
    }

    /// Reads a run view for `cx` under the contract §12.2 read rule (starter or `read_all`
    /// permission within `cx`'s client; `404 NOT_FOUND` for another client or unauthorized caller).
    ///
    /// # Errors
    ///
    /// Returns `404 NOT_FOUND` when missing or unreadable, or `500 INTERNAL` on database failure.
    pub async fn view(&self, cx: &Context, id: &str) -> Result<RunView, HttpError> {
        let rec = self.readable(cx, id).await?;
        Ok(self.build_view(cx, &rec))
    }

    /// Reads the newly started run `id` for `cx`'s client and returns `(location, RunView)` for a
    /// `202 Accepted` response.
    ///
    /// # Errors
    ///
    /// Returns `404 NOT_FOUND` if `id` does not exist for `cx`'s client, or `500 INTERNAL` on DB
    /// failure.
    pub async fn accepted_view(
        &self,
        cx: &Context,
        id: &str,
    ) -> Result<(String, RunView), HttpError> {
        let rec = read_record(self.inner.db.pool(), id, cx.client())
            .await
            .map_err(|_| HttpError::internal())?
            .ok_or_else(no_such_run)?;
        Ok((self.path(id), self.build_view(cx, &rec)))
    }

    /// Builds a `202 Accepted` HTTP response carrying `Location: {base}/long-runs/{id}` and the
    /// JSON [`RunView`] body (contract §5).
    ///
    /// # Errors
    ///
    /// Returns `404 NOT_FOUND` if `id` does not exist for `cx`'s client, or `500 INTERNAL` on
    /// serialization/DB failure.
    pub async fn accepted(&self, cx: &Context, id: &str) -> Result<Response<Body>, HttpError> {
        let (location, view) = self.accepted_view(cx, id).await?;
        let mut resp = json_response(StatusCode::ACCEPTED, &view)?;
        let loc_val = HeaderValue::from_str(&location).map_err(|_| HttpError::internal())?;
        resp.headers_mut().insert(LOCATION, loc_val);
        Ok(resp)
    }

    /// Requests cancellation of run `id` and returns the updated [`RunView`] (contract §§8, 12.2).
    ///
    /// - Caller cannot read the run (or wrong client): `404 NOT_FOUND`.
    /// - Caller may read but is neither starter nor holder of `cancel_all`: `403 FORBIDDEN`.
    /// - Safe to repeat on already-marked or terminal runs.
    ///
    /// # Errors
    ///
    /// Returns `404 NOT_FOUND`, `403 FORBIDDEN`, or `500 INTERNAL`.
    pub async fn cancel(&self, cx: &Context, id: &str) -> Result<RunView, HttpError> {
        let rec = self.readable(cx, id).await?;
        if !self.may_cancel(cx, &rec) {
            return Err(HttpError::forbidden(
                "FORBIDDEN",
                "You may not cancel this run.",
            ));
        }
        let by = cx.principal().map(|p| p.as_str());
        let res = sqlx::query(REQUEST_CANCEL)
            .bind(&rec.id)
            .bind(&rec.client)
            .bind(PgTimestamptz(self.inner.clock.now()))
            .bind(by)
            .execute(self.inner.db.pool())
            .await
            .map_err(|_| HttpError::internal())?;
        if res.rows_affected() == 1 {
            tracing::info!(run = %rec.id, kind = %rec.kind, "long run: cancel requested");
        }
        let updated = read_record(self.inner.db.pool(), id, cx.client())
            .await
            .map_err(|_| HttpError::internal())?
            .ok_or_else(no_such_run)?;
        Ok(self.build_view(cx, &updated))
    }

    /// Lists runs of `cx`'s client, newest first (contract §12.1–12.2).
    ///
    /// # Errors
    ///
    /// Returns `403 FORBIDDEN` when `opts.all` is true without `read_all`, `400 VALIDATION` for
    /// out-of-range limits, or `500 INTERNAL` on DB failure.
    pub async fn list(&self, cx: &Context, opts: ListOptions) -> Result<RunPage, HttpError> {
        let mut conditions = vec!["client_id = $1".to_owned()];
        let mut binds: Vec<String> = vec![cx.client().as_str().to_owned()];

        if opts.all {
            let allowed = self
                .inner
                .read_all
                .as_ref()
                .is_some_and(|p| cx.has_permission(p));
            if !allowed {
                return Err(HttpError::forbidden(
                    "FORBIDDEN",
                    "You may not list the runs of others.",
                ));
            }
        } else {
            let Some(principal) = cx.principal() else {
                return Ok(RunPage {
                    items: Vec::new(),
                    next_cursor: None,
                });
            };
            binds.push(principal.as_str().to_owned());
            conditions.push(format!("principal_id = ${}", binds.len()));
        }

        if let Some(kind) = opts.kind.filter(|s| !s.is_empty()) {
            binds.push(kind);
            conditions.push(format!("kind = ${}", binds.len()));
        }
        if let Some(state) = opts.state {
            binds.push(state.as_str().to_owned());
            conditions.push(format!("state = ${}", binds.len()));
        }
        if let Some(after) = opts.after.filter(|s| !s.is_empty()) {
            binds.push(after);
            conditions.push(format!("id < ${}", binds.len()));
        }

        let size = match opts.limit {
            None | Some(0) => 20_i32,
            Some(n) if (1..=100).contains(&n) => n,
            Some(_) => return Err(HttpError::validation("limit must be 1 to 100")),
        };

        let limit_idx = binds.len() + 1;
        let sql = format!(
            "SELECT {COLUMNS} FROM fw_long_runs WHERE {} ORDER BY id DESC LIMIT ${limit_idx}",
            conditions.join(" AND ")
        );
        let mut q = sqlx::query(&sql);
        for b in &binds {
            q = q.bind(b);
        }
        q = q.bind(i64::from(size) + 1);

        let rows = q
            .fetch_all(self.inner.db.pool())
            .await
            .map_err(|_| HttpError::internal())?;

        let max_items = usize::try_from(size).unwrap_or(20);
        let mut items = Vec::with_capacity(max_items.min(rows.len()));
        let mut next_cursor = None;
        for row in &rows {
            let rec = scan_record(row).map_err(|_| HttpError::internal())?;
            if items.len() == max_items {
                next_cursor = items.last().map(|v: &RunView| v.id.clone());
                break;
            }
            items.push(self.build_view(cx, &rec));
        }

        Ok(RunPage { items, next_cursor })
    }

    /// Mounts the long-run HTTP routes on `router`:
    /// - `GET {base}/long-runs/{id}` (`getLongRun`)
    /// - `GET {base}/long-runs` (`listLongRuns`)
    /// - `POST {base}/long-runs/{id}/cancel` (`cancelLongRun`)
    /// - `GET {base}/long-runs/{id}/result` (only when object stores are configured)
    pub fn mount(&self, router: &mut Router) {
        let base = self.base_path();
        let (get_spec, list_spec, cancel_spec) = operation_specs(base);

        let route_opts = RouteOptions {
            registrant: MODULE_ID.as_str().to_owned(),
            require_context: true,
            ..RouteOptions::default()
        };

        let runs = self.clone();
        router.operation(
            get_spec,
            Arc::new(move |req| {
                let runs = runs.clone();
                Box::pin(async move {
                    let cx = require_context(&req)?;
                    let id = req.path_param("id").ok_or_else(no_such_run)?;
                    let view = runs.view(&cx, id).await?;
                    json_response(StatusCode::OK, &view)
                })
            }),
            route_opts.clone(),
        );

        let runs = self.clone();
        router.operation(
            list_spec,
            Arc::new(move |req| {
                let runs = runs.clone();
                Box::pin(async move {
                    let cx = require_context(&req)?;
                    let opts = parse_list_options(&req)?;
                    let page = runs.list(&cx, opts).await?;
                    json_response(StatusCode::OK, &page)
                })
            }),
            route_opts.clone(),
        );

        let runs = self.clone();
        router.operation(
            cancel_spec,
            Arc::new(move |req| {
                let runs = runs.clone();
                Box::pin(async move {
                    let cx = require_context(&req)?;
                    let id = req.path_param("id").ok_or_else(no_such_run)?;
                    let view = runs.cancel(&cx, id).await?;
                    json_response(StatusCode::OK, &view)
                })
            }),
            route_opts.clone(),
        );

        if self.inner.stores.is_some() {
            let runs = self.clone();
            let pattern = format!("{base}/long-runs/{{id}}/result");
            router.route(
                Method::GET,
                &pattern,
                Arc::new(move |req| {
                    let runs = runs.clone();
                    Box::pin(async move { runs.handle_result(&req).await })
                }),
                route_opts,
            );
        }
    }

    async fn handle_result(&self, req: &Request) -> Result<Response<Body>, HttpError> {
        let cx = require_context(req)?;
        let id = req.path_param("id").ok_or_else(no_such_run)?;
        let rec = self.readable(&cx, id).await?;

        let (Some(store_name), Some(key)) = (rec.obj_store.as_deref(), rec.obj_key.as_deref())
        else {
            return Err(HttpError::not_found("This run has no result to download."));
        };
        if rec.state != State::Succeeded {
            return Err(HttpError::not_found("This run has no result to download."));
        }

        let Some(ref stores) = self.inner.stores else {
            return Err(HttpError::not_found("This run has no result to download."));
        };
        let store = stores.get(store_name).ok_or_else(|| {
            tracing::error!(
                run = %rec.id,
                store = store_name,
                "longrun: result object store is not configured"
            );
            HttpError::internal()
        })?;

        if self.inner.sign_results
            && let Some(resp) = self.try_redirect_result(store.as_ref(), &rec, key).await?
        {
            return Ok(resp);
        }

        let obj = store
            .get_object(key)
            .await
            .map_err(|_| HttpError::internal())?
            .ok_or_else(|| HttpError::not_found(RESULT_GONE))?;

        let ct = rec
            .obj_type
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| content_type_or_default(&obj.content_type));

        let mut disposition = "attachment".to_owned();
        if let Some(name) = rec
            .obj_name
            .as_deref()
            .filter(|s| !s.is_empty() && file_name_re().is_match(s))
        {
            disposition.push_str(&format!("; filename=\"{name}\""));
        }

        let mut resp = Response::new(Body::from(obj.content));
        *resp.status_mut() = StatusCode::OK;
        let headers = resp.headers_mut();
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_str(ct)
                .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
        );
        headers.insert(
            CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition)
                .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
        );
        headers.insert(
            "x-content-type-options",
            HeaderValue::from_static("nosniff"),
        );
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        Ok(resp)
    }

    async fn try_redirect_result(
        &self,
        store: &dyn seroni_objectstore::ObjectStore,
        rec: &Record,
        key: &str,
    ) -> Result<Option<Response<Body>>, HttpError> {
        let list_opts = StoreListOptions::new().with_prefix(key).with_limit(1);
        let page = match store_list(store, list_opts).await {
            Ok(p) => p,
            Err(ObjectStoreError::Unsupported(_)) => return Ok(None),
            Err(_) => return Err(HttpError::internal()),
        };
        if page.entries.first().is_none_or(|e| e.key != key) {
            return Err(HttpError::not_found(RESULT_GONE));
        }

        let download_name = rec
            .obj_name
            .as_deref()
            .filter(|n| file_name_re().is_match(n) && check_download_name(n).is_ok())
            .unwrap_or("result");

        let url_opts = ReadUrlOptions::new()
            .with_expires(RESULT_LINK_EXPIRY)
            .with_download_as(download_name);
        let signed = match read_url(store, key, url_opts).await {
            Ok(u) => u,
            Err(ObjectStoreError::Unsupported(_)) => return Ok(None),
            Err(_) => return Err(HttpError::internal()),
        };

        let loc = HeaderValue::from_str(signed.url()).map_err(|_| HttpError::internal())?;
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::SEE_OTHER;
        let headers = resp.headers_mut();
        headers.insert(LOCATION, loc);
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
        Ok(Some(resp))
    }

    async fn readable(&self, cx: &Context, id: &str) -> Result<Record, HttpError> {
        let rec = read_record(self.inner.db.pool(), id, cx.client())
            .await
            .map_err(|_| HttpError::internal())?
            .ok_or_else(no_such_run)?;
        if !self.may_read(cx, &rec) {
            return Err(no_such_run());
        }
        Ok(rec)
    }

    fn may_read(&self, cx: &Context, rec: &Record) -> bool {
        started_by(cx, rec)
            || self
                .inner
                .read_all
                .as_ref()
                .is_some_and(|p| cx.has_permission(p))
    }

    fn may_cancel(&self, cx: &Context, rec: &Record) -> bool {
        started_by(cx, rec)
            || self
                .inner
                .cancel_all
                .as_ref()
                .is_some_and(|p| cx.has_permission(p))
    }

    pub(crate) fn build_view(&self, cx: &Context, rec: &Record) -> RunView {
        let detail = rec
            .detail
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let (step_failures, next_attempt_at) =
            if rec.state == State::Running && rec.next_attempt_at.is_some() {
                (Some(rec.step_failures), rec.next_attempt_at)
            } else {
                (None, None)
            };

        let (result, result_object) = if rec.state == State::Succeeded {
            let res = rec
                .result
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            let obj = match (rec.obj_store.as_deref(), rec.obj_key.as_deref()) {
                (Some(_), Some(_)) => Some(RunObject {
                    content_type: rec.obj_type.clone().filter(|s| !s.is_empty()),
                    file_name: rec.obj_name.clone().filter(|s| !s.is_empty()),
                    bytes: rec.obj_bytes.unwrap_or(0),
                    href: self
                        .inner
                        .stores
                        .as_ref()
                        .map(|_| format!("{}/result", self.path(&rec.id))),
                }),
                (None, None) | (Some(_), None) | (None, Some(_)) => None,
            };
            (res, obj)
        } else {
            (None, None)
        };

        let error = if rec.state == State::Failed {
            Some(RunError {
                code: rec.err_code.clone().unwrap_or_default(),
                message: rec.err_message.clone().unwrap_or_default(),
            })
        } else {
            None
        };

        let topic = self
            .inner
            .pushes
            .as_ref()
            .and_then(|p| p.topic_for(rec.principal.as_deref(), &rec.id));

        RunView {
            id: rec.id.clone(),
            kind: rec.kind.clone(),
            state: rec.state,
            created_at: rec.created_at,
            started_at: rec.started_at,
            updated_at: rec.updated_at,
            finished_at: rec.finished_at,
            cancel_requested: rec.cancel_at.is_some(),
            can_cancel: !rec.state.is_terminal()
                && rec.cancel_at.is_none()
                && self.may_cancel(cx, rec),
            steps: rec.steps,
            step_failures,
            next_attempt_at,
            progress: RunProgress {
                done: rec.done,
                total: rec.total,
                detail,
            },
            result,
            result_object,
            error,
            topic,
        }
    }
}

fn started_by(cx: &Context, rec: &Record) -> bool {
    let Some(p) = cx.principal() else {
        return false;
    };
    rec.principal
        .as_deref()
        .is_some_and(|starter| !starter.is_empty() && starter == p.as_str())
}

fn no_such_run() -> HttpError {
    HttpError::not_found("There is no such run.")
}

fn require_context(req: &Request) -> Result<Context, HttpError> {
    req.context()
        .cloned()
        .ok_or_else(|| HttpError::unauthenticated("authentication required"))
}

fn parse_list_options(req: &Request) -> Result<ListOptions, HttpError> {
    let kind = req.query_param("kind").filter(|s| !s.is_empty());
    let state = match req.query_param("state").filter(|s| !s.is_empty()) {
        Some(raw) => {
            let parsed = State::parse(&raw).ok_or_else(|| {
                HttpError::validation(format!("invalid state query parameter '{raw}'"))
            })?;
            Some(parsed)
        }
        None => None,
    };
    let all = match req.query_param("all").as_deref() {
        None | Some("") | Some("false") => false,
        Some("true") => true,
        Some(other) => {
            return Err(HttpError::validation(format!(
                "invalid boolean query parameter 'all': '{other}'"
            )));
        }
    };
    let limit = match req.query_param("limit").filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => {
            let n: i32 = raw.parse().map_err(|_| {
                HttpError::validation(format!("invalid integer query parameter 'limit': '{raw}'"))
            })?;
            if !(1..=100).contains(&n) {
                return Err(HttpError::validation("limit must be 1 to 100"));
            }
            Some(n)
        }
    };
    let after = req.query_param("after").filter(|s| !s.is_empty());
    Ok(ListOptions {
        kind,
        state,
        all,
        limit,
        after,
    })
}

/// Builds the three OpenAPI [`OperationSpec`]s for `getLongRun`, `listLongRuns`, and
/// `cancelLongRun` under `base`.
#[must_use]
pub fn operation_specs(base: &str) -> (OperationSpec, OperationSpec, OperationSpec) {
    let get_spec = OperationBuilder::new("GET", format!("{base}/long-runs/{{id}}"), "getLongRun")
        .summary("Read a long-running operation")
        .tag("long-runs")
        .path_param::<String>("id")
        .response::<RunView>(200)
        .require_context()
        .error(
            404,
            "NOT_FOUND",
            "there is no such run, or it is not the caller's to read",
        )
        .build();

    let list_spec = OperationBuilder::new("GET", format!("{base}/long-runs"), "listLongRuns")
        .summary("List long-running operations, newest first")
        .tag("long-runs")
        .query_optional::<String>("kind")
        .query_optional::<State>("state")
        .query_default::<bool>("all", false)
        .query_default::<i32>("limit", 20_i64)
        .query_optional::<String>("after")
        .response::<RunPage>(200)
        .require_context()
        .error(
            403,
            "FORBIDDEN",
            "all=true needs the permission to read the runs of others",
        )
        .build();

    let cancel_spec = OperationBuilder::new(
        "POST",
        format!("{base}/long-runs/{{id}}/cancel"),
        "cancelLongRun",
    )
    .summary("Ask for a long-running operation to be stopped")
    .tag("long-runs")
    .path_param::<String>("id")
    .response::<RunView>(200)
    .require_context()
    .error(
        403,
        "FORBIDDEN",
        "the caller may read the run but not cancel it",
    )
    .error(
        404,
        "NOT_FOUND",
        "there is no such run, or it is not the caller's to read",
    )
    .build();

    (get_spec, list_spec, cancel_spec)
}
