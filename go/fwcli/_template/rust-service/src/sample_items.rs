//! The `SampleItem` aggregate, domain events, repository, use cases, the review timer and its
//! receiver, the platform definitions, typed HTTP operations, admin overview section, and
//! server-rendered UI page.

use std::fmt::Display;
use std::sync::Arc;
use std::time::Duration;

use http::{HeaderValue, Method, StatusCode, header};
use jiff::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};
use seroni_admin::{AdminOperation, AdminSection};
use seroni_core::{
    ClientId, Clock, Context, Declarations, Id, IdKind, IdPrefix, Ids, MigrationFile, MigrationSet,
    Module, ModuleId, Permission,
};
use seroni_db::{Db, DbError, PgTimestamptz, Tx};
use seroni_http::openapi::{ApiSchema, OperationSpec};
use seroni_http::{
    HttpError, OperationBuilder, Request, RouteOptions, Router, json_response, map_service_error,
    validate,
};
use seroni_logres::{Delivery, DispatchHandler, DispatchResult, Receivers, claim_once};
use seroni_ui::kit::display::{
    BadgeProps, EmptyStateProps, PageHeaderProps, badge, empty_state, page_header,
};
use seroni_ui::kit::surface::{CardProps, card};
use seroni_ui::kit::table::{
    TableProps, TbodyProps, TdProps, ThProps, TheadProps, TrProps, table, tbody, td, th, thead, tr,
};
use seroni_ui::{Html, HtmlBuf, RenderCtx, Views};
use seroni_usecase::{
    Aggregate, AuditData, Authorized, ConflictPolicy, DispatchJob, DomainEvent, ErrorCode,
    ErrorKind, EventMetadata, EventType, Events, Fresh, Grant, Loaded, Plan, Repository, UseCase,
    UseCaseError, UseCaseName, UseCases, Valid, Version, VersionCheck,
};
use sqlx::encode::IsNull;
use sqlx::error::BoxDynError;
use sqlx::postgres::{PgArgumentBuffer, PgTypeInfo, PgValueRef};
use sqlx::{Decode, Encode, Postgres, Type};

/// Permission required to list and read sample items.
pub const READ_PERMISSION: &str = "sample-app:sample-domain:sample-item:read";
/// Permission required to open and close sample items.
pub const MANAGE_PERMISSION: &str = "sample-app:sample-domain:sample-item:manage";
/// Permission required to view the sample items admin overview.
pub const ADMIN_VIEW_PERMISSION: &str = "sample-app:admin:sample-items:view";

const PRINCIPAL_REQUIRED: ErrorCode = ErrorCode::of("PRINCIPAL_REQUIRED");
const FORBIDDEN: ErrorCode = ErrorCode::of("FORBIDDEN");
const TITLE_REQUIRED: ErrorCode = ErrorCode::of("TITLE_REQUIRED");
const TITLE_TOO_LONG: ErrorCode = ErrorCode::of("TITLE_TOO_LONG");
const SAMPLE_ITEM_NOT_FOUND: ErrorCode = ErrorCode::of("SAMPLE_ITEM_NOT_FOUND");

/// The code of the review timer's dispatch job. It starts with the application's code: the
/// platform signs a job that has no subscription with that application's service account.
pub const REVIEW_JOB: &str = "sample-app:sample-domain:sample-item:review";

/// The named dispatch endpoint the review timer is delivered to
/// (`POST {flowcatalyst.receivers.path}/dispatch/sample-items-review`). It is this aggregate's
/// own, so a failure or a slow delivery here never holds up another consumer.
pub const REVIEW_ENDPOINT: &str = "sample-items-review";

/// How long after it was opened a sample item is looked at again.
pub const REVIEW_AFTER: SignedDuration = SignedDuration::from_hours(7 * 24);

/// The name the review handler claims a delivery under in `fw_dispatch_once`.
const REVIEW_HANDLER: &str = "flag-sample-item";

// ---- migrations module -------------------------------------------------------------------------

/// Contributes the `sample-items` migration set.
#[derive(Debug, Default, Clone, Copy)]
pub struct SampleItemsModule;

impl Module for SampleItemsModule {
    type Declared = ();

    fn id(&self) -> ModuleId {
        ModuleId::of("sample-items")
    }

    fn declare(self, d: &mut Declarations<'_>) {
        d.migrations(migration_set());
        // `fw_dispatch_once`: the review receiver does a delivery's work once.
        d.migrations(seroni_logres::migration_set());
    }
}

/// The `sample-items` SQL migration set.
#[must_use]
pub fn migration_set() -> MigrationSet {
    MigrationSet::new(
        ModuleId::of("sample-items"),
        [MigrationFile::embedded(
            "V0001__create_sample_items.sql",
            include_bytes!("../migrations/V0001__create_sample_items.sql"),
        )],
    )
}

// ---- domain ------------------------------------------------------------------------------------

impl IdKind for SampleItem {
    const PREFIX: IdPrefix = IdPrefix::of("sampleitem");
}

/// Typed id for a `SampleItem` (`sampleitem_<13-char TSID>`).
pub type SampleItemId = Id<SampleItem>;

/// Display title of a `SampleItem`: trimmed, 1 to 200 characters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[sqlx(transparent)]
pub struct SampleItemTitle(String);

