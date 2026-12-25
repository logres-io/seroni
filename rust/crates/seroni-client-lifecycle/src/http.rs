//! Export HTTP routes (`open_to_held_clients`), admin section (`clients`), views, and operator
//! actions (`docs/contracts/tenant-lifecycle.md` §§9.2, 13).

use std::sync::Arc;

use axum::body::Body;
use http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE, LOCATION, REFERRER_POLICY,
    X_CONTENT_TYPE_OPTIONS,
};
use http::{HeaderValue, Method, Response, StatusCode};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use seroni_admin::{AdminOperation, AdminRegistry, AdminSection};
use seroni_core::{ApplicationCode, ClientId, Context, ServiceError};
use seroni_http::{HttpError, OperationBuilder, Request, RouteOptions, Router, json_response};
use seroni_longrun::{Run, RunError, RunProgress, RunView, State as RunState};
use seroni_objectstore::{ObjectStoreError, ReadUrlOptions, content_type_or_default, read_url};
use seroni_openapi_derive::ApiSchema;

use crate::deliver::StartPurgeOutcome;
use crate::hooks::{ExportFile, Manifest};
use crate::module::{ClientRegistry, LifecycleError, MODULE_ID};
use crate::reconcile::{Reconciled, platform_context};
use crate::runs::{export_prefix, manifest_key};
use crate::state::{Client, ClientState};
use crate::store::{PurgeRecord, read_all, read_proofs};

/// Admin section id for client lifecycle (`clients`, contract §13).
pub const SECTION_ID: &str = "clients";

const ADMIN_BASE: &str = "/api/admin/clients";

/// Returns the admin view permission: `{application}:admin:clients:view`.
#[must_use]
pub fn view_permission(application: &ApplicationCode) -> String {
    format!("{}:admin:clients:view", application.as_str())
}

/// Returns the admin manage permission (operators-only): `{application}:admin:clients:manage`.
#[must_use]
pub fn manage_permission(application: &ApplicationCode) -> String {
    format!("{}:admin:clients:manage", application.as_str())
}

/// Latest export of a client: its long-run view and, once succeeded, its manifest files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportView {
    /// Long-run status view.
    pub run: RunView,
    /// Exported files (populated once `run.state == SUCCEEDED`).
    pub files: Vec<ExportFile>,
}

/// Admin view of a single `fw_clients` row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientView {
    /// Client code.
    pub client: String,
    /// Platform client id (`clt_...`), empty for static clients.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub platform_id: String,
    /// Current lifecycle state.
    pub state: ClientState,
    /// Whether the platform last said this application is entitled.
    pub platform_entitled: bool,
    /// Platform status (`ACTIVE`, `SUSPENDED`, `INACTIVE`, `GONE`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub platform_status: String,
    /// Last applied platform revision.
    pub platform_revision: i64,
    /// When the platform state was last checked.
    #[serde(with = "seroni_core::instant_serde")]
    pub platform_checked_at: Timestamp,
    /// When the client was first seen.
    #[serde(with = "seroni_core::instant_serde")]
    pub first_seen_at: Timestamp,
    /// When onboarding finished.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub onboarded_at: Option<Timestamp>,
    /// Last suspension instant.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub suspended_at: Option<Timestamp>,
    /// Last resume instant.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub resumed_at: Option<Timestamp>,
    /// Open offboarding id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offboarding_id: Option<String>,
    /// When offboarding was announced.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub offboarding_announced_at: Option<Timestamp>,
    /// Platform offboarding deadline date.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub offboard_date: Option<Timestamp>,
    /// Scheduled purge instant.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub purge_at: Option<Timestamp>,
    /// Operator who confirmed a near date.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_confirmed_by: Option<String>,
    /// When the offboarding export completed.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub exported_at: Option<Timestamp>,
    /// Offboarding export run id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_run_id: Option<String>,
    /// Latest export run id of any kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_export_run_id: Option<String>,
    /// Operator who forced purge without export.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purge_forced_by: Option<String>,
    /// When purge started.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub purge_started_at: Option<Timestamp>,
    /// When data key was destroyed.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub key_destroyed_at: Option<Timestamp>,
    /// When purge finished.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub purged_at: Option<Timestamp>,
    /// Current transition long-run id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Current transition name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_transition: Option<String>,
    /// Pending transition queued behind `run_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_transition: Option<String>,
    /// Last failure code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_code: Option<String>,
    /// When the last failure was recorded.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "seroni_core::instant_serde::option"
    )]
    pub failure_at: Option<Timestamp>,
    /// Consecutive transition failure count.
    pub failures: i32,
    /// Last updated timestamp.
    #[serde(with = "seroni_core::instant_serde")]
    pub updated_at: Timestamp,
}

