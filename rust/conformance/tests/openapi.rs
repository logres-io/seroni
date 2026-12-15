//! `conformance/openapi/fixture.json`: byte-for-byte OpenAPI 3.1 emission parity with Java and Go.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::time::Duration;

use jiff::Timestamp;
use jiff::civil::Date;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::{ApplicationCode, ClientId, CorrelationId, PrincipalId};
use seroni_http::openapi::{
    ApiSchema, Base64Bytes, NamedSecurityScheme, OpenApiInfo, OpenApiInput, Schema, SecurityScheme,
    TypeSchema, emit,
};
use seroni_http::{CursorPage, OperationBuilder, validate};
use seroni_measure::Decimal;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, ApiSchema)]
#[allow(clippy::upper_case_acronyms)]
enum Colour {
    RED,
    GREEN,
    BLUE,
}

/// Application value type with a custom inline schema (`conformance/openapi/README.md`).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct FixtureMoney(String);

impl ApiSchema for FixtureMoney {
    fn type_name() -> String {
        "Money".to_owned()
    }

    fn type_schema() -> TypeSchema {
        Schema::string()
            .pattern(r"^-?[0-9]+\.[0-9]{2}$")
            .description("an amount with two decimals")
            .into_type_schema()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[serde(rename_all = "camelCase")]
struct Scalars {
    text: String,
    flag: bool,
    maybe_flag: Option<bool>,
    count: i32,
    maybe_count: Option<i32>,
    big: i64,
    maybe_big: Option<i64>,
    ratio: f64,
    maybe_ratio: Option<f64>,
    amount: Decimal,
    #[serde(with = "seroni_core::instant_serde")]
    at: Timestamp,
    #[serde(with = "date_text")]
    day: Date,
    timeout: Duration,
    uuid: Uuid,
    blob: Base64Bytes,
    anything: Value,
    colour: Colour,
    price: FixtureMoney,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct Ids {
    client: ClientId,
    principal: PrincipalId,
    application: ApplicationCode,
    correlation: CorrelationId,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct Line {
    sku: String,
    quantity: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct Collections {
    tags: Vec<String>,
    counts: Vec<i32>,
    colours: BTreeSet<Colour>,
    totals: BTreeMap<String, i64>,
    lines: Vec<Line>,
    groups: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct ShapeCircle {
    radius: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct ShapeSquare {
    side: f64,
    label: Option<String>,
}

/// Declared with `square` first to prove the emitter sorts variants by discriminator name.
#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
#[serde(tag = "kind")]
enum Shape {
    #[serde(rename = "square")]
    Square(ShapeSquare),
    #[serde(rename = "circle")]
    Circle(ShapeCircle),
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct Widget {
    id: String,
    name: String,
    shape: Shape,
    scalars: Scalars,
    ids: Ids,
    collections: Collections,
    note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct WidgetBody {
    name: String,
    code: String,
    note: Option<String>,
    quantity: i32,
    ratio: f64,
    tags: Vec<String>,
    colour: String,
    shape: Shape,
    line: Line,
    lines: Vec<Line>,
    free: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct NoteBody {
    note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ApiSchema)]
struct Pong {
    #[serde(with = "seroni_core::instant_serde")]
    at: Timestamp,
}

#[test]
fn openapi_fixture_matches_byte_for_byte() {
    let line_validator = validate::Validator::<Line>::builder()
        .string_field("sku", |l| &l.sku, vec![validate::not_blank()])
        .field(
            "quantity",
            |l| &l.quantity,
            vec![validate::range_i32(1, 99)],
        )
        .build();

    let widget_validator = validate::Validator::<WidgetBody>::builder()
        .string_field(
            "name",
            |w| &w.name,
            vec![
                validate::not_null(),
                validate::not_blank(),
                validate::max_length(100),
            ],
        )
        .string_field(
            "code",
            |w| &w.code,
            vec![
                validate::min_length(3),
                validate::max_length(12),
                validate::pattern("[A-Z][A-Z0-9-]*"),
            ],
        )
        .opt_string_field(
            "note",
            |w| w.note.as_deref(),
            vec![validate::max_length(500)],
        )
        .field(
            "quantity",
            |w| &w.quantity,
            vec![validate::range_i32(1, 1000)],
        )
        .field("ratio", |w| &w.ratio, vec![validate::range_f64(0.5, 2.5)])
        .field(
            "tags",
            |w| &w.tags,
            vec![
                validate::size(1, 5),
                validate::each_str(validate::max_length(20)),
            ],
        )
        .string_field(
            "colour",
            |w| &w.colour,
            vec![validate::one_of_str(&["red", "green"])],
        )
        .field(
            "line",
            |w| &w.line,
            vec![validate::nested(line_validator.clone())],
        )
        .field(
            "lines",
            |w| &w.lines,
            vec![validate::each_valid(line_validator)],
        )
        .string_field("free", |w| &w.free, vec![validate::custom(|_, _| {})])
        .build();

    let note_validator = validate::Validator::<NoteBody>::builder()
        .opt_string_field(
            "note",
            |n| n.note.as_deref(),
            vec![validate::max_length(500)],
        )
        .build();

    let ops = vec![
        OperationBuilder::new("GET", "/api/widgets", "listWidgets")
            .summary("List widgets")
            .tag("widgets")
            .query_optional::<Colour>("colour")
            .query_default::<i32>("limit", 20_i32)
            .query_optional::<String>("cursor")
            .query_list::<Colour>("status")
            .query_default::<bool>("includeArchived", false)
            .response::<CursorPage<Widget>>(200)
            .build(),
        OperationBuilder::new("GET", "/api/widgets/{id}", "getWidget")
            .summary("Read a widget")
            .tag("widgets")
            .path_param::<String>("id")
            .require_context()
            .response::<Widget>(200)
            .error(404, "WIDGET_NOT_FOUND", "no widget has this id")
            .build(),
        OperationBuilder::new("POST", "/api/widgets", "createWidget")
            .summary("Create a widget")
            .tag("widgets")
            .body::<WidgetBody>(Some(widget_validator.describe()))
            .require_permission("fixture:widget:manage")
            .response::<Widget>(201)
            .error(409, "NAME_TAKEN", "a widget has this name")
            .error(409, "CODE_TAKEN", "a widget has this code")
            .build(),
        OperationBuilder::new("PUT", "/api/widgets/{id}", "replaceWidget")
            .tag("widgets")
            .path_param::<String>("id")
            .body::<WidgetBody>(Some(widget_validator.describe()))
            .require_permission("fixture:widget:manage")
            .response::<Widget>(200)
            .build(),
        OperationBuilder::new("PATCH", "/api/widgets/{id}/note", "noteWidget")
            .tag("widgets")
            .path_param::<String>("id")
            .body::<NoteBody>(Some(note_validator.describe()))
            .require_permission("fixture:widget:manage")
            .response::<Widget>(202)
            .build(),
        OperationBuilder::new("DELETE", "/api/widgets/{id}", "deleteWidget")
            .tag("widgets")
            .path_param::<String>("id")
            .require_permission("fixture:widget:manage")
            .no_content()
            .build(),
        OperationBuilder::new("GET", "/api/widgets/{id}/shapes/{index}", "getWidgetShape")
            .tag("shapes")
            .path_param::<String>("id")
            .path_param::<i32>("index")
            .query_required::<i64>("after")
            .require_context()
            .response::<Shape>(200)
            .build(),
        OperationBuilder::new("POST", "/api/ping", "ping")
            .summary("Answer at once")
            .description(
                "A public operation without a body or parameters: only the default response.",
            )
            .response::<Pong>(200)
            .build(),
        // Declared with version first and colour second; emitted in pattern order ({colour}, {version}).
        OperationBuilder::new(
            "GET",
            "/api/colours/{colour}/{version}",
            "getWidgetByColour",
        )
        .path_param::<i64>("version")
        .path_param::<Colour>("colour")
        .require_context()
        .response::<Widget>(200)
        .build(),
    ];

    let got = emit(OpenApiInput {
        info: Some(OpenApiInfo::new("fixture", "1")),
        operations: ops,
        security: vec![
            NamedSecurityScheme {
                name: "basic".to_owned(),
                scheme: SecurityScheme::Basic,
                module: "fixture".to_owned(),
            },
            NamedSecurityScheme {
                name: "bearer".to_owned(),
                scheme: SecurityScheme::Bearer("JWT".to_owned()),
                module: "fixture".to_owned(),
            },
            NamedSecurityScheme {
                name: "session".to_owned(),
                scheme: SecurityScheme::Cookie("__Host-fw_session".to_owned()),
                module: "fixture".to_owned(),
            },
        ],
        problems: Vec::new(),
        operations_only: false,
    })
    .unwrap();

    let expected_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../conformance/openapi/fixture.json");
    let expected = fs::read(&expected_path).unwrap();
    let got_str = String::from_utf8(got).unwrap();
    let exp_str = String::from_utf8(expected).unwrap();
    assert_eq!(
        got_str, exp_str,
        "OpenAPI fixture.json must match byte-for-byte"
    );
}

/// A civil date as `YYYY-MM-DD` text. jiff's own serde support is a feature the workspace leaves
/// off (its instant form differs from Java's), so a date field names its form.
mod date_text {
    use jiff::civil::Date;
    use serde::de::Error as _;
    use serde::{Deserialize, Deserializer, Serializer};

    pub(super) fn serialize<S: Serializer>(d: &Date, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(d)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Date, D::Error> {
        String::deserialize(d)?.parse().map_err(D::Error::custom)
    }
}