impl SampleItemTitle {
    /// Parses and validates a title.
    ///
    /// # Errors
    ///
    /// Returns `VALIDATION` when blank or longer than 200 characters.
    pub fn parse(raw: &str) -> Result<Self, UseCaseError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(UseCaseError::validation(
                TITLE_REQUIRED,
                "A title is required.",
            ));
        }
        if trimmed.chars().count() > 200 {
            return Err(UseCaseError::validation(
                TITLE_TOO_LONG,
                "The title must be at most 200 characters.",
            ));
        }
        Ok(Self(trimmed.to_owned()))
    }

    /// Returns the validated title text.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Lifecycle status of a `SampleItem`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SampleItemStatus {
    /// Open and accepting changes.
    Open,
    /// Closed.
    Closed,
}

impl SampleItemStatus {
    /// Database and wire text value (`OPEN` or `CLOSED`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "OPEN",
            Self::Closed => "CLOSED",
        }
    }

    /// Parses a wire/query status string.
    #[must_use]
    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw {
            "OPEN" => Some(Self::Open),
            "CLOSED" => Some(Self::Closed),
            _ => None,
        }
    }
}

impl Type<Postgres> for SampleItemStatus {
    fn type_info() -> PgTypeInfo {
        <String as Type<Postgres>>::type_info()
    }

    fn compatible(ty: &PgTypeInfo) -> bool {
        <String as Type<Postgres>>::compatible(ty)
    }
}

impl Encode<'_, Postgres> for SampleItemStatus {
    fn encode_by_ref(&self, buf: &mut PgArgumentBuffer) -> Result<IsNull, BoxDynError> {
        <&str as Encode<'_, Postgres>>::encode(self.as_str(), buf)
    }
}

impl<'r> Decode<'r, Postgres> for SampleItemStatus {
    fn decode(value: PgValueRef<'r>) -> Result<Self, BoxDynError> {
        let raw = <&str as Decode<'r, Postgres>>::decode(value)?;
        Self::parse_str(raw).ok_or_else(|| format!("unknown sample item status '{raw}'").into())
    }
}

/// The `SampleItem` aggregate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SampleItem {
    /// Aggregate identifier.
    pub id: SampleItemId,
    /// Display title.
    pub title: SampleItemTitle,
    /// Lifecycle status.
    pub status: SampleItemStatus,
    /// Whether the record was still open when its review was due.
    pub flagged: bool,
    /// When the record was opened.
    pub created_at: Timestamp,
    /// When the record last changed.
    pub updated_at: Timestamp,
}

impl SampleItem {
    /// Opens a new record in `OPEN` status.
    #[must_use]
    pub fn open(id: SampleItemId, title: SampleItemTitle, now: Timestamp) -> Self {
        Self {
            id,
            title,
            status: SampleItemStatus::Open,
            flagged: false,
            created_at: now,
            updated_at: now,
        }
    }

    /// Whether the record is still open.
    #[must_use]
    pub const fn is_open(&self) -> bool {
        matches!(self.status, SampleItemStatus::Open)
    }

    /// Returns a closed copy stamped at `now`.
    #[must_use]
    pub fn close(mut self, now: Timestamp) -> Self {
        self.status = SampleItemStatus::Closed;
        self.updated_at = now;
        self
    }

    /// Returns a flagged copy stamped at `now`.
    #[must_use]
    pub fn flag(mut self, now: Timestamp) -> Self {
        self.flagged = true;
        self.updated_at = now;
        self
    }
}

impl Aggregate for SampleItem {
    type Id = SampleItemId;

    fn id(&self) -> &SampleItemId {
        &self.id
    }
}

// ---- domain events -----------------------------------------------------------------------------

/// Event emitted when a `SampleItem` is opened.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleItemOpened {
    #[serde(skip)]
    pub(crate) meta: EventMetadata,
    /// Identifier of the opened record.
    pub sample_item_id: SampleItemId,
    /// Display title.
    pub title: SampleItemTitle,
    /// When the record is looked at again (the review timer's instant).
    #[serde(with = "seroni_core::instant_serde")]
    pub review_at: Timestamp,
}

impl DomainEvent for SampleItemOpened {
    const TYPE: EventType = EventType::of("sample-app:sample-domain:sample-item:opened");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

/// Event emitted when a `SampleItem` is closed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleItemClosed {
    #[serde(skip)]
    pub(crate) meta: EventMetadata,
    /// Identifier of the closed record.
    pub sample_item_id: SampleItemId,
}

impl DomainEvent for SampleItemClosed {
    const TYPE: EventType = EventType::of("sample-app:sample-domain:sample-item:closed");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

/// Event emitted when a `SampleItem` was still open when its review was due.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleItemFlagged {
    #[serde(skip)]
    pub(crate) meta: EventMetadata,
    /// Identifier of the flagged record.
    pub sample_item_id: SampleItemId,
}