impl From<&Client> for ClientView {
    fn from(c: &Client) -> Self {
        Self {
            client: c.code.as_str().to_owned(),
            platform_id: c.platform_id.clone(),
            state: c.state,
            platform_entitled: c.platform_entitled,
            platform_status: c.platform_status.clone(),
            platform_revision: c.platform_revision,
            platform_checked_at: c.platform_checked_at,
            first_seen_at: c.first_seen_at,
            onboarded_at: c.onboarded_at,
            suspended_at: c.suspended_at,
            resumed_at: c.resumed_at,
            offboarding_id: c.offboarding_id.clone(),
            offboarding_announced_at: c.offboarding_announced_at,
            offboard_date: c.offboard_date,
            purge_at: c.purge_at,
            date_confirmed_by: c.date_confirmed_by.clone(),
            exported_at: c.exported_at,
            export_run_id: c.export_run_id.clone(),
            latest_export_run_id: c.latest_export_run_id.clone(),
            purge_forced_by: c.purge_forced_by.clone(),
            purge_started_at: c.purge_started_at,
            key_destroyed_at: c.key_destroyed_at,
            purged_at: c.purged_at,
            run_id: c.run_id.clone(),
            run_transition: c.run_transition.clone(),
            pending_transition: c.pending_transition.clone(),
            failure_code: c.failure_code.clone(),
            failure_at: c.failure_at,
            failures: c.failures,
            updated_at: c.updated_at,
        }
    }
}

/// Admin client list response (`GET /api/admin/clients`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientList {
    /// Clients in code order.
    pub items: Vec<ClientView>,
}

/// Admin detail response for one client (`GET /api/admin/clients/{client}`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientDetail {
    /// Current registry row.
    pub client: ClientView,
    /// Purge proofs, newest first.
    pub proofs: Vec<PurgeRecord>,
}

/// Confirmation body for `POST /api/admin/clients/{client}/confirm-date`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmDateBody {
    /// Client code typed by the operator to confirm.
    pub confirm: String,
}

/// Confirmation body for `POST /api/admin/clients/{client}/purge-without-export`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct PurgeWithoutExportBody {
    /// Client code typed by the operator to confirm.
    pub confirm: String,
}

fn confirmation_mismatch() -> HttpError {
    HttpError::new(
        422,
        "CONFIRMATION_MISMATCH",
        "Type the client's code to confirm.",
    )
}

fn view_of_run(run: &Run) -> RunView {
    RunView {
        id: run.id.clone(),
        kind: run.kind.clone(),
        state: run.state,
        created_at: run.created_at,
        started_at: run.started_at,
        updated_at: run.updated_at,
        finished_at: run.finished_at,
        cancel_requested: run.cancel_requested,
        can_cancel: false,
        steps: run.steps,
        step_failures: None,
        next_attempt_at: None,
        progress: RunProgress {
            done: run.done,
            total: run.total,
            detail: None,
        },
        result: None,
        result_object: None,
        error: run.error_code.as_ref().map(|code| RunError {
            code: code.clone(),
            message: run.error_message.clone().unwrap_or_default(),
        }),
        topic: None,
    }
}

fn operator_name(cx: &Context) -> String {
    cx.principal()
        .map_or_else(|| "operator".to_owned(), |p| p.as_str().to_owned())
}

fn parse_client_path(req: &Request) -> Result<ClientId, HttpError> {
    let raw = req
        .path_param("client")
        .ok_or_else(|| HttpError::not_found("There is no such client."))?;
    let client =
        ClientId::new(raw).map_err(|_| HttpError::not_found("There is no such client."))?;
    if client.is_platform() {
        return Err(HttpError::not_found("There is no such client."));
    }
    Ok(client)
}

