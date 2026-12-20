//! Guardrail test: implementing and executing FlowCatalyst `UseCase` and
//! `LoadedUseCase` traits must stay well within a tight Rust recursion limit (`64`),
//! ensuring RPITIT future chains never force application crates to bump `#![recursion_limit]`.
#![recursion_limit = "64"]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use jiff::Timestamp;
use serde::Serialize;
use seroni_core::{ClientId, Context};
use seroni_db::{DbError, Reader, Tx};
use seroni_usecase::{
    Aggregate, Authorized, DomainEvent, ErrorCode, EventMetadata, EventType, Fresh, Grant, Loaded,
    LoadedUseCase, Plan, Repository, UseCase, UseCaseError, UseCaseName, UseCases, Valid, Version,
    VersionCheck,
};

#[derive(Debug, Clone)]
struct Order {
    id: String,
    status: String,
}

impl Aggregate for Order {
    type Id = String;
    fn id(&self) -> &String {
        &self.id
    }
}

#[derive(Debug, Clone, Serialize)]
struct OrderPlaced {
    #[serde(skip)]
    meta: EventMetadata,
    order_id: String,
}

impl DomainEvent for OrderPlaced {
    const TYPE: EventType = EventType::of("shop:orders:order:placed");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct Orders;

impl Repository<Order> for Orders {
    async fn find(
        &self,
        _db: &Reader<'_>,
        _client: &ClientId,
        _id: &String,
    ) -> Result<Option<Loaded<Order>>, DbError> {
        Ok(None)
    }

    async fn insert(
        &self,
        _tx: &mut Tx,
        _client: &ClientId,
        _aggregate: &Order,
    ) -> Result<(), DbError> {
        Ok(())
    }

    async fn update(
        &self,
        _tx: &mut Tx,
        _client: &ClientId,
        _aggregate: &Order,
        _version: VersionCheck,
    ) -> Result<u64, DbError> {
        Ok(1)
    }

    async fn delete(
        &self,
        _tx: &mut Tx,
        _client: &ClientId,
        _aggregate: &Order,
        _version: VersionCheck,
    ) -> Result<u64, DbError> {
        Ok(1)
    }
}

struct PlaceOrder {
    repo: Orders,
}

struct PlaceCmd {
    id: String,
    expected: Option<i64>,
}

impl UseCase for PlaceOrder {
    const NAME: UseCaseName = UseCaseName::of("place-order");
    type Command = PlaceCmd;
    type Event = OrderPlaced;

    fn validate(&self, _ctx: &Context, cmd: &Self::Command) -> Result<(), UseCaseError> {
        if cmd.id.is_empty() {
            return Err(UseCaseError::validation(
                ErrorCode::of("ID_REQUIRED"),
                "id is required",
            ));
        }
        Ok(())
    }

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::allowed())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let order = Order {
            id: cmd.id.clone(),
            status: "placed".to_owned(),
        };
        let ev = OrderPlaced {
            meta: EventMetadata::new(
                "evt_1",
                OrderPlaced::TYPE,
                &order.id,
                Timestamp::UNIX_EPOCH,
                ctx,
            ),
            order_id: order.id.clone(),
        };
        let fresh = Fresh::new(ctx, order);
        Ok(Plan::save(fresh, &self.repo, ev))
    }
}

struct ConfirmOrder {
    repo: Orders,
}

impl LoadedUseCase for ConfirmOrder {
    const NAME: UseCaseName = UseCaseName::of("confirm-order");
    type Command = PlaceCmd;
    type Event = OrderPlaced;
    type Record = Loaded<Order>;

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::allowed())
    }

    async fn load<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        db: &'a Reader<'_>,
    ) -> Result<Option<Self::Record>, UseCaseError> {
        self.repo
            .find(db, ctx.client(), &cmd.id)
            .await
            .map_err(|_| UseCaseError::internal(ErrorCode::of("LOAD")))
    }

    fn when_missing(&self) -> UseCaseError {
        UseCaseError::not_found(ErrorCode::of("ORDER_NOT_FOUND"), "Order not found.")
    }

    async fn authorize_loaded<'a>(
        &'a self,
        _ctx: &'a Context,
        _cmd: Authorized<'a, Self::Command>,
        _record: &'a Self::Record,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::no_record_check())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        record: Self::Record,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        record.require_optional_version(cmd.expected)?;
        let id = record.get().id.clone();
        let updated = record.map(|mut o| {
            o.status = "confirmed".to_owned();
            o
        });
        let ev = OrderPlaced {
            meta: EventMetadata::new("evt_2", OrderPlaced::TYPE, &id, Timestamp::UNIX_EPOCH, ctx),
            order_id: id,
        };
        Ok(Plan::save(updated, &self.repo, ev))
    }
}

#[test]
fn use_case_and_loaded_use_case_compile_within_recursion_limit_64() {
    fn _assert_runner_futures(
        runner: &UseCases,
        ctx: &Context,
        place: &PlaceOrder,
        confirm: &ConfirmOrder,
        cmd1: PlaceCmd,
        cmd2: PlaceCmd,
    ) {
        let _f1 = runner.run(place, ctx, cmd1);
        let _f2 = runner.run_loaded(confirm, ctx, cmd2);
    }

    let loaded = Loaded::new(
        ClientId::new("acme").unwrap(),
        Version::stored(3).unwrap(),
        Order {
            id: "ord_1".to_owned(),
            status: "draft".to_owned(),
        },
    );
    assert!(loaded.require_version(Version::stored(3).unwrap()).is_ok());
    assert!(loaded.require_version(Version::stored(2).unwrap()).is_err());

    let _ = _assert_runner_futures;
}