impl DomainEvent for SampleItemFlagged {
    const TYPE: EventType = EventType::of("sample-app:sample-domain:sample-item:flagged");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

// ---- repository --------------------------------------------------------------------------------

/// PostgreSQL repository for `SampleItem`, in checked SQL (`sqlx::query!` / `sqlx::query_as!`).
#[derive(Debug, Default, Clone, Copy)]
pub struct SampleItemRepository;

fn corrupt(e: impl Display) -> DbError {
    DbError::Decode(format!("corrupt sample item row: {e}").into())
}

struct SampleItemRow {
    id: SampleItemId,
    client_id: ClientId,
    version: i64,
    title: SampleItemTitle,
    status: SampleItemStatus,
    flagged: bool,
    created_at: Timestamp,
    updated_at: Timestamp,
}

impl SampleItemRow {
    fn into_loaded(self) -> Result<Loaded<SampleItem>, DbError> {
        Ok(Loaded::new(
            self.client_id,
            Version::stored(self.version).map_err(corrupt)?,
            SampleItem {
                id: self.id,
                title: self.title,
                status: self.status,
                flagged: self.flagged,
                created_at: self.created_at,
                updated_at: self.updated_at,
            },
        ))
    }
}

/// Loaded list alias returned by [`SampleItemRepository::list`].
pub type LoadedList = Vec<Loaded<SampleItem>>;

impl SampleItemRepository {
    /// Lists every `SampleItem` owned by `client`, ordered by `id`.
    ///
    /// # Errors
    ///
    /// Returns [`DbError`] on query or decoding failure.
    pub async fn list(&self, db: &Db, client: &ClientId) -> Result<LoadedList, DbError> {
        let rows = sqlx::query_as!(
            SampleItemRow,
            r#"SELECT id AS "id: SampleItemId",
                      client_id AS "client_id: ClientId",
                      version,
                      title AS "title: SampleItemTitle",
                      status AS "status: SampleItemStatus",
                      flagged,
                      created_at AS "created_at: PgTimestamptz",
                      updated_at AS "updated_at: PgTimestamptz"
                 FROM sample_items
                WHERE client_id = $1
                ORDER BY id"#,
            client as &ClientId,
        )
        .fetch_all(db.pool())
        .await?;

        rows.into_iter().map(SampleItemRow::into_loaded).collect()
    }
}

impl Repository<SampleItem> for SampleItemRepository {
    async fn find(
        &self,
        db: &Db,
        client: &ClientId,
        id: &SampleItemId,
    ) -> Result<Option<Loaded<SampleItem>>, DbError> {
        let maybe_row = sqlx::query_as!(
            SampleItemRow,
            r#"SELECT id AS "id: SampleItemId",
                      client_id AS "client_id: ClientId",
                      version,
                      title AS "title: SampleItemTitle",
                      status AS "status: SampleItemStatus",
                      flagged,
                      created_at AS "created_at: PgTimestamptz",
                      updated_at AS "updated_at: PgTimestamptz"
                 FROM sample_items
                WHERE id = $1 AND client_id = $2"#,
            id as &SampleItemId,
            client as &ClientId,
        )
        .fetch_optional(db.pool())
        .await?;

        maybe_row.map(SampleItemRow::into_loaded).transpose()
    }

    async fn insert(&self, tx: &mut Tx, c: &ClientId, item: &SampleItem) -> Result<(), DbError> {
        sqlx::query!(
            "INSERT INTO sample_items
                    (id, client_id, version, title, status, flagged, created_at, updated_at)
             VALUES ($1, $2, 1, $3, $4, $5, $6, $7)",
            &item.id as &SampleItemId,
            c as &ClientId,
            &item.title as &SampleItemTitle,
            item.status as SampleItemStatus,
            item.flagged,
            PgTimestamptz(item.created_at) as PgTimestamptz,
            PgTimestamptz(item.updated_at) as PgTimestamptz,
        )
        .execute(tx.conn())
        .await?;
        Ok(())
    }

    async fn update(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        item: &SampleItem,
        v: VersionCheck,
    ) -> Result<u64, DbError> {
        let rows = sqlx::query!(
            "UPDATE sample_items
                SET version = $1, title = $2, status = $3, flagged = $4, updated_at = $5
              WHERE id = $6 AND client_id = $7 AND version = $8",
            v.next.get(),
            &item.title as &SampleItemTitle,
            item.status as SampleItemStatus,
            item.flagged,
            PgTimestamptz(item.updated_at) as PgTimestamptz,
            &item.id as &SampleItemId,
            client as &ClientId,
            v.expected.get(),
        )
        .execute(tx.conn())
        .await?
        .rows_affected();
        Ok(rows)
    }

    async fn delete(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        item: &SampleItem,
        v: VersionCheck,
    ) -> Result<u64, DbError> {
        let rows = sqlx::query!(
            "DELETE FROM sample_items WHERE id = $1 AND client_id = $2 AND version = $3",
            &item.id as &SampleItemId,
            client as &ClientId,
            v.expected.get(),
        )
        .execute(tx.conn())
        .await?
        .rows_affected();
        Ok(rows)
    }
}

// ---- use cases ---------------------------------------------------------------------------------

/// Authorization check shared by `SampleItem` write use cases.
///
/// # Errors
///
/// Returns `PRINCIPAL_REQUIRED` if unauthenticated or `FORBIDDEN` if the caller lacks
/// [`MANAGE_PERMISSION`].
pub fn authorize_manage(ctx: &Context) -> Result<Grant, UseCaseError> {
    if ctx.principal().is_none() {
        return Err(UseCaseError::authorization(
            PRINCIPAL_REQUIRED,
            "Sign in to manage sample items.",
        ));
    }
    let required = Permission::try_from(MANAGE_PERMISSION).map_err(UseCaseError::failure)?;
    if !ctx.has_permission(&required) {
        return Err(UseCaseError::authorization(
            FORBIDDEN,
            format!("This requires the permission {MANAGE_PERMISSION}."),
        ));
    }
    Ok(Grant::allowed())
}

/// Command to open a new `SampleItem`.
#[derive(Debug, Clone)]
pub struct OpenSampleItem {
    /// Validated title.
    pub title: SampleItemTitle,
}

impl OpenSampleItem {
    /// Parses a raw title into a validated command.
    ///
    /// # Errors
    ///
    /// Returns `VALIDATION` when the title is blank or exceeds 200 characters.
    pub fn parse(title: &str) -> Result<Self, UseCaseError> {
        Ok(Self {
            title: SampleItemTitle::parse(title)?,
        })
    }
}

/// Command to close a `SampleItem`.
#[derive(Debug, Clone)]
pub struct CloseSampleItem {
    /// Aggregate identifier to close.
    pub id: SampleItemId,
}

/// Command to flag a `SampleItem` whose review is due. The review receiver sends it.
#[derive(Debug, Clone)]
pub struct FlagSampleItem {
    /// Aggregate identifier to flag.
    pub id: SampleItemId,
}

/// The review timer: how long after opening a sample item is looked at again, and the dispatch
/// job's target, the address of this service's review endpoint. The build function asks the
/// receivers for the address ([`Receivers::dispatch_target`]) and hands it in as a value.
#[derive(Debug, Clone)]
pub struct Review {
    /// How long after opening the review is due.
    pub after: SignedDuration,
    /// The absolute URL of the review endpoint.
    pub target: String,
}

/// The review timer's payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ReviewData {
    id: String,
}