fn map_uc_http(err: &seroni_usecase::UseCaseError) -> HttpError {
    HttpError::from_service_error(err)
}

fn map_lifecycle_http(err: &LifecycleError) -> HttpError {
    match err {
        LifecycleError::UseCase(u) => map_uc_http(u),
        LifecycleError::NoSource
        | LifecycleError::Platform(_)
        | LifecycleError::Database(_)
        | LifecycleError::Internal(_) => HttpError::internal(),
    }
}

fn req_context(req: &Request) -> Result<&Context, HttpError> {
    req.context()
        .ok_or_else(|| HttpError::unauthenticated("authentication required"))
}

impl ClientRegistry {
    /// Returns every purge proof for `client`, newest first.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::Database`] on database failure.
    pub async fn proofs(&self, client: &ClientId) -> Result<Vec<PurgeRecord>, LifecycleError> {
        read_proofs(self.inner.db.pool(), client)
            .await
            .map_err(LifecycleError::Database)
    }

    /// Returns the latest export of `cx.client()`, or `Ok(None)` when none exists.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError`] on database or manifest read failure.
    pub async fn latest_export(&self, cx: &Context) -> Result<Option<ExportView>, LifecycleError> {
        let Some(row) = self.state(cx.client()).await? else {
            return Ok(None);
        };
        let Some(ref run_id) = row.latest_export_run_id else {
            return Ok(None);
        };
        let Some(run) = self
            .inner
            .runs
            .read(cx, run_id)
            .await
            .map_err(|e| LifecycleError::Internal(e.to_string()))?
        else {
            return Ok(None);
        };
        let mut view = ExportView {
            run: view_of_run(&run),
            files: Vec::new(),
        };
        if run.state != RunState::Succeeded {
            return Ok(Some(view));
        }
        let manifest = self
            .read_manifest(cx.client(), &run.id)
            .await
            .map_err(|e| LifecycleError::Internal(e.message().to_owned()))?;
        view.files = manifest.files;
        Ok(Some(view))
    }

    async fn read_manifest(&self, client: &ClientId, run_id: &str) -> Result<Manifest, HttpError> {
        let store_name = self
            .inner
            .export_store
            .as_deref()
            .ok_or_else(|| HttpError::not_found("There is no export."))?;
        let store = self
            .inner
            .stores
            .as_ref()
            .and_then(|s| s.get(store_name))
            .ok_or_else(HttpError::internal)?;
        let obj = store
            .get_object(&manifest_key(client, run_id))
            .await
            .map_err(|_| HttpError::internal())?
            .ok_or_else(|| HttpError::not_found("The export's files are gone."))?;
        serde_json::from_slice(&obj.content).map_err(|_| HttpError::internal())
    }

    async fn redirect_to_file(
        &self,
        cx: &Context,
        hook_name: &str,
        file_name: &str,
    ) -> Result<Response<Body>, HttpError> {
        let row = self
            .state(cx.client())
            .await
            .map_err(|_| HttpError::internal())?
            .ok_or_else(|| HttpError::not_found("There is no export."))?;
        let run_id = row
            .latest_export_run_id
            .as_deref()
            .ok_or_else(|| HttpError::not_found("There is no export."))?;
        let manifest = self.read_manifest(cx.client(), run_id).await?;
        let file = manifest
            .files
            .iter()
            .find(|f| f.hook == hook_name && f.name == file_name)
            .ok_or_else(|| HttpError::not_found("The export has no such file."))?;

        let expected_prefix = format!("{}{run_id}/", export_prefix(cx.client()));
        if !file.key.starts_with(&expected_prefix) {
            return Err(HttpError::not_found("The export has no such file."));
        }

        let store_name = self
            .inner
            .export_store
            .as_deref()
            .ok_or_else(HttpError::internal)?;
        let store = self
            .inner
            .stores
            .as_ref()
            .and_then(|s| s.get(store_name))
            .ok_or_else(HttpError::internal)?;

        let opts = ReadUrlOptions::new()
            .with_expires(self.inner.link_expiry)
            .with_download_as(&file.name);
        match read_url(store.as_ref(), &file.key, opts).await {
            Ok(signed) => {
                let loc = HeaderValue::from_str(signed.url()).map_err(|_| HttpError::internal())?;
                Response::builder()
                    .status(StatusCode::FOUND)
                    .header(LOCATION, loc)
                    .header(CACHE_CONTROL, "private, no-store")
                    .header(REFERRER_POLICY, "no-referrer")
                    .body(Body::empty())
                    .map_err(|_| HttpError::internal())
            }
            Err(ObjectStoreError::Unsupported(_)) => {
                let obj = store
                    .get_object(&file.key)
                    .await
                    .map_err(|_| HttpError::internal())?
                    .ok_or_else(|| HttpError::not_found("The export's files are gone."))?;
                let ct = content_type_or_default(&obj.content_type);
                let disp = format!("attachment; filename=\"{}\"", file.name);
                Response::builder()
                    .status(StatusCode::OK)
                    .header(CACHE_CONTROL, "private, no-store")
                    .header(REFERRER_POLICY, "no-referrer")
                    .header(CONTENT_TYPE, ct)
                    .header(CONTENT_DISPOSITION, disp)
                    .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .body(Body::from(obj.content))
                    .map_err(|_| HttpError::internal())
            }
            Err(_) => Err(HttpError::internal()),
        }
    }

