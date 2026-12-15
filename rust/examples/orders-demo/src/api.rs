//! Typed HTTP API declarations and OpenAPI 3.1 emission for `orders-demo`, matching
//! `conformance/openapi/orders-demo.json` byte-for-byte with Java and Go.

use serde::{Deserialize, Serialize};
use seroni_auth::openapi::{auth_security_schemes, get_auth_session_spec, logout_spec};
use seroni_http::openapi::{ApiSchema, OpenApiInfo, OpenApiInput, OperationSpec, emit};
use seroni_http::{OperationBuilder, validate};

/// Permission required to read orders.
pub const READ_PERMISSION: &str = "orders:order:read";
/// Permission required to place and mutate orders.
pub const MANAGE_PERMISSION: &str = "orders:order:manage";

/// Order lifecycle status on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[allow(clippy::upper_case_acronyms)]
pub enum OrderStatus {
    /// Open order accepting lines and cancellation.
    OPEN,
    /// Cancelled order.
    CANCELLED,
}

/// Wire representation of one order line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrderLineView {
    /// Line identifier.
    pub line_id: String,
    /// Product SKU.
    pub sku: String,
    /// Line quantity.
    pub quantity: i32,
    /// Unit price in cents.
    pub unit_price_cents: i64,
    /// Line total in cents.
    pub total_cents: i64,
}

/// Wire representation of a full order with lines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrderView {
    /// Order identifier.
    pub id: String,
    /// Customer name.
    pub customer: String,
    /// Current status.
    pub status: OrderStatus,
    /// Optimistic locking version.
    pub version: i64,
    /// Order lines.
    pub lines: Vec<OrderLineView>,
    /// Order total in cents.
    pub total_cents: i64,
}

/// Wire representation of an order in list responses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrderSummaryView {
    /// Order identifier.
    pub id: String,
    /// Customer name.
    pub customer: String,
    /// Current status.
    pub status: OrderStatus,
    /// Optimistic locking version.
    pub version: i64,
    /// Number of lines on the order.
    pub line_count: i32,
    /// Order total in cents.
    pub total_cents: i64,
    /// First SKU when the order has lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_sku: Option<String>,
}

/// One cursor-paginated page of order summaries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageOrderSummaryView {
    /// Page items.
    pub items: Vec<OrderSummaryView>,
    /// Next cursor, absent on the last page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Request body of `POST /api/orders`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlaceOrderBody {
    /// Customer name.
    pub customer: String,
}

/// Request body of `POST /api/orders/{orderId}/lines`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddLineBody {
    /// Upper-case SKU.
    pub sku: String,
    /// Quantity (`1..=10_000`).
    pub quantity: i32,
    /// Unit price in cents (`0..=100_000_000`).
    pub unit_price_cents: i64,
}

/// Request body of `POST /api/orders/{orderId}/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
pub struct CancelOrderBody {
    /// Cancellation reason.
    pub reason: String,
}

/// Returns the five typed orders operations (`listOrders`, `getOrder`, `placeOrder`,
/// `addOrderLine`, `cancelOrder`).
#[must_use]
pub fn operations() -> Vec<OperationSpec> {
    let place_validator = validate::Validator::<PlaceOrderBody>::builder()
        .string_field(
            "customer",
            |b| &b.customer,
            vec![validate::not_blank(), validate::max_length(200)],
        )
        .build();
    let add_line_validator = validate::Validator::<AddLineBody>::builder()
        .string_field(
            "sku",
            |b| &b.sku,
            vec![
                validate::not_blank(),
                validate::max_length(64),
                validate::pattern("[A-Z0-9][A-Z0-9-]*"),
            ],
        )
        .field(
            "quantity",
            |b| &b.quantity,
            vec![validate::range_i32(1, 10_000)],
        )
        .field(
            "unitPriceCents",
            |b| &b.unit_price_cents,
            vec![validate::range_i64(0, 100_000_000)],
        )
        .build();
    let cancel_validator = validate::Validator::<CancelOrderBody>::builder()
        .string_field(
            "reason",
            |b| &b.reason,
            vec![validate::not_blank(), validate::max_length(500)],
        )
        .build();

    vec![
        OperationBuilder::new("GET", "/api/orders", "listOrders")
            .summary("List the client's orders")
            .tag("orders")
            .query_optional::<OrderStatus>("status")
            .query_default::<i32>("limit", 50_i32)
            .query_optional::<String>("after")
            .require_permission(READ_PERMISSION)
            .response::<PageOrderSummaryView>(200)
            .build(),
        OperationBuilder::new("GET", "/api/orders/{orderId}", "getOrder")
            .summary("Read an order")
            .tag("orders")
            .path_param::<String>("orderId")
            .require_permission(READ_PERMISSION)
            .response::<OrderView>(200)
            .error(404, "ORDER_NOT_FOUND", "there is no such order")
            .build(),
        OperationBuilder::new("POST", "/api/orders", "placeOrder")
            .summary("Place an order")
            .tag("orders")
            .body::<PlaceOrderBody>(Some(place_validator.describe()))
            .require_permission(MANAGE_PERMISSION)
            .response::<OrderView>(201)
            .build(),
        OperationBuilder::new("POST", "/api/orders/{orderId}/lines", "addOrderLine")
            .summary("Add a line to an open order")
            .tag("orders")
            .path_param::<String>("orderId")
            .body::<AddLineBody>(Some(add_line_validator.describe()))
            .require_permission(MANAGE_PERMISSION)
            .response::<OrderView>(200)
            .error(404, "ORDER_NOT_FOUND", "there is no such order")
            .error(
                409,
                "ORDER_NOT_OPEN",
                "the order is cancelled and cannot change",
            )
            .error(
                409,
                "STALE_AGGREGATE",
                "the order was changed by someone else; reload it and try again",
            )
            .build(),
        OperationBuilder::new("POST", "/api/orders/{orderId}/cancel", "cancelOrder")
            .summary("Cancel an open order")
            .tag("orders")
            .path_param::<String>("orderId")
            .body::<CancelOrderBody>(Some(cancel_validator.describe()))
            .require_permission(MANAGE_PERMISSION)
            .response::<OrderView>(200)
            .error(404, "ORDER_NOT_FOUND", "there is no such order")
            .error(409, "ORDER_NOT_OPEN", "the order is already cancelled")
            .error(
                409,
                "STALE_AGGREGATE",
                "the order was changed by someone else; reload it and try again",
            )
            .build(),
    ]
}

/// Emits the deterministic OpenAPI 3.1 JSON document for `orders-demo` (orders + auth operations).
///
/// # Errors
///
/// Returns an error if OpenAPI emission fails validation.
pub fn openapi_json() -> Result<String, String> {
    let mut ops = operations();
    ops.push(get_auth_session_spec());
    ops.push(logout_spec());
    let bytes = emit(OpenApiInput {
        info: Some(OpenApiInfo::new("orders-demo", "1")),
        operations: ops,
        security: auth_security_schemes(false),
        problems: Vec::new(),
        operations_only: false,
    })
    .map_err(|errs| errs.join("; "))?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::openapi_json;

    #[test]
    fn matches_orders_demo_openapi_vector() {
        let got = openapi_json().expect("emit orders-demo openapi");
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../conformance/openapi/orders-demo.json");
        let want = fs::read_to_string(&path).expect("read conformance/openapi/orders-demo.json");
        assert_eq!(
            got, want,
            "orders-demo OpenAPI 3.1 document must match byte-for-byte"
        );
    }
}