/// Use case: `open-sample-item`.
#[derive(Clone)]
pub struct OpenSampleItemUseCase {
    repo: SampleItemRepository,
    ids: Ids,
    clock: Arc<dyn Clock>,
    events: Events,
    review: Review,
}

impl UseCase for OpenSampleItemUseCase {
    const NAME: UseCaseName = UseCaseName::of("open-sample-item");
    type Command = OpenSampleItem;
    type Event = SampleItemOpened;

    async fn authorize(
        &self,
        ctx: &Context,
        _cmd: Valid<'_, OpenSampleItem>,
    ) -> Result<Grant, UseCaseError> {
        authorize_manage(ctx)
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, OpenSampleItem>,
        _db: &'a Db,
    ) -> Result<Plan<'a, SampleItemOpened>, UseCaseError> {
        let id: SampleItemId = self.ids.next();
        let now = self.clock.now();
        let item = Fresh::new(ctx, SampleItem::open(id.clone(), cmd.title.clone(), now));
        // The review timer: a dispatch job to this service's own review endpoint that the
        // platform holds until it is due. It is in the plan, so it is written in the transaction
        // that stores the sample item, or not at all. The key makes a use case that runs twice
        // set one timer.
        let review_at = now + self.review.after;
        let timer = DispatchJob::builder(REVIEW_JOB, &self.review.target)
            .scheduled_for(review_at)
            .idempotency_key(&format!("review:{}", id.as_str()))
            .json_payload(&ReviewData {
                id: id.as_str().to_owned(),
            })
            .build()
            .map_err(UseCaseError::failure)?;
        let event = SampleItemOpened {
            meta: self.events.metadata::<SampleItemOpened>(ctx, id.as_str()),
            sample_item_id: id,
            title: cmd.title.clone(),
            review_at,
        };
        Ok(Plan::save(item, &self.repo, event).and_dispatch(timer))
    }

    fn audit_data(&self, cmd: &OpenSampleItem) -> Option<AuditData> {
        Some(AuditData::new().with("title", cmd.title.as_str()))
    }
}

/// Use case: `close-sample-item` (returns `Plan::no_change` if already closed).
#[derive(Clone)]
pub struct CloseSampleItemUseCase {
    repo: SampleItemRepository,
    clock: Arc<dyn Clock>,
    events: Events,
}

impl UseCase for CloseSampleItemUseCase {
    const NAME: UseCaseName = UseCaseName::of("close-sample-item");
    type Command = CloseSampleItem;
    type Event = SampleItemClosed;

    fn conflict_policy(&self) -> ConflictPolicy {
        ConflictPolicy::Fail
    }

    async fn authorize(
        &self,
        ctx: &Context,
        _cmd: Valid<'_, CloseSampleItem>,
    ) -> Result<Grant, UseCaseError> {
        authorize_manage(ctx)
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, CloseSampleItem>,
        db: &'a Db,
    ) -> Result<Plan<'a, SampleItemClosed>, UseCaseError> {
        let loaded = self
            .repo
            .find(db, ctx.client(), &cmd.id)
            .await?
            .ok_or_else(not_found_usecase)?;
        if !loaded.get().is_open() {
            return Ok(Plan::no_change_because("already closed"));
        }
        let now = self.clock.now();
        let updated = loaded.map(|item| item.close(now));
        let events = &self.events;
        let meta = events.metadata::<SampleItemClosed>(ctx, cmd.id.as_str());
        let event = SampleItemClosed {
            meta,
            sample_item_id: cmd.id.clone(),
        };
        Ok(Plan::save(updated, &self.repo, event))
    }

    fn audit_data(&self, cmd: &CloseSampleItem) -> Option<AuditData> {
        Some(AuditData::new().with("sampleItemId", cmd.id.as_str()))
    }
}

/// Use case: `flag-sample-item`. The review timer's receiver runs it.
#[derive(Clone)]
pub struct FlagSampleItemUseCase {
    repo: SampleItemRepository,
    clock: Arc<dyn Clock>,
    events: Events,
}

impl UseCase for FlagSampleItemUseCase {
    const NAME: UseCaseName = UseCaseName::of("flag-sample-item");
    type Command = FlagSampleItem;
    type Event = SampleItemFlagged;

    // Nobody is waiting to reload a form, so a conflict is tried again.
    fn conflict_policy(&self) -> ConflictPolicy {
        ConflictPolicy::retry(3, Duration::from_millis(25))
    }

    // Only the application's service principal, which a receiver runs as.
    async fn authorize(
        &self,
        ctx: &Context,
        _cmd: Valid<'_, FlagSampleItem>,
    ) -> Result<Grant, UseCaseError> {
        Grant::require_service(ctx)
    }