    /// Starts an export for `cx.client()` and returns the export run id.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::UseCase`] when unauthorized, client not found, not exportable, or
    /// no export hooks are registered.
    pub async fn start_export(&self, cx: &Context) -> Result<String, LifecycleError> {
        let committed = self
            .uc_start_export(cx, cx.client())
            .await
            .map_err(LifecycleError::UseCase)?;
        self.forget(cx.client());
        let run_id = committed
            .event()
            .and_then(|e| e.export_run_id.clone())
            .unwrap_or_default();
        Ok(run_id)
    }

    /// Restarts a failed transition of `client` (platform operator with manage permission).
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::UseCase`] on authorization or business-rule failure.
    pub async fn retry_transition(
        &self,
        cx: &Context,
        client: &ClientId,
    ) -> Result<(), LifecycleError> {
        let _ = self
            .uc_restart(&cx.for_client(client.clone()), client)
            .await
            .map_err(LifecycleError::UseCase)?;
        self.forget(client);
        Ok(())
    }

    /// Confirms a near offboarding date (`DATE_TOO_NEAR`) for `client` (platform operator with
    /// manage permission).
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError::UseCase`] on authorization or business-rule failure.
    pub async fn confirm_purge_date(
        &self,
        cx: &Context,
        client: &ClientId,
    ) -> Result<(), LifecycleError> {
        let op = operator_name(cx);
        let _ = self
            .uc_confirm_date(&cx.for_client(client.clone()), client, &op)
            .await
            .map_err(LifecycleError::UseCase)?;
        self.forget(client);
        Ok(())
    }

    /// Forces purge of an offboarding client without waiting for an export (`EXPORT_NOT_DONE`),
    /// starting the purge immediately when `purge_at` has passed.
    ///
    /// # Errors
    ///
    /// Returns [`LifecycleError`] on authorization, business-rule, or database failure.
    pub async fn purge_without_export(
        &self,
        cx: &Context,
        client: &ClientId,
    ) -> Result<(), LifecycleError> {
        let op = operator_name(cx);
        let committed = self
            .uc_force_purge(&cx.for_client(client.clone()), client, &op)
            .await
            .map_err(LifecycleError::UseCase)?;
        self.forget(client);
        let Some(ev) = committed.event() else {
            return Ok(());
        };
        let off_id = ev.offboarding_id.as_deref().unwrap_or("");
        let _outcome: StartPurgeOutcome = self
            .start_purge_inner(&platform_context(), client, off_id, "operator", None)
            .await?;
        Ok(())
    }

    async fn admin_view(&self, client: &ClientId) -> Result<ClientView, HttpError> {
        self.forget(client);
        let row = self
            .state(client)
            .await
            .map_err(|_| HttpError::internal())?
            .ok_or_else(|| HttpError::not_found("There is no such client."))?;
        Ok(ClientView::from(&row))
    }

    /// Mounts the client-facing export routes (when `export_permission` was declared), all marked
    /// [`RouteOptions::open_to_held_clients`], and the admin file download route when `mount_admin`
    /// is used (contract §§9.2, 13).
    pub fn mount(&self, router: &mut Router) {
        if let Some(ref perm) = self.inner.export_perm {
            let base = &self.inner.base_path;
            let perm_str = perm.as_str().to_owned();
            let start_path = format!("{base}/client-export");
            let files_path = format!("{base}/client-export/files/{{hook}}/{{name}}");

            let start_spec = OperationBuilder::new("POST", &start_path, "startClientExport")
                .summary("Export everything the application holds of the caller's client")
                .tag("client-export")
                .require_permission(&perm_str)
                .response::<RunView>(202)
                .error(
                    409,
                    "CLIENT_NOT_EXPORTABLE",
                    "the client's data cannot be exported in its state",
                )
                .error(
                    409,
                    "LONG_RUN_LIMIT",
                    "too many exports are already in progress",
                )
                .build();
            router.add_operation_spec(start_spec);

            let read_spec = OperationBuilder::new("GET", &start_path, "getClientExport")
                .summary("Read the latest export of the caller's client: its state and its files")
                .tag("client-export")
                .require_permission(&perm_str)
                .response::<ExportView>(200)
                .error(404, "NOT_FOUND", "the client has no export")
                .build();
            router.add_operation_spec(read_spec);

            let opts = RouteOptions {
                require_context: true,
                permission: Some(perm_str.clone()),
                open_to_held_clients: true,
                registrant: MODULE_ID.as_str().to_owned(),
                ..RouteOptions::default()
            };

            let reg = self.clone();
            router.route(
                Method::POST,
                &start_path,
                Arc::new(move |req| {
                    let reg = reg.clone();
                    Box::pin(async move {
                        let cx = req_context(&req)?.clone();
                        let run_id = reg
                            .start_export(&cx)
                            .await
                            .map_err(|e| map_lifecycle_http(&e))?;
                        reg.inner.runs.accepted(&cx, &run_id).await
                    })
                }),
                opts.clone().operation_id("startClientExport"),
            );

            let reg = self.clone();
            router.route(
                Method::GET,
                &start_path,
                Arc::new(move |req| {
                    let reg = reg.clone();
                    Box::pin(async move {
                        let cx = req_context(&req)?.clone();
                        let view = reg
                            .latest_export(&cx)
                            .await
                            .map_err(|e| map_lifecycle_http(&e))?
                            .ok_or_else(|| HttpError::not_found("There is no export."))?;
                        json_response(StatusCode::OK, &view)
                    })
                }),
                opts.clone().operation_id("getClientExport"),
            );

            let reg = self.clone();
            router.route(
                Method::GET,
                &files_path,
                Arc::new(move |req| {
                    let reg = reg.clone();
                    Box::pin(async move {
                        let cx = req_context(&req)?.clone();
                        let hook = req.path_param("hook").unwrap_or_default().to_owned();
                        let name = req.path_param("name").unwrap_or_default().to_owned();
                        reg.redirect_to_file(&cx, &hook, &name).await
                    })
                }),
                opts,
            );
        }
    }

    /// Registers the operators-only `clients` admin section on `admin` and returns an optional
    /// file-download route mount helper. Mount `admin.mount(router)` and also call
    /// [`Self::mount_admin_files`] for the non-OpenAPI `GET /api/admin/clients/{client}/export/files/{hook}/{name}` redirect route.
    pub fn register_admin_section(&self, admin: &AdminRegistry) {
        let app = admin.application();
        let view_perm = view_permission(app);
        let manage_perm = manage_permission(app);

        let list_spec = OperationBuilder::new("GET", ADMIN_BASE, "listAdminClients")
            .summary("List the clients the application serves and their states")
            .tag("admin")
            .require_permission(&view_perm)
            .operators_only()
            .response::<ClientList>(200)
            .build();

        let get_spec =
            OperationBuilder::new("GET", format!("{ADMIN_BASE}/{{client}}"), "getAdminClient")
                .summary("Read one client's row and the proofs of its purges")
                .tag("admin")
                .require_permission(&view_perm)
                .operators_only()
                .response::<ClientDetail>(200)
                .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
                .build();

        let retry_spec = OperationBuilder::new(
            "POST",
            format!("{ADMIN_BASE}/{{client}}/retry"),
            "retryAdminClientTransition",
        )
        .summary("Start a failed transition of a client again")
        .tag("admin")
        .require_permission(&manage_perm)
        .operators_only()
        .response::<ClientView>(200)
        .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
        .error(
            409,
            "NOTHING_TO_RESTART",
            "no failed transition waits for an operator",
        )
        .build();

        let confirm_spec = OperationBuilder::new(
            "POST",
            format!("{ADMIN_BASE}/{{client}}/confirm-date"),
            "confirmAdminClientPurgeDate",
        )
        .summary("Confirm an offboarding date nearer than the minimum wait")
        .tag("admin")
        .require_permission(&manage_perm)
        .operators_only()
        .body::<ConfirmDateBody>(None)
        .response::<ClientView>(200)
        .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
        .error(
            422,
            "CONFIRMATION_MISMATCH",
            "the confirmation is not the client's code",
        )
        .error(
            409,
            "NOTHING_TO_CONFIRM",
            "no offboarding date waits for a confirmation",
        )
        .build();

        let reconcile_spec = OperationBuilder::new(
            "POST",
            format!("{ADMIN_BASE}/reconcile"),
            "reconcileAdminClients",
        )
        .summary("Compare the registry with the platform's listing now")
        .tag("admin")
        .require_permission(&manage_perm)
        .operators_only()
        .response::<Reconciled>(200)
        .build();

        let export_spec = OperationBuilder::new(
            "POST",
            format!("{ADMIN_BASE}/{{client}}/export"),
            "startAdminClientExport",
        )
        .summary("Start an export of everything the application holds of a client")
        .tag("admin")
        .require_permission(&manage_perm)
        .operators_only()
        .response::<RunView>(202)
        .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
        .error(
            409,
            "CLIENT_NOT_EXPORTABLE",
            "the client's data cannot be exported in its state",
        )
        .build();

        let read_export_spec = OperationBuilder::new(
            "GET",
            format!("{ADMIN_BASE}/{{client}}/export"),
            "getAdminClientExport",
        )
        .summary("Read the latest export of a client: its state and its files")
        .tag("admin")
        .require_permission(&manage_perm)
        .operators_only()
        .response::<ExportView>(200)
        .error(404, "NOT_FOUND", "the client has no export")
        .build();

        let purge_spec = OperationBuilder::new(
            "POST",
            format!("{ADMIN_BASE}/{{client}}/purge-without-export"),
            "purgeAdminClientWithoutExport",
        )
        .summary("Let the purge of an offboarding start without its export")
        .tag("admin")
        .require_permission(&manage_perm)
        .operators_only()
        .body::<PurgeWithoutExportBody>(None)
        .response::<ClientView>(200)
        .error(404, "CLIENT_NOT_FOUND", "the registry has no such client")
        .error(
            422,
            "CONFIRMATION_MISMATCH",
            "the confirmation is not the client's code",
        )
        .error(
            409,
            "NOTHING_TO_FORCE",
            "the client is not offboarding without an export",
        )
        .build();

        let mut ops = Vec::new();

        let reg = self.clone();
        ops.push(AdminOperation::new(
            list_spec,
            Arc::new(move |_req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let rows = read_all(reg.inner.db.pool())
                        .await
                        .map_err(|_| HttpError::internal())?;
                    let items = rows.iter().map(ClientView::from).collect();
                    json_response(StatusCode::OK, &ClientList { items })
                })
            }),
        ));

        let reg = self.clone();
        ops.push(AdminOperation::new(
            get_spec,
            Arc::new(move |req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let client = parse_client_path(&req)?;
                    let view = reg.admin_view(&client).await?;
                    let proofs = reg
                        .proofs(&client)
                        .await
                        .map_err(|_| HttpError::internal())?;
                    json_response(
                        StatusCode::OK,
                        &ClientDetail {
                            client: view,
                            proofs,
                        },
                    )
                })
            }),
        ));

        let reg = self.clone();
        ops.push(AdminOperation::new(
            retry_spec,
            Arc::new(move |req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let cx = req_context(&req)?.clone();
                    let client = parse_client_path(&req)?;
                    reg.retry_transition(&cx, &client)
                        .await
                        .map_err(|e| map_lifecycle_http(&e))?;
                    let view = reg.admin_view(&client).await?;
                    json_response(StatusCode::OK, &view)
                })
            }),
        ));

        let reg = self.clone();
        ops.push(AdminOperation::new(
            confirm_spec,
            Arc::new(move |req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let cx = req_context(&req)?.clone();
                    let client = parse_client_path(&req)?;
                    let body: ConfirmDateBody = req.json()?;
                    if body.confirm != client.as_str() {
                        return Err(confirmation_mismatch());
                    }
                    reg.confirm_purge_date(&cx, &client)
                        .await
                        .map_err(|e| map_lifecycle_http(&e))?;
                    let view = reg.admin_view(&client).await?;
                    json_response(StatusCode::OK, &view)
                })
            }),
        ));

        let reg = self.clone();
        ops.push(AdminOperation::new(
            reconcile_spec,
            Arc::new(move |_req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let rec = reg.reconcile().await.map_err(|e| map_lifecycle_http(&e))?;
                    json_response(StatusCode::OK, &rec)
                })
            }),
        ));

        let reg = self.clone();
        ops.push(AdminOperation::new(
            export_spec,
            Arc::new(move |req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let cx = req_context(&req)?.clone();
                    let client = parse_client_path(&req)?;
                    let ocx = cx.for_client(client);
                    let run_id = reg
                        .start_export(&ocx)
                        .await
                        .map_err(|e| map_lifecycle_http(&e))?;
                    reg.inner.runs.accepted(&ocx, &run_id).await
                })
            }),
        ));

        let reg = self.clone();
        ops.push(AdminOperation::new(
            read_export_spec,
            Arc::new(move |req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let cx = req_context(&req)?.clone();
                    let client = parse_client_path(&req)?;
                    let ocx = cx.for_client(client);
                    let view = reg
                        .latest_export(&ocx)
                        .await
                        .map_err(|e| map_lifecycle_http(&e))?
                        .ok_or_else(|| HttpError::not_found("There is no export."))?;
                    json_response(StatusCode::OK, &view)
                })
            }),
        ));

        let reg = self.clone();
        ops.push(AdminOperation::new(
            purge_spec,
            Arc::new(move |req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let cx = req_context(&req)?.clone();
                    let client = parse_client_path(&req)?;
                    let body: PurgeWithoutExportBody = req.json()?;
                    if body.confirm != client.as_str() {
                        return Err(confirmation_mismatch());
                    }
                    reg.purge_without_export(&cx, &client)
                        .await
                        .map_err(|e| map_lifecycle_http(&e))?;
                    let view = reg.admin_view(&client).await?;
                    json_response(StatusCode::OK, &view)
                })
            }),
        ));

        let section = AdminSection::new(SECTION_ID, "Clients", "/admin/clients", view_perm)
            .with_icon("i-lucide-building-2")
            .with_description(
                "The clients the application serves, their states, failed transitions, exports and the proofs of purges.",
            )
            .serving(ops)
            .operators_only();
        admin.section(section);
    }

    /// Mounts the operator export file redirect route
    /// `GET /api/admin/clients/{client}/export/files/{hook}/{name}` on `router`.
    pub fn mount_admin_files(&self, router: &mut Router, application: &ApplicationCode) {
        let manage_perm = manage_permission(application);
        let reg = self.clone();
        router.route(
            Method::GET,
            &format!("{ADMIN_BASE}/{{client}}/export/files/{{hook}}/{{name}}"),
            Arc::new(move |req| {
                let reg = reg.clone();
                Box::pin(async move {
                    let cx = req_context(&req)?.clone();
                    let client = parse_client_path(&req)?;
                    let hook = req.path_param("hook").unwrap_or_default().to_owned();
                    let name = req.path_param("name").unwrap_or_default().to_owned();
                    reg.redirect_to_file(&cx.for_client(client), &hook, &name)
                        .await
                })
            }),
            RouteOptions {
                require_context: true,
                permission: Some(manage_perm),
                operators_only: true,
                registrant: MODULE_ID.as_str().to_owned(),
                ..RouteOptions::default()
            },
        );
    }
}