    // A timer cannot be taken back, so this decides from the state it finds: a sample item closed
    // or flagged since the timer was set is no change.
    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, FlagSampleItem>,
        db: &'a Db,
    ) -> Result<Plan<'a, SampleItemFlagged>, UseCaseError> {
        let loaded = self
            .repo
            .find(db, ctx.client(), &cmd.id)
            .await?
            .ok_or_else(not_found_usecase)?;
        if !loaded.get().is_open() || loaded.get().flagged {
            return Ok(Plan::no_change_because("closed or flagged already"));
        }
        let now = self.clock.now();
        let updated = loaded.map(|item| item.flag(now));
        let events = &self.events;
        let event = SampleItemFlagged {
            meta: events.metadata::<SampleItemFlagged>(ctx, cmd.id.as_str()),
            sample_item_id: cmd.id.clone(),
        };
        Ok(Plan::save(updated, &self.repo, event))
    }

    fn audit_data(&self, cmd: &FlagSampleItem) -> Option<AuditData> {
        Some(AuditData::new().with("sampleItemId", cmd.id.as_str()))
    }
}

/// Bundle of `SampleItem` use cases built once at startup. They are the only way a sample item
/// changes: the page, the JSON operations and the receiver all run them.
#[derive(Clone)]
pub struct SampleItemUseCases {
    /// `open-sample-item`.
    pub open: OpenSampleItemUseCase,
    /// `close-sample-item`.
    pub close: CloseSampleItemUseCase,
    /// `flag-sample-item`.
    pub flag: FlagSampleItemUseCase,
}

impl SampleItemUseCases {
    /// Constructs the use cases with injected ids, clock, event metadata factory and review timer.
    #[must_use]
    pub fn new(ids: Ids, clock: Arc<dyn Clock>, events: Events, review: Review) -> Self {
        let repo = SampleItemRepository;
        Self {
            open: OpenSampleItemUseCase {
                repo,
                ids,
                clock: Arc::clone(&clock),
                events: events.clone(),
                review,
            },
            close: CloseSampleItemUseCase {
                repo,
                clock: Arc::clone(&clock),
                events: events.clone(),
            },
            flag: FlagSampleItemUseCase {
                repo,
                clock,
                events,
            },
        }
    }
}

// ---- the review timer's receiver ---------------------------------------------------------------

/// Registers the review timer's handler on [`REVIEW_ENDPOINT`]. Call it in the build function,
/// before the receivers are mounted.
///
/// # Errors
///
/// Returns the registry's message when the endpoint or the pattern is refused.
pub fn register_review(
    receivers: &Receivers,
    db: &Db,
    use_cases: &UseCases,
    cases: &SampleItemUseCases,
) -> Result<(), String> {
    let handler = review_handler(db.clone(), use_cases.clone(), cases.flag.clone());
    receivers.on_dispatch_named(REVIEW_ENDPOINT, REVIEW_JOB, handler)
}

/// The review timer's handler. A delivery can arrive more than once, and a timer cannot be taken
/// back, so it decides from the state it finds: the Flag use case returns no change for a
/// sample item closed or flagged since, and the claim in `fw_dispatch_once` skips a job done
/// already.
/// It answers `Ack` when the work is done or there is nothing left to do, `Reject` for a delivery
/// that can never be processed, and an error for a failure that may pass, which the platform
/// retries.
fn review_handler(db: Db, use_cases: UseCases, flag: FlagSampleItemUseCase) -> DispatchHandler {
    Arc::new(move |ctx: Context, delivery: Delivery| {
        let db = db.clone();
        let use_cases = use_cases.clone();
        let flag = flag.clone();
        Box::pin(async move {
            let Some(data) = delivery
                .data
                .and_then(|value| serde_json::from_value::<ReviewData>(value).ok())
            else {
                return Ok(DispatchResult::Reject(
                    "the delivery names no sample item".to_owned(),
                ));
            };
            let Ok(id) = SampleItemId::parse(&data.id) else {
                return Ok(DispatchResult::Reject(
                    "the delivery's sample item id is malformed".to_owned(),
                ));
            };

            // One transaction: the claim, the sample item, its event and its audit row commit
            // together, so a delivery that fails half way is done again in full.
            let mut tx = db.begin_read_committed().await.map_err(|e| e.to_string())?;
            let first = claim_once(&mut tx, REVIEW_HANDLER, &delivery.meta.job_id)
                .await
                .map_err(|e| e.to_string())?;
            if !first {
                tx.rollback().await.map_err(|e| e.to_string())?;
                return Ok(DispatchResult::Ack);
            }
            match use_cases
                .run_joined(&flag, &ctx, FlagSampleItem { id }, &mut tx)
                .await
            {
                Ok(_) => {
                    tx.commit().await.map_err(|e| e.to_string())?;
                    Ok(DispatchResult::Ack)
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    tx.rollback().await.map_err(|e| e.to_string())?;
                    Ok(DispatchResult::Reject(
                        "the sample item does not exist".to_owned(),
                    ))
                }
                Err(err) => {
                    tx.rollback().await.map_err(|e| e.to_string())?;
                    Err(err.to_string())
                }
            }
        })
    })
}

// ---- HTTP wire types & OpenAPI specs -----------------------------------------------------------

/// Wire representation of one `SampleItem`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct SampleItemView {
    /// Identifier.
    pub id: String,
    /// Display title.
    pub title: String,
    /// Current status.
    pub status: SampleItemStatus,
    /// Whether the record was still open when its review was due.
    pub flagged: bool,
    /// Optimistic-locking version.
    pub version: i64,
    /// When the record was opened.
    #[serde(with = "seroni_core::instant_serde")]
    pub created_at: Timestamp,
    /// When the record last changed.
    #[serde(with = "seroni_core::instant_serde")]
    pub updated_at: Timestamp,
}

impl SampleItemView {
    /// Builds a wire view from a loaded aggregate.
    #[must_use]
    pub fn from_loaded(loaded: &Loaded<SampleItem>) -> Self {
        let item = loaded.get();
        Self {
            id: item.id.as_str().to_owned(),
            title: item.title.as_str().to_owned(),
            status: item.status,
            flagged: item.flagged,
            version: loaded.version().get(),
            created_at: item.created_at,
            updated_at: item.updated_at,
        }
    }
}

/// Cursor-paginated list response for `GET /api/sample-items`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct SampleItemPageView {
    /// Records on this page.
    pub items: Vec<SampleItemView>,
    /// Next cursor; omitted on the final page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Request body of `POST /api/sample-items`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenSampleItemBody {
    /// Display title (1 to 200 non-blank characters).
    pub title: String,
}

/// Counts shown in the admin overview section.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct SampleItemsOverview {
    /// Count of open records.
    pub open: i32,
    /// Count of closed records.
    pub closed: i32,
}

/// Validator for [`OpenSampleItemBody`], shared between runtime checks and OpenAPI constraints.
#[must_use]
pub fn open_body_validator() -> validate::Validator<OpenSampleItemBody> {
    validate::Validator::<OpenSampleItemBody>::builder()
        .string_field(
            "title",
            |b| &b.title,
            vec![validate::not_blank(), validate::max_length(200)],
        )
        .build()
}

/// `GET /api/sample-items`.
#[must_use]
pub fn list_spec() -> OperationSpec {
    OperationBuilder::new("GET", "/api/sample-items", "listSampleItems")
        .summary("List the client's sample items")
        .tag("sample-items")
        .query_optional::<SampleItemStatus>("status")
        .query_default::<i32>("limit", 50_i32)
        .query_optional::<String>("after")
        .require_permission(READ_PERMISSION)
        .response::<SampleItemPageView>(200)
        .build()
}

/// `GET /api/sample-items/{sampleItemId}`.
#[must_use]
pub fn get_spec() -> OperationSpec {
    let path = "/api/sample-items/{sampleItemId}";
    let nf = "there is no such sample item";
    OperationBuilder::new("GET", path, "getSampleItem")
        .summary("Read a sample item")
        .tag("sample-items")
        .path_param::<String>("sampleItemId")
        .require_permission(READ_PERMISSION)
        .response::<SampleItemView>(200)
        .error(404, "SAMPLE_ITEM_NOT_FOUND", nf)
        .build()
}

/// `POST /api/sample-items`.
#[must_use]
pub fn open_spec() -> OperationSpec {
    let validator = open_body_validator();
    OperationBuilder::new("POST", "/api/sample-items", "openSampleItem")
        .summary("Open a sample item")
        .tag("sample-items")
        .body::<OpenSampleItemBody>(Some(validator.describe()))
        .require_permission(MANAGE_PERMISSION)
        .response::<SampleItemView>(201)
        .build()
}

/// `POST /api/sample-items/{sampleItemId}/close`.
#[must_use]
pub fn close_spec() -> OperationSpec {
    let path = "/api/sample-items/{sampleItemId}/close";
    let nf = "there is no such sample item";
    let msg = "the sample item was changed by someone else; reload it and try again";
    OperationBuilder::new("POST", path, "closeSampleItem")
        .summary("Close a sample item")
        .tag("sample-items")
        .path_param::<String>("sampleItemId")
        .require_permission(MANAGE_PERMISSION)
        .response::<SampleItemView>(200)
        .error(404, "SAMPLE_ITEM_NOT_FOUND", nf)
        .error(409, "STALE_AGGREGATE", msg)
        .build()
}

/// `GET /api/admin/sample-items/overview`.
#[must_use]
pub fn admin_overview_spec() -> OperationSpec {
    let path = "/api/admin/sample-items/overview";
    OperationBuilder::new("GET", path, "getAdminSampleItemsOverview")
        .summary("Count the client's sample items by status")
        .tag("admin")
        .require_permission(ADMIN_VIEW_PERMISSION)
        .response::<SampleItemsOverview>(200)
        .build()
}

/// All HTTP operation specs declared by this module (excluding admin, which mounts via
/// [`admin_section`]).
#[must_use]
pub fn api_operations() -> Vec<OperationSpec> {
    vec![list_spec(), get_spec(), open_spec(), close_spec()]
}

/// Admin section mounted under `/admin/sample-items`.
#[must_use]
pub fn admin_section(db: Option<Db>) -> AdminSection {
    let repo = SampleItemRepository;
    let op = AdminOperation::new(
        admin_overview_spec(),
        Arc::new(move |req: Request| {
            let db = db.clone();
            Box::pin(async move {
                let ctx = require_ctx(&req)?;
                let Some(db) = db else {
                    let empty = SampleItemsOverview { open: 0, closed: 0 };
                    return json_response(StatusCode::OK, &empty);
                };
                let items = repo.list(&db, ctx.client()).await.map_err(db_error_http)?;
                let mut open = 0_i32;
                let mut closed = 0_i32;
                for loaded in items {
                    if loaded.get().is_open() {
                        open += 1;
                    } else {
                        closed += 1;
                    }
                }
                json_response(StatusCode::OK, &SampleItemsOverview { open, closed })
            })
        }),
    );

    let path = "/admin/sample-items";
    let perm = ADMIN_VIEW_PERMISSION;
    AdminSection::new("sample-items", "Sample items", path, perm)
        .with_icon("i-lucide-layers")
        .with_description("Overview of open and closed sample items.")
        .serving(vec![op])
}

/// Binds the typed JSON API routes and server-rendered UI page onto `router`.
pub fn mount_routes(
    router: &mut Router,
    db: Option<Db>,
    use_cases: Option<(UseCases, SampleItemUseCases)>,
    views: Arc<Views>,
) {
    let repo = SampleItemRepository;

    // GET /api/sample-items
    let list_db = db.clone();
    router.operation(
        list_spec(),
        Arc::new(move |req: Request| {
            let db = list_db.clone();
            Box::pin(async move {
                let ctx = require_ctx(&req)?;
                let status_filter = match req.query_param("status") {
                    None => None,
                    Some(raw) => match SampleItemStatus::parse_str(&raw) {
                        Some(s) => Some(s),
                        None => {
                            return Err(HttpError::validation(format!(
                                "invalid status filter: {raw}"
                            )));
                        }
                    },
                };
                let after = req.query_param("after");
                let limit: usize = match req.query_param("limit") {
                    None => 50,
                    Some(raw) => raw
                        .parse::<i32>()
                        .map_err(|_| HttpError::validation("limit must be an integer"))?
                        .clamp(1, 200)
                        .cast_unsigned() as usize,
                };
                let items = match db {
                    Some(ref db) => repo.list(db, ctx.client()).await.map_err(db_error_http)?,
                    None => Vec::new(),
                };
                let filtered: Vec<SampleItemView> = items
                    .iter()
                    .filter(|i| status_filter.is_none_or(|s| i.get().status == s))
                    .filter(|i| after.as_deref().is_none_or(|a| i.get().id.as_str() > a))
                    .map(SampleItemView::from_loaded)
                    .collect();
                let has_more = filtered.len() > limit;
                let page: Vec<SampleItemView> = filtered.into_iter().take(limit).collect();
                let next_cursor = if has_more {
                    page.last().map(|item| item.id.clone())
                } else {
                    None
                };
                json_response(
                    StatusCode::OK,
                    &SampleItemPageView {
                        items: page,
                        next_cursor,
                    },
                )
            })
        }),
        RouteOptions {
            registrant: "sample-items-api".to_owned(),
            ..RouteOptions::default()
        },
    );

    // GET /api/sample-items/{sampleItemId}
    let get_db = db.clone();
    router.operation(
        get_spec(),
        Arc::new(move |req: Request| {
            let db = get_db.clone();
            Box::pin(async move {
                let ctx = require_ctx(&req)?;
                let raw_id = req.path_param("sampleItemId").unwrap_or_default();
                let id = parse_id_or_not_found(raw_id)?;
                let Some(db) = db else {
                    return Err(not_found_http());
                };
                let loaded = repo
                    .find(&db, ctx.client(), &id)
                    .await
                    .map_err(db_error_http)?
                    .ok_or_else(not_found_http)?;
                json_response(StatusCode::OK, &SampleItemView::from_loaded(&loaded))
            })
        }),
        RouteOptions {
            registrant: "sample-items-api".to_owned(),
            ..RouteOptions::default()
        },
    );

    // POST /api/sample-items
    let open_db = db.clone();
    let open_uc = use_cases.clone();
    let validator = Arc::new(open_body_validator());
    router.operation(
        open_spec(),
        Arc::new(move |req: Request| {
            let db = open_db.clone();
            let uc = open_uc.clone();
            let validator = Arc::clone(&validator);
            Box::pin(async move {
                let ctx = require_ctx(&req)?;
                let body: OpenSampleItemBody = req.json()?;
                validator.check(&body)?;
                let (Some(db), Some((runner, cases))) = (db, uc) else {
                    return Err(HttpError::unavailable("database is not connected", 5));
                };
                let cmd = OpenSampleItem::parse(&body.title).map_err(map_service_error)?;
                let committed = runner
                    .run(&cases.open, &ctx, cmd)
                    .await
                    .map_err(map_service_error)?;
                let Some(opened) = committed.into_inner() else {
                    return Err(HttpError::unavailable("use case produced no event", 5));
                };
                let loaded = repo
                    .find(&db, ctx.client(), &opened.sample_item_id)
                    .await
                    .map_err(db_error_http)?
                    .ok_or_else(not_found_http)?;
                let view = SampleItemView::from_loaded(&loaded);
                let mut resp = json_response(StatusCode::CREATED, &view)?;
                if let Ok(loc) = HeaderValue::from_str(&format!("/api/sample-items/{}", view.id)) {
                    resp.headers_mut().insert(header::LOCATION, loc);
                }
                Ok(resp)
            })
        }),
        RouteOptions {
            registrant: "sample-items-api".to_owned(),
            ..RouteOptions::default()
        },
    );

    // POST /api/sample-items/{sampleItemId}/close
    let close_db = db.clone();
    let close_uc = use_cases;
    router.operation(
        close_spec(),
        Arc::new(move |req: Request| {
            let db = close_db.clone();
            let uc = close_uc.clone();
            Box::pin(async move {
                let ctx = require_ctx(&req)?;
                let raw_id = req.path_param("sampleItemId").unwrap_or_default();
                let id = parse_id_or_not_found(raw_id)?;
                let (Some(db), Some((runner, cases))) = (db, uc) else {
                    return Err(HttpError::unavailable("database is not connected", 5));
                };
                let _ = runner
                    .run(&cases.close, &ctx, CloseSampleItem { id: id.clone() })
                    .await
                    .map_err(map_service_error)?;
                let loaded = repo
                    .find(&db, ctx.client(), &id)
                    .await
                    .map_err(db_error_http)?
                    .ok_or_else(not_found_http)?;
                json_response(StatusCode::OK, &SampleItemView::from_loaded(&loaded))
            })
        }),
        RouteOptions {
            registrant: "sample-items-api".to_owned(),
            ..RouteOptions::default()
        },
    );

    // GET /sample-items — server-rendered UI page using seroni-ui
    let page_db = db;
    router.route(
        Method::GET,
        "/sample-items",
        Arc::new(move |req: Request| {
            let db = page_db.clone();
            let views = Arc::clone(&views);
            Box::pin(async move {
                let ctx = require_ctx(&req)?;
                let items = match db {
                    Some(ref db) => repo
                        .list(db, ctx.client())
                        .await
                        .map_err(db_error_http)?
                        .iter()
                        .map(SampleItemView::from_loaded)
                        .collect(),
                    None => Vec::new(),
                };
                let rctx = views.render_ctx(&req.headers, None, None);
                let body = render_list_page(&rctx, &items);
                views
                    .page_for_request(&req, "Sample items", &body, &rctx)
                    .map_err(|e| HttpError::new(500, "RENDER_FAILED", e.to_string()))
            })
        }),
        RouteOptions {
            registrant: "sample-items-ui".to_owned(),
            ..RouteOptions::new().require_permission(READ_PERMISSION)
        },
    );
}

/// Renders the server-rendered `Sample items` list page using `seroni-ui` components.
#[must_use]
pub fn render_list_page(ctx: &RenderCtx, items: &[SampleItemView]) -> Html {
    let mut b = HtmlBuf::new();
    b.push(&page_header(
        ctx,
        &PageHeaderProps {
            title: "Sample items".to_owned(),
            subtitle: "Manage sample items for the active client.".to_owned(),
        },
        &Html::empty(),
    ));

    let content = if items.is_empty() {
        empty_state(
            ctx,
            &EmptyStateProps {
                message: "No sample items yet.".to_owned(),
                icon: "inbox".to_owned(),
                clear_href: String::new(),
                status: true,
            },
        )
    } else {
        let mut head_cells = HtmlBuf::new();
        head_cells.push(&th(ctx, &ThProps::default(), &Html::text("Title")));
        head_cells.push(&th(ctx, &ThProps::default(), &Html::text("Status")));
        head_cells.push(&th(ctx, &ThProps::default(), &Html::text("Version")));
        let head_row = tr(ctx, &TrProps::default(), &head_cells.finish());

        let mut body_rows = HtmlBuf::new();
        for item in items {
            let status_variant = match item.status {
                SampleItemStatus::Open => "success",
                SampleItemStatus::Closed => "secondary",
            };
            let status_badge = badge(
                ctx,
                &BadgeProps {
                    variant: status_variant.to_owned(),
                    ..BadgeProps::default()
                },
                &Html::text(item.status.as_str()),
            );
            let mut status_cell = HtmlBuf::new();
            status_cell.push(&status_badge);
            if item.flagged {
                status_cell.push(&Html::text(" "));
                status_cell.push(&badge(
                    ctx,
                    &BadgeProps {
                        variant: "warn".to_owned(),
                        ..BadgeProps::default()
                    },
                    &Html::text("FLAGGED"),
                ));
            }
            let mut cells = HtmlBuf::new();
            cells.push(&td(ctx, &TdProps::default(), &Html::text(&item.title)));
            cells.push(&td(ctx, &TdProps::default(), &status_cell.finish()));
            cells.push(&td(
                ctx,
                &TdProps::default(),
                &Html::text(&item.version.to_string()),
            ));
            body_rows.push(&tr(ctx, &TrProps::default(), &cells.finish()));
        }

        let mut inner = HtmlBuf::new();
        inner.push(&thead(ctx, &TheadProps { caps: true }, &head_row));
        inner.push(&tbody(ctx, &TbodyProps::default(), &body_rows.finish()));
        table(
            ctx,
            &TableProps {
                id: "sample-items-table".to_owned(),
                dense: true,
                ..TableProps::default()
            },
            &inner.finish(),
        )
    };

    b.push(&card(
        ctx,
        &CardProps {
            title: "All sample items".to_owned(),
            ..CardProps::default()
        },
        &content,
        &Html::empty(),
    ));
    b.finish()
}

fn require_ctx(req: &Request) -> Result<Context, HttpError> {
    req.context()
        .cloned()
        .ok_or_else(|| HttpError::unauthenticated("authentication required"))
}

fn not_found_usecase() -> UseCaseError {
    let msg = "There is no such sample item.";
    UseCaseError::not_found(SAMPLE_ITEM_NOT_FOUND, msg)
}

fn not_found_http() -> HttpError {
    let msg = "There is no such sample item.";
    HttpError::new(404, "SAMPLE_ITEM_NOT_FOUND", msg)
}

fn parse_id_or_not_found(raw: &str) -> Result<SampleItemId, HttpError> {
    SampleItemId::parse(raw).map_err(|_| not_found_http())
}

fn db_error_http(err: DbError) -> HttpError {
    tracing::error!(error = %err, "database query failed");
    HttpError::new(500, "INTERNAL", "database error")
}
